# @withremyinc/cassowary-layout

[![CI](https://github.com/withremyinc/cassowary-layout/actions/workflows/ci.yml/badge.svg)](https://github.com/withremyinc/cassowary-layout/actions/workflows/ci.yml)
[![npm package](https://img.shields.io/badge/npm-%40withremyinc%2Fcassowary--layout-CB3837)](https://www.npmjs.com/package/@withremyinc/cassowary-layout)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE.md)

An ergonomic TypeScript implementation of the [Cassowary](https://constraints.cs.washington.edu/solvers/cassowary-tochi.pdf) linear constraint solving algorithm, for layout and UI.

- ESM-only
- Node 18+
- Zero runtime dependencies
- Incremental dual-simplex solver with edit variables and priorities
- Ergonomic, JavaScript-friendly expression API

Cassowary is useful for layout systems and any problem that needs linear constraints with priorities. Required constraints must always hold; weaker constraints can be violated when the full system cannot satisfy every preference.

## Installation

```bash
npm install @withremyinc/cassowary-layout
```

```bash
pnpm add @withremyinc/cassowary-layout
```

```bash
yarn add @withremyinc/cassowary-layout
```

## Quick start

```ts
import {
  Solver,
  Variable,
  REQUIRED,
  STRONG,
  WEAK,
} from "@withremyinc/cassowary-layout";

const solver = new Solver();
const windowWidth = new Variable("windowWidth");
const box1Left = new Variable("box1.left");
const box1Right = new Variable("box1.right");
const box2Left = new Variable("box2.left");
const box2Right = new Variable("box2.right");

solver.addConstraints([
  windowWidth.ge(0, REQUIRED),
  box1Left.eq(0, REQUIRED),
  box2Right.eq(windowWidth, REQUIRED),
  box2Left.ge(box1Right, REQUIRED),
  box1Left.le(box1Right, REQUIRED),
  box2Left.le(box2Right, REQUIRED),
  box1Right.minus(box1Left).eq(50, WEAK),
  box2Right.minus(box2Left).eq(100, WEAK),
]);

solver.addEditVariable(windowWidth, STRONG);
solver.suggestValue(windowWidth, 300);

console.log(solver.getValue(box1Right)); // 50
console.log(solver.getValue(box2Left)); // 200
console.log(solver.getValue(box2Right)); // 300
```

## Building expressions

Create variables with `new Variable(name)` or `variable(name)`:

```ts
const left = new Variable("left");
const right = new Variable("right");
const width = new Variable("width");
```

Build linear expressions with methods on `Variable`, `Term`, and `Expression`:

```ts
right.minus(left).eq(width); // right - left == width
right.minus(left).ge(10); // right - left >= 10
right.minus(left).eq(50, WEAK); // preferred width
```

You can also use free functions:

```ts
import { eq, ge, le } from "@withremyinc/cassowary-layout";

solver.addConstraints([
  eq(left, 0),
  eq(right.minus(left), width),
  ge(width, 10),
  le(width, 100),
]);
```

## Strengths

Standard strengths are exported as constants and through the `strength` helper:

```ts
import {
  REQUIRED,
  STRONG,
  MEDIUM,
  WEAK,
  strength,
} from "@withremyinc/cassowary-layout";

const custom = strength.create(1, 0, 500, 1);
```

## Solver API

`Solver` supports:

- `addConstraint(constraint)` / `addConstraints(constraints)`
- `removeConstraint(constraint)`
- `hasConstraint(constraint)`
- `addEditVariable(variable, strength)`
- `suggestValue(variable, value)`
- `removeEditVariable(variable)`
- `hasEditVariable(variable)`
- `fetchChanges()` for changed variable/value pairs
- `getValue(variable)` for direct value lookup
- `reset()` to reuse a solver instance

Errors are typed classes such as `DuplicateConstraintError`, `UnsatisfiableConstraintError`, and `UnknownEditVariableError`, all extending `CassowaryError`.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Run the benchmark (builds the package, then runs a deterministic layout workload against `dist/`):

```bash
pnpm bench
```

The benchmark drives a resizable row of boxes through many edit-variable suggestions and enforces broad smoke-test thresholds to catch algorithmic regressions without being flaky across machines.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md).

## Releasing

For the full checklist, see [RELEASING.md](./RELEASING.md).

Quick version:

1. Bump the package version with `pnpm version patch` (or `minor` / `major`).
2. Push the commit and matching tag with `git push --follow-tags`.
3. GitHub Actions publishes that tag to npm.

The publish workflow expects an `NPM_TOKEN` repository secret and uses npm provenance.

## Acknowledgements

This package is a TypeScript port and reimagining of prior Cassowary work:

- [`cassowary-rs`](https://github.com/dylanede/cassowary-rs) by Dylan Ede — the Rust implementation this port started from.
- [`kiwi`](https://github.com/nucleic/kiwi) by the Nucleic Development Team — an efficient C++ implementation whose dual-simplex approach informed the solver.

Both are based on the [seminal Cassowary paper](https://constraints.cs.washington.edu/solvers/cassowary-tochi.pdf) (Badros, Borning, and Stuckey, 2001).

## License

MIT.

Copyright © 2026 Remy, Inc.

See [LICENSE.md](./LICENSE.md) for the project license and [NOTICES.md](./NOTICES.md) for the `cassowary-rs` and `kiwi` license notices.
