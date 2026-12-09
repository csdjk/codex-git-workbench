import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, readFile, realpath, cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {performance} from 'node:perf_hooks';

export const currentPlugin = fileURLToPath(new URL('../plugins/git-workbench/', import.meta.url));

export function connectMcp(plugin, env, {timeout = 20000} = {}) {
  const child = spawn(process.execPath, [path.join(plugin, 'panel', 'server.cjs')], {
    cwd: plugin, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let nextId = 0, stderr = '', bytesReceived = 0;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdout.on('data', bytes => { bytesReceived += bytes.length; });
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-4000); });
  child.stdin.on('error', () => {});
  const rejectAll = error => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
    pending.clear();
  };
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => {
    let response;
    try { response = JSON.parse(line); }
    catch { rejectAll(new Error('Non-JSON MCP stdout: ' + line.slice(0, 160))); return; }
    const p = pending.get(response.id);
    if (!p) return;
    pending.delete(response.id);
    clearTimeout(p.timer);
    if (response.error) p.reject(new Error(JSON.stringify(response.error)));
    else p.resolve(response.result);
  });
  child.on('error', rejectAll);
  child.on('close', code => rejectAll(new Error('MCP exited ' + code + ': ' + stderr)));
  const request = (method, params = {}) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP timeout: ' + method + '\n' + stderr)); }, timeout);
      pending.set(id, {resolve, reject, timer});
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
    });
  };
  const notify = (method, params = {}) => child.stdin.write(JSON.stringify({jsonrpc: '2.0', method, params}) + '\n');
  return {
    request,
    notify,
    call: (name, args) => request('tools/call', {name, arguments: args}),
    get bytesReceived() { return bytesReceived; },
    async initialize() {
      const result = await request('initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'git-workbench-verifier', version: '1.0.0'}});
      notify('notifications/initialized');
      return result;
    },
    async close() {
      child.stdin.end();
      child.kill();
      await closed;
      lines.close();
    }
  };
}

export async function makeFixture({lines = 4096} = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'git-workbench-protocol-'));
  const codexHome = path.join(temp, 'codex');
  await mkdir(codexHome);
  const env = {...process.env, CODEX_HOME: codexHome, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'empty-gitconfig'), GIT_TERMINAL_PROMPT: '0'};
  delete env.NODE_PATH;
  const git = (folder, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: folder, env, encoding: 'utf8', windowsHide: true
    });
    assert.equal(result.status, 0, result.stderr || String(result.error || 'Git failed'));
    return result.stdout;
  };
  const repos = [];
  for (const name of ['工作 台 α', '项目 β']) {
    const folder = path.join(temp, name);
    await mkdir(folder);
    git(folder, 'init', '-b', 'main');
    await writeFile(path.join(folder, 'changes.txt'), 'before\n');
    await writeFile(path.join(folder, 'unicode.txt'), 'before\n');
    git(folder, 'add', '.');
    git(folder, 'commit', '-m', 'Fixture');
    await writeFile(path.join(folder, 'changes.txt'), 'after\n');
    await writeFile(path.join(folder, 'unicode.txt'), Array.from({length: lines}, (_, index) => name + ' 中文🙂é💻 ' + index + '\n').join(''));
    await writeFile(path.join(folder, 'untracked.txt'), name + ' 未跟踪文件🙂\n');
    repos.push(await realpath(folder));
  }
  await writeFile(path.join(codexHome, '.codex-global-state.json'), JSON.stringify({
    'selected-project': {projectId: 'first'},
    'local-projects': {
      first: {id: 'first', name: 'First fixture', rootPaths: [repos[0]]},
      second: {id: 'second', name: 'Second fixture', rootPaths: [repos[1]]}
    }
  }));
  return {
    temp, codexHome, env, repos, git,
    close: () => rm(temp, {recursive: true, force: true, maxRetries: 8, retryDelay: 100})
  };
}

export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = percentile => sorted[Math.min(sorted.length - 1, Math.floor(percentile * sorted.length))];
  return {samples: values.length, min_ms: +sorted[0].toFixed(3), median_ms: +at(0.5).toFixed(3), p95_ms: +at(0.95).toFixed(3), max_ms: +sorted.at(-1).toFixed(3), values_ms: values.map(value => +value.toFixed(3))};
}

async function measure(plugin, fixture, {coldSamples = 3, resourceSamples = 25, streamSamples = 3, label = 'current worktree'} = {}) {
  const cold = [];
  for (let i = 0; i < coldSamples; i++) {
    const started = performance.now();
    const client = connectMcp(plugin, fixture.env);
    try { await client.initialize(); cold.push(performance.now() - started); }
    finally { await client.close(); }
  }
  const client = connectMcp(plugin, fixture.env);
  try {
    await client.initialize();
    const resourceTimes = [];
    let htmlBytes;
    const firstStarted = performance.now();
    const first = await client.request('resources/read', {uri: 'ui://git-workbench/panel.html'});
    const firstResource = performance.now() - firstStarted;
    htmlBytes = Buffer.byteLength(first.contents[0].text);
    const beforeResources = client.bytesReceived;
    for (let i = 0; i < resourceSamples; i++) {
      const started = performance.now();
      const result = await client.request('resources/read', {uri: 'ui://git-workbench/panel.html'});
      assert.equal(Buffer.byteLength(result.contents[0].text), htmlBytes);
      resourceTimes.push(performance.now() - started);
    }
    const resourceWireBytes = client.bytesReceived - beforeResources;
    const opened = await client.call('open_workbench', {path: fixture.repos[0]});
    assert.notEqual(opened.isError, true);
    const session = opened._meta.history.session;
    const target = {kind: 'worktree', stage: 'unstaged', path: 'unicode.txt'};
    const timings = [], chunkCounts = [];
    let streamBytes;
    const expected = Buffer.from(fixture.git(fixture.repos[0], '--no-pager', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'unicode.txt'));
    for (let i = 0; i < streamSamples; i++) {
      const started = performance.now();
      const begin = await client.call('read_workbench', {session, route: 'patch', target, file: 0});
      assert.notEqual(begin.isError, true, JSON.stringify(begin));
      const stream = begin._meta.history.stream;
      const chunks = [];
      for (;;) {
        const result = await client.call('read_workbench', {session, route: 'next', stream});
        assert.notEqual(result.isError, true, JSON.stringify(result));
        if (result._meta.history.done) break;
        chunks.push(Buffer.from(result._meta.history.bytes, 'base64'));
      }
      const bytes = Buffer.concat(chunks);
      assert.deepEqual(bytes, expected);
      streamBytes = bytes.length;
      chunkCounts.push(chunks.length);
      timings.push(performance.now() - started);
    }
    const serverBytes = (await readFile(path.join(plugin, 'panel', 'server.cjs'))).length;
    const widgetBytes = (await readFile(path.join(plugin, 'panel', 'widget.js'))).length;
    return {
      plugin: label,
      bundle_bytes: {server: serverBytes, widget: widgetBytes, combined: serverBytes + widgetBytes},
      cold_initialize: summarize(cold),
      resource: {first_ms: +firstResource.toFixed(3), warm: summarize(resourceTimes), html_bytes: htmlBytes, wire_bytes: resourceWireBytes},
      stream: {roundtrip: summarize(timings), patch_bytes: streamBytes, chunks: chunkCounts}
    };
  } finally { await client.close(); }
}

export async function snapshotPlugin(ref, fixture) {
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const run = args => {
    const result = spawnSync('git', args, {cwd: repository, windowsHide: true, maxBuffer: 32 * 1024 * 1024});
    if (result.status !== 0) throw new Error('Unable to read baseline from Git: ' + result.stderr);
    return result.stdout;
  };
  const sha = run(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString('utf8').trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error('Invalid baseline commit');
  const prefix = 'plugins/git-workbench/';
  const names = run(['ls-tree', '-r', '-z', '--name-only', sha, '--', prefix]).toString('utf8').split('\0').filter(Boolean);
  if (!names.length) throw new Error('No plugin files in baseline commit');
  const destination = path.join(fixture.temp, 'baseline-plugin');
  for (const name of names) {
    if (!name.startsWith(prefix)) throw new Error('Unexpected baseline path');
    const file = path.resolve(destination, name.slice(prefix.length));
    if (!file.startsWith(destination + path.sep)) throw new Error('Invalid baseline path');
    await mkdir(path.dirname(file), {recursive: true});
    await writeFile(file, run(['show', sha + ':' + name]));
  }
  return {plugin: destination, label: 'baseline ' + sha.slice(0, 12)};
}

function aggregate(blocks) {
  const first = blocks[0];
  for (const block of blocks) {
    assert.deepEqual(block.bundle_bytes, first.bundle_bytes);
    assert.equal(block.resource.html_bytes, first.resource.html_bytes);
    assert.equal(block.stream.patch_bytes, first.stream.patch_bytes);
  }
  const times = (select) => summarize(blocks.flatMap(block => select(block).values_ms));
  const firstResources = summarize(blocks.map(block => block.resource.first_ms));
  return {
    plugin: first.plugin, bundle_bytes: first.bundle_bytes,
    cold_initialize: times(block => block.cold_initialize),
    resource: {
      first_ms: firstResources.median_ms, first: firstResources,
      warm: times(block => block.resource.warm), html_bytes: first.resource.html_bytes,
      wire_bytes: blocks.reduce((total, block) => total + block.resource.wire_bytes, 0)
    },
    stream: {
      roundtrip: times(block => block.stream.roundtrip), patch_bytes: first.stream.patch_bytes,
      chunks: blocks.flatMap(block => block.stream.chunks)
    }
  };
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
  const count = (name, fallback) => {
    const number = Number(value(name) || fallback);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error(name + ' must be a positive integer');
    return number;
  };
  const plugin = path.resolve(value('--plugin') || currentPlugin);
  const baselinePath = value('--baseline');
  const baselineRef = value('--baseline-ref') || 'f6cf856';
  const fixture = await makeFixture({lines: count('--lines', 12000)});
  try {
    const baseline = args.includes('--current-only') ? null : baselinePath
      ? {plugin: path.join(fixture.temp, 'baseline-plugin'), label: 'baseline directory snapshot'}
      : await snapshotPlugin(baselineRef, fixture);
    if (baselinePath && baseline) await cp(path.resolve(baselinePath), baseline.plugin, {recursive: true});
    const current = {plugin: path.join(fixture.temp, 'current-plugin'), label: 'current plugin snapshot'};
    await cp(plugin, current.plugin, {recursive: true});
    const variants = {baseline, current}, blocks = [];
    const options = {
      coldSamples: count('--cold-samples', 3),
      resourceSamples: count('--resource-samples', 25),
      streamSamples: count('--stream-samples', 3)
    };
    for (let index = 0; index < count('--blocks', 4); index++) {
      const order = baseline ? index % 2 ? ['current', 'baseline'] : ['baseline', 'current'] : ['current'];
      const block = {block: index + 1, order};
      for (const name of order) {
        const variant = variants[name];
        block[name] = await measure(variant.plugin, fixture, {...options, label: variant.label});
      }
      blocks.push(block);
    }
    const result = {
      node: process.version, platform: process.platform, arch: process.arch,
      methodology: 'Real stdio round trips; both plugin snapshots are siblings under the same temporary fixture parent, on the same filesystem. Blocks alternate baseline/current then current/baseline; every sample is retained. Cold means a new Node process with OS file cache uncontrolled. No network. Resource timing includes JSON framing, transfer and parse. All streamed bytes checked against native Git.',
      layout: {same_filesystem: true, isolated_plugin_copies: true},
      order: blocks.map(block => block.order),
      baseline: baseline ? aggregate(blocks.map(block => block.baseline)) : undefined,
      current: aggregate(blocks.map(block => block.current)),
      blocks
    };
    const text = JSON.stringify(result, null, 2) + '\n';
    if (value('--output')) await writeFile(path.resolve(value('--output')), text);
    process.stdout.write(text);
  } finally { await fixture.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
