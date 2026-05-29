# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.1.0] - 2026-05-29

### Added

- Initial open-source release of `@withremyinc/cassowary-layout`.
- Ergonomic TypeScript implementation of the Cassowary linear constraint solving algorithm, ported from `cassowary-rs` and inspired by `kiwi`.
- Incremental dual-simplex `Solver` with priorities, edit variables, and change tracking (`fetchChanges`, `getValue`, `reset`).
- Fluent expression API on `Variable`, `Term`, and `Expression`, plus `eq` / `le` / `ge` free functions.
- Standard strength constants (`REQUIRED`, `STRONG`, `MEDIUM`, `WEAK`) and the `strength` helper.
- Typed error classes extending `CassowaryError`.
- Benchmarks: `pnpm bench` (deterministic layout workload) and `pnpm bench:kiwi` (head-to-head comparison against `@lume/kiwi`, verifying identical layouts).
