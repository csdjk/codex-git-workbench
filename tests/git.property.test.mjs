import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {writeFile, readFile, mkdir, rm, symlink, chmod} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import fc from 'fast-check';
import {fixture, patchText, waitForFile, exec} from './helpers.mjs';

const {repository} = await import(process.env.GIT_WORKBENCH_PROPERTY_MODULE
  ? pathToFileURL(process.env.GIT_WORKBENCH_PROPERTY_MODULE).href
  : new URL('../plugins/git-workbench/git.mjs', import.meta.url).href);
const seed = Number(process.env.FC_SEED || 20261209);
const settings = (offset, count = 20) => ({
  seed: process.env.FC_SEED ? seed : seed + offset,
  numRuns: Number(process.env.FC_RUNS || count),
  ...(process.env.FC_PATH ? {path: process.env.FC_PATH} : {})
});
const changes = fc.array(fc.boolean(), {minLength: 2, maxLength: 5});
const text = fc.array(fc.constantFrom('a', 'b', '0', ' ', '中', 'é'), {minLength: 1, maxLength: 16}).map(value => value.join(''));
const filename = fc.array(fc.constantFrom('a', 'b', '0', ' ', '[', ']', '-', '_', '中', 'é'), {maxLength: 8}).map(value => 'file-' + value.join('') + '.txt');

function gitInput(root, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', root, ...args], {
      windowsHide: true, stdio: [input.length ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    let output = '', error = '', inputError;
    child.stdout.on('data', part => { output += part; });
    child.stderr.on('data', part => { error += part; });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve(output.trimEnd())
      : reject(Error(error.trim() || inputError?.message || 'Git exited with ' + (signal || code))));
    if (child.stdin) {
      // Git may close stdin before a pending write completes. Its exit status
      // and stderr still decide success; an EPIPE must not escape unhandled.
      child.stdin.on('error', issue => { inputError = issue; });
      child.stdin.end(input);
    }
  });
}

test('property: live working-tree file lists follow every external edit', async t => {
  const {root, put, commit} = await fixture(t);
  await put('tracked.txt', 'base\n');
  await commit();
  await fc.assert(fc.asyncProperty(changes, async sequence => {
    const repo = await repository(root);
    for (const changed of sequence) {
      await put('tracked.txt', changed ? 'changed\n' : 'base\n');
      const files = await repo.files({kind: 'worktree', stage: 'unstaged'});
      assert.equal(files.length, changed ? 1 : 0);
    }
  }), settings(1));
});

test('property: mutable references and history follow external branch movement', async t => {
  const {root, put, commit, git} = await fixture(t);
  await put('tracked.txt', 'base\n');
  const first = await commit();
  await put('tracked.txt', 'next\n');
  const second = await commit('Second');
  await fc.assert(fc.asyncProperty(changes, async sequence => {
    const repo = await repository(root);
    for (const tip of sequence) {
      const expected = tip ? second : first;
      await git('update-ref', 'refs/heads/main', expected);
      assert.equal((await repo.refs()).sha, expected);
      for (let repeat = 0; repeat < 2; repeat++) {
        const page = await repo.commits();
        assert.equal(page.items[0].id, expected);
        assert.ok(page.items[0].refs.some(ref => ref.current && ref.name === 'main'));
      }
    }
  }), settings(2));
});

test('property: parents of a mutable name agree with Git after refresh', async t => {
  const {root, put, commit, git} = await fixture(t);
  await put('tracked.txt', 'base\n');
  const first = await commit();
  await put('tracked.txt', 'next\n');
  const second = await commit('Second');
  await fc.assert(fc.asyncProperty(changes, async sequence => {
    const repo = await repository(root);
    for (const tip of sequence) {
      await git('update-ref', 'refs/heads/probe', tip ? second : first);
      await repo.refresh();
      assert.deepEqual(await repo.parents('refs/heads/probe'), tip ? [first] : []);
    }
  }), settings(3));
});

test('property: Git tree filenames preserve tabs, newlines and line counts', async t => {
  const {root} = await fixture(t);
  const names = fc.tuple(fc.constantFrom('\t', '\n', ' ', '[', '中', '\\'), fc.stringMatching(/^[abc]{0,4}$/))
    .map(([special, suffix]) => 'a' + special + suffix + '.txt');
  const blob = await gitInput(root, ['hash-object', '-w', '--stdin'], 'first\nsecond\n');
  await fc.assert(fc.asyncProperty(names, async name => {
    const tree = await gitInput(root, ['mktree', '-z'], '100644 blob ' + blob + '\t' + name + '\0');
    const commit = await gitInput(root, ['commit-tree', tree], 'Virtual filename test\n');
    const repo = await repository(root);
    const files = await repo.files({kind: 'commit', id: commit});
    assert.deepEqual(files.map(({path, added, deleted}) => ({path, added, deleted})),
      [{path: name, added: 2, deleted: 0}]);
  }), settings(4));
});

test('property: blame preserves every line for SHA-1 and SHA-256 objects', async t => {
  const {base, hooks} = await fixture(t);
  let index = 0;
  await fc.assert(fc.asyncProperty(fc.constantFrom('sha256', 'sha1'), fc.array(text, {minLength: 2, maxLength: 5}),
    async (format, lines) => {
      const root = path.join(base, 'hash-' + index++);
      await exec('git', ['init', '-q', '--initial-branch=main', '--object-format=' + format, root], {windowsHide: true});
      const git = (...args) => gitInput(root, args, '');
      await git('config', 'user.name', 'Property Test');
      await git('config', 'user.email', 'property@example.invalid');
      await git('config', 'commit.gpgSign', 'false');
      await git('config', 'core.autocrlf', 'false');
      await git('config', 'core.hooksPath', hooks);
      await writeFile(path.join(root, 'lines.txt'), lines.join('\n') + '\n');
      await git('add', 'lines.txt');
      await git('commit', '-qm', 'Initial');
      const repo = await repository(root);
      const result = await repo.blame('lines.txt');
      assert.deepEqual(result.lines.map(line => line.text), lines);
      assert.ok(result.lines.every(line => line.sha.length === (format === 'sha1' ? 40 : 64)));
      await rm(root, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    }), settings(5, 6));
});

test('property: staging then unstaging an unborn file preserves its latest bytes', async t => {
  const {root, put, git} = await fixture(t);
  const repo = await repository(root);
  await fc.assert(fc.asyncProperty(filename, text, text, async (name, staged, latest) => {
    await put(name, staged);
    assert.equal((await repo.write('stage', {paths: [name]})).ok, true);
    await put(name, latest);
    assert.equal((await repo.write('unstage', {paths: [name]})).ok, true);
    assert.equal(await readFile(path.join(root, name), 'utf8'), latest);
    assert.equal(await git('ls-files', '--', name), '');
    await rm(path.join(root, name));
  }), settings(6));
});

test('property: pre-cancelled mutations leave the index and files unchanged', async t => {
  const {root, put, git} = await fixture(t);
  const repo = await repository(root);
  await put('pending.txt', 'pending\n');
  await fc.assert(fc.asyncProperty(fc.constantFrom('stage', 'stage-all', 'commit'), text, async (action, message) => {
    const before = await git('status', '--porcelain=v2', '-z');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(repo.write(action, {paths: ['pending.txt'], message: 'Property ' + message}, {signal: controller.signal}), {name: 'AbortError'});
    assert.equal(await git('status', '--porcelain=v2', '-z'), before);
    assert.equal(await readFile(path.join(root, 'pending.txt'), 'utf8'), 'pending\n');
  }), settings(7));
});

test('property: untracked previews respect exclusions and symbolic-link boundaries', async t => {
  const {base, root, put} = await fixture(t);
  const repo = await repository(root), link = path.join(root, 'link.txt'), outside = path.join(base, 'outside.txt');
  await put('.gitignore', 'ignored.txt\n');
  await writeFile(outside, 'sentinel');
  try { await symlink(outside, link, 'file'); }
  catch (error) {
    if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) return t.skip('Symbolic links require permission on this host');
    throw error;
  }
  await fc.assert(fc.asyncProperty(text, fc.constantFrom('.git/config', 'ignored.txt', '../outside.txt'), async (content, excluded) => {
    const sentinel = 'EXTERNAL_CONTENT_' + content;
    await writeFile(outside, sentinel);
    await put('ignored.txt', content);
    const patch = await patchText(repo, {kind: 'worktree', stage: 'untracked', path: 'link.txt'});
    assert.ok(patch.includes(outside));
    assert.ok(!patch.includes(sentinel));
    await assert.rejects(repo.patch({kind: 'worktree', stage: 'untracked', path: excluded}, 0));
  }), settings(8));
});

test('property: trusted-repository read sequences preserve refs, index and working bytes', async t => {
  const {root, put, commit, git} = await fixture(t);
  await put('tracked.txt', 'base\n');
  const id = await commit();
  await put('tracked.txt', 'staged\n');
  await git('add', 'tracked.txt');
  await put('tracked.txt', 'unstaged\n');
  const repo = await repository(root);
  const actions = {
    refs: () => repo.refs(), status: () => repo.status(), commits: () => repo.commits(),
    files: () => repo.files({kind: 'commit', id}), blame: () => repo.blame('tracked.txt', id),
    stats: () => repo.stats(), stashes: () => repo.stashes()
  };
  const snapshot = async () => ({
    refs: await git('for-each-ref', '--format=%(refname) %(objectname)'),
    index: (await readFile(path.join(root, '.git', 'index'))).toString('base64'),
    content: await readFile(path.join(root, 'tracked.txt'), 'utf8')
  });
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...Object.keys(actions)), {minLength: 1, maxLength: 6}), async sequence => {
    const before = await snapshot();
    for (const name of sequence) await actions[name]();
    assert.deepEqual(await snapshot(), before);
  }), settings(9, 12));
});

test('property: callers cannot corrupt immutable cached lists or parent arrays', async t => {
  const {root, put, commit} = await fixture(t);
  await put('tracked.txt', 'base\n');
  const first = await commit();
  await put('tracked.txt', 'changed\n');
  const id = await commit('Second');
  const target = {kind: 'commit', id};
  await fc.assert(fc.asyncProperty(text, async injected => {
    const repo = await repository(root);
    const list = await repo.files(target);
    list[0].path = injected;
    list.push({path: injected});
    const parents = await repo.parents(id);
    parents[0] = injected;
    assert.equal((await repo.files(target))[0].path, 'tracked.txt');
    assert.equal((await repo.files(target)).length, 1);
    assert.deepEqual(await repo.parents(id), [first]);
    const detail = await repo.commit(id);
    detail.parents.splice(0, detail.parents.length, injected);
    assert.deepEqual(await repo.parents(id), [first], 'commit() exposed a cached parent array');
    const history = await repo.fileHistory('tracked.txt');
    assert.deepEqual(history.items.map(item => item.id), [id, first]);
    for (const item of history.items) item.parents.splice(0, item.parents.length, injected);
    assert.deepEqual(await repo.parents(id), [first], 'fileHistory() exposed a cached parent array');
    assert.deepEqual(await repo.parents(first), [], 'fileHistory() exposed the root parent array');
  }), settings(10, 40));
});

test('property: a file index keeps selecting the displayed range after a ref moves', async t => {
  const {root, put, commit, git} = await fixture(t);
  await put('a.txt', 'base\n');
  const first = await commit();
  await fc.assert(fc.asyncProperty(text, async content => {
    await git('reset', '--hard', first);
    await put('b.txt', content + '\n');
    const last = await commit('Add or change b');
    await git('update-ref', 'refs/heads/probe', last);
    const repo = await repository(root);
    const target = {kind: 'range', a: first, b: 'refs/heads/probe'};
    const files = await repo.files(target), index = files.findIndex(file => file.path === 'b.txt');
    assert.ok(index >= 0);
    await git('update-ref', 'refs/heads/probe', first);
    const patch = await patchText(repo, target, index);
    assert.ok(patch.includes('+' + content));
    assert.ok(patch.includes('b/b.txt'));
  }), settings(11, 12));
});

test('property: filtered history retains whole-commit line counts', async t => {
  const {root, put, commit, git} = await fixture(t);
  let index = 0;
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 5}), fc.integer({min: 1, max: 5}), async (a, b) => {
    const firstFile = 'a-' + index + '.txt', secondFile = 'b-' + index++ + '.txt';
    await put(firstFile, 'a\n'.repeat(a));
    await put(secondFile, 'b\n'.repeat(b));
    const id = await commit('Two files');
    const repo = await repository(root);
    const page = await repo.commits({filter: {path: firstFile}});
    assert.equal(page.items[0].id, id);
    assert.deepEqual(page.items[0].stat, {added: a + b, deleted: 0});
  }), settings(12, 12));
});

test('property: missing Git reports an error without leaving a live timeout', async t => {
  const {base} = await fixture(t);
  const moduleUrl = new URL('../plugins/git-workbench/git.mjs', import.meta.url).href;
  await fc.assert(fc.asyncProperty(fc.integer({min: 0, max: 100000}), async suffix => {
    const absent = path.join(base, 'empty-path-' + suffix);
    await mkdir(absent, {recursive: true});
    const script = 'const {repository} = await import(' + JSON.stringify(moduleUrl) + ');' +
      'try { await repository(process.cwd()); process.exitCode=2; }' +
      'catch (error) { if (!/ENOENT/.test(error.message)) process.exitCode=3; }';
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = absent;
    await exec(process.execPath, ['--input-type=module', '-e', script], {cwd: base, env, timeout: 5000, windowsHide: true});
  }), settings(13, 6));
});

test('property: cancellation deadlines stop Git and hooks without committing', {timeout: 45000}, async t => {
  const {base, root, hooks, put, commit, git} = await fixture(t);
  await put('tracked.txt', 'base\n');
  const initial = await commit();
  await put('tracked.txt', 'pending\n');
  await git('add', 'tracked.txt');
  const marker = path.join(base, 'started'), slow = path.join(base, 'slow-hook.mjs');
  await writeFile(slow, 'import {writeFileSync} from "node:fs";\nwriteFileSync(' + JSON.stringify(marker) +
    ', String(process.pid));\nsetTimeout(() => process.exit(1), 10000);\n');
  const quote = value => "'" + value.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'";
  const hook = path.join(hooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(slow) + '\n');
  await chmod(hook, 0o755);
  const repo = await repository(root);
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 80}), async delay => {
    await rm(marker, {force: true});
    // A killed git commit can leave its own temporary lock in this disposable
    // fixture. Only remove the known test lock after the previous child exited.
    await rm(path.join(root, '.git', 'index.lock'), {force: true});
    const controller = new AbortController();
    const pending = repo.write('commit', {message: 'Cancelled test'}, {signal: controller.signal});
    try {
      await waitForFile(marker);
      const started = Date.now();
      const deadline = AbortSignal.timeout(delay);
      deadline.addEventListener('abort', () => controller.abort(), {once: true});
      const result = await pending;
      assert.equal(result.ok, false);
      assert.ok(Date.now() - started < 4000, 'Git or its hook survived cancellation');
      assert.equal(await git('rev-parse', 'HEAD'), initial);
      assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'pending\n');
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
  }), settings(14, 4));
});

test('property: POSIX backslashes remain literal filename characters in patches', {skip: process.platform === 'win32'}, async t => {
  const {root, put, commit} = await fixture(t);
  const repo = await repository(root);
  await fc.assert(fc.asyncProperty(text, async content => {
    const name = 'literal\\..\\name.txt';
    await put(name, content + '\n');
    const untracked = await patchText(repo, {kind: 'worktree', stage: 'untracked', path: name});
    assert.ok(untracked.includes('+' + content));
    const id = await commit('Backslash filename');
    const files = await repo.files({kind: 'commit', id, path: name});
    assert.equal(files[0].path, name);
    assert.ok((await patchText(repo, {kind: 'commit', id, path: name})).includes('+' + content));
    await rm(path.join(root, name));
    await commit('Remove backslash filename');
    await repo.refresh();
  }), settings(15, 8));
});
