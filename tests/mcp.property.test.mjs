import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {JSDOM, VirtualConsole} from 'jsdom';
import {access, appendFile, cp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {connectMcp, currentPlugin, makeFixture} from '../scripts/bench-mcp.mjs';

const plugin = process.env.GIT_WORKBENCH_PROPERTY_PLUGIN || currentPlugin;
const options = {numRuns: Number(process.env.FC_RUNS || 30), seed: Number(process.env.FC_SEED || 20261209), ...(process.env.FC_PATH ? {path: process.env.FC_PATH} : {}), verbose: true};
const call = async (client, args) => client.call('read_workbench', args);
const ok = result => { assert.notEqual(result.isError, true, JSON.stringify(result.content)); return result._meta.history; };

async function setup(t, {copy = false, lines = 1000, fakeGit} = {}) {
  const fixture = await makeFixture({lines});
  let client;
  t.after(async () => { await client?.close(); await fixture.close(); });
  const installed = copy ? path.join(fixture.temp, 'installed') : plugin;
  if (copy) await cp(plugin, installed, {recursive: true});
  if (fakeGit) await writeFile(path.join(installed, 'git.mjs'), fakeGit);
  client = connectMcp(installed, fixture.env);
  await client.initialize();
  return {client, fixture, installed};
}

test('generated session operation sequences preserve stream ownership and invalidation', {timeout: 90000}, async t => {
  const {client, fixture} = await setup(t);
  const operation = fc.record({
    type: fc.constantFrom('open', 'next', 'cancel', 'choose', 'write', 'foreign', 'refresh'),
    session: fc.integer({min: 0, max: 1}),
    root: fc.integer({min: 0, max: 1})
  });
  await fc.assert(fc.asyncProperty(fc.array(operation, {minLength: 1, maxLength: 24}), async commands => {
    const sessions = [];
    for (let i = 0; i < 2; i++) {
      const opened = ok(await client.call('open_workbench', {path: fixture.repos[i]}));
      sessions.push({id: opened.session, root: i, streams: []});
    }
    const rejectStale = async (session, stream) => {
      const result = await call(client, {session: session.id, route: 'next', stream: stream.id});
      assert.equal(result.isError, true, 'Closed or foreign stream must not produce bytes');
    };
    const readNext = async (session, stream) => {
      const page = ok(await call(client, {session: session.id, route: 'next', stream: stream.id}));
      if (page.done) {
        stream.live = false;
        assert.equal(Buffer.concat(stream.chunks).toString('utf8'), stream.expected);
      } else {
        assert.equal(typeof page.bytes, 'string');
        stream.chunks.push(Buffer.from(page.bytes, 'base64'));
      }
    };
    for (const command of commands) {
      const session = sessions[command.session];
      const live = session.streams.filter(stream => stream.live);
      if (command.type === 'open') {
        const result = ok(await call(client, {session: session.id, route: 'patch', target: {kind: 'worktree', stage: 'untracked', path: 'untracked.txt'}, file: 0}));
        const name = path.basename(fixture.repos[session.root]);
        const text = name + ' 未跟踪文件🙂';
        session.streams.push({id: result.stream, live: true, chunks: [], expected: '--- /dev/null\n+++ b/untracked.txt\n@@ -0,0 +1,1 @@\n+' + text + '\n'});
      } else if (command.type === 'next' && live.length) {
        await readNext(session, live[0]);
      } else if (command.type === 'cancel' && live.length) {
        ok(await call(client, {session: session.id, route: 'cancel', stream: live[0].id}));
        live[0].live = false;
        await rejectStale(session, live[0]);
      } else if (command.type === 'choose' || command.type === 'write') {
        if (command.type === 'choose') {
          const result = ok(await call(client, {session: session.id, route: 'choose', index: command.root}));
          session.root = command.root;
          assert.equal(await realpath(result.root), fixture.repos[session.root]);
        } else {
          const result = ok(await client.call('write_workbench', {session: session.id, action: 'stage', params: {paths: ['changes.txt']}}));
          assert.equal(result.code, 0);
          assert.equal(await realpath(result.project.root), fixture.repos[session.root]);
        }
        for (const stream of live) { stream.live = false; await rejectStale(session, stream); }
      } else if (command.type === 'foreign') {
        const foreign = sessions[1 - command.session].streams.at(-1);
        if (foreign) await rejectStale(session, foreign);
      } else if (command.type === 'refresh') {
        ok(await call(client, {session: session.id, route: 'refresh'}));
      }
    }
    for (const session of sessions) {
      for (const stream of session.streams.filter(stream => stream.live)) {
        for (let i = 0; stream.live && i < 5; i++) await readNext(session, stream);
        assert.equal(stream.live, false, 'Small untracked diff must reach EOF');
        await rejectStale(session, stream);
      }
    }
  }), options);
});

test('generated competing choose and write requests have one session owner', {timeout: 45000}, async t => {
  const {client, fixture} = await setup(t, {copy: true, fakeGit: delayedRepository});
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({min: 0, max: 1}), async (writeFirst, initial) => {
    for (const root of fixture.repos) for (const operation of ['repository', 'write']) {
      for (const name of ['hold-' + operation, operation + '-waiting', 'release-' + operation]) await rm(path.join(root, name), {force: true});
    }
    const opened = ok(await client.call('open_workbench', {path: fixture.repos[initial]}));
    const select = () => call(client, {session: opened.session, route: 'choose', index: 1 - initial});
    const write = () => client.call('write_workbench', {session: opened.session, action: 'stage', params: {paths: ['changes.txt']}});
    const operation = writeFirst ? 'write' : 'repository';
    const heldRoot = fixture.repos[writeFirst ? initial : 1 - initial];
    await writeFile(path.join(heldRoot, 'hold-' + operation), '');
    const pending = (writeFirst ? write : select)();
    pending.catch(() => {});
    const competitor = writeFirst ? select : write;
    let first;
    try {
      // Two writes to stdio do not establish handler order or overlap. This
      // marker proves the first handler owns busy and is suspended in its await.
      await waitFor(path.join(heldRoot, operation + '-waiting'));
      const rejected = await competitor();
      assert.equal(rejected.isError, true, 'A request overlapping the held owner must be rejected');
      assert.match(JSON.stringify(rejected.content), /上一个操作还在执行/);
    } finally {
      await writeFile(path.join(heldRoot, 'release-' + operation), '');
      first = await pending;
    }
    ok(first);
    const project = ok(await call(client, {session: opened.session, route: 'project'}));
    assert.equal(await realpath(project.root), heldRoot);
    // Once the owner finishes, a sequential retry is legitimate and must work.
    ok(await competitor());
    const afterRetry = ok(await call(client, {session: opened.session, route: 'project'}));
    assert.equal(await realpath(afterRetry.root), fixture.repos[1 - initial]);
  }), {...options, numRuns: 12});
});

test('generated absolute path aliases open the same Unicode repository', {timeout: 45000}, async t => {
  const {client, fixture} = await setup(t);
  const aliases = [fixture.repos[0]];
  if (process.platform === 'win32') {
    const result = spawnSync('cmd.exe', ['/d', '/u', '/c', 'for %I in ("' + fixture.repos[0] + '") do @echo %~sI'], {encoding: 'utf16le', windowsHide: true});
    const short = result.stdout?.trim();
    if (result.status === 0 && short && await realpath(short).catch(() => null) === fixture.repos[0]) aliases.push(short);
  }
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('dot', 'parent', 'separator'), {maxLength: 8}), fc.integer({min: 0, max: aliases.length - 1}), async (steps, alias) => {
    let input = aliases[alias];
    for (const step of steps) {
      if (step === 'dot') input += path.sep + '.';
      else if (step === 'parent') input += path.sep + '..' + path.sep + path.basename(path.resolve(input));
      else input += path.sep;
    }
    assert.equal(await realpath(input), fixture.repos[0]);
    const opened = ok(await client.call('open_workbench', {path: input}));
    assert.equal(await realpath(opened.root), fixture.repos[0]);
    assert.equal(opened.head, 'refs/heads/main');
  }), options);
});

test('generated resource read and edit sequences preserve fresh inline assets', {timeout: 45000}, async t => {
  const {client, installed} = await setup(t, {copy: true});
  const resource = () => client.request('resources/read', {uri: 'ui://git-workbench/panel.html'});
  let revision = 0;
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), {minLength: 1, maxLength: 10}), async edits => {
    const markers = [];
    for (const edit of edits) {
      if (edit) {
        const marker = 'property-marker-' + revision++;
        markers.push(marker);
        await appendFile(path.join(installed, 'ui', 'style.css'), '\n/* ' + marker + ' */\n');
      }
      const responses = await Promise.all([resource(), resource()]);
      assert.equal(responses[0].contents[0].text, responses[1].contents[0].text);
      for (const marker of markers) assert.ok(responses[0].contents[0].text.includes(marker));
      assert.ok(responses[0].contents[0].text.includes('window.gitWorkbenchApi'));
      assert.doesNotMatch(responses[0].contents[0].text, /src="view\.js"|href="style\.css"/);
    }
  }), {...options, numRuns: 12});
});

test('generated small Git patches retain bytes when the first next is delayed', {timeout: 60000}, async t => {
  const {client, fixture} = await setup(t, {lines: 1});
  const session = ok(await client.call('open_workbench', {path: fixture.repos[0]})).session;
  const lines = fc.array(fc.array(fc.constantFrom('a', '汉字', '🙂', 'é', '\t'), {minLength: 1, maxLength: 12})
    .map(parts => parts.join('')), {minLength: 1, maxLength: 6});
  await fc.assert(fc.asyncProperty(lines, fc.constantFrom(50, 100, 200), async (added, delay) => {
    await writeFile(path.join(fixture.repos[0], 'changes.txt'), 'before\n' + added.join('\n') + '\n');
    ok(await call(client, {session, route: 'refresh'}));
    const expected = Buffer.from(fixture.git(fixture.repos[0], '--no-pager', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'changes.txt'));
    assert.ok(expected.length > 0 && expected.length < 4096, 'Exercise a real Git child with a small pipe payload');
    const target = {kind: 'worktree', stage: 'unstaged', path: 'changes.txt'};
    const stream = ok(await call(client, {session, route: 'patch', target, file: 0})).stream;
    // The real child can exit before the consumer starts reading. Node flushes
    // unused child pipes on exit, so registering a dormant iterator loses data.
    await new Promise(resolve => setTimeout(resolve, delay));
    const chunks = [];
    for (;;) {
      const page = ok(await call(client, {session, route: 'next', stream}));
      if (page.done) break;
      chunks.push(Buffer.from(page.bytes, 'base64'));
    }
    assert.deepEqual(Buffer.concat(chunks), expected, 'Delayed first next must return the complete native Git patch');
    assert.equal((await call(client, {session, route: 'next', stream})).isError, true);

    // Cancel an unread prefetch too. A rejection must not escape into the
    // process; the next real tool request proves the server remains usable.
    const cancelled = ok(await call(client, {session, route: 'patch', target, file: 0})).stream;
    ok(await call(client, {session, route: 'cancel', stream: cancelled}));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await call(client, {session, route: 'next', stream: cancelled})).isError, true);
    ok(await call(client, {session, route: 'project'}));
  }), {...options, numRuns: 12});
});

test('generated multibyte Git diffs survive every actual stdio chunk boundary', {timeout: 60000}, async t => {
  const {client, fixture} = await setup(t, {lines: 1});
  const session = ok(await client.call('open_workbench', {path: fixture.repos[0]})).session;
  const tokens = fc.array(fc.constantFrom('汉字', '🙂', 'é', '𝄞', 'e\u0301', '👩‍💻', '\t', '</script>'), {minLength: 4, maxLength: 12});
  await fc.assert(fc.asyncProperty(tokens, async parts => {
    const content = (parts.join('') + '\n').repeat(6000);
    await writeFile(path.join(fixture.repos[0], 'unicode.txt'), content);
    ok(await call(client, {session, route: 'refresh'}));
    const expected = Buffer.from(fixture.git(fixture.repos[0], '--no-pager', '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'unicode.txt'));
    const target = {kind: 'worktree', stage: 'unstaged', path: 'unicode.txt'};
    const stream = ok(await call(client, {session, route: 'patch', target, file: 0})).stream;
    const chunks = [];
    for (;;) {
      const page = ok(await call(client, {session, route: 'next', stream}));
      if (page.done) break;
      chunks.push(Buffer.from(page.bytes, 'base64'));
    }
    assert.deepEqual(Buffer.concat(chunks), expected);
    assert.equal(Buffer.concat(chunks).toString('utf8').includes('\uFFFD'), false, 'No replacement characters may be introduced');
  }), {...options, numRuns: 10});
});

// Controlled repository double delays the real service's await boundaries.
// Other properties and mcp.test use real Git repositories; this double makes
// otherwise timing-dependent owner, pipe-buffer and refs races reproducible on CI.
const delayedRepository = String.raw`
import {access,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import {EventEmitter} from 'node:events';
const exists=async file=>access(file).then(()=>true,()=>false);
const wait=async file=>{while(!await exists(file)) await new Promise(resolve=>setTimeout(resolve,5));};
export async function repository(root){
  const marker=name=>path.join(root,name);
  const hold=async operation=>{
    if(await exists(marker('hold-'+operation))){await writeFile(marker(operation+'-waiting'),'');await wait(marker('release-'+operation));}
  };
  await hold('repository');
  const identity=root.includes('工作')?'a':'b';
  const refs=async()=>{
    if(await exists(marker('hold-refs'))){await writeFile(marker('refs-waiting'),'');await wait(marker('release-refs'));}
    return {head:'refs/heads/'+identity,sha:identity.repeat(40),detached:false,refs:[]};
  };
  return {
    root,refs,refresh:refs,
    async patch(){
      const child=new EventEmitter();
      let reading=false;
      child.stdout=new Readable({read(){
        if(reading)return;reading=true;
        writeFile(marker('stream-waiting'),'').then(()=>wait(marker('release-stream'))).then(()=>{
          this.push(Buffer.from('迟到的缓冲区🙂\n'));this.push(null);
        }).catch(error=>this.destroy(error));
      }});
      child.stderr=Readable.from([]);
      child.kill=()=>{writeFile(marker('stream-killed'),'').catch(()=>{});};
      child.stdout.on('end',()=>child.emit('close',0));
      return child;
    },
    async write(){await hold('write');return {code:0,stdout:'',stderr:''};}
  };
}
`;

async function waitFor(file) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await access(file).then(() => true, () => false)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for controlled service boundary: ' + path.basename(file));
}

test('generated invalidations reject bytes already waiting in an old stream', {timeout: 45000}, async t => {
  const {client, fixture} = await setup(t, {copy: true, fakeGit: delayedRepository});
  const root = fixture.repos[0];
  await fc.assert(fc.asyncProperty(fc.constantFrom('choose', 'write', 'cancel'), async invalidation => {
    for (const name of ['stream-waiting', 'release-stream', 'stream-killed']) await rm(path.join(root, name), {force: true});
    const session = ok(await client.call('open_workbench', {path: root})).session;
    const stream = ok(await call(client, {session, route: 'patch', target: {kind: 'worktree', stage: 'unstaged'}, file: 0})).stream;
    const pending = call(client, {session, route: 'next', stream});
    await waitFor(path.join(root, 'stream-waiting'));
    try {
      if (invalidation === 'choose') ok(await call(client, {session, route: 'choose', index: 1}));
      else if (invalidation === 'write') ok(await client.call('write_workbench', {session, action: 'stage', params: {paths: ['changes.txt']}}));
      else ok(await call(client, {session, route: 'cancel', stream}));
    } finally { await writeFile(path.join(root, 'release-stream'), ''); }
    assert.equal((await pending).isError, true, 'An invalidated pending next must not return old bytes');
  }), {...options, numRuns: 12});
});

test('generated interleavings keep project path and refs from one repository snapshot', {timeout: 45000}, async t => {
  const {client, fixture} = await setup(t, {copy: true, fakeGit: delayedRepository});
  await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 1}), async initial => {
    const root = fixture.repos[initial];
    const other = fixture.repos[1 - initial];
    for (const dir of fixture.repos) for (const name of ['hold-refs', 'refs-waiting', 'release-refs']) await rm(path.join(dir, name), {force: true});
    const session = ok(await client.call('open_workbench', {path: root})).session;
    await writeFile(path.join(root, 'hold-refs'), '');
    const pending = call(client, {session, route: 'project'});
    await waitFor(path.join(root, 'refs-waiting'));
    let selected;
    try { selected = ok(await call(client, {session, route: 'choose', index: 1 - initial})); }
    finally { await writeFile(path.join(root, 'release-refs'), ''); }
    const captured = ok(await pending);
    assert.equal(await realpath(captured.root), root);
    assert.equal(captured.sha, (initial === 0 ? 'a' : 'b').repeat(40));
    assert.equal(await realpath(selected.root), other);
    assert.equal(selected.sha, (initial === 0 ? 'b' : 'a').repeat(40));
  }), {...options, numRuns: 8});
});

test('generated protocol numeric inputs retain finite safe integer validation', {timeout: 45000}, async t => {
  const {client, fixture} = await setup(t, {lines: 1});
  const session = ok(await client.call('open_workbench', {path: fixture.repos[0]})).session;
  const numbers = fc.oneof(
    fc.integer({min: -2, max: 5}),
    fc.double({min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true}),
    fc.constantFrom(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, null, false, '1', [])
  );
  await fc.assert(fc.asyncProperty(fc.constantFrom('skip', 'parent', 'file', 'index', 'start', 'count'), numbers, async (field, value) => {
    const result = await call(client, {session, route: 'project', [field]: value});
    const valid = Number.isSafeInteger(value) && (field === 'start' || field === 'count' ? value > 0 : value >= 0);
    assert.equal(result.isError === true, !valid);
  }), options);
});

test('standalone browser bridge preserves generated Unicode chunks, calls and cancellation', {timeout: 45000}, async t => {
  const dom = new JSDOM('<!doctype html><body></body>', {runScripts: 'outside-only', url: 'https://fixture.invalid', virtualConsole: new VirtualConsole()});
  t.after(() => dom.window.close());
  const window = dom.window;
  Object.assign(window, {Response, ReadableStream, TextEncoder, TextDecoder});
  let payload = Buffer.alloc(0), sizes = [1], offset = 0, page = 0, heldRequest;
  const cancelled = [];
  const send = data => window.setTimeout(() => window.dispatchEvent(new window.MessageEvent('message', {data, source: host})), 0);
  const host = {postMessage(message) {
    if (message.method === 'ui/initialize') {
      send({jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: message.params.protocolVersion,
        hostInfo: {name: 'FixtureHost', version: '1.0.0'},
        hostCapabilities: {serverTools: {}}, hostContext: {theme: 'dark'}
      }});
      window.setTimeout(() => send({jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {content: [], _meta: {history: {session: 'fixture-session'}}}}), 5);
    } else if (message.method === 'notifications/cancelled') {
      cancelled.push(message.params.requestId);
    } else if (message.method === 'tools/call') {
      const args = message.params.arguments;
      assert.equal(args.session, 'fixture-session');
      if (args.action === 'hold') { heldRequest = message.id; return; }
      let history;
      if (args.route === 'patch') { offset = 0; page = 0; history = {stream: 'fixture-stream'}; }
      else if (args.route === 'next') {
        assert.equal(args.stream, 'fixture-stream');
        if (offset >= payload.length) history = {done: true};
        else {
          const end = Math.min(payload.length, offset + sizes[page++ % sizes.length]);
          history = {done: false, bytes: payload.subarray(offset, end).toString('base64')};
          offset = end;
        }
      } else history = {echo: args, code: 0};
      send({jsonrpc: '2.0', id: message.id, result: {content: [], _meta: {history}}});
    }
  }};
  Object.defineProperty(window, 'parent', {configurable: true, value: host});
  window.eval(await readFile(path.join(plugin, 'panel', 'widget.js'), 'utf8'));
  const chunks = fc.array(fc.integer({min: 1, max: 9}), {minLength: 1, maxLength: 12});
  const text = fc.array(fc.constantFrom('汉', '🙂', 'é', '𝄞', 'e\u0301', '👩‍💻', '\n'), {minLength: 1, maxLength: 30}).map(parts => parts.join(''));
  await fc.assert(fc.asyncProperty(text, chunks, async (value, boundaries) => {
    payload = Buffer.from(value);
    sizes = boundaries;
    const response = await window.gitWorkbenchApi('patch', {target: {kind: 'worktree', stage: 'unstaged'}});
    assert.equal(await response.text(), value);
    const write = await window.gitWorkbenchWrite('stage', {paths: ['Unicode 中文.txt']});
    assert.equal(write.echo.action, 'stage');
    assert.deepEqual(Array.from(write.echo.params.paths), ['Unicode 中文.txt']);
  }), {...options, numRuns: 16});
  const controller = new window.AbortController();
  const result = window.gitWorkbenchWrite('hold', {}, {signal: controller.signal}).then(() => ({resolved: true}), error => ({resolved: false, name: error.name}));
  const deadline = Date.now() + 5000;
  while (heldRequest === undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.notEqual(heldRequest, undefined);
  controller.abort();
  assert.equal((await result).resolved, false);
  assert.ok(cancelled.includes(heldRequest), 'Abort must notify the host about the original request');
});
