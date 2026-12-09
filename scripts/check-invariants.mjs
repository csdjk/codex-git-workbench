// Exhaustive checks of deliberately small abstract models.
// These are NOT a proof of the full JavaScript application or of Git/the OS.
// Implementation correspondence is checked separately by the property suites.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';

function explore(initial, events, transition, invariant) {
  const nodes = [{state: initial, parent: -1, event: null}];
  const seen = new Set([JSON.stringify(initial)]);
  let edges = 0;
  for (let index = 0; index < nodes.length; index++) {
    for (const event of events(nodes[index].state)) {
      const next = transition(structuredClone(nodes[index].state), event);
      edges++;
      const error = invariant(next);
      if (error) {
        const trace = [event];
        for (let i = index; nodes[i].parent !== -1; i = nodes[i].parent) trace.push(nodes[i].event);
        return {states: nodes.length, transitions: edges, counterexample: trace.reverse(), violation: error};
      }
      const key = JSON.stringify(next);
      if (!seen.has(key)) {
        seen.add(key);
        nodes.push({state: next, parent: index, event});
        if (nodes.length > 100000) throw Error('Model state budget exceeded; do not silently truncate a proof.');
      }
    }
  }
  return {states: nodes.length, transitions: edges, counterexample: null};
}

const initialUI = {
  repo: 0, tab: 0, target: null,
  dom: [false, false], paint: [null, null],
  pending: [null, null]
};

function uiEvents(state) {
  const events = [{kind: 'cancel'}];
  for (let value = 0; value < 2; value++) {
    events.push({kind: 'tab', value}, {kind: 'project', value});
    if (state.pending.some(request => request === null)) events.push({kind: 'open', value});
    if (state.pending[value]) events.push({kind: 'settle', value});
  }
  return events;
}

function uiStep({clearHidden = true, guardGeneration = true} = {}) {
  return (state, event) => {
    const invalidate = () => {
      for (const pending of state.pending) if (pending) pending.current = false;
    };
    const render = diff => {
      if (clearHidden) {
        state.dom.fill(false);
        state.paint.fill(null);
      }
      state.dom[state.tab] = diff;
      state.paint[state.tab] = null;
    };
    if (event.kind === 'settle') {
      const request = state.pending[event.value];
      state.pending[event.value] = null;
      if (state.target !== null && (guardGeneration ? request.current : true)) {
        state.paint[state.tab] = {
          target: request.target,
          stale: !request.current || request.repo !== state.repo || request.tab !== state.tab
        };
      }
      return state;
    }
    if (event.kind === 'tab' && state.tab === event.value) return state;
    invalidate();
    if (event.kind === 'project') state.repo = event.value;
    if (event.kind === 'tab') state.tab = event.value;
    state.target = event.kind === 'open' ? event.value : null;
    render(state.target !== null);
    if (event.kind === 'open') {
      const slot = state.pending.indexOf(null);
      assert.ok(slot >= 0);
      state.pending[slot] = {repo: state.repo, tab: state.tab, target: event.value, current: true};
    }
    return state;
  };
}

function uiInvariant(state) {
  if (state.dom.filter(Boolean).length > 1) return 'Duplicate patch elements across retained tab panels';
  const paint = state.paint[state.tab];
  if (paint && (paint.stale || paint.target !== state.target)) return 'A stale response painted the current view';
  return null;
}

const initialWrite = {repo: 0, phase: null, origin: null, target: null, activeWrites: 0, wrongRepository: false};
const writeEvents = () => [
  {kind: 'startWrite'}, {kind: 'finishWrite'}, {kind: 'finishChoose'}, {kind: 'cancelComplete'},
  {kind: 'choose', value: 0}, {kind: 'choose', value: 1}
];

function writeStep({guardChoose = true} = {}) {
  return (state, event) => {
    if (event.kind === 'startWrite' && state.phase === null) {
      state.phase = 'write';
      state.origin = state.repo;
      state.activeWrites++;
    } else if (event.kind === 'choose') {
      if (state.phase === null) {
        state.phase = 'choose';
        state.target = event.value;
      } else if (!guardChoose && state.phase === 'write') {
        // Abstract a completed concurrent choose while the write awaits Git.
        state.repo = event.value;
      }
    } else if (event.kind === 'finishChoose' && state.phase === 'choose') {
      state.repo = state.target;
      state.target = null;
      state.phase = null;
    } else if (event.kind === 'finishWrite' && state.phase === 'write') {
      state.wrongRepository = state.repo !== state.origin;
      state.phase = null;
      state.origin = null;
      state.activeWrites--;
    } else if (event.kind === 'cancelComplete') {
      // This event means the handler's finally has completed, not merely that
      // abort was requested. It makes NO rollback claim about Git effects.
      state.phase = null;
      state.origin = null;
      state.target = null;
      state.activeWrites = 0;
    }
    return state;
  };
}

function writeInvariant(state) {
  if (state.activeWrites > 1) return 'More than one write owns the view';
  if (state.wrongRepository) return 'A write result is described as belonging to a different repository';
  return null;
}

const ui = explore(initialUI, uiEvents, uiStep(), uiInvariant);
const retainedDOM = explore(initialUI, uiEvents, uiStep({clearHidden: false}), uiInvariant);
const staleResponse = explore(initialUI, uiEvents, uiStep({guardGeneration: false}), uiInvariant);
const writes = explore(initialWrite, writeEvents, writeStep(), writeInvariant);
const switchedWrite = explore(initialWrite, writeEvents, writeStep({guardChoose: false}), writeInvariant);
assert.equal(ui.counterexample, null);
assert.equal(writes.counterexample, null);
assert.ok(retainedDOM.counterexample, 'The checker must reject the historical duplicate-DOM rule');
assert.ok(staleResponse.counterexample, 'The checker must reject a missing request-generation guard');
assert.ok(switchedWrite.counterexample, 'The checker must reject project switching during a write');

const report = {
  kind: 'finite-abstract-model-check',
  scope: {
    ui: 'Two repositories, two tabs, two targets, at most two pending requests; old/current request generations are an equality abstraction.',
    writes: 'One view, two repositories, one outstanding write or choose transaction.',
    limits: 'No production-code equivalence proof, no OS/Git internals, no fairness/liveness proof, no claim of rollback on cancellation.'
  },
  correctedRules: {ui, writes},
  expectedCounterexamples: {retainedDOM, staleResponse, switchedWrite}
};
const outputAt = process.argv.indexOf('--output');
if (outputAt !== -1) {
  const file = process.argv[outputAt + 1];
  if (!file) throw Error('--output requires a file path');
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify(report, null, 2));
