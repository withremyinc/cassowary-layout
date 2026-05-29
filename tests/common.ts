import type { Variable } from "../src/index";

export function newValues(): {
  valueOf(variable: Variable): number;
  updateValues(changes: Array<[Variable, number]>): void;
} {
  const values = new Map<Variable, number>();
  return {
    valueOf(variable: Variable): number {
      return values.get(variable) ?? 0;
    },
    updateValues(changes: Array<[Variable, number]>): void {
      for (const [variable, value] of changes) {
        values.set(variable, value);
      }
    },
  };
}

export function round(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}
