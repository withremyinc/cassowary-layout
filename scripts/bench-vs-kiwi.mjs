// Head-to-head benchmark: @withremyinc/cassowary-layout vs @lume/kiwi.
//
// Both solvers build the SAME constraint system (a resizable row of boxes) and
// run the SAME realistic per-frame edit loop: each iteration suggests a new
// window width and then flushes + reads every variable, exactly like a UI that
// re-solves and re-renders once per frame.
//
//   - ours:  suggestValue(...)  -> fetchChanges()     (solve + read all)
//   - kiwi:  suggestValue(...)  -> updateVariables()  (solve + read all)
//
// Run with `pnpm run bench:kiwi` (builds the package first).

import { performance } from "node:perf_hooks";

import * as ours from "../dist/index.js";
import * as kiwi from "@lume/kiwi";

const BOXES = 120;
const EDITS = 2_000;
const WARMUPS = 3;
const RUNS = 11;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// ---------------------------------------------------------------------------
// @withremyinc/cassowary-layout
// ---------------------------------------------------------------------------

function buildOurs(boxes) {
  const { Solver, Variable, REQUIRED, STRONG, MEDIUM, WEAK } = ours;
  const solver = new Solver();
  const windowWidth = new Variable("windowWidth");
  const left = [];
  const right = [];
  const constraints = [windowWidth.ge(0, REQUIRED)];

  for (let i = 0; i < boxes; i += 1) {
    left.push(new Variable(`box${i}.left`));
    right.push(new Variable(`box${i}.right`));
  }
  constraints.push(left[0].eq(0, REQUIRED));
  constraints.push(right[boxes - 1].eq(windowWidth, REQUIRED));

  for (let i = 0; i < boxes; i += 1) {
    constraints.push(left[i].le(right[i], REQUIRED));
    constraints.push(right[i].minus(left[i]).eq(20 + (i % 5) * 3, WEAK * (i + 1)));
    constraints.push(right[i].minus(left[i]).ge(4, MEDIUM));
    if (i > 0) {
      constraints.push(left[i].ge(right[i - 1], REQUIRED));
      constraints.push(left[i].minus(right[i - 1]).eq(2, STRONG));
    }
  }

  const buildStart = performance.now();
  solver.addConstraints(constraints);
  solver.addEditVariable(windowWidth, STRONG);
  const buildMs = performance.now() - buildStart;

  const edit = (value) => {
    solver.suggestValue(windowWidth, value);
    solver.fetchChanges();
  };
  const readChecksum = () => sumOurs(solver, left, right, boxes);

  return { buildMs, edit, suggest: (value) => solver.suggestValue(windowWidth, value), flush: () => solver.fetchChanges(), readChecksum };
}

function sumOurs(solver, left, right, boxes) {
  let checksum = 0;
  for (let i = 0; i < boxes; i += 1) {
    checksum += solver.getValue(left[i]) + solver.getValue(right[i]);
  }
  return checksum;
}

// ---------------------------------------------------------------------------
// @lume/kiwi
// ---------------------------------------------------------------------------

function buildKiwi(boxes) {
  const { Solver, Variable, Expression, Constraint, Operator, Strength } = kiwi;
  const REQUIRED = Strength.required;
  const STRONG = Strength.strong;
  const MEDIUM = Strength.medium;
  const WEAK = Strength.weak;

  const solver = new Solver();
  const windowWidth = new Variable("windowWidth");
  const left = [];
  const right = [];
  for (let i = 0; i < boxes; i += 1) {
    left.push(new Variable(`box${i}.left`));
    right.push(new Variable(`box${i}.right`));
  }

  const span = (a, b) => new Expression(a, [-1, b]); // a - b

  const constraints = [
    new Constraint(windowWidth, Operator.Ge, 0, REQUIRED),
    new Constraint(left[0], Operator.Eq, 0, REQUIRED),
    new Constraint(right[boxes - 1], Operator.Eq, windowWidth, REQUIRED),
  ];
  for (let i = 0; i < boxes; i += 1) {
    constraints.push(new Constraint(left[i], Operator.Le, right[i], REQUIRED));
    constraints.push(new Constraint(span(right[i], left[i]), Operator.Eq, 20 + (i % 5) * 3, WEAK * (i + 1)));
    constraints.push(new Constraint(span(right[i], left[i]), Operator.Ge, 4, MEDIUM));
    if (i > 0) {
      constraints.push(new Constraint(left[i], Operator.Ge, right[i - 1], REQUIRED));
      constraints.push(new Constraint(span(left[i], right[i - 1]), Operator.Eq, 2, STRONG));
    }
  }

  const buildStart = performance.now();
  for (const constraint of constraints) {
    solver.addConstraint(constraint);
  }
  solver.addEditVariable(windowWidth, STRONG);
  const buildMs = performance.now() - buildStart;

  const edit = (value) => {
    solver.suggestValue(windowWidth, value);
    solver.updateVariables();
  };
  const readChecksum = () => {
    let checksum = 0;
    for (let i = 0; i < boxes; i += 1) {
      checksum += left[i].value() + right[i].value();
    }
    return checksum;
  };

  return { buildMs, edit, suggest: (value) => solver.suggestValue(windowWidth, value), flush: () => solver.updateVariables(), readChecksum };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function measure(build, mode) {
  const { buildMs, edit, suggest, flush, readChecksum } = build(BOXES);
  const editStart = performance.now();
  if (mode === "per-frame") {
    // Re-solve and read every frame (e.g. dragging a resize handle).
    for (let i = 0; i < EDITS; i += 1) {
      edit(400 + (i % 200));
    }
  } else {
    // Queue many suggestions, then read once (e.g. a batch layout pass).
    for (let i = 0; i < EDITS; i += 1) {
      suggest(400 + (i % 200));
    }
    flush();
  }
  const editMs = performance.now() - editStart;
  return { buildMs, editMs, checksum: readChecksum() };
}

function benchmark(name, build, mode) {
  for (let i = 0; i < WARMUPS; i += 1) measure(build, mode);
  const builds = [];
  const edits = [];
  let checksum = 0;
  for (let i = 0; i < RUNS; i += 1) {
    const result = measure(build, mode);
    builds.push(result.buildMs);
    edits.push(result.editMs);
    checksum = result.checksum;
  }
  return {
    name,
    buildMs: median(builds),
    editMs: median(edits),
    perEditUs: (median(edits) / EDITS) * 1000,
    suggestionsPerSecond: EDITS / (median(edits) / 1000),
    checksum,
  };
}

const pad = (s) => String(s).padEnd(32);
const num = (n, d = 3) => n.toFixed(d).padStart(11);

function report(mode) {
  const mine = benchmark("@withremyinc/cassowary-layout", buildOurs, mode);
  const theirs = benchmark("@lume/kiwi", buildKiwi, mode);

  console.log(`\n### ${mode} \u2014 ${EDITS} edits`);
  console.log(
    `${pad("solver")}${"build ms".padStart(11)}${"edit ms".padStart(11)}${"\u00b5s/edit".padStart(11)}${"edits/sec".padStart(13)}`,
  );
  for (const r of [mine, theirs]) {
    console.log(
      `${pad(r.name)}${num(r.buildMs)}${num(r.editMs)}${num(r.perEditUs)}${num(r.suggestionsPerSecond, 0).padStart(13)}`,
    );
  }
  console.log(`speedup (kiwi / ours): edit ${(theirs.editMs / mine.editMs).toFixed(2)}x`);
  console.log(
    `checksums: ours=${mine.checksum.toFixed(3)} kiwi=${theirs.checksum.toFixed(3)} (equal => identical layout)`,
  );
  return { mine, theirs };
}

console.log(`Workload: ${BOXES} boxes, 602 constraints`);
console.log(`Runs: ${RUNS} (median), warmups: ${WARMUPS}`);
console.log(`Node ${process.version} \u00b7 @lume/kiwi resolved from node_modules`);

const perFrame = report("per-frame");
report("batched");

console.log(
  `\nbuild speedup (kiwi / ours): ${(perFrame.theirs.buildMs / perFrame.mine.buildMs).toFixed(2)}x`,
);
