import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {JSDOM} from 'jsdom';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourcePath = 'plugins/git-workbench/ui/view.js';
export const flush = async (turns = 4) => {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
};

export async function uiSource(ref) {
  if (ref) return execFileSync('git', ['show', ref + ':' + sourcePath], {cwd: root, encoding: 'utf8', maxBuffer: 2 ** 22});
  return readFile(new URL('../' + sourcePath, import.meta.url), 'utf8');
}

export function commitsFixture(count = 12, width = 1) {
  const id = i => (i + 1).toString(16).padStart(40, '0');
  return Array.from({length: count}, (_, i) => ({
    id: id(i), parents: i + width < count ? [id(i + width)] : [],
    subject: 'Fixture commit ' + i, author: 'Fixture Developer',
    date: '2026-01-02T12:00:00Z', refs: i === 0 ? [{name: 'main', kind: 'head', current: true}] : [],
    stat: {added: i % 7, deleted: i % 3}
  }));
}

export function statusFixture(count = 3, marker = 'fixture') {
  return {
    branch: {head: 'main', ahead: 0, behind: 0},
    staged: Array.from({length: count}, (_, i) => ({path: marker + '-' + i + '.txt', status: 'M'})),
    unstaged: [], untracked: [], conflicts: []
  };
}

export class UiTransport {
  constructor({commits = commitsFixture(), status = statusFixture(), pageSize = 100} = {}) {
    this.commits = commits;
    this.status = status;
    this.pageSize = pageSize;
    this.requests = [];
    this.writes = [];
    this.held = new Set();
    this.writeHandler = async () => ({ok: true, refresh: []});
    this.project = {name: 'Fixture repository', root: '/fixture/repository', head: 'main',
      refs: [{name: 'refs/heads/main', short: 'main', kind: 'head', current: true}], choices: []};
  }

  response(route, params) {
    if (route === 'project' || route === 'choose' || route === 'refresh') return Response.json(this.project);
    if (route === 'status') return Response.json(this.status);
    if (route === 'commits' || route === 'file-history') {
      const skip = params.skip || 0;
      return Response.json({items: this.commits.slice(skip, skip + this.pageSize), more: skip + this.pageSize < this.commits.length});
    }
    if (route === 'commit') return Response.json({
      ...this.commits.find(c => c.id === params.id), id: params.id, parents: [], body: '',
      author: 'Fixture Developer', email: 'fixture@example.invalid',
      committer: 'Fixture Developer', committerEmail: 'fixture@example.invalid'
    });
    if (route === 'files') return Response.json([{path: 'fixture.txt', status: 'M', added: 1, deleted: 1}]);
    if (route === 'stashes') return Response.json([{ref: 'stash@{0}', message: 'Fixture stash', date: '2026-01-02T12:00:00Z'}]);
    if (route === 'stats') return Response.json({contributors: [{name: 'Fixture Developer', count: 1}], months: [{date: '2026-01', count: 1}], total: 1});
    if (route === 'patch') return new Response('+fixture patch\n');
    if (route === 'blame') return Response.json({lines: [{sha: (params.ref || 'a').padEnd(40, 'a'), author: 'Fixture Developer', date: '2026-01-02T12:00:00Z', text: 'fixture blame'}], more: false});
    if (route === 'merge-base') return Response.json({base: this.commits[0]?.id || ''});
    throw new Error('No fixture response for ' + route);
  }

  api = (route, params = {}) => {
    const request = {id: this.requests.length, route, params: structuredClone(params), settled: false};
    this.requests.push(request);
    if (!this.held.has(route)) {
      request.settled = true;
      return Promise.resolve(this.response(route, params));
    }
    return new Promise((resolve, reject) => Object.assign(request, {resolve, reject}));
  };

  write = (action, params, options) => {
    const request = {action, params: structuredClone(params), signal: options?.signal};
    this.writes.push(request);
    return this.writeHandler(request);
  };

  pending(route) {
    return this.requests.filter(request => !request.settled && (!route || request.route === route));
  }

  settle(request, value) {
    if (!request || request.settled) return;
    request.settled = true;
    request.resolve(value === undefined ? this.response(request.route, request.params) :
      value instanceof Response ? value : Response.json(value));
  }

  reject(request, error = new Error('Fixture read failed')) {
    if (!request || request.settled) return;
    request.settled = true;
    request.reject(error);
  }

  stream(request) {
    const result = {request, cancelled: false, closed: false};
    this.settle(request, new Response(new ReadableStream({
      start(controller) { result.controller = controller; },
      cancel() { result.cancelled = true; }
    })));
    return result;
  }

  chunk(stream, bytes, close = false) {
    if (stream.cancelled || stream.closed) return false;
    if (bytes?.length) stream.controller.enqueue(bytes);
    if (close) { stream.closed = true; stream.controller.close(); }
    return true;
  }
}

export async function createUiHarness({source, transport = new UiTransport(), width = 1060} = {}) {
  const html = await readFile(new URL('../plugins/git-workbench/ui/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, {runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/'});
  const {window} = dom;
  const queries = [];
  window.matchMedia = query => {
    const listeners = new Set();
    const media = {matches: width >= 900, media: query,
      addEventListener: (_, listener) => listeners.add(listener),
      removeEventListener: (_, listener) => listeners.delete(listener)};
    queries.push({media, listeners});
    return media;
  };
  Object.assign(window, {
    Response, ReadableStream, TextDecoderStream, TextEncoder, TextDecoder,
    gitWorkbenchApi: transport.api, gitWorkbenchWrite: transport.write
  });
  const script = source ?? await uiSource();
  const names = [
    'state', 'requestId', 'layoutGraph', 'railMarkup', 'commitRowsHTML', 'fileRowsHTML',
    'renderPanel', 'renderAll', 'loadCommits', 'loadStatus', 'loadStashes', 'loadStats',
    'loadHistory', 'openCommit', 'openDiff', 'closeDiff', 'setTab', 'setDiffMode', 'toggleCompareHead', 'applyProject',
    'openWorktreeDiff', 'openFileDiff', 'stopDiffReads', 'loadBlame', 'pump',
    'plan', 'run', 'confirm', 'resetData', 'choose', 'handle', 'syncTabs'
  ];
  const ui = await window.eval('(async () => {\n' + script + '\nreturn {' + names.join(',') + '};\n})()');
  await flush();
  return {
    window, document: window.document, ui, transport,
    click(selector) {
      const element = window.document.querySelector(selector);
      if (!element) throw new Error('Missing UI control: ' + selector);
      element.click();
      return element;
    },
    resize(nextWidth) {
      width = nextWidth;
      for (const {media, listeners} of queries) {
        const next = width >= 900;
        if (next === media.matches) continue;
        media.matches = next;
        for (const listener of listeners) listener({matches: next, media: media.media});
      }
    },
    async dispose() {
      ui.stopDiffReads();
      for (const request of transport.pending()) transport.reject(request, new Error('Harness disposed'));
      await flush();
      window.close();
    }
  };
}
