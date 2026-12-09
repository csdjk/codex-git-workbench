import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {cp, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {connectMcp, makeFixture, currentPlugin, summarize} from './bench-mcp.mjs';

// A focused ablation: identical current HTML and protocol, changing only
// metadata cache vs full file reads, and temporary vs worktree asset location.
// Instrumentation exists only in disposable copies, never the shipped server.
const args = process.argv.slice(2);
const value = name => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };
const output = value('--output') || 'benchmarks/mcp-resource-review.json';
const fixture = await makeFixture({lines: 1});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const source = await readFile(path.join(currentPlugin, 'panel', 'service.mjs'), 'utf8');
const originalReport = await readFile(new URL('../benchmarks/mcp-first-pass.json', import.meta.url));
const sourceStart = source.indexOf("  const uiFolder=path.join(folder,'..','ui');");
const sourceEnd = source.indexOf("  mcp.registerTool('open_workbench'", sourceStart);
assert(sourceStart >= 0 && sourceEnd > sourceStart);
const cacheStart = source.indexOf('  const assets=[];', sourceStart);
const cachedBlock = source.slice(cacheStart, sourceEnd)
  .replace("async()=>{\n    const current=", "async()=>{\n    const started=performance.now();\n    const current=")
  .replace("    const key=current.map", "    const assetDone=performance.now();\n    const key=current.map")
  .replace('if(panelCache?.key===key) return panelCache.result;',
    'if(panelCache?.key===key) return {...panelCache.result,_meta:{benchmark:{asset_ms:assetDone-started,assembly_ms:0,hit:true}}};')
  .replace('    return result;', '    return {...result,_meta:{benchmark:{asset_ms:assetDone-started,assembly_ms:performance.now()-assetDone,hit:false}}};');
assert.notEqual(cachedBlock, source.slice(cacheStart, sourceEnd));
const uncachedBlock = [
  "  mcp.registerResource('git-workbench',uri,{mimeType:'text/html;profile=mcp-app'},async()=>{",
  "    const started=performance.now();",
  "    const [html,css,js,bridge]=await Promise.all(assetPaths.map(file=>readFile(file,'utf8')));",
  "    const assetDone=performance.now();",
  "    const inline=s=>s.replace(/<\\/script/gi,'<\\\\/script');",
  "    const text=html.replace(/<link rel=\"stylesheet\" href=\"style.css\">/,()=>'<style>'+css+'</style>')",
  "      .replace(/<script type=\"module\" src=\"view.js\"><\\/script>/,()=>'<script type=\"module\">'+inline(bridge)+'\\n'+inline(js)+'</script>');",
  "    return {contents:[{uri,mimeType:'text/html;profile=mcp-app',text}],_meta:{benchmark:{asset_ms:assetDone-started,assembly_ms:performance.now()-assetDone,hit:false}}};",
  "  });",
  ""
].join('\n');
const variants = [];
try {
  for (const location of ['temporary', 'worktree']) for (const cache of [true, false]) {
    const id = location + (cache ? '-cached' : '-uncached');
    const plugin = path.join(fixture.temp, id);
    await cp(currentPlugin, plugin, {recursive: true});
    const assets = location === 'temporary' ? plugin : currentPlugin;
    const assetPaths = ['index.html', 'style.css', 'view.js'].map(name => path.join(assets, 'ui', name))
      .concat(path.join(assets, 'panel', 'widget.js'));
    const contents = source.slice(0, sourceStart) +
      '  const assetPaths=' + JSON.stringify(assetPaths) + ';\n' +
      (cache ? cachedBlock : uncachedBlock) + source.slice(sourceEnd);
    await build({
      stdin: {contents, sourcefile: 'resource-diagnostic.mjs', resolveDir: path.dirname(fileURLToPath(new URL('../plugins/git-workbench/panel/service.mjs', import.meta.url)))},
      outfile: path.join(plugin, 'panel', 'server.cjs'),
      bundle: true, platform: 'node', format: 'cjs', target: 'node22',
      minify: true, charset: 'utf8', logLevel: 'silent'
    });
    variants.push({id, plugin, location, cache});
  }
  const blocks = [], all = new Map(variants.map(variant => [variant.id, []]));
  let htmlHash, htmlBytes;
  for (let round = 0; round < 8; round++) {
    const order = [...variants.slice(round % variants.length), ...variants.slice(0, round % variants.length)];
    if (round >= 4) order.reverse();
    const block = {block: round + 1, order: order.map(variant => variant.id), results: {}};
    for (const variant of order) {
      const client = connectMcp(variant.plugin, fixture.env);
      const samples = [];
      try {
        await client.initialize();
        const first = await client.request('resources/read', {uri: 'ui://git-workbench/panel.html'});
        const bytes = Buffer.from(first.contents[0].text);
        htmlHash ||= sha256(bytes);
        htmlBytes ||= bytes.length;
        assert.equal(sha256(bytes), htmlHash, 'Every ablation must serve identical HTML');
        for (let sample = 0; sample < 25; sample++) {
          const started = performance.now();
          const response = await client.request('resources/read', {uri: 'ui://git-workbench/panel.html'});
          const total = performance.now() - started;
          assert.equal(sha256(Buffer.from(response.contents[0].text)), htmlHash);
          const phase = response._meta.benchmark;
          assert.equal(phase.hit, variant.cache);
          samples.push({total_ms: total, asset_ms: phase.asset_ms, assembly_ms: phase.assembly_ms});
        }
      } finally { await client.close(); }
      all.get(variant.id).push(...samples);
      const summary = {
        total: summarize(samples.map(sample => sample.total_ms)),
        assets: summarize(samples.map(sample => sample.asset_ms)),
        assembly: summarize(samples.map(sample => sample.assembly_ms))
      };
      block.results[variant.id] = summary;
      console.error(JSON.stringify({block: block.block, variant: variant.id, median_ms: summary.total.median_ms, asset_median_ms: summary.assets.median_ms}));
    }
    blocks.push(block);
  }
  const result = {
    node: process.version, platform: process.platform, arch: process.arch,
    methodology: 'Resource-only ablation of current server: 8 order-balanced blocks, 25 warm requests each after one first read in a fresh process. Four variants differ only in asset location and cache strategy. All server copies share the temporary parent; temporary assets are also colocated. Worktree assets use their original location. The disposable resource handlers return phase timings in _meta; this small instrumentation is identical across variants. Every response HTML SHA-256 must match. OS caches and background load are uncontrolled.',
    original_report: {file: 'benchmarks/mcp-first-pass.json', sha256: sha256(originalReport), limitation: 'Baseline plugin was in temporary directory, candidate plugin was in worktree; fixed baseline-first measurement order.'},
    service_sha256: sha256(source),
    html: {bytes: htmlBytes, sha256: htmlHash},
    summaries: Object.fromEntries([...all].map(([id, samples]) => [id, {
      total: summarize(samples.map(sample => sample.total_ms)),
      assets: summarize(samples.map(sample => sample.asset_ms)),
      assembly: summarize(samples.map(sample => sample.assembly_ms))
    }])),
    blocks
  };
  await writeFile(path.resolve(output), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({report: output, html: result.html, summaries: Object.fromEntries(Object.entries(result.summaries).map(([id, metrics]) => [id, {total_median_ms: metrics.total.median_ms, total_p95_ms: metrics.total.p95_ms, asset_median_ms: metrics.assets.median_ms, asset_p95_ms: metrics.assets.p95_ms, assembly_median_ms: metrics.assembly.median_ms}]))}, null, 2));
} finally { await fixture.close(); }
