export class CassowaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class DuplicateConstraintError extends CassowaryError {
  constructor() {
    super("The constraint has already been added to this solver.");
  }
}

export class UnsatisfiableConstraintError extends CassowaryError {
  constructor() {
    super("The required constraint cannot be satisfied with the existing constraints.");
  }
}

export class UnknownConstraintError extends CassowaryError {
  constructor() {
    super("The constraint has not been added to this solver.");
  }
}

export class DuplicateEditVariableError extends CassowaryError {
  constructor() {
    super("The variable is already registered as an edit variable.");
  }
}

export class BadRequiredStrengthError extends CassowaryError {
  constructor() {
    super("Edit variables cannot use the REQUIRED strength.");
  }
}

export class UnknownEditVariableError extends CassowaryError {
  constructor() {
    super("The variable is not registered as an edit variable.");
  }
}

export class InternalSolverError extends CassowaryError {
  constructor(message: string) {
    super(`Internal solver error: ${message}`);
  }
}
