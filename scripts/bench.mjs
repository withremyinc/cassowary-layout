// Deterministic layout benchmark for @withremyinc/cassowary-layout.
//
// Builds a horizontal row of boxes constrained against a resizable window,
// then repeatedly suggests new window widths to mimic a direct-manipulation
// UI loop (e.g. dragging a resize handle). Run with `pnpm run bench`, which
// builds the package first and executes this against the published `dist/`.

import { performance } from "node:perf_hooks";

import {
  MEDIUM,
  REQUIRED,
  STRONG,
  Solver,
  Variable,
  WEAK,
} from "../dist/index.js";

const BOXES = 120;
const EDIT_SUGGESTIONS = 1_000;

function time(fn) {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

function runLayoutBench({ boxes = BOXES, editSuggestions = EDIT_SUGGESTIONS } = {}) {
  const solver = new Solver();
  const windowWidth = new Variable("windowWidth");
  const left = [];
  const right = [];
  const constraints = [];

  constraints.push(windowWidth.ge(0, REQUIRED));

  for (let i = 0; i < boxes; i += 1) {
    left.push(new Variable(`box${i}.left`));
    right.push(new Variable(`box${i}.right`));
  }

  constraints.push(left[0].eq(0, REQUIRED));
  constraints.push(right[boxes - 1].eq(windowWidth, REQUIRED));

  for (let i = 0; i < boxes; i += 1) {
    constraints.push(left[i].le(right[i], REQUIRED));
    constraints.push(right[i].minus(left[i]).eq(20 + (i % 5) * 3, WEAK));
    constraints.push(right[i].minus(left[i]).ge(4, MEDIUM));
    if (i > 0) {
      constraints.push(left[i].ge(right[i - 1], REQUIRED));
      constraints.push(left[i].minus(right[i - 1]).eq(2, WEAK));
    }
  }

  const buildMs = time(() => {
    solver.addConstraints(constraints);
    solver.addEditVariable(windowWidth, STRONG);
  });

  const editMs = time(() => {
    for (let i = 0; i < editSuggestions; i += 1) {
      solver.suggestValue(windowWidth, 400 + (i % 200));
    }
    // Flush any deferred solver work into the measured edit phase so the
    // benchmark captures the full cost of "N edits then read final values",
    // matching a UI loop that flushes once per frame.
    solver.fetchChanges();
  });

  let checksum = 0;
  for (let i = 0; i < boxes; i += Math.max(1, Math.floor(boxes / 12))) {
    checksum += solver.getValue(left[i]);
    checksum += solver.getValue(right[i]);
  }

  return {
    boxes,
    constraints: constraints.length + 1,
    editSuggestions,
    buildMs,
    editMs,
    totalMs: buildMs + editMs,
    suggestionsPerSecond: editSuggestions / (editMs / 1000),
    checksum,
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const WARMUPS = 1;
const RUNS = 7;

for (let i = 0; i < WARMUPS; i += 1) {
  runLayoutBench();
}

const results = [];
for (let i = 0; i < RUNS; i += 1) {
  results.push(runLayoutBench());
}

const totals = results.map((result) => result.totalMs);
const builds = results.map((result) => result.buildMs);
const edits = results.map((result) => result.editMs);
const sps = results.map((result) => result.suggestionsPerSecond);
const sample = results[0];

console.log("@withremyinc/cassowary-layout — layout benchmark");
console.log(`runs=${RUNS} warmups=${WARMUPS}`);
console.log(`boxes=${sample.boxes}`);
console.log(`constraints=${sample.constraints}`);
console.log(`editSuggestions=${sample.editSuggestions}`);
console.log(`build_ms (median)=${median(builds).toFixed(3)}`);
console.log(`edit_ms (median)=${median(edits).toFixed(3)}`);
console.log(`total_ms (median)=${median(totals).toFixed(3)}`);
console.log(`suggestions_per_second (median)=${median(sps).toFixed(0)}`);

// Generous smoke thresholds: catch algorithmic regressions without being
// flaky across machines.
if (median(builds) > 2_000) {
  throw new Error(`Build benchmark too slow: ${median(builds).toFixed(3)}ms`);
}
if (median(edits) > 500) {
  throw new Error(`Edit benchmark too slow: ${median(edits).toFixed(3)}ms`);
}
