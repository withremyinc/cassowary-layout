import {
  BadRequiredStrengthError,
  DuplicateConstraintError,
  DuplicateEditVariableError,
  InternalSolverError,
  UnknownConstraintError,
  UnknownEditVariableError,
  UnsatisfiableConstraintError,
} from "./errors";
import {
  Constraint,
  Expression,
  RelationalOperator,
  REQUIRED,
  Term,
  Variable,
  strength,
} from "./model";

const EPSILON = 1e-8;

function nearZero(value: number): boolean {
  return value < 0 ? -value < EPSILON : value < EPSILON;
}

function normalizeZero(value: number): number {
  return nearZero(value) ? 0 : value;
}

const SymbolType = {
  Invalid: 0,
  External: 1,
  Slack: 2,
  Error: 3,
  Dummy: 4,
} as const;

type SymbolType = (typeof SymbolType)[keyof typeof SymbolType];
type SymbolKey = number;

const INVALID_SYMBOL: SymbolKey = 0;

function makeSymbol(id: number, type: SymbolType): SymbolKey {
  return id * 8 + type;
}

function symbolType(symbol: SymbolKey): SymbolType {
  return (symbol % 8) as SymbolType;
}

interface Tag {
  marker: SymbolKey;
  other: SymbolKey;
}

interface EditInfo {
  tag: Tag;
  constraint: Constraint;
  constant: number;
  /**
   * The value at which the underlying tableau was last actually flushed and
   * pivoted. When a flush is satisfied via a cache hit, the tableau is left
   * stale and `tableauValue` lags `constant`; the next real (cache-miss)
   * flush computes `pendingDelta = constant - tableauValue` to bring the
   * tableau forward in one shot from wherever it really is.
   */
  tableauValue: number;
  /**
   * Marker delta accumulated since the last basis flush. Restricted-row
   * feasibility checks must use `marker_constant_basis + pendingDelta`.
   */
  pendingDelta: number;
  markerRows: SymbolKey[];
  markerCoefficients: number[];
  markerRestricted: boolean[];
}

interface VarData {
  variable: Variable;
  value: number;
  symbol: SymbolKey;
  referenceCount: number;
}

/**
 * Bump allocator dispensing fixed-size 320-byte chunks for the default
 * (capacity = 16) CellMap layout. One slab is 64 chunks (~20 KB). A typical
 * Solver build of 30-100 constraints fits in 1-2 slabs, replacing 60-200
 * individual ArrayBuffer allocations with 1-2.
 *
 * Chunks are layout-compatible with what `CellMap` would otherwise allocate
 * itself: `[slotSymbols Int32(16) | slotOrderIndex Int32(16) | orderSymbols
 * Int32(16) | orderCoefficients Float64(16)]` for a total of 320 bytes.
 *
 * If a CellMap outgrows its initial chunk it falls back to standalone
 * ArrayBuffer allocation; the arena slot is left in place (wasted) until the
 * Solver is reset or garbage collected. This is acceptable because most rows
 * in real layout problems never exceed 16 cells.
 */
class RowArena {
  private static readonly CHUNK_BYTES = 320;
  private static readonly SLAB_CHUNKS = 64;
  private static readonly SLAB_BYTES = RowArena.CHUNK_BYTES * RowArena.SLAB_CHUNKS;

  private currentBuffer: ArrayBuffer | null = null;
  private offset = 0;

  alloc16Chunk(): { buffer: ArrayBuffer; offset: number } {
    if (this.currentBuffer === null || this.offset + RowArena.CHUNK_BYTES > RowArena.SLAB_BYTES) {
      this.currentBuffer = new ArrayBuffer(RowArena.SLAB_BYTES);
      this.offset = 0;
    }
    const buffer = this.currentBuffer;
    const offset = this.offset;
    this.offset += RowArena.CHUNK_BYTES;
    return { buffer, offset };
  }

  reset(): void {
    this.currentBuffer = null;
    this.offset = 0;
  }
}

/**
 * Open-addressed hash map specialised for `SymbolKey -> number` row cells.
 *
 * Uses parallel `Int32Array` (slot symbols, where 0 means empty) and
 * `Float64Array` (slot coefficients), with linear probing and a Knuth
 * multiplicative hash. `Map<number, number>` was the dominant cost in profile
 * data; this layout keeps cells in cache-friendly typed arrays and lets
 * `insertRow` iterate over compact insertion-ordered arrays.
 *
 * Symbol 0 (`INVALID_SYMBOL`) is never stored as a cell key; it is used as the
 * sentinel for empty slots.
 */
class CellMap {
  private readonly initialMask: number;
  private mask: number;
  private size = 0;
  private slotSymbols: Int32Array;
  /** `slot index -> position in orderSymbols`. */
  private slotOrderIndex: Int32Array;
  /** Insertion-ordered live entries. -1 marks a tombstone after a deletion. */
  orderSymbols: Int32Array;
  orderCoefficients: Float64Array;
  orderLength = 0;
  private tombstones = 0;

  constructor(initialCapacity = 16, arena?: RowArena) {
    let capacity = 1;
    while (capacity < initialCapacity) {
      capacity <<= 1;
    }
    this.initialMask = capacity - 1;
    this.mask = capacity - 1;
    if (capacity === 16 && arena !== undefined) {
      // Fast path: claim a 320-byte chunk from the arena (one slab
      // allocation amortized across many rows). Layout matches the
      // standalone case below exactly.
      const chunk = arena.alloc16Chunk();
      this.slotSymbols = new Int32Array(chunk.buffer, chunk.offset, 16);
      this.slotOrderIndex = new Int32Array(chunk.buffer, chunk.offset + 64, 16);
      this.orderSymbols = new Int32Array(chunk.buffer, chunk.offset + 128, 16);
      this.orderCoefficients = new Float64Array(chunk.buffer, chunk.offset + 192, 16);
      return;
    }
    // Standalone allocation (no arena, or non-default capacity).
    // Layout: slot pair shares one ArrayBuffer, order pair shares another.
    const buffer = new ArrayBuffer(capacity * (4 * 3 + 8));
    this.slotSymbols = new Int32Array(buffer, 0, capacity);
    this.slotOrderIndex = new Int32Array(buffer, capacity * 4, capacity);
    this.orderSymbols = new Int32Array(buffer, capacity * 8, capacity);
    this.orderCoefficients = new Float64Array(buffer, capacity * 12, capacity);
  }

  get length(): number {
    return this.size;
  }

  isEmpty(): boolean {
    return this.size === 0;
  }

  has(symbol: SymbolKey): boolean {
    return this.findSlot(symbol) >= 0;
  }

  get(symbol: SymbolKey): number | undefined {
    const slot = this.findSlot(symbol);
    if (slot < 0) {
      return undefined;
    }
    return this.orderCoefficients[this.slotOrderIndex[slot]!]!;
  }

  set(symbol: SymbolKey, coefficient: number): void {
    const slot = this.findInsertionSlot(symbol);
    if (this.slotSymbols[slot] === symbol) {
      this.orderCoefficients[this.slotOrderIndex[slot]!] = coefficient;
      return;
    }
    this.slotSymbols[slot] = symbol;
    const index = this.orderLength;
    if (index === this.orderSymbols.length) {
      this.growOrder();
    }
    this.slotOrderIndex[slot] = index;
    this.orderSymbols[index] = symbol;
    this.orderCoefficients[index] = coefficient;
    this.orderLength = index + 1;
    this.size += 1;
    if ((this.size << 1) > this.mask) {
      this.rehash((this.mask + 1) * 2);
    }
  }

  /**
   * Add `delta` to the existing coefficient, or insert it if the symbol is
   * not yet present and the value is non-negligible. Single slot probe even
   * for the not-present path; specialised for the `insertRow` hot loop where
   * most cells already exist in the destination row.
   */
  addOrSet(symbol: SymbolKey, delta: number): void {
    const slot = this.findInsertionSlot(symbol);
    if (this.slotSymbols[slot] === symbol) {
      const orderIndex = this.slotOrderIndex[slot]!;
      const updated = this.orderCoefficients[orderIndex]! + delta;
      if (updated < 0 ? -updated < EPSILON : updated < EPSILON) {
        this.orderSymbols[orderIndex] = -1;
        this.size -= 1;
        this.tombstones += 1;
        this.shiftBackSlot(slot);
        if (this.tombstones > this.size && this.tombstones >= 64) {
          this.compact();
        }
      } else {
        this.orderCoefficients[orderIndex] = updated;
      }
      return;
    }
    if (delta < 0 ? -delta < EPSILON : delta < EPSILON) {
      return;
    }
    this.slotSymbols[slot] = symbol;
    const index = this.orderLength;
    if (index === this.orderSymbols.length) {
      this.growOrder();
    }
    this.slotOrderIndex[slot] = index;
    this.orderSymbols[index] = symbol;
    this.orderCoefficients[index] = delta;
    this.orderLength = index + 1;
    this.size += 1;
    if ((this.size << 1) > this.mask) {
      this.rehash((this.mask + 1) * 2);
    }
  }

  /**
   * Add `delta` to the existing coefficient if the symbol is present.
   *
   * Returns `true` if the symbol existed (and was either updated or removed
   * because the new value is near-zero). Returns `false` if the symbol is not
   * present, leaving the map untouched.
   *
   * Combines the get + set/delete into a single slot probe; specialised for
   * the `insertRow` hot loop.
   */
  addTo(symbol: SymbolKey, delta: number): boolean {
    const slot = this.findSlot(symbol);
    if (slot < 0) {
      return false;
    }
    const orderIndex = this.slotOrderIndex[slot]!;
    const updated = this.orderCoefficients[orderIndex]! + delta;
    if (updated < 0 ? -updated < EPSILON : updated < EPSILON) {
      this.orderSymbols[orderIndex] = -1;
      this.size -= 1;
      this.tombstones += 1;
      this.shiftBackSlot(slot);
      if (this.tombstones > this.size && this.tombstones >= 64) {
        this.compact();
      }
    } else {
      this.orderCoefficients[orderIndex] = updated;
    }
    return true;
  }

  /** Single-probe get-and-delete. Returns the previous coefficient, or undefined if absent. */
  take(symbol: SymbolKey): number | undefined {
    const slot = this.findSlot(symbol);
    if (slot < 0) {
      return undefined;
    }
    const orderIndex = this.slotOrderIndex[slot]!;
    const coefficient = this.orderCoefficients[orderIndex]!;
    this.orderSymbols[orderIndex] = -1;
    this.size -= 1;
    this.tombstones += 1;
    this.shiftBackSlot(slot);
    if (this.tombstones > this.size && this.tombstones >= 64) {
      this.compact();
    }
    return coefficient;
  }

  delete(symbol: SymbolKey): boolean {
    const slot = this.findSlot(symbol);
    if (slot < 0) {
      return false;
    }
    const orderIndex = this.slotOrderIndex[slot]!;
    this.orderSymbols[orderIndex] = -1;
    this.size -= 1;
    this.tombstones += 1;
    this.shiftBackSlot(slot);

    if (this.tombstones > this.size && this.tombstones >= 64) {
      this.compact();
    }
    return true;
  }

  /** Bulk multiply every live cell coefficient by `coefficient`. */
  scaleAll(coefficient: number): void {
    const orderSymbols = this.orderSymbols;
    const orderCoefficients = this.orderCoefficients;
    const orderLength = this.orderLength;
    for (let i = 0; i < orderLength; i += 1) {
      if (orderSymbols[i]! >= 0) {
        orderCoefficients[i] = orderCoefficients[i]! * coefficient;
      }
    }
  }

  /** Double the order arrays (Int32 + Float64 share one ArrayBuffer). */
  private growOrder(): void {
    const newCapacity = this.orderSymbols.length * 2;
    const buffer = new ArrayBuffer(newCapacity * 4 + newCapacity * 8);
    const symbols = new Int32Array(buffer, 0, newCapacity);
    symbols.set(this.orderSymbols);
    this.orderSymbols = symbols;
    const coefficients = new Float64Array(buffer, newCapacity * 4, newCapacity);
    coefficients.set(this.orderCoefficients);
    this.orderCoefficients = coefficients;
  }

  /** Rebuild slot table at a new capacity, dropping tombstones from order arrays. */
  private rehash(capacity: number): void {
    this.compactOrder();
    this.mask = capacity - 1;
    const slotBuffer = new ArrayBuffer(capacity * 4 * 2);
    this.slotSymbols = new Int32Array(slotBuffer, 0, capacity);
    this.slotOrderIndex = new Int32Array(slotBuffer, capacity * 4, capacity);
    const orderSymbols = this.orderSymbols;
    const slotSymbols = this.slotSymbols;
    const slotOrderIndex = this.slotOrderIndex;
    const mask = this.mask;
    const orderLength = this.orderLength;
    for (let i = 0; i < orderLength; i += 1) {
      const symbol = orderSymbols[i]!;
      let slot = this.hash(symbol) & mask;
      while (slotSymbols[slot] !== 0) {
        slot = (slot + 1) & mask;
      }
      slotSymbols[slot] = symbol;
      slotOrderIndex[slot] = i;
    }
  }

  /** Linear-probing deletion shift so probes still terminate at empties. */
  private shiftBackSlot(slot: number): void {
    const slotSymbols = this.slotSymbols;
    const slotOrderIndex = this.slotOrderIndex;
    const mask = this.mask;
    slotSymbols[slot] = 0;
    let cursor = (slot + 1) & mask;
    let dest = slot;
    while (slotSymbols[cursor] !== 0) {
      const candidate = slotSymbols[cursor]!;
      const ideal = this.hash(candidate) & mask;
      const distanceFromIdeal = (cursor - ideal) & mask;
      const distanceFromDest = (cursor - dest) & mask;
      if (distanceFromIdeal >= distanceFromDest) {
        slotSymbols[dest] = candidate;
        slotOrderIndex[dest] = slotOrderIndex[cursor]!;
        slotSymbols[cursor] = 0;
        dest = cursor;
      }
      cursor = (cursor + 1) & mask;
    }
  }

  private hash(symbol: SymbolKey): number {
    return Math.imul(symbol, 0x9e3779b1) >>> 0;
  }

  private findSlot(symbol: SymbolKey): number {
    if (symbol === 0) {
      return -1;
    }
    const slotSymbols = this.slotSymbols;
    const mask = this.mask;
    let slot = this.hash(symbol) & mask;
    while (true) {
      const occupant = slotSymbols[slot]!;
      if (occupant === 0) {
        return -1;
      }
      if (occupant === symbol) {
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  }

  private findInsertionSlot(symbol: SymbolKey): number {
    const slotSymbols = this.slotSymbols;
    const mask = this.mask;
    let slot = this.hash(symbol) & mask;
    while (true) {
      const occupant = slotSymbols[slot]!;
      if (occupant === 0 || occupant === symbol) {
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  }

  /** Compact only the order arrays. Caller is responsible for slot indices. */
  private compactOrder(): void {
    const orderSymbols = this.orderSymbols;
    const orderCoefficients = this.orderCoefficients;
    let write = 0;
    const orderLength = this.orderLength;
    for (let read = 0; read < orderLength; read += 1) {
      const symbol = orderSymbols[read]!;
      if (symbol < 0) {
        continue;
      }
      if (write !== read) {
        orderSymbols[write] = symbol;
        orderCoefficients[write] = orderCoefficients[read]!;
      }
      write += 1;
    }
    this.orderLength = write;
    this.tombstones = 0;
  }

  /** Drop tombstones from the order arrays and refresh slot order indices. */
  compact(): void {
    this.compactOrder();
    const orderSymbols = this.orderSymbols;
    const slotSymbols = this.slotSymbols;
    const slotOrderIndex = this.slotOrderIndex;
    const mask = this.mask;
    const orderLength = this.orderLength;
    for (let i = 0; i < orderLength; i += 1) {
      const symbol = orderSymbols[i]!;
      let slot = this.hash(symbol) & mask;
      while (slotSymbols[slot] !== symbol) {
        slot = (slot + 1) & mask;
      }
      slotOrderIndex[slot] = i;
    }
  }
}

class Row {
  readonly cells: CellMap;
  constant: number;
  private readonly arena: RowArena | undefined;

  constructor(constant: number, arena?: RowArena) {
    this.constant = constant;
    this.arena = arena;
    this.cells = new CellMap(16, arena);
  }

  clone(): Row {
    const row = new Row(this.constant, this.arena);
    const symbols = this.cells.orderSymbols;
    const coefficients = this.cells.orderCoefficients;
    const length = this.cells.orderLength;
    for (let i = 0; i < length; i += 1) {
      const symbol = symbols[i]!;
      if (symbol >= 0) {
        row.cells.set(symbol, coefficients[i]!);
      }
    }
    return row;
  }

  add(value: number): number {
    this.constant += value;
    return this.constant;
  }

  insertSymbol(symbol: SymbolKey, coefficient: number): void {
    const cells = this.cells;
    const existing = cells.get(symbol);
    if (existing === undefined) {
      if (!nearZero(coefficient)) {
        cells.set(symbol, coefficient);
      }
      return;
    }
    const updated = existing + coefficient;
    if (nearZero(updated)) {
      cells.delete(symbol);
    } else {
      cells.set(symbol, updated);
    }
  }

  insertRow(other: Row, coefficient: number): boolean {
    const constantDiff = other.constant * coefficient;
    this.constant += constantDiff;
    const cells = this.cells;
    const symbols = other.cells.orderSymbols;
    const coefficients = other.cells.orderCoefficients;
    const length = other.cells.orderLength;
    for (let i = 0; i < length; i += 1) {
      const symbol = symbols[i]!;
      if (symbol < 0) {
        continue;
      }
      cells.addOrSet(symbol, coefficients[i]! * coefficient);
    }
    return constantDiff !== 0;
  }

  /**
   * Specialised variant of `insertRow` that assumes the source row has no
   * tombstones in its order arrays. Callers must `compactSource()` (or
   * otherwise know the source is dense) before invoking.
   */
  insertRowDense(other: Row, coefficient: number): boolean {
    const constantDiff = other.constant * coefficient;
    this.constant += constantDiff;
    const cells = this.cells;
    const symbols = other.cells.orderSymbols;
    const coefficients = other.cells.orderCoefficients;
    const length = other.cells.orderLength;
    for (let i = 0; i < length; i += 1) {
      cells.addOrSet(symbols[i]!, coefficients[i]! * coefficient);
    }
    return constantDiff !== 0;
  }

  compactSource(): void {
    this.cells.compact();
  }

  remove(symbol: SymbolKey): void {
    this.cells.delete(symbol);
  }

  removeKnown(symbol: SymbolKey): void {
    this.cells.delete(symbol);
  }

  reverseSign(): void {
    this.constant = -this.constant;
    this.cells.scaleAll(-1);
  }

  solveForSymbol(symbol: SymbolKey): void {
    const coefficient = this.cells.get(symbol);
    if (coefficient === undefined) {
      throw new InternalSolverError("Tried to solve for a symbol that is not in the row.");
    }
    this.cells.delete(symbol);

    const reciprocal = -1 / coefficient;
    this.constant *= reciprocal;
    this.cells.scaleAll(reciprocal);
  }

  solveForSymbols(lhs: SymbolKey, rhs: SymbolKey): void {
    this.insertSymbol(lhs, -1);
    this.solveForSymbol(rhs);
  }

  coefficientFor(symbol: SymbolKey): number {
    return this.cells.get(symbol) ?? 0;
  }

  substitute(symbol: SymbolKey, row: Row): boolean {
    const coefficient = this.cells.get(symbol);
    if (coefficient === undefined) {
      return false;
    }
    return this.substituteKnown(symbol, row, coefficient);
  }

  substituteKnown(symbol: SymbolKey, row: Row, coefficient: number): boolean {
    this.cells.delete(symbol);
    return this.insertRow(row, coefficient);
  }
}

/** Incremental Cassowary constraint solver. */
export class Solver {
  private readonly constraints = new Map<Constraint, Tag>();
  private readonly varData = new Map<number, VarData>();
  /**
   * Dense list of registered VarData, parallel to (sparse) `varData`. Used
   * for fast iteration in `fetchChanges`/piece-capture/varData scan paths so
   * the cost is O(N_real_vars), not O(max_global_variable_id) -- the
   * latter blows up after many short-lived Solver instances share the
   * process-global Variable id counter.
   */
  private readonly varDataList: VarData[] = [];
  private publicChanges: Array<[Variable, number]> = [];
  private readonly rows = new Map<SymbolKey, Row>();
  private readonly rowEntrySymbols: SymbolKey[] = [];
  private readonly rowEntryRows: Array<Row | undefined> = [];
  private readonly rowEntryIndexBySymbol = new Map<SymbolKey, number>();
  private readonly edits = new Map<number, EditInfo>();
  private lastEditVariableId = -1;
  private lastEditInfo: EditInfo | undefined;
  private editMarkerRowsDirty = false;
  private readonly infeasibleRows: SymbolKey[] = [];
  private readonly arena = new RowArena();
  private objective = new Row(0, this.arena);
  private artificial: Row | null = null;
  private idTick = 1;

  private rowFor(symbol: SymbolKey): Row | undefined {
    return this.rows.get(symbol);
  }

  private setRow(symbol: SymbolKey, row: Row): void {
    this.rows.set(symbol, row);
    const index = this.rowEntryIndexBySymbol.get(symbol);
    if (index === undefined) {
      this.rowEntryIndexBySymbol.set(symbol, this.rowEntrySymbols.length);
      this.rowEntrySymbols.push(symbol);
      this.rowEntryRows.push(row);
    } else {
      this.rowEntryRows[index] = row;
    }
    this.markEditMarkerRowsDirty();
  }

  private deleteRow(symbol: SymbolKey): boolean {
    const deleted = this.rows.delete(symbol);
    if (deleted) {
      const index = this.rowEntryIndexBySymbol.get(symbol);
      if (index !== undefined) {
        this.rowEntryRows[index] = undefined;
        this.rowEntryIndexBySymbol.delete(symbol);
      }
      this.markEditMarkerRowsDirty();
    }
    return deleted;
  }

  private clearRows(): void {
    this.rows.clear();
    this.rowEntrySymbols.length = 0;
    this.rowEntryRows.length = 0;
    this.rowEntryIndexBySymbol.clear();
  }

  /** Add several constraints in order. Earlier constraints stay added if a later one throws. */
  addConstraints(constraints: Iterable<Constraint>): void {
    for (const constraint of constraints) {
      this.addConstraint(constraint);
    }
  }

  /** Add a constraint to the solver. */
  addConstraint(constraint: Constraint): void {
    this.flushAllEdits();
    if (this.constraints.has(constraint)) {
      throw new DuplicateConstraintError();
    }

    const { row, tag } = this.createRow(constraint);
    let subject = Solver.chooseSubject(row, tag);

    if (symbolType(subject) === SymbolType.Invalid && Solver.allDummies(row)) {
      if (!nearZero(row.constant)) {
        throw new UnsatisfiableConstraintError();
      }
      subject = tag.marker;
    }

    if (symbolType(subject) === SymbolType.Invalid) {
      if (!this.addWithArtificialVariable(row)) {
        throw new UnsatisfiableConstraintError();
      }
    } else {
      row.solveForSymbol(subject);
      this.substitute(subject, row);
      this.setRow(subject, row);
    }

    this.constraints.set(constraint, tag);
    if (constraint.strength < REQUIRED) {
      // Soft constraints add error variables to the objective; required
      // constraints don't. After substitute() the objective coefficients
      // could only have changed if a soft constraint contributed an error
      // variable that's now non-basic, which can't happen for a fresh
      // required constraint with no error vars in its row.
      this.optimise(this.objective);
    }
  }
  /** Remove a constraint that was previously added. */
  removeConstraint(constraint: Constraint): void {
    this.flushAllEdits();
    const tag = this.constraints.get(constraint);
    if (tag === undefined) {
      throw new UnknownConstraintError();
    }
    this.constraints.delete(constraint);

    this.removeConstraintEffects(constraint, tag);

    if (!this.deleteRow(tag.marker)) {
      const leaving = this.getMarkerLeavingRow(tag.marker);
      if (leaving === null) {
        throw new InternalSolverError("Failed to find leaving row.");
      }
      const [leavingSymbol, row] = leaving;
      row.solveForSymbols(leavingSymbol, tag.marker);
      this.substitute(tag.marker, row);
    }

    this.optimise(this.objective);
    this.releaseConstraintVariables(constraint.expression);
  }

  /** Test whether a constraint has been added to the solver. */
  hasConstraint(constraint: Constraint): boolean {
    return this.constraints.has(constraint);
  }

  /** Register a variable whose value can later be suggested with `suggestValue`. */
  addEditVariable(variable: Variable, editStrength: number): void {
    if (this.edits.has(variable.id)) {
      throw new DuplicateEditVariableError();
    }
    const clippedStrength = strength.clip(editStrength);
    if (clippedStrength === REQUIRED) {
      throw new BadRequiredStrengthError();
    }

    const constraint = new Constraint(new Expression([new Term(variable, 1)], 0), RelationalOperator.Equal, clippedStrength);
    this.addConstraint(constraint);
    const tag = this.constraints.get(constraint);
    if (tag === undefined) {
      throw new InternalSolverError("Edit constraint was not added to the system.");
    }
    const markerCache = this.buildMarkerCache(tag.marker);
    const info: EditInfo = {
      tag,
      constraint,
      constant: 0,
      tableauValue: 0,
      pendingDelta: 0,
      markerRows: markerCache.rows,
      markerCoefficients: markerCache.coefficients,
      markerRestricted: markerCache.restricted,
    };
    this.edits.set(variable.id, info);
    this.lastEditVariableId = variable.id;
    this.lastEditInfo = info;
  }

  /** Remove a previously registered edit variable. */
  removeEditVariable(variable: Variable): void {
    const info = this.edits.get(variable.id);
    if (info === undefined) {
      throw new UnknownEditVariableError();
    }
    this.flushEdit(info);
    this.edits.delete(variable.id);
    if (this.lastEditVariableId === variable.id) {
      this.lastEditVariableId = -1;
      this.lastEditInfo = undefined;
    }
    this.removeConstraint(info.constraint);
  }

  /** Test whether a variable is registered as an edit variable. */
  hasEditVariable(variable: Variable): boolean {
    return this.edits.has(variable.id);
  }

  /**
   * Suggest a new value for an edit variable.
   *
   * Pure-lazy: just records the requested value and tracks the pending delta
   * since the last flush. No tableau pivots happen here. The accumulated work
   * is performed once on the next `flushAllEdits` (triggered by `fetchChanges`,
   * `getValue`, or any structural mutation). For batch edit workloads this
   * collapses N slow-path dual-simplex calls into a single flush.
   */
  suggestValue(variable: Variable, value: number): void {
    let info: EditInfo | undefined;
    if (variable.id === this.lastEditVariableId) {
      info = this.lastEditInfo;
    } else {
      info = this.edits.get(variable.id);
      this.lastEditVariableId = variable.id;
      this.lastEditInfo = info;
    }
    if (info === undefined) {
      throw new UnknownEditVariableError();
    }

    info.constant = value;
  }

  /**
   * Return variable values that changed since the previous `fetchChanges` call.
   * Variables that are not returned should be treated as unchanged.
   */
  fetchChanges(): Array<[Variable, number]> {
    this.flushAllEdits();
    this.publicChanges = [];
    const list = this.varDataList;
    for (let i = 0; i < list.length; i += 1) {
      const data = list[i]!;
      const newValue = normalizeZero(this.rowFor(data.symbol)?.constant ?? 0);
      if (data.value !== newValue) {
        this.publicChanges.push([data.variable, newValue]);
        data.value = newValue;
      }
    }
    return [...this.publicChanges];
  }

  /** Reset the solver to an empty state while keeping the instance reusable. */
  reset(): void {
    this.clearRows();
    this.constraints.clear();
    this.varData.clear();
    this.varDataList.length = 0;
    this.publicChanges = [];
    this.edits.clear();
    this.lastEditVariableId = -1;
    this.lastEditInfo = undefined;
    this.editMarkerRowsDirty = false;
    this.infeasibleRows.length = 0;
    this.arena.reset();
    this.objective = new Row(0, this.arena);
    this.artificial = null;
    this.idTick = 1;
  }

  /** Get the current value for a variable, or zero if it is not in the solver. */
  getValue(variable: Variable): number {
    this.flushAllEdits();
    const data = this.varData.get(variable.id);
    if (data === undefined) {
      return 0;
    }
    return normalizeZero(this.rowFor(data.symbol)?.constant ?? 0);
  }

  private markEditMarkerRowsDirty(): void {
    if (this.edits.size !== 0) {
      this.editMarkerRowsDirty = true;
    }
  }

  private ensureEditMarkerRows(): void {
    if (!this.editMarkerRowsDirty) {
      return;
    }
    for (const info of this.edits.values()) {
      const markerCache = this.buildMarkerCache(info.tag.marker);
      info.markerRows = markerCache.rows;
      info.markerCoefficients = markerCache.coefficients;
      info.markerRestricted = markerCache.restricted;
    }
    this.editMarkerRowsDirty = false;
  }

  private buildMarkerCache(marker: SymbolKey): { rows: SymbolKey[]; coefficients: number[]; restricted: boolean[] } {
    const rows: SymbolKey[] = [];
    const coefficients: number[] = [];
    const restricted: boolean[] = [];
    const rowEntrySymbols = this.rowEntrySymbols;
    const rowEntryRows = this.rowEntryRows;
    for (let i = 0; i < rowEntrySymbols.length; i += 1) {
      const row = rowEntryRows[i];
      if (row !== undefined) {
        const coefficient = row.coefficientFor(marker);
        if (coefficient !== 0) {
          const symbol = rowEntrySymbols[i]!;
          rows.push(symbol);
          coefficients.push(coefficient);
          restricted.push(symbolType(symbol) !== SymbolType.External);
        }
      }
    }
    return { rows, coefficients, restricted };
  }

  private flushAllEdits(): void {
    if (this.edits.size === 0) {
      return;
    }
    let needsFlush = false;
    for (const info of this.edits.values()) {
      if (info.constant !== info.tableauValue) {
        needsFlush = true;
        break;
      }
    }
    if (!needsFlush) {
      return;
    }

    let didFlush = false;
    for (const editInfo of this.edits.values()) {
      const delta = editInfo.constant - editInfo.tableauValue;
      if (delta !== 0) {
        editInfo.pendingDelta = delta;
        this.flushEdit(editInfo);
        editInfo.tableauValue = editInfo.constant;
        didFlush = true;
      }
    }
    if (didFlush) {
      this.dualOptimise();
    }
  }

  private flushEdit(info: EditInfo): void {
    const delta = info.pendingDelta;
    if (delta === 0) {
      return;
    }
    info.pendingDelta = 0;

    const markerRow = this.rowFor(info.tag.marker);
    if (markerRow !== undefined) {
      if (markerRow.add(-delta) < 0) {
        this.infeasibleRows.push(info.tag.marker);
      }
      return;
    }
    const otherRow = this.rowFor(info.tag.other);
    if (otherRow !== undefined) {
      if (otherRow.add(delta) < 0) {
        this.infeasibleRows.push(info.tag.other);
      }
      return;
    }

    this.ensureEditMarkerRows();
    const markerRows = info.markerRows;
    const markerCoefficients = info.markerCoefficients;
    const markerRestricted = info.markerRestricted;
    for (let i = 0; i < markerRows.length; i += 1) {
      const coefficient = markerCoefficients[i]!;
      if (coefficient === 0) {
        continue;
      }
      const symbol = markerRows[i]!;
      const row = this.rowFor(symbol);
      if (row === undefined) {
        continue;
      }
      if (row.add(delta * coefficient) < 0 && markerRestricted[i]) {
        this.infeasibleRows.push(symbol);
      }
    }
  }

  private getVarSymbol(variable: Variable): SymbolKey {
    let data = this.varData.get(variable.id);
    if (data === undefined) {
      const symbol = makeSymbol(this.idTick, SymbolType.External);
      this.idTick += 1;
      data = { variable, value: Number.NaN, symbol, referenceCount: 0 };
      this.varData.set(variable.id, data);
      this.varDataList.push(data);
    }
    data.referenceCount += 1;
    return data.symbol;
  }

  private createRow(constraint: Constraint): { row: Row; tag: Tag } {
    const expression = constraint.expression;
    const row = new Row(expression.constant, this.arena);

    for (const term of expression.terms) {
      if (!nearZero(term.coefficient)) {
        const symbol = this.getVarSymbol(term.variable);
        const existingRow = this.rowFor(symbol);
        if (existingRow !== undefined) {
          row.insertRow(existingRow, term.coefficient);
        } else {
          row.insertSymbol(symbol, term.coefficient);
        }
      }
    }

    let tag: Tag;
    if (
      constraint.operator === RelationalOperator.GreaterOrEqual ||
      constraint.operator === RelationalOperator.LessOrEqual
    ) {
      const coefficient = constraint.operator === RelationalOperator.LessOrEqual ? 1 : -1;
      const slack = makeSymbol(this.idTick, SymbolType.Slack);
      this.idTick += 1;
      row.insertSymbol(slack, coefficient);

      if (constraint.strength < REQUIRED) {
        const error = makeSymbol(this.idTick, SymbolType.Error);
        this.idTick += 1;
        row.insertSymbol(error, -coefficient);
        this.objective.insertSymbol(error, constraint.strength);
        tag = { marker: slack, other: error };
      } else {
        tag = { marker: slack, other: INVALID_SYMBOL };
      }
    } else {
      if (constraint.strength < REQUIRED) {
        const errplus = makeSymbol(this.idTick, SymbolType.Error);
        this.idTick += 1;
        const errminus = makeSymbol(this.idTick, SymbolType.Error);
        this.idTick += 1;
        row.insertSymbol(errplus, -1);
        row.insertSymbol(errminus, 1);
        this.objective.insertSymbol(errplus, constraint.strength);
        this.objective.insertSymbol(errminus, constraint.strength);
        tag = { marker: errplus, other: errminus };
      } else {
        const dummy = makeSymbol(this.idTick, SymbolType.Dummy);
        this.idTick += 1;
        row.insertSymbol(dummy, 1);
        tag = { marker: dummy, other: INVALID_SYMBOL };
      }
    }

    if (row.constant < 0) {
      row.reverseSign();
    }
    return { row, tag };
  }

  private static chooseSubject(row: Row, tag: Tag): SymbolKey {
    const orderSymbols = row.cells.orderSymbols;
    const orderLength = row.cells.orderLength;
    for (let i = 0; i < orderLength; i += 1) {
      const symbol = orderSymbols[i]!;
      if (symbol >= 0 && symbolType(symbol) === SymbolType.External) {
        return symbol;
      }
    }

    if (
      (symbolType(tag.marker) === SymbolType.Slack || symbolType(tag.marker) === SymbolType.Error) &&
      row.coefficientFor(tag.marker) < 0
    ) {
      return tag.marker;
    }

    if (
      (symbolType(tag.other) === SymbolType.Slack || symbolType(tag.other) === SymbolType.Error) &&
      row.coefficientFor(tag.other) < 0
    ) {
      return tag.other;
    }

    return INVALID_SYMBOL;
  }

  private addWithArtificialVariable(row: Row): boolean {
    const artificialSymbol = makeSymbol(this.idTick, SymbolType.Slack);
    this.idTick += 1;
    this.setRow(artificialSymbol, row.clone());
    this.artificial = row.clone();

    this.optimise(this.artificial);
    const success = nearZero(this.artificial.constant);
    this.artificial = null;

    const artificialRow = this.rowFor(artificialSymbol);
    if (artificialRow !== undefined) {
      this.deleteRow(artificialSymbol);
      if (artificialRow.cells.isEmpty()) {
        return success;
      }

      const entering = Solver.anyPivotableSymbol(artificialRow);
      if (symbolType(entering) === SymbolType.Invalid) {
        return false;
      }
      artificialRow.solveForSymbols(artificialSymbol, entering);
      this.substitute(entering, artificialRow);
      this.setRow(entering, artificialRow);
    }

    const rowEntryRows = this.rowEntryRows;
    for (let i = 0; i < rowEntryRows.length; i += 1) {
      rowEntryRows[i]?.remove(artificialSymbol);
    }
    this.objective.remove(artificialSymbol);
    return success;
  }

  private substitute(symbol: SymbolKey, row: Row): void {
    // Compact the source row once. The previous solveForSymbol left a single
    // tombstone in `row.cells`; compacting now lets every dest-row insert use
    // the dense `insertRowDense` path which skips the per-cell tombstone check.
    row.cells.compact();
    const rowEntrySymbols = this.rowEntrySymbols;
    const rowEntryRows = this.rowEntryRows;
    let mutated = false;
    for (let i = 0; i < rowEntrySymbols.length; i += 1) {
      const otherRow = rowEntryRows[i];
      if (otherRow === undefined) {
        continue;
      }
      const coefficient = otherRow.cells.take(symbol);
      if (coefficient === undefined) {
        continue;
      }
      otherRow.insertRowDense(row, coefficient);
      mutated = true;
      const otherSymbol = rowEntrySymbols[i]!;
      if (otherRow.constant < 0 && symbolType(otherSymbol) !== SymbolType.External) {
        this.infeasibleRows.push(otherSymbol);
      }
    }
    if (mutated) {
      this.markEditMarkerRowsDirty();
    }

    this.objective.substitute(symbol, row);
    this.artificial?.substitute(symbol, row);
  }

  private optimise(objective: Row): void {
    for (;;) {
      const entering = Solver.getEnteringSymbol(objective);
      if (symbolType(entering) === SymbolType.Invalid) {
        return;
      }

      const leaving = this.getLeavingRow(entering);
      if (leaving === null) {
        throw new InternalSolverError("The objective is unbounded.");
      }
      const [leavingSymbol, row] = leaving;
      row.solveForSymbols(leavingSymbol, entering);
      this.substitute(entering, row);
      this.setRow(entering, row);
    }
  }

  private dualOptimise(): void {
    while (this.infeasibleRows.length > 0) {
      const leaving = this.infeasibleRows.pop();
      if (leaving === undefined) {
        return;
      }

      const candidateRow = this.rowFor(leaving);
      if (candidateRow === undefined || candidateRow.constant >= 0) {
        continue;
      }
      this.deleteRow(leaving);

      const entering = this.getDualEnteringSymbol(candidateRow);
      if (symbolType(entering) === SymbolType.Invalid) {
        throw new InternalSolverError("Dual optimise failed.");
      }

      candidateRow.solveForSymbols(leaving, entering);
      this.substitute(entering, candidateRow);
      this.setRow(entering, candidateRow);
    }
  }

  private static getEnteringSymbol(objective: Row): SymbolKey {
    const objectiveSymbols = objective.cells.orderSymbols;
    const objectiveCoefficients = objective.cells.orderCoefficients;
    const objectiveLength = objective.cells.orderLength;
    for (let i = 0; i < objectiveLength; i += 1) {
      const symbol = objectiveSymbols[i]!;
      if (symbol < 0) {
        continue;
      }
      const value = objectiveCoefficients[i]!;
      if (symbolType(symbol) !== SymbolType.Dummy && value < 0) {
        return symbol;
      }
    }
    return INVALID_SYMBOL;
  }

  private getDualEnteringSymbol(row: Row): SymbolKey {
    let entering = INVALID_SYMBOL;
    let ratio = Number.POSITIVE_INFINITY;

    const candidateSymbols = row.cells.orderSymbols;
    const candidateCoefficients = row.cells.orderCoefficients;
    const candidateLength = row.cells.orderLength;
    for (let i = 0; i < candidateLength; i += 1) {
      const symbol = candidateSymbols[i]!;
      if (symbol < 0) {
        continue;
      }
      const value = candidateCoefficients[i]!;
      if (value > 0 && symbolType(symbol) !== SymbolType.Dummy) {
        const coefficient = this.objective.coefficientFor(symbol);
        const candidateRatio = coefficient / value;
        if (candidateRatio < ratio) {
          ratio = candidateRatio;
          entering = symbol;
        }
      }
    }
    return entering;
  }

  private static anyPivotableSymbol(row: Row): SymbolKey {
    const pivotSymbols = row.cells.orderSymbols;
    const pivotLength = row.cells.orderLength;
    for (let i = 0; i < pivotLength; i += 1) {
      const symbol = pivotSymbols[i]!;
      if (symbol < 0) {
        continue;
      }
      const type = symbolType(symbol);
      if (type === SymbolType.Slack || type === SymbolType.Error) {
        return symbol;
      }
    }
    return INVALID_SYMBOL;
  }

  private getLeavingRow(entering: SymbolKey): [SymbolKey, Row] | null {
    let ratio = Number.POSITIVE_INFINITY;
    let found: SymbolKey | null = null;
    const rowEntrySymbols = this.rowEntrySymbols;
    const rowEntryRows = this.rowEntryRows;

    for (let i = 0; i < rowEntrySymbols.length; i += 1) {
      const row = rowEntryRows[i];
      if (row === undefined) {
        continue;
      }
      const symbol = rowEntrySymbols[i]!;
      if (symbolType(symbol) !== SymbolType.External) {
        const temp = row.coefficientFor(entering);
        if (temp < 0) {
          const tempRatio = -row.constant / temp;
          if (tempRatio < ratio) {
            ratio = tempRatio;
            found = symbol;
          }
        }
      }
    }

    if (found === null) {
      return null;
    }
    const row = this.rowFor(found);
    if (row === undefined) {
      throw new InternalSolverError("Leaving row disappeared before pivot.");
    }
    this.deleteRow(found);
    return [found, row];
  }

  private getMarkerLeavingRow(marker: SymbolKey): [SymbolKey, Row] | null {
    let r1 = Number.POSITIVE_INFINITY;
    let r2 = Number.POSITIVE_INFINITY;
    let first: SymbolKey | null = null;
    let second: SymbolKey | null = null;
    let third: SymbolKey | null = null;
    const rowEntrySymbols = this.rowEntrySymbols;
    const rowEntryRows = this.rowEntryRows;

    for (let i = 0; i < rowEntrySymbols.length; i += 1) {
      const row = rowEntryRows[i];
      if (row === undefined) {
        continue;
      }
      const symbol = rowEntrySymbols[i]!;
      const coefficient = row.coefficientFor(marker);
      if (coefficient === 0) {
        continue;
      }

      if (symbolType(symbol) === SymbolType.External) {
        third = symbol;
      } else if (coefficient < 0) {
        const ratio = -row.constant / coefficient;
        if (ratio < r1) {
          r1 = ratio;
          first = symbol;
        }
      } else {
        const ratio = row.constant / coefficient;
        if (ratio < r2) {
          r2 = ratio;
          second = symbol;
        }
      }
    }

    const found = first ?? second ?? third;
    if (found === null) {
      return null;
    }

    const row = this.rowFor(found);
    if (row === undefined) {
      throw new InternalSolverError("Marker leaving row disappeared before pivot.");
    }
    this.deleteRow(found);
    return [found, row];
  }

  private removeConstraintEffects(constraint: Constraint, tag: Tag): void {
    // For non-required equalities both markers are errors. Removing both effects
    // matches the original Cassowary/kiwi algorithm and prevents stale objective
    // coefficients after soft equality removal.
    if (symbolType(tag.marker) === SymbolType.Error) {
      this.removeMarkerEffects(tag.marker, constraint.strength);
    }
    if (symbolType(tag.other) === SymbolType.Error) {
      this.removeMarkerEffects(tag.other, constraint.strength);
    }
  }

  private removeMarkerEffects(marker: SymbolKey, markerStrength: number): void {
    const row = this.rowFor(marker);
    if (row !== undefined) {
      this.objective.insertRow(row, -markerStrength);
    } else {
      this.objective.insertSymbol(marker, -markerStrength);
    }
  }

  private static allDummies(row: Row): boolean {
    const dummySymbols = row.cells.orderSymbols;
    const dummyLength = row.cells.orderLength;
    for (let i = 0; i < dummyLength; i += 1) {
      const symbol = dummySymbols[i]!;
      if (symbol < 0) {
        continue;
      }
      if (symbolType(symbol) !== SymbolType.Dummy) {
        return false;
      }
    }
    return true;
  }

  private releaseConstraintVariables(expression: Expression): void {
    for (const term of expression.terms) {
      if (nearZero(term.coefficient)) {
        continue;
      }

      const data = this.varData.get(term.variable.id);
      if (data === undefined) {
        continue;
      }
      data.referenceCount -= 1;
      if (data.referenceCount === 0) {
        this.varData.delete(term.variable.id);
        const idx = this.varDataList.indexOf(data);
        if (idx >= 0) {
          const last = this.varDataList.pop()!;
          if (idx < this.varDataList.length) {
            this.varDataList[idx] = last;
          }
        }
      }
    }
  }
}
