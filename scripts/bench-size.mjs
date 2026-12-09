import {execFileSync} from 'node:child_process';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const prefix = 'plugins/git-workbench/';
const bundled = new Set([prefix + 'panel/server.cjs', prefix + 'panel/widget.js']);
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return fallback;
  if (!process.argv[at + 1]) throw Error(name + ' requires a value');
  return process.argv[at + 1];
};
const git = args => execFileSync('git', args, {cwd: root, windowsHide: true});
const revision = git(['rev-parse', '--verify', option('--baseline', 'f6cf856') + '^{commit}']).toString().trim();
const baselinePaths = git(['ls-tree', '-r', '--name-only', '-z', revision, '--', prefix])
  .toString().split('\0').filter(Boolean);

async function filesBelow(relative) {
  const entries = await readdir(path.join(root, relative), {withFileTypes: true});
  const result = [];
  for (const entry of entries) {
    const file = relative + entry.name;
    if (entry.isDirectory()) result.push(...await filesBelow(file + '/'));
    else if (entry.isFile()) result.push(file);
    else throw Error('Unexpected non-file in runtime tree: ' + file);
  }
  return result.sort();
}

async function measure(files, read) {
  const records = [];
  for (const file of files) {
    const bytes = await read(file);
    records.push({path: file, bytes: bytes.length,
      lines: bytes.toString('utf8').split('\n').length - (bytes.at(-1) === 10 ? 1 : 0)});
  }
  const bundles = records.filter(file => bundled.has(file.path)).map(({path, bytes}) => ({path, bytes}));
  const source = records.filter(file => !bundled.has(file.path) && /\.(mjs|js|html|css)$/.test(file.path));
  const sum = (rows, key) => rows.reduce((total, file) => total + file[key], 0);
  return {runtimeFileCount: records.length, runtimeBytes: sum(records, 'bytes'),
    bundleBytes: sum(bundles, 'bytes'), firstPartySourceBytes: sum(source, 'bytes'),
    firstPartySourceLines: sum(source, 'lines'), bundles, source};
}

const baseline = await measure(baselinePaths, file => git(['show', revision + ':' + file]));
const candidate = await measure(await filesBelow(prefix), file => readFile(path.join(root, file)));
const changes = {};
for (const key of ['runtimeBytes', 'bundleBytes', 'firstPartySourceBytes', 'firstPartySourceLines']) {
  changes[key] = {before: baseline[key], after: candidate[key],
    reductionPercent: Number(((1 - candidate[key] / baseline[key]) * 100).toFixed(2))};
}
const report = {baselineCommit: revision, candidate: 'working-tree',
  method: 'Raw installed plugin file bytes; readable first-party runtime source is counted separately from generated dependency bundles. Tests, docs and development dependencies are excluded from runtime metrics. No compression or line-formatting tricks.',
  baseline, candidateMetrics: candidate, changes};
const output = JSON.stringify(report, null, 2) + '\n';
const destination = option('--output', '');
if (destination) await writeFile(destination, output);
console.log(output);
