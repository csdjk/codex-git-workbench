import test from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';

const source = fileURLToPath(new URL('../plugins/git-workbench/', import.meta.url));

function startServer(folder, env) {
  const child = spawn(process.execPath, [path.join(folder, 'panel', 'server.cjs')], {
    cwd: folder, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let nextId = 0, stderr = '';
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-4000); });
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => {
    let response;
    try { response = JSON.parse(line); }
    catch {
      for (const p of pending.values()) p.reject(new Error('Non-JSON MCP stdout: ' + line.slice(0, 200)));
      return;
    }
    const p = pending.get(response.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(response.id);
    if (response.error) p.reject(new Error(JSON.stringify(response.error)));
    else p.resolve(response.result);
  });
  const rejectPending = error => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
    pending.clear();
  };
  child.on('error', rejectPending);
  child.on('close', code => rejectPending(new Error('MCP exited ' + code + ': ' + stderr)));
  function request(method, params = {}) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP timeout: ' + method + '\n' + stderr)); }, 15000);
      pending.set(id, {resolve, reject, timer});
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
    });
  }
  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', method, params}) + '\n');
  }
  async function close() {
    child.stdin.end();
    child.kill();
    await closed;
    lines.close();
  }
  return {request, notify, close};
}

test('distributed plugin initializes and serves Git tools and a self-contained panel without node_modules', {timeout: 45000}, async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'git-workbench-mcp-'));
  const installed = path.join(temp, 'installed-plugin');
  const repo = path.join(temp, 'sample-repository');
  const codexHome = path.join(temp, 'codex-home');
  let client;
  t.after(async () => {
    await client?.close();
    await rm(temp, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
  });
  await Promise.all([cp(source, installed, {recursive: true}), mkdir(repo), mkdir(codexHome)]);
  const env = {...process.env, CODEX_HOME: codexHome, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'empty-gitconfig'), GIT_TERMINAL_PROMPT: '0'};
  delete env.NODE_PATH;
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      {cwd: repo, env, encoding: 'utf8', windowsHide: true});
    assert.equal(result.status, 0, result.stderr || String(result.error || 'git failed'));
    return result.stdout;
  };
  git('init', '-b', 'main');
  await writeFile(path.join(repo, 'hello.txt'), 'hello\n');
  git('add', 'hello.txt');
  git('commit', '-m', 'Initial fixture');
  const initialSha = git('rev-parse', 'HEAD').trim();
  await writeFile(path.join(repo, 'hello.txt'), 'updated\n');
  git('commit', '-am', 'Update fixture');
  const headSha = git('rev-parse', 'HEAD').trim();
  await writeFile(path.join(repo, 'hello.txt'), 'updated\nworld\n');

  client = startServer(installed, env);
  const initialized = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: {name: 'git-workbench-smoke-test', version: '1.0.0'}
  });
  assert.equal(initialized.serverInfo.name, 'git_workbench');
  const manifest = JSON.parse(await readFile(path.join(installed, '.codex-plugin', 'plugin.json'), 'utf8'));
  assert.equal(initialized.serverInfo.version, manifest.version);
  client.notify('notifications/initialized');

  const tools = (await client.request('tools/list')).tools;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['open_workbench', 'read_workbench', 'write_workbench']);
  const openTool = tools.find(tool => tool.name === 'open_workbench');
  assert.equal(openTool.annotations.readOnlyHint, true);
  assert.equal(openTool._meta.ui.resourceUri, 'ui://git-workbench/panel.html');
  assert.deepEqual(tools.find(tool => tool.name === 'write_workbench')._meta.ui.visibility, ['app']);

  const call = (name, args) => client.request('tools/call', {name, arguments: args});
  const opened = await call('open_workbench', {path: repo});
  assert.notEqual(opened.isError, true, JSON.stringify(opened.content));
  const view = opened._meta.history;
  assert.equal(await realpath(view.root), await realpath(repo));
  assert.deepEqual(view.choices, [], 'Test must not discover personal Codex projects');
  assert.ok(view.session);

  const status = await call('read_workbench', {session: view.session, route: 'status'});
  assert.deepEqual(status._meta.history.unstaged.map(file => file.path), ['hello.txt']);
  const commits = await call('read_workbench', {session: view.session, route: 'commits'});
  assert.equal(commits._meta.history.items[0].subject, 'Update fixture');
  const oldBlame = await call('read_workbench', {session: view.session, route: 'blame', path: 'hello.txt', ref: initialSha});
  const headBlame = await call('read_workbench', {session: view.session, route: 'blame', path: 'hello.txt'});
  assert.notEqual(oldBlame.isError, true, JSON.stringify(oldBlame.content));
  assert.notEqual(headBlame.isError, true, JSON.stringify(headBlame.content));
  assert.deepEqual(oldBlame._meta.history.lines.map(line => line.text), ['hello']);
  assert.deepEqual(headBlame._meta.history.lines.map(line => line.text), ['updated']);
  assert.equal(oldBlame._meta.history.lines[0].sha, initialSha);
  assert.equal(headBlame._meta.history.lines[0].sha, headSha);
  const files = await call('read_workbench', {session: view.session, route: 'files', target: {kind: 'worktree', stage: 'unstaged'}});
  assert.equal(files._meta.history[0].path, 'hello.txt');
  const patch = await call('read_workbench', {session: view.session, route: 'patch', target: {kind: 'worktree', stage: 'unstaged'}, file: 0});
  let text = '', done = false;
  for (let i = 0; i < 100 && !done; i++) {
    const page = await call('read_workbench', {session: view.session, route: 'next', stream: patch._meta.history.stream});
    assert.notEqual(page.isError, true, JSON.stringify(page.content));
    done = page._meta.history.done;
    if (page._meta.history.bytes) text += Buffer.from(page._meta.history.bytes, 'base64').toString('utf8');
  }
  assert.equal(done, true);
  assert.match(text, /\+world/);

  const rejected = await call('read_workbench', {session: 'missing-session', route: 'status'});
  assert.equal(rejected.isError, true);
  const invalidWrite = await call('write_workbench', {session: view.session, action: 'unsupported-action', params: {}});
  assert.equal(invalidWrite.isError, true);
  assert.match(git('diff', '--', 'hello.txt'), /\+world/);

  const resources = (await client.request('resources/list')).resources;
  assert.ok(resources.some(resource => resource.uri === 'ui://git-workbench/panel.html'));
  const panel = (await client.request('resources/read', {uri: 'ui://git-workbench/panel.html'})).contents[0];
  assert.equal(panel.mimeType, 'text/html;profile=mcp-app');
  assert.match(panel.text, /<style>/);
  assert.match(panel.text, /window\.gitWorkbenchApi/);
  assert.match(panel.text, /Git 工作台/);
  assert.doesNotMatch(panel.text, /(?:src="view\.js"|href="style\.css")/);
});
