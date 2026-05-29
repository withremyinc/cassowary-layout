export const REQUIRED = 1_001_001_000;
export const STRONG = 1_000_000;
export const MEDIUM = 1_000;
export const WEAK = 1;

/** Utilities and standard constants for Cassowary constraint strengths. */
export const strength = {
  REQUIRED,
  STRONG,
  MEDIUM,
  WEAK,
  /**
   * Creates a strength from strong, medium, and weak components, multiplied by weight.
   */
  create(a: number, b: number, c: number, weight: number): number {
    return (
      clampComponent(a * weight) * 1_000_000 +
      clampComponent(b * weight) * 1_000 +
      clampComponent(c * weight)
    );
  },
  /** Clips a strength to the legal Cassowary range. */
  clip(value: number): number {
    return Math.min(REQUIRED, Math.max(0, value));
  },
} as const;

function clampComponent(value: number): number {
  return Math.min(1_000, Math.max(0, value));
}

export const RelationalOperator = {
  LessOrEqual: "<=",
  Equal: "==",
  GreaterOrEqual: ">=",
} as const;

export type RelationalOperator =
  (typeof RelationalOperator)[keyof typeof RelationalOperator];

export type LinearExpressionLike = number | Variable | Term | Expression;

let nextVariableId = 0;

/**
 * Identifies a variable for the constraint solver.
 *
 * Variables are unique by identity. Keep the returned object and reuse it in
 * expressions, constraints, edit-variable calls, and value lookups.
 */
export class Variable {
  readonly id: number;
  readonly name?: string;

  constructor(name?: string) {
    this.id = nextVariableId++;
    if (name !== undefined) {
      this.name = name;
    }
  }

  plus(value: LinearExpressionLike): Expression {
    return Expression.from(this).plus(value);
  }

  minus(value: LinearExpressionLike): Expression {
    return Expression.from(this).minus(value);
  }

  times(coefficient: number): Term {
    return new Term(this, coefficient);
  }

  divide(divisor: number): Term {
    return new Term(this, 1 / divisor);
  }

  neg(): Term {
    return new Term(this, -1);
  }

  eq(rhs: LinearExpressionLike = 0, constraintStrength = REQUIRED): Constraint {
    return eq(this, rhs, constraintStrength);
  }

  le(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return le(this, rhs, constraintStrength);
  }

  ge(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return ge(this, rhs, constraintStrength);
  }

  equals(other: Variable): boolean {
    return this.id === other.id;
  }

  toString(): string {
    return this.name ?? `v${this.id}`;
  }
}

/** Creates a new unique solver variable. */
export function variable(name?: string): Variable {
  return new Variable(name);
}

/** A variable multiplied by a coefficient. */
export class Term {
  readonly variable: Variable;
  readonly coefficient: number;

  constructor(variable: Variable, coefficient = 1) {
    this.variable = variable;
    this.coefficient = coefficient;
  }

  plus(value: LinearExpressionLike): Expression {
    return Expression.from(this).plus(value);
  }

  minus(value: LinearExpressionLike): Expression {
    return Expression.from(this).minus(value);
  }

  times(coefficient: number): Term {
    return new Term(this.variable, this.coefficient * coefficient);
  }

  divide(divisor: number): Term {
    return new Term(this.variable, this.coefficient / divisor);
  }

  neg(): Term {
    return new Term(this.variable, -this.coefficient);
  }

  eq(rhs: LinearExpressionLike = 0, constraintStrength = REQUIRED): Constraint {
    return eq(this, rhs, constraintStrength);
  }

  le(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return le(this, rhs, constraintStrength);
  }

  ge(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return ge(this, rhs, constraintStrength);
  }

  toString(): string {
    return `${this.coefficient}*${this.variable.toString()}`;
  }
}

/**
 * A linear combination of variables plus a constant.
 *
 * Instances are immutable from the public API: arithmetic methods return a new
 * expression instead of changing the receiver.
 */
export class Expression {
  readonly terms: readonly Term[];
  readonly constant: number;

  constructor(terms: readonly Term[] = [], constant = 0) {
    this.terms = [...terms];
    this.constant = constant;
  }

  static constant(value: number): Expression {
    return new Expression([], value);
  }

  static term(term: Term): Expression {
    return new Expression([term], 0);
  }

  static variable(variable: Variable): Expression {
    return new Expression([new Term(variable, 1)], 0);
  }

  static from(value: LinearExpressionLike): Expression {
    if (typeof value === "number") {
      return Expression.constant(value);
    }
    if (value instanceof Expression) {
      return value.clone();
    }
    if (value instanceof Term) {
      return Expression.term(value);
    }
    return Expression.variable(value);
  }

  clone(): Expression {
    return new Expression(this.terms, this.constant);
  }

  plus(value: LinearExpressionLike): Expression {
    if (typeof value === "number") {
      return new Expression(this.terms, this.constant + value);
    }
    if (value instanceof Expression) {
      return new Expression([...this.terms, ...value.terms], this.constant + value.constant);
    }
    if (value instanceof Term) {
      return new Expression([...this.terms, value], this.constant);
    }
    return new Expression([...this.terms, new Term(value, 1)], this.constant);
  }

  minus(value: LinearExpressionLike): Expression {
    if (typeof value === "number") {
      return new Expression(this.terms, this.constant - value);
    }
    if (value instanceof Expression) {
      return new Expression(
        [...this.terms, ...value.terms.map((term) => term.neg())],
        this.constant - value.constant,
      );
    }
    if (value instanceof Term) {
      return new Expression([...this.terms, value.neg()], this.constant);
    }
    return new Expression([...this.terms, new Term(value, -1)], this.constant);
  }

  times(coefficient: number): Expression {
    return new Expression(
      this.terms.map((term) => term.times(coefficient)),
      this.constant * coefficient,
    );
  }

  divide(divisor: number): Expression {
    return this.times(1 / divisor);
  }

  neg(): Expression {
    return this.times(-1);
  }

  eq(rhs: LinearExpressionLike = 0, constraintStrength = REQUIRED): Constraint {
    return eq(this, rhs, constraintStrength);
  }

  le(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return le(this, rhs, constraintStrength);
  }

  ge(rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
    return ge(this, rhs, constraintStrength);
  }

  toString(): string {
    const parts = this.terms.map((term) => term.toString());
    if (this.constant !== 0 || parts.length === 0) {
      parts.push(String(this.constant));
    }
    return parts.join(" + ");
  }
}

/**
 * A Cassowary constraint, represented internally as `expression operator 0`.
 * Use `eq`, `le`, `ge`, or the matching expression methods for ergonomic code.
 */
export class Constraint {
  readonly expression: Expression;
  readonly operator: RelationalOperator;
  readonly strength: number;

  constructor(expression: LinearExpressionLike, operator: RelationalOperator, constraintStrength = REQUIRED) {
    this.expression = Expression.from(expression);
    this.operator = operator;
    this.strength = strength.clip(constraintStrength);
  }
}

export function term(variable: Variable, coefficient = 1): Term {
  return new Term(variable, coefficient);
}

export function expression(value: LinearExpressionLike): Expression {
  return Expression.from(value);
}

export function eq(lhs: LinearExpressionLike, rhs: LinearExpressionLike = 0, constraintStrength = REQUIRED): Constraint {
  return new Constraint(Expression.from(lhs).minus(rhs), RelationalOperator.Equal, constraintStrength);
}

export function le(lhs: LinearExpressionLike, rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
  return new Constraint(Expression.from(lhs).minus(rhs), RelationalOperator.LessOrEqual, constraintStrength);
}

export function ge(lhs: LinearExpressionLike, rhs: LinearExpressionLike, constraintStrength = REQUIRED): Constraint {
  return new Constraint(Expression.from(lhs).minus(rhs), RelationalOperator.GreaterOrEqual, constraintStrength);
}
