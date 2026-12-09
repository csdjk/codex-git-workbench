import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';

const exec = promisify(execFile);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};
const runs = Number(option('--runs', '5'));
const baselineRef = option('--baseline-ref', 'f6cf856');
if (!Number.isInteger(runs) || runs < 1 || runs > 30) throw Error('--runs must be between 1 and 30');
const base = await mkdtemp(path.join(tmpdir(), 'git-workbench-bench-'));
const directory = path.join(base, 'fixture');
const trace = path.join(base, 'git-trace.jsonl');
const previousTrace = process.env.GIT_TRACE2_EVENT;
const callGit = async (...args) => (await exec('git', ['--no-pager', '-C', directory, ...args],
  {windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024})).stdout.trimEnd();

try {
  await exec('git', ['init', '-q', '--initial-branch=main', directory], {windowsHide: true});
  const hooks = path.join(base, 'hooks');
  await mkdir(hooks);
  await callGit('config', 'core.hooksPath', hooks);
  await callGit('config', 'core.autocrlf', 'false');
  const now = Math.floor(Date.now() / 1000);
  const commits = 160, fileCount = 500, branches = 120;
  let source = '';
  for (let i = 1; i <= commits; i++) {
    const message = 'Benchmark commit ' + i;
    source += 'commit refs/heads/main\nmark :' + i +
      '\nauthor Benchmark <bench@example.invalid> ' + (now - commits + i) + ' +0000' +
      '\ncommitter Benchmark <bench@example.invalid> ' + (now - commits + i) + ' +0000' +
      '\ndata ' + Buffer.byteLength(message) + '\n' + message + '\n' +
      (i > 1 ? 'from :' + (i - 1) + '\n' : '');
    for (let j = 0; j < (i === 1 ? fileCount : 8); j++) {
      const n = i === 1 ? j : (i * 7 + j) % fileCount;
      const data = 'file ' + n + '\nrevision ' + i + '\n' + 'sample line\n'.repeat(12);
      source += 'M 100644 inline file-' + n + '.txt\ndata ' + Buffer.byteLength(data) + '\n' + data + '\n';
    }
    source += '\n';
  }
  for (let i = 0; i < branches; i++) source += 'reset refs/heads/topic-' + i + '\nfrom :' + (1 + i) + '\n\n';
  source += 'done\n';
  await new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', directory, 'fast-import', '--quiet'], {windowsHide: true, stdio: ['pipe', 'ignore', 'pipe']});
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Error(error)));
    child.stdin.end(source);
  });
  await callGit('reset', '--hard', 'main');
  const first = await callGit('rev-list', '--max-parents=0', 'HEAD');
  const last = await callGit('rev-parse', 'HEAD');
  for (let i = 0; i < 30; i++) await writeFile(path.join(directory, 'file-' + i + '.txt'), 'staged change ' + i + '\n');
  await callGit('add', '-A');
  for (let i = 0; i < 5; i++) await writeFile(path.join(directory, 'untracked-' + i + '.txt'), 'untracked\n');
  const baselinePath = path.join(base, 'baseline.mjs');
  const baselineSource = (await exec('git', ['-C', root, 'show', baselineRef + ':plugins/git-workbench/git.mjs'], {maxBuffer: 1024 * 1024})).stdout;
  await writeFile(baselinePath, baselineSource);
  const modules = [
    ['baseline', await import(pathToFileURL(baselinePath).href)],
    ...process.argv.includes('--baseline-only') ? [] : [['candidate', await import(new URL('../plugins/git-workbench/git.mjs', import.meta.url))]]
  ];
  const largeTarget = {kind: 'commit', id: first};
  const smallTarget = {kind: 'commit', id: last};
  const scenarios = [
    {name: 'refs-cold', setup: async repo => {}, run: repo => repo.refs(), scope: 'fresh repository handle, first reference snapshot'},
    {name: 'history-cold', setup: async repo => {}, run: repo => repo.commits(), scope: 'fresh handle, 50 commits plus line counts'},
    {name: 'history-repeat', setup: repo => repo.commits(), run: repo => repo.commits(), scope: 'same handle, same page previously read once'},
    {name: 'files-500-cold', setup: async repo => {}, run: repo => repo.files(largeTarget), scope: 'fresh handle, root commit with 500 files'},
    {name: 'files-alternating-repeat', setup: async repo => { await repo.files(largeTarget); await repo.files(smallTarget); },
      run: async repo => { await repo.files(largeTarget); await repo.files(smallTarget); }, scope: 'two previously read immutable commit file lists, alternating'},
    {name: 'staged-files-cold', setup: async repo => {}, run: repo => repo.files({kind: 'worktree', stage: 'staged'}), scope: 'fresh handle, live index with 30 changed files'},
    {name: 'status', setup: async repo => {}, run: repo => repo.status(), scope: 'live working tree and index'},
    {name: 'statistics', setup: async repo => {}, run: repo => repo.stats(), scope: 'contributors and recent activity'}
  ];
  const results = [];
  for (const scenario of scenarios) {
    const byImplementation = new Map(modules.map(([name]) => [name, []]));
    for (let run = 0; run < runs; run++) {
      // Alternate execution order to reduce systematic warm-up / background-load bias.
      const order = run % 2 ? [...modules].reverse() : modules;
      for (const [implementation, mod] of order) {
        const repo = await mod.repository(directory);
        await scenario.setup(repo);
        await writeFile(trace, '');
        process.env.GIT_TRACE2_EVENT = trace;
        const started = performance.now();
        await scenario.run(repo);
        const ms = performance.now() - started;
        if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = previousTrace;
        const events = (await readFile(trace, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
        byImplementation.get(implementation).push({ms: Number(ms.toFixed(3)),
          gitProcesses: events.filter(item => item.event === 'start').length});
      }
    }
    for (const [implementation, samples] of byImplementation) {
      const sorted = samples.map(sample => sample.ms).sort((a, b) => a - b);
      results.push({implementation, scenario: scenario.name, scope: scenario.scope,
        medianMs: sorted[Math.floor(sorted.length / 2)], minMs: sorted[0], maxMs: sorted.at(-1),
        gitProcesses: samples.map(sample => sample.gitProcesses), samples});
    }
  }
  console.log(JSON.stringify({
    schema: 1, baselineRef, platform: process.platform, node: process.version,
    git: (await exec('git', ['--version'])).stdout.trim(), runs,
    fixture: {commits, files: fileCount, additionalBranches: branches, stagedFiles: 30, untrackedFiles: 5},
    method: 'Identical disposable repository; baseline/candidate order alternates within each scenario; each sample uses a new handle. Setup and repository() are excluded. TRACE2 start events count Git processes. Warm cases explicitly preload the same data. No operating-system cache flushing.',
    results
  }, null, 2));
} finally {
  if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = previousTrace;
  await rm(base, {recursive: true, force: true, maxRetries: 20, retryDelay: 100});
}
