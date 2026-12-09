import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, mkdir, rm, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {repository} from '../plugins/git-workbench/git.mjs';

export const exec = promisify(execFile);

export async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'git-workbench-test-'));
  const root = path.join(base, 'repo');
  const hooks = path.join(base, 'hooks');
  await mkdir(hooks);
  t.after(() => rm(base, {recursive: true, force: true, maxRetries: 20, retryDelay: 100}));
  const git = async (...args) => (await exec('git', ['--no-pager', '-C', root, ...args], {
    windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024
  })).stdout.trimEnd();
  await exec('git', ['init', '-q', '--initial-branch=main', root], {windowsHide: true});
  for (const [key, value] of [
    ['user.name', 'Workbench Test'], ['user.email', 'test@example.invalid'],
    ['commit.gpgSign', 'false'], ['core.autocrlf', 'false'], ['core.hooksPath', hooks]
  ]) await git('config', '--local', key, value);
  const put = async (name, contents) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), {recursive: true});
    await writeFile(file, contents);
  };
  const commit = async (message = 'Initial commit') => {
    await git('add', '-A');
    await git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  return {base, root, hooks, git, put, commit, repo: await repository(root)};
}

export async function patchText(repo, target, file = 0) {
  const child = await repo.patch(target, file);
  child.stderr.resume();
  const chunks = [];
  for await (const chunk of child.stdout) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function waitForFile(file, timeout = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try { return await readFile(file, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(25);
  }
  throw new Error('Test hook did not start in time');
}
