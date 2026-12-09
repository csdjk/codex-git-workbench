import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, symlink, chmod} from 'node:fs/promises';
import path from 'node:path';
import {fixture, patchText, waitForFile, exec} from './helpers.mjs';

test('empty repositories can stage and unstage before their first commit', async t => {
  const {repo, root, put} = await fixture(t);
  assert.deepEqual(await repo.commits(), {items: [], more: false});
  await put('new file.txt', 'keep this content\n');
  assert.equal((await repo.write('stage', {paths: ['new file.txt']})).ok, true);
  assert.equal((await repo.status()).staged[0].path, 'new file.txt');
  assert.equal((await repo.write('unstage', {paths: ['new file.txt']})).ok, true);
  const status = await repo.status();
  assert.deepEqual(status.staged, []);
  assert.deepEqual(status.untracked, [{path: 'new file.txt'}]);
  assert.equal(await readFile(path.join(root, 'new file.txt'), 'utf8'), 'keep this content\n');
});

test('history, root diffs, renamed files and blame preserve repository content', async t => {
  const {repo, put, commit, git} = await fixture(t);
  await put('original file.txt', 'one\ntwo\n');
  const initial = await commit();
  await git('mv', 'original file.txt', 'renamed file.txt');
  const renamed = await commit('Rename a file');
  await repo.refresh();
  const history = await repo.commits();
  assert.deepEqual(history.items.map(item => item.subject), ['Rename a file', 'Initial commit']);
  assert.deepEqual((await repo.commits({filter: {q: 'Rename'}})).items.map(item => item.id), [renamed]);
  assert.match(await patchText(repo, {kind: 'commit', id: initial}), /\+one/);
  const files = await repo.files({kind: 'commit', id: renamed});
  assert.deepEqual(files.map(({status, before, path}) => ({status, before, path})),
    [{status: 'R', before: 'original file.txt', path: 'renamed file.txt'}]);
  assert.equal((await repo.fileHistory('renamed file.txt')).items.length, 2);
  assert.deepEqual((await repo.blame('renamed file.txt')).lines.map(line => line.text), ['one', 'two']);
});

test('staging treats glob-like filenames literally and rejects unsafe paths', async t => {
  const {repo, put} = await fixture(t);
  await put('[file].txt', 'literal\n');
  await put('f.txt', 'different file\n');
  assert.equal((await repo.write('stage', {paths: ['[file].txt']})).ok, true);
  const status = await repo.status();
  assert.deepEqual(status.staged.map(item => item.path), ['[file].txt']);
  assert.deepEqual(status.untracked, [{path: 'f.txt'}]);
  for (const file of ['../outside.txt', '/absolute.txt', 'C:/absolute.txt']) {
    await assert.rejects(repo.write('stage', {paths: [file]}), /路径无效/);
  }
  await assert.rejects(repo.write('create-branch', {name: '--danger'}), /名称无效/);
});

test('untracked previews never treat Git metadata or ignored files as additions', async t => {
  const {repo, put} = await fixture(t);
  await put('.gitignore', 'ignored.txt\n');
  await put('ignored.txt', 'not-for-preview\n');
  for (const file of ['.git/config', 'ignored.txt']) {
    await assert.rejects(repo.patch({kind: 'worktree', stage: 'untracked', path: file}, 0),
      /未跟踪列表/);
  }
  await put('allowed.txt', 'visible addition\n');
  assert.match(await patchText(repo, {kind: 'worktree', stage: 'untracked', path: 'allowed.txt'}),
    /\+visible addition/);
});

test('an untracked symbolic link previews its link text, never its external target', async t => {
  const {base, root, repo} = await fixture(t);
  const target = path.join(base, 'external.txt');
  await writeFile(target, 'external-secret-sentinel\n');
  try { await symlink(target, path.join(root, 'link.txt'), 'file'); }
  catch (error) {
    if (['EPERM', 'ENOTSUP', 'EACCES'].includes(error.code)) {
      t.skip('Creating symbolic links is not permitted on this host');
      return;
    }
    throw error;
  }
  const patch = await patchText(repo, {kind: 'worktree', stage: 'untracked', path: 'link.txt'});
  assert.ok(patch.includes(target));
  assert.ok(!patch.includes('external-secret-sentinel'));
});

test('large and binary untracked files stay bounded', async t => {
  const {repo, put} = await fixture(t);
  await put('large.txt', 'x'.repeat(256 * 1024 + 1));
  const large = await patchText(repo, {kind: 'worktree', stage: 'untracked', path: 'large.txt'});
  assert.ok(large.length < 1000);
  assert.match(large, /256 KB/);
  await put('binary.bin', Buffer.from([1, 0, 2]));
  assert.match(await patchText(repo, {kind: 'worktree', stage: 'untracked', path: 'binary.bin'}),
    /^Binary files/);
});

test('stash apply preserves its record and staged commits preserve working files', async t => {
  const {repo, put, commit, root} = await fixture(t);
  await put('tracked.txt', 'original\n');
  await commit();
  await put('tracked.txt', 'changed\n');
  assert.equal((await repo.write('stash-push', {message: 'Save changes'})).ok, true);
  assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'original\n');
  const stash = (await repo.stashes())[0];
  assert.equal((await repo.write('stash-apply', {ref: stash.ref})).ok, true);
  assert.equal((await repo.stashes()).length, 1);
  assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'changed\n');
  assert.equal((await repo.write('stage', {paths: ['tracked.txt']})).ok, true);
  assert.equal((await repo.write('commit', {message: 'Save edited content'})).ok, true);
  assert.deepEqual((await repo.status()).unstaged, []);
});

test('an already cancelled write never starts a Git mutation', async t => {
  const {repo, put} = await fixture(t);
  await put('pending.txt', 'pending\n');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(repo.write('stage-all', {}, {signal: controller.signal}), {name: 'AbortError'});
  assert.deepEqual((await repo.status()).staged, []);
});

test('missing Git returns promptly instead of leaking a read timeout', async t => {
  const {base} = await fixture(t);
  const moduleUrl = new URL('../plugins/git-workbench/git.mjs', import.meta.url).href;
  const script = 'const {repository} = await import(' + JSON.stringify(moduleUrl) + ');' +
    'try { await repository(process.cwd()); process.exitCode=2; }' +
    'catch (error) { if (!/ENOENT/.test(error.message)) { console.error(error); process.exitCode=3; } }';
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  env.PATH = base;
  const result = await exec(process.execPath, ['--input-type=module', '-e', script], {
    cwd: base, env, timeout: 5000, windowsHide: true
  });
  assert.equal(result.stderr, '');
});

test('cancelling a running Git command terminates its hook process too', {timeout: 15000}, async t => {
  const {base, root, hooks, repo, put, commit, git} = await fixture(t);
  await put('tracked.txt', 'initial\n');
  const initial = await commit();
  await put('tracked.txt', 'pending\n');
  await git('add', 'tracked.txt');
  const marker = path.join(base, 'hook-started');
  const slow = path.join(base, 'slow-hook.mjs');
  await writeFile(slow, 'import {writeFileSync} from "node:fs";\n' +
    'writeFileSync(' + JSON.stringify(marker) + ', String(process.pid));\n' +
    'setTimeout(() => process.exit(1), 8000);\n');
  const quote = value => "'" + value.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'";
  const hook = path.join(hooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(slow) + '\n');
  await chmod(hook, 0o755);
  const controller = new AbortController();
  const pending = repo.write('commit', {message: 'Must not finish'}, {signal: controller.signal});
  t.after(() => controller.abort());
  await waitForFile(marker);
  const started = Date.now();
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 3000, 'Cancellation must terminate the process tree promptly');
  assert.equal(await git('rev-parse', 'HEAD'), initial);
  assert.equal(await readFile(path.join(root, 'tracked.txt'), 'utf8'), 'pending\n');
});
