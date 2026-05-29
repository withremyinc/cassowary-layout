import { describe, expect, it } from "vitest";

import {
  BadRequiredStrengthError,
  DuplicateConstraintError,
  DuplicateEditVariableError,
  Solver,
  UnknownConstraintError,
  UnknownEditVariableError,
  UnsatisfiableConstraintError,
  Variable,
  WEAK,
  STRONG,
  REQUIRED,
  eq,
  le,
  ge,
  strength,
} from "../src/index";
import { newValues, round } from "./common";

describe("Solver", () => {
  it("solves the quadrilateral constraints ported from cassowary-rs", () => {
    class Point {
      readonly x = new Variable();
      readonly y = new Variable();
    }

    const { valueOf, updateValues } = newValues();
    const points = [new Point(), new Point(), new Point(), new Point()];
    const pointStarts = [
      [10, 10],
      [10, 200],
      [200, 200],
      [200, 10],
    ] as const;
    const midpoints = [new Point(), new Point(), new Point(), new Point()];
    const solver = new Solver();

    let weight = 1;
    for (let i = 0; i < 4; i += 1) {
      solver.addConstraints([
        points[i]!.x.eq(pointStarts[i]![0], WEAK * weight),
        points[i]!.y.eq(pointStarts[i]![1], WEAK * weight),
      ]);
      weight *= 2;
    }

    for (const [start, end] of [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
    ] as const) {
      solver.addConstraints([
        midpoints[start]!.x.eq(points[start]!.x.plus(points[end]!.x).divide(2), REQUIRED),
        midpoints[start]!.y.eq(points[start]!.y.plus(points[end]!.y).divide(2), REQUIRED),
      ]);
    }

    solver.addConstraints([
      points[0]!.x.plus(20).le(points[2]!.x, STRONG),
      points[0]!.x.plus(20).le(points[3]!.x, STRONG),
      points[1]!.x.plus(20).le(points[2]!.x, STRONG),
      points[1]!.x.plus(20).le(points[3]!.x, STRONG),
      points[0]!.y.plus(20).le(points[1]!.y, STRONG),
      points[0]!.y.plus(20).le(points[2]!.y, STRONG),
      points[3]!.y.plus(20).le(points[1]!.y, STRONG),
      points[3]!.y.plus(20).le(points[2]!.y, STRONG),
    ]);

    for (const point of points) {
      solver.addConstraints([
        point.x.ge(0),
        point.y.ge(0),
        point.x.le(500),
        point.y.le(500),
      ]);
    }

    updateValues(solver.fetchChanges());

    expect(midpoints.map((point) => [valueOf(point.x), valueOf(point.y)])).toEqual([
      [10, 105],
      [105, 200],
      [200, 105],
      [105, 10],
    ]);

    solver.addEditVariable(points[2]!.x, STRONG);
    solver.addEditVariable(points[2]!.y, STRONG);
    solver.suggestValue(points[2]!.x, 300);
    solver.suggestValue(points[2]!.y, 400);
    updateValues(solver.fetchChanges());

    expect(points.map((point) => [valueOf(point.x), valueOf(point.y)])).toEqual([
      [10, 10],
      [10, 200],
      [300, 400],
      [200, 10],
    ]);
    expect(midpoints.map((point) => [valueOf(point.x), valueOf(point.y)])).toEqual([
      [10, 105],
      [155, 300],
      [250, 205],
      [105, 10],
    ]);
  });

  it("removes constraints by identity", () => {
    const { valueOf, updateValues } = newValues();
    const solver = new Solver();
    const value = new Variable("value");
    const constraint = value.eq(100);

    solver.addConstraint(constraint);
    updateValues(solver.fetchChanges());
    expect(valueOf(value)).toBe(100);
    expect(solver.hasConstraint(constraint)).toBe(true);

    solver.removeConstraint(constraint);
    expect(solver.hasConstraint(constraint)).toBe(false);
    solver.addConstraint(value.eq(0));
    updateValues(solver.fetchChanges());
    expect(valueOf(value)).toBe(0);
  });

  it("supports ergonomic free-function expressions", () => {
    const solver = new Solver();
    const left = new Variable("left");
    const right = new Variable("right");
    const width = new Variable("width");

    solver.addConstraints([
      eq(left, 0),
      eq(right.minus(left), width),
      ge(width, 10),
      le(width, 100),
      eq(width, 42, STRONG),
    ]);

    expect(solver.getValue(left)).toBe(0);
    expect(solver.getValue(right)).toBe(42);
    expect(solver.getValue(width)).toBe(42);
  });

  it("updates edit variables incrementally", () => {
    const solver = new Solver();
    const windowWidth = new Variable("windowWidth");
    const left = new Variable("left");
    const right = new Variable("right");

    solver.addConstraints([
      left.eq(0),
      right.eq(windowWidth),
      right.minus(left).ge(0),
    ]);
    solver.addEditVariable(windowWidth, STRONG);
    expect(solver.hasEditVariable(windowWidth)).toBe(true);

    solver.suggestValue(windowWidth, 300);
    expect(solver.getValue(windowWidth)).toBe(300);
    expect(solver.getValue(right)).toBe(300);

    solver.suggestValue(windowWidth, 75);
    expect(solver.getValue(windowWidth)).toBe(75);
    expect(solver.getValue(right)).toBe(75);

    solver.removeEditVariable(windowWidth);
    expect(solver.hasEditVariable(windowWidth)).toBe(false);
  });

  it("reports duplicate, unknown, and invalid operations with typed errors", () => {
    const solver = new Solver();
    const value = new Variable("value");
    const constraint = value.eq(1);

    solver.addConstraint(constraint);
    expect(() => solver.addConstraint(constraint)).toThrow(DuplicateConstraintError);
    expect(() => solver.removeConstraint(value.eq(1))).toThrow(UnknownConstraintError);
    expect(() => solver.addConstraint(value.eq(2))).toThrow(UnsatisfiableConstraintError);

    const edit = new Variable("edit");
    expect(() => solver.suggestValue(edit, 1)).toThrow(UnknownEditVariableError);
    expect(() => solver.addEditVariable(edit, REQUIRED)).toThrow(BadRequiredStrengthError);
    solver.addEditVariable(edit, STRONG);
    expect(() => solver.addEditVariable(edit, STRONG)).toThrow(DuplicateEditVariableError);
  });

  it("resets to an empty reusable solver", () => {
    const solver = new Solver();
    const value = new Variable("value");
    solver.addConstraint(value.eq(10));
    expect(solver.getValue(value)).toBe(10);

    solver.reset();
    expect(solver.getValue(value)).toBe(0);
    solver.addConstraint(value.eq(20));
    expect(solver.getValue(value)).toBe(20);
  });

  it("clips and composes strengths like the reference implementation", () => {
    expect(strength.create(1, 2, 3, 4)).toBe(4_008_012);
    expect(strength.clip(-1)).toBe(0);
    expect(strength.clip(Number.POSITIVE_INFINITY)).toBe(REQUIRED);
    expect(eq(new Variable("clipped"), 0, Number.POSITIVE_INFINITY).strength).toBe(REQUIRED);
  });

  it("solves a compressed two-box layout with a medium ratio constraint", () => {
    const solver = new Solver();
    const windowWidth = new Variable("windowWidth");
    const box1Left = new Variable("box1Left");
    const box1Right = new Variable("box1Right");
    const box2Left = new Variable("box2Left");
    const box2Right = new Variable("box2Right");

    solver.addConstraints([
      windowWidth.ge(0),
      box1Left.eq(0),
      box2Right.eq(windowWidth),
      box2Left.ge(box1Right),
      box1Left.le(box1Right),
      box2Left.le(box2Right),
      box1Right.minus(box1Left).eq(50, WEAK),
      box2Right.minus(box2Left).eq(100, WEAK),
    ]);
    solver.addEditVariable(windowWidth, STRONG);
    solver.suggestValue(windowWidth, 75);
    solver.addConstraint(
      box1Right.minus(box1Left).divide(50).eq(
        box2Right.minus(box2Left).divide(100),
        strength.MEDIUM,
      ),
    );

    expect(round(solver.getValue(box1Right))).toBe(25);
    expect(round(solver.getValue(box2Left))).toBe(25);
    expect(round(solver.getValue(box2Right))).toBe(75);
  });
});
