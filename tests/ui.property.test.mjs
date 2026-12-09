import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {createUiHarness, UiTransport, statusFixture, flush, uiSource} from './ui-harness.mjs';

const options = {seed: Number(process.env.FC_SEED || 20261209), numRuns: Number(process.env.FC_RUNS || 60), endOnFailure: false, ...(process.env.FC_PATH ? {path: process.env.FC_PATH} : {})};
const source = process.env.UI_SOURCE_REF ? await uiSource(process.env.UI_SOURCE_REF) : undefined;
const sectionNames = ['status', 'stashes', 'stats'];
const loader = {status: 'loadStatus', stashes: 'loadStashes', stats: 'loadStats'};
const sectionMarker = (section, data) => section === 'status' ? data?.branch?.head ?? null :
  section === 'stashes' ? data?.[0]?.message ?? null : data?.contributors?.[0]?.name ?? null;
function sectionData(section, marker) {
  if (section === 'status') return {...statusFixture(1, marker), branch: {head: marker, ahead: 0, behind: 0}};
  if (section === 'stashes') return [{ref: 'stash@{0}', sha: 'a'.repeat(40), message: marker, date: '2026-01-02T12:00:00Z'}];
  return {contributors: [{name: marker, count: 1}], months: [], total: 1};
}

test('UI properties: only the latest section request in the current project may publish', async () => {
  const action = fc.oneof(
    fc.record({kind: fc.constant('start'), section: fc.constantFrom(...sectionNames)}),
    fc.record({kind: fc.constant('resolve'), slot: fc.nat(10)}),
    fc.constant({kind: 'project-reset'})
  );
  await fc.assert(fc.asyncProperty(fc.array(action, {minLength: 1, maxLength: 30}), async actions => {
    const transport = new UiTransport({status: statusFixture(0)});
    const h = await createUiHarness({source, transport});
    transport.held = new Set(sectionNames);
    let epoch = 0, serial = 0;
    const pending = [], latest = {}, expected = Object.fromEntries(sectionNames.map(key => [key, sectionMarker(key, h.ui.state[key])]));
    const check = () => {
      for (const key of sectionNames) assert.equal(sectionMarker(key, h.ui.state[key]), expected[key], 'stale ' + key + ' crossed a request/project boundary');
    };
    const resolve = async request => {
      if (request.done) return;
      request.done = true;
      if (request.epoch === epoch && latest[request.section] === request) expected[request.section] = request.marker;
      transport.settle(request.wire, sectionData(request.section, request.marker));
      await request.promise;
      await flush();
      check();
    };
    try {
      for (const action of actions) {
        if (action.kind === 'start') {
          const request = {section: action.section, epoch, marker: 'request-' + ++serial};
          request.promise = h.ui[loader[action.section]]();
          request.wire = transport.pending(action.section).at(-1);
          latest[action.section] = request;
          expected[action.section] = null;
          pending.push(request);
        } else if (action.kind === 'project-reset') {
          epoch++;
          h.ui.resetData();
          for (const key of sectionNames) { delete latest[key]; expected[key] = null; }
        } else {
          const unresolved = pending.filter(request => !request.done);
          if (unresolved.length) await resolve(unresolved[action.slot % unresolved.length]);
        }
        check();
      }
      // Reverse completion catches the common "old request finishes last" race.
      for (const request of [...pending].reverse()) await resolve(request);
    } finally { await h.dispose(); }
  }), options);
});


test('UI properties: project choices have one owner through success and busy rejection', async () => {
  const action = fc.oneof(fc.record({kind: fc.constant('choose'), index: fc.nat(2)}),
    fc.record({kind: fc.constant('finish'), accepted: fc.boolean()}));
  await fc.assert(fc.asyncProperty(fc.array(action, {minLength: 1, maxLength: 30}), async actions => {
    const transport = new UiTransport({status: statusFixture(0)});
    let chooseAttempts = 0;
    const api = transport.api;
    transport.api = (route, params) => {
      if (route === 'choose') {
        chooseAttempts++;
        if (transport.pending('choose').length) return Promise.reject(new Error('Another operation is active'));
      }
      return api(route, params);
    };
    const h = await createUiHarness({source, transport});
    h.ui.openDiff({key: 'previous-project', title: 'previous-project.txt', path: 'previous-project.txt', meta: '',
      target: {kind: 'commit', id: 'a'.repeat(40)}, index: 0, rev: 'a'.repeat(40), canBlame: true, mode: 'diff', backTo: 'root'});
    await flush();
    transport.held.add('choose'); transport.held.add('status');
    let pending = null, selected = transport.project.name;
    const finish = async accepted => {
      if (!pending) return;
      const {request, promise, index} = pending;
      if (accepted) {
        selected = 'Repository ' + index;
        transport.settle(request, {...transport.project, name: selected, root: '/fixture/repo-' + index});
        await flush();
        assert.equal(h.document.querySelectorAll('#patch,#blame').length, 0, 'a newly selected project must clear old output before its status arrives');
        for (const status of transport.pending('status')) transport.settle(status);
      } else transport.reject(request, new Error('Another operation is active'));
      pending = null;
      await promise; await flush();
      assert.equal(h.document.querySelector('#project').textContent, selected, 'UI selection must agree with the accepted service selection');
    };
    try {
      for (const action of actions) {
        if (action.kind === 'choose') {
          const before = chooseAttempts;
          const promise = h.ui.choose(action.index);
          if (pending) {
            await promise;
            assert.equal(chooseAttempts, before, 'a pending service selection must not be superseded by a rejected second request');
          } else pending = {request: transport.pending('choose').at(-1), promise, index: action.index};
        } else await finish(action.accepted);
        assert.equal(transport.pending('choose').length, pending ? 1 : 0);
      }
      await finish(true);
      assert.equal(h.ui.state.choosing, false, 'a rejected or accepted selection must release its owner');
    } finally { await h.dispose(); }
  }), {...options, numRuns: 45});
});

function assertView(h, selected) {
  const ids = [...h.document.querySelectorAll('[id]')].map(node => node.id);
  assert.equal(new Set(ids).size, ids.length, 'DOM IDs must be unique across all tabs');
  for (const panel of h.document.querySelectorAll('.panel')) {
    if (panel.hidden) assert.equal(panel.children.length, 0, 'hidden panels must not retain ambiguous diff DOM');
  }
  if (!selected) {
    assert.equal(h.document.querySelectorAll('#patch,#blame').length, 0, 'closed diff retained output nodes');
    return;
  }
  const panel = h.document.querySelector('#panel-' + selected.tab);
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelector('.detail-title').textContent, selected.path);
  for (const element of panel.querySelectorAll('#patch,#blame')) {
    const owners = [...element.textContent.matchAll(/SOURCE_(\d+)_END/g)].map(match => Number(match[1]));
    assert(owners.every(owner => owner === selected.serial), 'a late response reached another diff');
  }
}

test('UI properties: tab/open/resolve/chunk/reject/close interleavings isolate diff output', async () => {
  const tabs = ['commits', 'workspace', 'branches', 'stash', 'stats'];
  const action = fc.oneof(
    fc.record({kind: fc.constant('open'), tab: fc.constantFrom(...tabs), mode: fc.constantFrom('diff', 'blame')}),
    fc.record({kind: fc.constant('tab'), tab: fc.constantFrom(...tabs)}),
    fc.record({kind: fc.constant('resolve'), slot: fc.nat(12)}),
    fc.record({kind: fc.constant('reject'), slot: fc.nat(12)}),
    fc.record({kind: fc.constant('chunk'), slot: fc.nat(12), close: fc.boolean()}),
    fc.constant({kind: 'close'}),
    fc.record({kind: fc.constant('mode'), mode: fc.constantFrom('diff', 'blame')})
  );
  await fc.assert(fc.asyncProperty(fc.array(action, {minLength: 2, maxLength: 45}), async actions => {
    const h = await createUiHarness({source});
    const {transport} = h;
    transport.held = new Set(['patch', 'blame']);
    let serial = 0, selected = null;
    const streams = [];
    const owner = request => Number((request.params.path || request.params.target?.path || '').match(/source-(\d+)/)?.[1] || 0);
    const settle = request => {
      if (request.route === 'patch') streams.push(transport.stream(request));
      else transport.settle(request, {lines: [{sha: request.params.ref, author: 'Fixture', date: '2026-01-02T12:00:00Z', text: 'SOURCE_' + owner(request) + '_END'}], more: false});
    };
    try {
      for (const action of actions) {
        if (action.kind === 'open') {
          h.ui.setTab(action.tab);
          selected = {serial: ++serial, tab: action.tab, path: 'source-' + serial + '.txt'};
          h.ui.openDiff({key: selected.path, title: selected.path, path: selected.path, meta: '',
            target: {kind: 'commit', id: serial.toString(16).padStart(40, '0'), path: selected.path},
            index: 0, rev: serial.toString(16).padStart(40, '0'), canBlame: true, mode: action.mode, backTo: 'root'});
        } else if (action.kind === 'tab') {
          h.click('#tab-' + action.tab);
          selected = null;
        } else if (action.kind === 'close') {
          if (selected) h.ui.closeDiff();
          selected = null;
        } else if (action.kind === 'mode') {
          if (selected) h.ui.setDiffMode(action.mode);
        } else if (action.kind === 'chunk') {
          if (streams.length) {
            const stream = streams[action.slot % streams.length];
            transport.chunk(stream, new TextEncoder().encode('+SOURCE_' + owner(stream.request) + '_END\n'), action.close);
          }
        } else {
          const pending = transport.pending();
          if (pending.length) {
            const request = pending[action.slot % pending.length];
            if (action.kind === 'reject') transport.reject(request);
            else settle(request);
          }
        }
        await flush();
        assertView(h, selected);
      }
      for (const request of transport.pending().reverse()) settle(request);
      await flush();
      for (const stream of streams) transport.chunk(stream, new TextEncoder().encode('+SOURCE_' + owner(stream.request) + '_END\n'), true);
      await flush();
      assertView(h, selected);
      for (const request of transport.requests.filter(request => request.route === 'blame')) {
        assert.equal(request.params.ref, owner(request).toString(16).padStart(40, '0'), 'blame must preserve the selected revision');
        assert.equal('rev' in request.params, false, 'MCP expects ref, not the historical rev typo');
      }
    } finally { await h.dispose(); }
  }), {...options, numRuns: Math.min(options.numRuns, 45)});
});

test('UI properties: aborted network operations never claim the repository stayed unchanged', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('fetch', 'pull', 'push'), fc.boolean(), async (action, completeBeforeCancel) => {
    const h = await createUiHarness({source});
    let resolveWrite, rejectWrite;
    h.transport.writeHandler = request => new Promise((resolve, reject) => {
      resolveWrite = resolve; rejectWrite = reject;
      request.signal.addEventListener('abort', () => {
        if (!completeBeforeCancel) { const error = new Error('cancelled'); error.name = 'AbortError'; reject(error); }
      }, {once: true});
    });
    try {
      const running = h.ui.run(h.ui.plan(action));
      assert(h.document.querySelector('[data-act="task-cancel"]'));
      if (completeBeforeCancel) resolveWrite({ok: true, refresh: []});
      h.click('[data-act="task-cancel"]');
      await running;
      const result = h.document.querySelector('#resultSlot').textContent;
      assert(!/未改变|没有改变|毫无影响|保证.*不变/.test(result));
      if (!completeBeforeCancel) assert(result.includes('可能已部分完成'));
      else assert.equal(h.ui.state.result.ok, true, 'a completed operation remains completed');
      assert.equal(h.transport.writes.length, 1);
    } finally { rejectWrite?.(new Error('disposed')); await h.dispose(); }
  }), {...options, numRuns: 12});
});

test('UI properties: compact graph rendering matches the baseline for generated DAGs and viewport changes', async () => {
  const baseline = await createUiHarness({source: await uiSource('f6cf856')});
  const current = await createUiHarness({source});
  const graph = fc.array(fc.uniqueArray(fc.nat(100), {maxLength: 4}), {minLength: 0, maxLength: 90});
  try {
    fc.assert(fc.property(graph, fc.boolean(), fc.nat(100), (parents, narrow, selected) => {
      const id = index => (index + 1).toString(16).padStart(40, '0');
      const commits = parents.map((edges, index) => ({
        id: id(index), parents: [...new Set(edges.map(edge => id(index + 1 + edge)))],
        subject: 'Fixture commit ' + index, author: 'Fixture', date: '2026-01-02T12:00:00Z', refs: []
      }));
      baseline.resize(narrow ? 640 : 1060); current.resize(narrow ? 640 : 1060);
      baseline.ui.state.selected = current.ui.state.selected = id(selected);
      assert.equal(current.ui.commitRowsHTML(commits), baseline.ui.commitRowsHTML(commits),
        'lane allocation, SVG paths, overflow counts, and selection must remain identical');
    }), {...options, numRuns: 200});
  } finally { await baseline.dispose(); await current.dispose(); }
});


const repositoryText = fc.array(fc.constantFrom('a', '中', '🚀', 'é', '"', "'", '&', '<', '>', '\\', '%P', '%S', '[', ']', '=', '\n', '\r', '\t', '</span><img src="data:," onerror="window.__probe=1">', '<svg onload="window.__probe=1">', '<button data-poison=true>', '" data-poison="true'),
  {minLength: 0, maxLength: 24}).map(parts => parts.join(''));
test('UI properties: repository text remains text and exact action data', async () => {
  await fc.assert(fc.asyncProperty(repositoryText, async value => {
    const text = 'prefix-' + value + '-suffix';
    const commit = {id: 'a'.repeat(40), parents: [], subject: text, author: text, date: '2026-01-02T12:00:00Z',
      refs: [{name: text, kind: 'head', current: true}]};
    const transport = new UiTransport({commits: [commit], status: statusFixture(0)});
    const h = await createUiHarness({source, transport});
    const safe = () => {
      assert.equal(h.window.__probe, undefined);
      const panels = [...h.document.querySelectorAll('.panel')];
      for (const panel of panels) {
        assert.equal(panel.querySelectorAll('script,img,iframe,object,embed,[data-poison]').length, 0, 'repository text created an element');
        for (const node of panel.querySelectorAll('*')) for (const attr of node.attributes) {
          assert(!/^on/i.test(attr.name), 'repository text created an event handler');
        }
      }
    };
    try {
      assert.equal(h.document.querySelector('.subject').textContent, text);
      assert(h.document.querySelector('.meta-line').textContent.includes(text), 'author text was altered');
      assert.equal(h.document.querySelector('.chip').textContent, '当前 · ' + text);
      safe();
      const path = text + '.txt';
      h.ui.state.status = {branch: {head: text, ahead: 0, behind: 0}, staged: [],
        unstaged: [{path, before: 'before-' + path, status: 'R'}], untracked: [], conflicts: []};
      h.ui.state.statusLoaded = true;
      h.ui.setTab('workspace');
      for (const button of h.document.querySelectorAll('[data-path]')) assert.equal(button.dataset.path, path, 'an action changed the selected path');
      safe();
      const trigger = h.document.querySelector('[data-act="ws-diff"]');
      trigger.focus();
      assert.doesNotThrow(() => h.ui.renderPanel(false), 'repository text must form a valid focus selector');
      h.click('[data-act="ws-diff"]');
      await flush();
      assert.equal(h.transport.requests.filter(r => r.route === 'patch').at(-1).params.target.path, path);
      h.ui.closeDiff();
      assert.equal(h.document.activeElement.dataset.path, path, 'closing diff must return focus to the exact file');
      h.ui.state.refs = [{name: 'refs/heads/' + text, short: text, kind: 'head', sha: commit.id, current: false}];
      h.ui.setTab('branches');
      assert.equal(h.document.querySelector('[data-act="br-compare"]').dataset.ref, 'refs/heads/' + text);
      assert.equal(h.document.querySelector('.branch-name strong').textContent, text);
      safe();
    } finally { await h.dispose(); }
  }), {...options, numRuns: 60});
});

const shaArbitrary = fc.uint8Array({minLength: 20, maxLength: 20}).map(bytes => Buffer.from(bytes).toString('hex'));
test('UI properties: read previews freeze known SHAs while stash writes retain their selector', async () => {
  await fc.assert(fc.asyncProperty(fc.tuple(shaArbitrary, shaArbitrary, shaArbitrary, shaArbitrary), async ([head, branch, stash, moved]) => {
    const h = await createUiHarness({source});
    try {
      h.ui.applyProject({...h.transport.project, sha: head,
        refs: [{name: 'refs/heads/main', short: 'main', kind: 'head', sha: head, current: true},
          {name: 'refs/heads/topic', short: 'topic', kind: 'head', sha: branch, current: false}]});
      h.ui.setTab('branches');
      h.ui.handle('br-compare', {dataset: {ref: 'refs/heads/topic'}});
      await flush();
      h.ui.state.headSha = moved;
      h.ui.state.refs[1].sha = moved;
      h.ui.handle('exp-file', {dataset: {key: 'br:refs/heads/topic', idx: '0'}});
      await flush();
      let preview = h.transport.requests.filter(request => request.route === 'patch').at(-1).params.target;
      assert.deepEqual({...preview}, {kind: 'range', a: head, b: branch, three: true});
      h.ui.closeDiff();
      h.ui.state.stashes = [{ref: 'stash@{0}', sha: stash, message: 'Fixture stash', date: '2026-01-02T12:00:00Z'}];
      h.ui.state.stashesLoaded = true;
      h.ui.setTab('stash');
      h.ui.handle('stash-view', {dataset: {ref: 'stash@{0}'}});
      await flush();
      h.ui.state.stashes[0].sha = moved;
      h.ui.handle('exp-file', {dataset: {key: 'stash:stash@{0}', idx: '0'}});
      await flush();
      preview = h.transport.requests.filter(request => request.route === 'patch').at(-1).params.target;
      assert.deepEqual({...preview}, {kind: 'stash', ref: stash});
      h.ui.closeDiff();
      h.ui.state.headSha = head;
      h.ui.setTab('commits');
      await h.ui.openCommit(branch);
      await h.ui.toggleCompareHead();
      const filesTarget = h.transport.requests.filter(request => request.route === 'files').at(-1).params.target;
      h.ui.state.headSha = moved;
      h.ui.openFileDiff(0);
      await flush();
      preview = h.transport.requests.filter(request => request.route === 'patch').at(-1).params.target;
      assert.deepEqual({...preview}, {...filesTarget}, 'file list and patch must use the same frozen HEAD');
      assert.deepEqual({...preview}, {kind: 'range', a: branch, b: head, three: false});
      for (const action of ['stash-pop', 'stash-apply', 'stash-drop']) {
        assert.equal(h.ui.plan(action, 'stash@{0}').steps[0][1].ref, 'stash@{0}');
      }
    } finally { await h.dispose(); }
  }), {...options, numRuns: 25});
});
