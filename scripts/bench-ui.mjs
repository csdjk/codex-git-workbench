import {performance} from 'node:perf_hooks';
import {createUiHarness, UiTransport, commitsFixture, statusFixture, uiSource, flush} from '../tests/ui-harness.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const baseline = option('--baseline', 'f6cf856');
const commitCount = Number(option('--commits', '400'));
const fileCount = Number(option('--files', '600'));
const trials = Number(option('--trials', '5'));
const cases = args.includes('--baseline-only') ? [['baseline', await uiSource(baseline)]] :
  [['baseline', await uiSource(baseline)], ['current', await uiSource()]];

async function measure(operation, count = trials) {
  await operation();
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await operation();
    samples.push(performance.now() - start);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {medianMs: sorted[Math.floor(sorted.length / 2)], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1], samplesMs: samples};
}

const report = {baseline, runtime: process.version, commitCount, fileCount, trials,
  scope: 'Actual view.js in jsdom: JavaScript, DOM construction and mutations; excludes browser layout/paint and Git/MCP latency.', results: {}};
for (const [label, source] of cases) {
  const transport = new UiTransport({commits: commitsFixture(commitCount), status: statusFixture(0), pageSize: commitCount});
  const harness = await createUiHarness({source, transport});
  const {ui, document, window} = harness;
  const wide = commitsFixture(3000, 1500);
  const linear = commitsFixture(3000);
  const results = {};
  results.linearGraph = await measure(() => ui.layoutGraph(linear));
  results.wideGraph = await measure(() => ui.layoutGraph(wide));
  results.wideGraph.retainedLaneSlots = ui.layoutGraph(wide).reduce((sum, row) => sum + row.inLanes.length + row.outLanes.length, 0);
  results.unchangedHistoryHtml = await measure(() => ui.commitRowsHTML(transport.commits));
  results.historyHtmlBytes = Buffer.byteLength(ui.commitRowsHTML(transport.commits));
  results.historyElements = document.querySelectorAll('#panel-commits *').length;
  let records = [];
  const observer = new window.MutationObserver(mutations => records.push(...mutations));
  observer.observe(document.querySelector('main'), {childList: true, subtree: true});
  let removed = 0, added = 0;
  results.inactiveStatusRefresh = await measure(async () => {
    observer.takeRecords(); records = [];
    await ui.loadStatus();
    records.push(...observer.takeRecords());
    const elements = node => node.nodeType === 1 ? 1 + node.querySelectorAll('*').length : 0;
    removed = records.reduce((n, r) => n + [...r.removedNodes].reduce((sum, node) => sum + elements(node), 0), 0);
    added = records.reduce((n, r) => n + [...r.addedNodes].reduce((sum, node) => sum + elements(node), 0), 0);
  });
  results.inactiveStatusRefresh.lastRemovedElements = removed;
  results.inactiveStatusRefresh.lastAddedElements = added;
  observer.disconnect();
  transport.status = statusFixture(fileCount);
  ui.setTab('workspace');
  await ui.loadStatus();
  await flush();
  results.largeWorkspaceElements = document.querySelectorAll('#panel-workspace *').length;
  results.largeWorkspaceRefresh = await measure(() => ui.loadStatus());
  report.results[label] = results;
  await harness.dispose();
}
if (report.results.current) {
  report.speedups = {};
  for (const key of ['linearGraph', 'wideGraph', 'unchangedHistoryHtml', 'inactiveStatusRefresh', 'largeWorkspaceRefresh']) {
    report.speedups[key] = report.results.baseline[key].medianMs / report.results.current[key].medianMs;
  }
}
console.log(JSON.stringify(report, null, 2));
