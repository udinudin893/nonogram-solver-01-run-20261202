// Nonogram solver — make.fun nonogram-solver-01-run-20261202.
//
// One program, one run, ten instances. Reads /input/<id>/puzzle.txt and
// writes /output/<id>/solution.txt for each instance.
//
// Method (implemented from scratch here): exact line solving by counting
// dynamic programming over block placements, constraint propagation to a
// fixed point, then depth-first search branching on the most constrained
// line's placements (or, when a line has many placements, on its best
// splitting cell). A deterministic work budget — counted in DP cells, never
// in wall-clock time — is shared across the ten instances, so two runs of
// this program write byte-identical outputs. If the budget runs out on an
// instance, a best-effort grid in the required format is still written.
//
// Node 22, standard library only, no network, no clock reads.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const INPUT_DIR: string = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const STATS: boolean = process.env.NONOGRAM_STATS === '1';

// ---------------------------------------------------------------------------
// Work budget. One unit is roughly one DP cell of a line solve. The whole
// run is budgeted by work, never by the clock, so the output is
// deterministic. Calibrated locally: the practice set solves in well under
// this; the cap only binds on unexpectedly hard final-set instances.
// ---------------------------------------------------------------------------
const TOTAL_WORK_BUDGET: number = 400_000_000;
const RESERVE_PER_INSTANCE: number = 20_000_000;
const MIN_INSTANCE_BUDGET: number = 2_000_000;
const PLACEMENT_BRANCH_MAX: number = 24;
const PROBE_MAX: number = 6;
const FULL_PROBE_UNKNOWN_MAX: number = 500;
const FULL_PROBE_MAX_PASSES: number = 12;
const ROOT_PROBE_WORK_CAP: number = 60_000_000;
const ROOT_PROBE_MIN_FORCE: number = 5;
const COUNT_CAP: number = 64;

class BudgetExhausted extends Error {
  constructor() {
    super('work budget exhausted');
  }
}

interface Budget {
  work: number;
  limit: number;
}

function charge(budget: Budget, amount: number): void {
  budget.work += amount;
  if (budget.work > budget.limit) throw new BudgetExhausted();
}

// ---------------------------------------------------------------------------
// Puzzle parsing.
// puzzle.txt: "<width> <height>", then one line of block lengths per row
// (top to bottom), then one per column (left to right); an empty clue is
// written "0".
// ---------------------------------------------------------------------------
interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines: string[] = text.split('\n');
  const head: string[] = lines[0].trim().split(/\s+/);
  const width: number = Number(head[0]);
  const height: number = Number(head[1]);
  const clue = (line: string): number[] => {
    const t: string = line.trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y] ?? '0'));
  const cols: number[][] = [];
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x] ?? '0'));
  return { width, height, rows, cols };
}

// ---------------------------------------------------------------------------
// Exact line solver.
//
// For a line of n cells with clues c[0..k-1] and known values v (-1 unknown,
// 0 empty, 1 filled), count placements with two DP tables in each direction:
//
//   CA[i][j]: ways to place the first j blocks inside cells [0..i) ending
//             in a gap (cell i-1 empty, or i == 0).
//   CB[i][j]: ways to place the first j blocks inside cells [0..i) with
//             block j-1 ending exactly at cell i-1.
//   CC[i][j]: ways to place blocks j..k-1 inside cells [i..n) starting in a
//             gap (cell i empty, or i == n).
//   CD[i][j]: ways to place blocks j..k-1 inside cells [i..n) with block j
//             starting exactly at cell i.
//
// Counts are kept as float64 numbers: a 70-cell line can have up to ~1e20
// consistent placements, far beyond an integer counter's useful range, and
// the search heuristic needs their relative sizes (which line is most
// constrained, which cell splits most evenly). Float64 holds them with
// ample precision for ordering, and plain addition keeps the DP fast.
// Counts saturate at COUNT_SAT, far above any real count here. A cell is
// forced filled when every consistent placement fills it, forced empty
// when every consistent placement leaves it empty. Feasibility is a
// count above zero.
// ---------------------------------------------------------------------------

interface LineSolve {
  ok: boolean;
  forced: Int8Array; // -1 unknown, 0 empty, 1 filled
  count: number; // consistent placements, capped at COUNT_CAP
  logCount: number; // log of the consistent-placement count (0 when none)
}

const COUNT_SAT: number = 1e30;

const countAdd = (a: number, b: number): number => {
  const s: number = a + b;
  return s > COUNT_SAT ? COUNT_SAT : s;
};

const isFeasible = (x: number): boolean => x > 0;

// Scratch buffers, sized for the largest line the competition draws
// (70 cells, at most ~35 blocks). solveLine is always called sequentially,
// so one shared set is enough.
const MAX_N: number = 80;
const MAX_K: number = 40;
const CA: Float64Array = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const CB: Float64Array = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const CC: Float64Array = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const CD: Float64Array = new Float64Array((MAX_N + 1) * (MAX_K + 1));
const zeroPref: Int32Array = new Int32Array(MAX_N + 1);

function solveLine(vals: Int8Array, clues: number[], budget: Budget): LineSolve {
  const n: number = vals.length;
  const k: number = clues.length;
  const stride: number = k + 1;
  charge(budget, (n + 1) * stride);
  const forced: Int8Array = new Int8Array(n).fill(-1);

  // Prefix counts of known-empty cells, for O(1) "can this span be filled".
  zeroPref[0] = 0;
  for (let i = 0; i < n; i++) zeroPref[i + 1] = zeroPref[i] + (vals[i] === 0 ? 1 : 0);
  const canFill = (a: number, b: number): boolean => zeroPref[b + 1] - zeroPref[a] === 0;

  if (k === 0) {
    for (let i = 0; i < n; i++) {
      if (vals[i] === 1) return { ok: false, forced, count: 0, logCount: 0 };
    }
    forced.fill(0);
    return { ok: true, forced, count: 1, logCount: 0 };
  }

  CA.fill(0, 0, (n + 1) * stride);
  CB.fill(0, 0, (n + 1) * stride);
  CC.fill(0, 0, (n + 1) * stride);
  CD.fill(0, 0, (n + 1) * stride);

  // Forward tables.
  CA[0] = 1;
  for (let i = 1; i <= n; i++) {
    CA[i * stride] = vals[i - 1] !== 1 ? CA[(i - 1) * stride] : 0;
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= k; j++) {
      // Gap state: previous prefix (either state) plus one empty cell.
      const prev: number =
        vals[i - 1] !== 1
          ? countAdd(CA[(i - 1) * stride + j], CB[(i - 1) * stride + j])
          : 0;
      CA[i * stride + j] = prev;
      // Block state: block j-1 ends exactly at i-1.
      const c: number = clues[j - 1];
      if (i >= c && canFill(i - c, i - 1)) {
        CB[i * stride + j] = i - c === 0 ? (j === 1 ? 1 : 0) : CA[(i - c) * stride + (j - 1)];
      }
    }
  }

  // Backward tables.
  CC[n * stride + k] = 1;
  for (let i = n - 1; i >= 0; i--) {
    CC[i * stride + k] = vals[i] !== 1 ? CC[(i + 1) * stride + k] : 0;
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let j = k - 1; j >= 0; j--) {
      const next: number =
        vals[i] !== 1
          ? countAdd(CC[(i + 1) * stride + j], CD[(i + 1) * stride + j])
          : 0;
      CC[i * stride + j] = next;
      const c: number = clues[j];
      if (i + c <= n && canFill(i, i + c - 1)) {
        CD[i * stride + j] = i + c === n ? (j === k - 1 ? 1 : 0) : CC[(i + c) * stride + (j + 1)];
      }
    }
  }

  const totalCount: number = countAdd(CA[n * stride + k], CB[n * stride + k]);
  if (!isFeasible(totalCount)) return { ok: false, forced, count: 0, logCount: 0 };
  const total: number = totalCount > COUNT_CAP ? COUNT_CAP : Math.round(totalCount);
  const totalLog: number = Math.log(totalCount);

  // For each block j, the starts s where block j can sit, as a prefix sum,
  // so "does some placement of block j cover cell p" is O(1).
  const startPref: Int32Array = new Int32Array(k * (n + 2));
  for (let j = 0; j < k; j++) {
    const c: number = clues[j];
    const base: number = j * (n + 2);
    let acc: number = 0;
    for (let s = 0; s <= n - c; s++) {
      let good: boolean = canFill(s, s + c - 1);
      if (good) {
        if (s === 0) good = j === 0;
        else good = isFeasible(CA[s * stride + j]);
      }
      if (good) {
        if (s + c === n) good = j === k - 1;
        else good = isFeasible(CC[(s + c) * stride + (j + 1)]);
      }
      if (good) acc++;
      startPref[base + s + 1] = acc;
    }
    for (let s = n - c + 1; s <= n; s++) startPref[base + s + 1] = acc;
  }

  for (let p = 0; p < n; p++) {
    // A known cell is forced to its own value; only unknown cells need the
    // placement test (and the test itself never contradicts a known cell:
    // filledPossible already requires the covering span to be fillable,
    // emptyPossible the prefix/suffix to be placeable around p).
    if (vals[p] === 1) {
      forced[p] = 1;
      continue;
    }
    if (vals[p] === 0) {
      forced[p] = 0;
      continue;
    }
    let filledPossible: boolean = false;
    for (let j = 0; j < k && !filledPossible; j++) {
      const c: number = clues[j];
      const lo: number = Math.max(0, p - c + 1);
      const hi: number = Math.min(p, n - c);
      if (hi < lo) continue;
      const base: number = j * (n + 2);
      if (startPref[base + hi + 1] - startPref[base + lo] > 0) filledPossible = true;
    }
    let emptyPossible: boolean = false;
    for (let j = 0; j <= k && !emptyPossible; j++) {
      const pre: number = countAdd(CA[p * stride + j], CB[p * stride + j]);
      if (!isFeasible(pre)) continue;
      const suf: number = countAdd(CC[(p + 1) * stride + j], CD[(p + 1) * stride + j]);
      if (isFeasible(suf)) emptyPossible = true;
    }
    if (filledPossible && !emptyPossible) forced[p] = 1;
    else if (emptyPossible && !filledPossible) forced[p] = 0;
    else if (!filledPossible && !emptyPossible)
      return { ok: false, forced, count: 0, logCount: 0 };
  }
  return { ok: true, forced, count: total, logCount: totalLog };
}

// Split counts for one cell, from the tables solveLine just built: how many
// consistent placements fill cell p, and how many leave it empty. Used only
// to pick a good branching cell, so the caller must invoke it right after
// solveLine on the same line (shared scratch buffers). Zero on a side means
// no placement takes it.
function splitCounts(vals: Int8Array, clues: number[], p: number): [number, number] {
  const n: number = vals.length;
  const k: number = clues.length;
  const stride: number = k + 1;
  let filled: number = 0;
  for (let j = 0; j < k; j++) {
    const c: number = clues[j];
    for (let s = Math.max(0, p - c + 1); s <= Math.min(p, n - c); s++) {
      if (zeroPref[s + c] - zeroPref[s] !== 0) continue;
      let pre: number;
      if (s === 0) pre = j === 0 ? 1 : 0;
      else pre = CA[s * stride + j];
      if (!isFeasible(pre)) continue;
      let suf: number;
      if (s + c === n) suf = j === k - 1 ? 1 : 0;
      else suf = CC[(s + c) * stride + (j + 1)];
      if (!isFeasible(suf)) continue;
      filled = countAdd(filled, Math.min(COUNT_SAT, pre * suf));
    }
  }
  let empty: number = 0;
  for (let j = 0; j <= k; j++) {
    const pre: number = countAdd(CA[p * stride + j], CB[p * stride + j]);
    if (!isFeasible(pre)) continue;
    const suf: number = countAdd(CC[(p + 1) * stride + j], CD[(p + 1) * stride + j]);
    if (!isFeasible(suf)) continue;
    empty = countAdd(empty, Math.min(COUNT_SAT, pre * suf));
  }
  return [filled, empty];
}

// Split counts of a cell on the line PERPENDICULAR to the branch line: given
// a cell (x, y) and whether the branch line is a row, solve the crossing
// line (the column when the branch line is a row, else the row) and return
// the (filled, empty) split counts for that cell on it. Used to score a
// branch cell by the JOINT row+column space: a cell whose row and column
// are both constrained is far more constrained than a cell on one tight
// line whose crossing line is loose.
function crossSplit(
  state: SolverState,
  g: Grid,
  cell: RankedCell,
  branchIsRow: boolean,
  budget: Budget,
): [number, number] {
  const { puzzle } = state;
  const { width: w, height: h } = puzzle;
  const vals: Int8Array = new Int8Array(branchIsRow ? h : w);
  let clues: number[];
  let p: number;
  if (branchIsRow) {
    for (let y = 0; y < h; y++) vals[y] = g.cells[y * w + cell.x];
    clues = puzzle.cols[cell.x];
    p = cell.y;
  } else {
    for (let x = 0; x < w; x++) vals[x] = g.cells[cell.y * w + x];
    clues = puzzle.rows[cell.y];
    p = cell.x;
  }
  const res: LineSolve = solveLine(vals, clues, budget);
  if (!res.ok) return [0, 0];
  return splitCounts(vals, clues, p, budget);
}

// ---------------------------------------------------------------------------
// Grid + propagation.
// ---------------------------------------------------------------------------

interface Grid {
  cells: Int8Array; // -1 unknown, 0 empty, 1 filled; row-major
  unknown: number;
}

const UNKNOWN: number = -1;

function newGrid(width: number, height: number): Grid {
  return { cells: new Int8Array(width * height).fill(UNKNOWN), unknown: width * height };
}

function cloneGrid(g: Grid): Grid {
  return { cells: g.cells.slice(), unknown: g.unknown };
}

interface SolverState {
  puzzle: Puzzle;
  rowCount: Float64Array; // log placements of each row at the last solve, NaN = stale
  colCount: Float64Array;
  rowUnknown: Int32Array;
  colUnknown: Int32Array;
}

function newState(puzzle: Puzzle): SolverState {
  return {
    puzzle,
    rowCount: new Float64Array(puzzle.height).fill(Number.NaN),
    colCount: new Float64Array(puzzle.width).fill(Number.NaN),
    rowUnknown: new Int32Array(puzzle.height).fill(puzzle.width),
    colUnknown: new Int32Array(puzzle.width).fill(puzzle.height),
  };
}

// Solve one row of the grid in place into `line`; solve one column likewise.
function readRow(g: Grid, w: number, y: number, line: Int8Array): void {
  for (let x = 0; x < w; x++) line[x] = g.cells[y * w + x];
}

function readCol(g: Grid, w: number, x: number, line: Int8Array): void {
  for (let y = 0; y < g.cells.length / w; y++) line[y] = g.cells[y * w + x];
}

// Propagate from the seeded dirty lines until a fixed point.
// Returns false on contradiction. Applies every forced cell it finds and
// keeps the state's per-line counts and unknown tallies current.
function propagate(
  state: SolverState,
  g: Grid,
  budget: Budget,
  seedRows: number[],
  seedCols: number[],
): boolean {
  const { puzzle } = state;
  const { width: w, height: h } = puzzle;
  const rowDirty: Uint8Array = new Uint8Array(h);
  const colDirty: Uint8Array = new Uint8Array(w);
  const queue: number[] = []; // row y -> y; col x -> h + x
  for (const y of seedRows) {
    if (!rowDirty[y]) {
      rowDirty[y] = 1;
      queue.push(y);
    }
  }
  for (const x of seedCols) {
    if (!colDirty[x]) {
      colDirty[x] = 1;
      queue.push(h + x);
    }
  }
  const line: Int8Array = new Int8Array(Math.max(w, h));
  while (queue.length > 0) {
    const id: number = queue.pop() as number;
    if (id < h) {
      const y: number = id;
      rowDirty[y] = 0;
      readRow(g, w, y, line);
      const sub: Int8Array = line.subarray(0, w);
      const res: LineSolve = solveLine(sub, puzzle.rows[y], budget);
      if (!res.ok) return false;
      state.rowCount[y] = res.logCount;
      for (let x = 0; x < w; x++) {
        if (res.forced[x] !== -1 && g.cells[y * w + x] === UNKNOWN) {
          g.cells[y * w + x] = res.forced[x];
          g.unknown--;
          state.rowUnknown[y]--;
          state.colUnknown[x]--;
          if (!colDirty[x]) {
            colDirty[x] = 1;
            queue.push(h + x);
          }
        }
      }
    } else {
      const x: number = id - h;
      colDirty[x] = 0;
      readCol(g, w, x, line);
      const sub: Int8Array = line.subarray(0, h);
      const res: LineSolve = solveLine(sub, puzzle.cols[x], budget);
      if (!res.ok) return false;
      state.colCount[x] = res.logCount;
      for (let y = 0; y < h; y++) {
        if (res.forced[y] !== -1 && g.cells[y * w + x] === UNKNOWN) {
          g.cells[y * w + x] = res.forced[y];
          g.unknown--;
          state.rowUnknown[y]--;
          state.colUnknown[x]--;
          if (!rowDirty[y]) {
            rowDirty[y] = 1;
            queue.push(y);
          }
        }
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Search.
// ---------------------------------------------------------------------------

// All consistent placements of one line, as full line assignments.
// Returns null when there are more than `cap` of them.
function enumeratePlacements(
  vals: Int8Array,
  clues: number[],
  cap: number,
  budget: Budget,
): Int8Array[] | null {
  const n: number = vals.length;
  const k: number = clues.length;
  const out: Int8Array[] = [];
  const cur: Int8Array = new Int8Array(n);
  // Prefix counts of known-filled cells, for O(1) "can this span be empty".
  const onePref: Int32Array = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) onePref[i + 1] = onePref[i] + (vals[i] === 1 ? 1 : 0);
  const canEmpty = (a: number, b: number): boolean => onePref[b + 1] - onePref[a] === 0;

  function rec(pos: number, j: number): boolean {
    // A block that ends exactly at the line's end leaves pos one past it;
    // clamp so the tail checks below stay in range.
    if (pos > n) pos = n;
    // Place blocks j..k-1 at or after pos. cur[pos..] is filled in as we go.
    if (j === k) {
      // Rest must be empty: a filled cell in the tail kills this path only.
      if (!canEmpty(pos, n - 1)) return false;
      for (let i = pos; i < n; i++) {
        if (vals[i] === 1) return false;
        cur[i] = 0;
      }
      out.push(cur.slice());
      return out.length > cap;
    }
    const c: number = clues[j];
    // Latest start: leave room for the remaining blocks.
    let minTail: number = 0;
    for (let t = j + 1; t < k; t++) minTail += clues[t] + 1;
    const lastStart: number = n - c - minTail;
    for (let s = pos; s <= lastStart; s++) {
      charge(budget, 1);
      if (s > pos && !canEmpty(pos, s - 1)) break;
      if (vals[s - 1] === 1 && s > 0) {
        // Separator cell before the block is filled: this start is invalid,
        // but a later start may still work only if the gap can be empty;
        // since vals[s-1] is filled, no later start with pos <= s-1 works
        // either when s-1 >= pos... a later start s' > s leaves s-1 in the
        // gap, which must be empty, so it fails too.
        if (s - 1 >= pos) break;
      }
      let okSpan: boolean = true;
      for (let i = s; i < s + c; i++) {
        if (vals[i] === 0) {
          okSpan = false;
          break;
        }
      }
      if (!okSpan) continue;
      if (s + c < n && vals[s + c] === 1) continue; // separator after block
      for (let i = pos; i < s; i++) cur[i] = 0;
      for (let i = s; i < s + c; i++) cur[i] = 1;
      if (s + c < n) cur[s + c] = 0; // separator after the block
      const stop: boolean = rec(s + c + 1, j + 1);
      if (stop) return true;
    }
    return false;
  }

  rec(0, 0);
  return out.length > cap ? null : out;
}

// Pick the branching line: the line with the fewest consistent placements
// (at least 2, compared in log space so huge counts still discriminate),
// preferring the one with the fewest unknown cells.
const LOG_TWO: number = Math.log(2);
function pickBranchLine(
  state: SolverState,
): { isRow: boolean; index: number; logCount: number } | null {
  const { puzzle } = state;
  let best: { isRow: boolean; index: number; logCount: number } | null = null;
  let bestUnknown: number = Number.POSITIVE_INFINITY;
  for (let y = 0; y < puzzle.height; y++) {
    const c: number = state.rowCount[y];
    if (Number.isFinite(c) && c >= LOG_TWO && state.rowUnknown[y] > 0) {
      if (
        best === null ||
        c < best.logCount ||
        (c === best.logCount && state.rowUnknown[y] < bestUnknown)
      ) {
        best = { isRow: true, index: y, logCount: c };
        bestUnknown = state.rowUnknown[y];
      }
    }
  }
  for (let x = 0; x < puzzle.width; x++) {
    const c: number = state.colCount[x];
    if (Number.isFinite(c) && c >= LOG_TWO && state.colUnknown[x] > 0) {
      if (
        best === null ||
        c < best.logCount ||
        (c === best.logCount && state.colUnknown[x] < bestUnknown)
      ) {
        best = { isRow: false, index: x, logCount: c };
        bestUnknown = state.colUnknown[x];
      }
    }
  }
  return best;
}

// Ranked unknown cells of a line for probing/branching: the unknown cell
// whose forced filled/empty split is most even first. Computed from the DP
// tables solveLine builds for this line, so callers must use the ranking
// before any other solveLine call (shared scratch buffers).
interface RankedCell {
  x: number;
  y: number;
  filled: number; // placements filling this cell
  empty: number; // placements leaving it empty
}

function rankBranchCells(
  g: Grid,
  state: SolverState,
  isRow: boolean,
  index: number,
  budget: Budget,
): RankedCell[] {
  const { puzzle } = state;
  const { width: w } = puzzle;
  const line: Int8Array = new Int8Array(Math.max(w, puzzle.height));
  let clues: number[];
  let n: number;
  if (isRow) {
    readRow(g, w, index, line);
    clues = puzzle.rows[index];
    n = w;
  } else {
    readCol(g, w, index, line);
    clues = puzzle.cols[index];
    n = puzzle.height;
  }
  const sub: Int8Array = line.subarray(0, n);
  // Rebuild the tables for this line (solveLine is idempotent here).
  solveLine(sub, clues, budget);
  const ranked: RankedCell[] = [];
  for (let p = 0; p < n; p++) {
    if (sub[p] !== UNKNOWN) continue;
    const [filled, empty] = splitCounts(sub, clues, p);
    ranked.push({
      x: isRow ? p : index,
      y: isRow ? index : p,
      filled,
      empty,
    });
  }
  // Most even split first (the filled/empty ratio closest to 1), then the
  // larger of the two sides, then lowest position: fully deterministic.
  // filled/empty are placement counts.
  ranked.sort((a, b) => {
    const ra: number =
      a.filled > 0 && a.empty > 0
        ? Math.min(a.filled, a.empty) / Math.max(a.filled, a.empty)
        : 0;
    const rb: number =
      b.filled > 0 && b.empty > 0
        ? Math.min(b.filled, b.empty) / Math.max(b.filled, b.empty)
        : 0;
    if (rb !== ra) return rb - ra;
    const ma: number = Math.min(a.filled, a.empty);
    const mb: number = Math.min(b.filled, b.empty);
    if (mb !== ma) return mb - ma;
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x;
  });
  return ranked;
}

// Try one value for one cell on a copy: propagate and return the child, or
// null when the value contradicts.
function tryCell(
  state: SolverState,
  g: Grid,
  cell: RankedCell,
  value: number,
  budget: Budget,
): { grid: Grid; state: SolverState } | null {
  const { width: w } = state.puzzle;
  const child: Grid = cloneGrid(g);
  const childState: SolverState = cloneState(state);
  child.cells[cell.y * w + cell.x] = value;
  child.unknown--;
  childState.rowUnknown[cell.y]--;
  childState.colUnknown[cell.x]--;
  if (!propagate(childState, child, budget, [cell.y], [cell.x])) return null;
  return { grid: child, state: childState };
}

function applyPlacementToGrid(
  g: Grid,
  state: SolverState,
  isRow: boolean,
  index: number,
  placement: Int8Array,
): { rows: number[]; cols: number[] } {
  const { puzzle } = state;
  const { width: w } = puzzle;
  const rows: number[] = [];
  const cols: number[] = [];
  const seenR: Uint8Array = new Uint8Array(puzzle.height);
  const seenC: Uint8Array = new Uint8Array(puzzle.width);
  if (isRow) {
    const y: number = index;
    for (let x = 0; x < w; x++) {
      if (g.cells[y * w + x] === UNKNOWN) {
        g.cells[y * w + x] = placement[x];
        g.unknown--;
        state.rowUnknown[y]--;
        state.colUnknown[x]--;
        if (!seenC[x]) {
          seenC[x] = 1;
          cols.push(x);
        }
      }
    }
    if (!seenR[y]) rows.push(y);
  } else {
    const x: number = index;
    for (let y = 0; y < puzzle.height; y++) {
      if (g.cells[y * w + x] === UNKNOWN) {
        g.cells[y * w + x] = placement[y];
        g.unknown--;
        state.rowUnknown[y]--;
        state.colUnknown[x]--;
        if (!seenR[y]) {
          seenR[y] = 1;
          rows.push(y);
        }
      }
    }
    if (!seenC[x]) cols.push(x);
  }
  return { rows, cols };
}

// One full probing pass: try every unknown cell both ways; a value that
// contradicts forces the other. Returns the number of cells forced, or -1
// on contradiction.
function probePass(state: SolverState, g: Grid, budget: Budget): number {
  const { puzzle } = state;
  const { width: w, height: h } = puzzle;
  const cell: RankedCell = { x: 0, y: 0, filled: 0, empty: 0 };
  let forced: number = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (g.cells[y * w + x] !== UNKNOWN) continue;
      cell.x = x;
      cell.y = y;
      const tFilled: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        1,
        budget,
      );
      const tEmpty: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        0,
        budget,
      );
      if (tFilled === null && tEmpty === null) return -1;
      if (tFilled === null || tEmpty === null) {
        const value: number = tFilled === null ? 0 : 1;
        g.cells[y * w + x] = value;
        g.unknown--;
        state.rowUnknown[y]--;
        state.colUnknown[x]--;
        if (!propagate(state, g, budget, [y], [x])) return -1;
        forced++;
      }
    }
  }
  return forced;
}

// Full probing to a fixed point: repeat passes until one forces nothing.
// Returns false on contradiction. Only cheap enough once the unknown
// count is small, so callers gate it on that.
function probeFull(state: SolverState, g: Grid, budget: Budget): boolean {
  for (let pass = 0; pass < FULL_PROBE_MAX_PASSES; pass++) {
    const forced: number = probePass(state, g, budget);
    if (forced < 0) return false;
    if (forced === 0) return true;
  }
  return true;
}

// Depth-first search. The grid is already propagated on entry.
// Returns a solved grid, or null when no solution exists under this node.
//
// Each iteration first probes the most-constrained line's best-split cells:
// a value that contradicts forces the other value without branching (the
// probing step that makes hard puzzles tractable). Only when no probe
// forces a cell does the search branch — on the line's placements when
// there are few, else on the best probed cell, most-likely value first.
// Forcing restarts the loop in the same frame, so deep probe chains cannot
// grow the call stack; only real branches recurse.
function dfs(state: SolverState, g: Grid, budget: Budget): Grid | null {
  const { puzzle } = state;
  const { width: w, height: h } = puzzle;
  charge(budget, 1);
  while (true) {
    if (g.unknown === 0) return g;

    // Deep nodes have few unknowns left: full probing is cheap there and
    // either finishes the grid or prunes a wrong branch early.
    if (g.unknown <= FULL_PROBE_UNKNOWN_MAX) {
      if (!probeFull(state, g, budget)) return null;
      if (g.unknown === 0) return g;
    }

    const branch: { isRow: boolean; index: number; logCount: number } | null =
      pickBranchLine(state);
    if (branch === null) return null; // unsolved, yet no line can branch: stuck

    // Probing phase on the branch line's best-split cells.
    const ranked: RankedCell[] = rankBranchCells(g, state, branch.isRow, branch.index, budget);
    let bestCand: {
      cell: RankedCell;
      filled: { grid: Grid; state: SolverState };
      empty: { grid: Grid; state: SolverState };
      jointF: number;
      jointE: number;
    } | null = null;
    // Every cell probed without a contradiction is a branch candidate.
    // Score each by the JOINT row+column space: log(row split) + log(cross
    // split) per value, and take the cell whose WORST value is smallest.
    // A cell on one tight line whose crossing line is loose is a weak
    // branch; a cell tight in both directions prunes far more.
    const cands: {
      cell: RankedCell;
      filled: { grid: Grid; state: SolverState };
      empty: { grid: Grid; state: SolverState };
      joint: number;
      jointF: number;
      jointE: number;
    }[] = [];
    let forced: boolean = false;
    const attempts: number = Math.min(PROBE_MAX, ranked.length);
    for (let a = 0; a < attempts; a++) {
      const cell: RankedCell = ranked[a];
      const tFilled: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        1,
        budget,
      );
      const tEmpty: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        0,
        budget,
      );
      if (tFilled === null && tEmpty === null) return null; // no solution here
      if (tFilled === null || tEmpty === null) {
        // One value contradicts: the other is forced. Apply it here and
        // restart the loop on the updated grid.
        const value: number = tFilled === null ? 0 : 1;
        g.cells[cell.y * w + cell.x] = value;
        g.unknown--;
        state.rowUnknown[cell.y]--;
        state.colUnknown[cell.x]--;
        if (!propagate(state, g, budget, [cell.y], [cell.x])) return null;
        forced = true;
        break;
      }
      const [xF, xE] = crossSplit(state, g, cell, branch.isRow, budget);
      const jointF: number =
        Math.log(Math.max(cell.filled, 1e-300)) + Math.log(Math.max(xF, 1e-300));
      const jointE: number =
        Math.log(Math.max(cell.empty, 1e-300)) + Math.log(Math.max(xE, 1e-300));
      cands.push({
        cell,
        filled: tFilled,
        empty: tEmpty,
        joint: Math.max(jointF, jointE),
        jointF,
        jointE,
      });
    }
    if (forced) continue;
    if (cands.length > 0) {
      cands.sort((a, b) => {
        if (a.joint !== b.joint) return a.joint - b.joint;
        if (a.cell.y !== b.cell.y) return a.cell.y - b.cell.y;
        return a.cell.x - b.cell.x;
      });
      bestCand = cands[0];
    }

    // Branching phase. Prefer the line's placements when there are few;
    // otherwise branch on the best probed cell (most-likely value first).
    // When probing produced no candidate (probing off, or the ranked list
    // was empty), build one from the best-ranked cell directly.
    if (bestCand === null && ranked.length > 0) {
      const cell: RankedCell = ranked[0];
      const tFilled: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        1,
        budget,
      );
      const tEmpty: { grid: Grid; state: SolverState } | null = tryCell(
        state,
        g,
        cell,
        0,
        budget,
      );
      if (tFilled === null && tEmpty === null) return null;
      if (tFilled === null || tEmpty === null) {
        const value: number = tFilled === null ? 0 : 1;
        g.cells[cell.y * w + cell.x] = value;
        g.unknown--;
        state.rowUnknown[cell.y]--;
        state.colUnknown[cell.x]--;
        if (!propagate(state, g, budget, [cell.y], [cell.x])) return null;
        continue;
      }
      bestCand = {
        cell,
        filled: tFilled,
        empty: tEmpty,
        jointF: Math.log(Math.max(cell.filled, 1e-300)),
        jointE: Math.log(Math.max(cell.empty, 1e-300)),
      };
    }

    if (branch.logCount <= Math.log(PLACEMENT_BRANCH_MAX + 0.5)) {
      const line: Int8Array = new Int8Array(Math.max(w, h));
      let clues: number[];
      let n: number;
      if (branch.isRow) {
        readRow(g, w, branch.index, line);
        clues = puzzle.rows[branch.index];
        n = w;
      } else {
        readCol(g, w, branch.index, line);
        clues = puzzle.cols[branch.index];
        n = h;
      }
      const placements: Int8Array[] | null = enumeratePlacements(
        line.subarray(0, n),
        clues,
        PLACEMENT_BRANCH_MAX,
        budget,
      );
      if (placements !== null) {
        for (const placement of placements) {
          const child: Grid = cloneGrid(g);
          // Clone the parent's per-line counts and tallies: lines whose
          // cells did not change keep counts that are still valid, and
          // propagate re-solves exactly the lines the branch touched.
          const childState: SolverState = cloneState(state);
          const seeds: { rows: number[]; cols: number[] } = applyPlacementToGrid(
            child,
            childState,
            branch.isRow,
            branch.index,
            placement,
          );
          if (!propagate(childState, child, budget, seeds.rows, seeds.cols)) continue;
          const solved: Grid | null = dfs(childState, child, budget);
          if (solved !== null) return solved;
        }
        return null;
      }
      // Enumeration overflowed the cap: fall through to cell branching.
    }

    if (bestCand !== null) {
      const order: { grid: Grid; state: SolverState }[] =
        bestCand.jointF >= bestCand.jointE
          ? [bestCand.filled, bestCand.empty]
          : [bestCand.empty, bestCand.filled];
      for (const child of order) {
        const solved: Grid | null = dfs(child.state, child.grid, budget);
        if (solved !== null) return solved;
      }
      return null;
    }
    return null;
  }
}

// Clone a state's per-line counts and unknown tallies. Counts stay valid
// for lines whose cells did not change; propagate re-solves the rest.
function cloneState(state: SolverState): SolverState {
  return {
    puzzle: state.puzzle,
    rowCount: state.rowCount.slice(),
    colCount: state.colCount.slice(),
    rowUnknown: state.rowUnknown.slice(),
    colUnknown: state.colUnknown.slice(),
  };
}

// Solve one puzzle inside its work budget. Always returns a grid in the
// required format: the true solution when found, else the best-effort
// partial grid with unknowns written as empty.
function solvePuzzle(puzzle: Puzzle, budget: Budget): { grid: Grid; solved: boolean } {
  const { width: w, height: h } = puzzle;
  const allRows: number[] = [];
  for (let y = 0; y < h; y++) allRows.push(y);
  const allCols: number[] = [];
  for (let x = 0; x < w; x++) allCols.push(x);
  const g: Grid = newGrid(w, h);
  const state: SolverState = newState(puzzle);
  try {
    if (!propagate(state, g, budget, allRows, allCols)) {
      return { grid: g, solved: false };
    }
    if (g.unknown === 0) return { grid: g, solved: true };
    // Root probing: on a large grid that propagation barely dents, full
    // probing passes can cascade (each forced cell unlocks more) and shrink
    // the core dramatically before any branching. A pass that forces almost
    // nothing is unproductive, so stop then; cap the total probing work.
    if (g.unknown > FULL_PROBE_UNKNOWN_MAX) {
      const probeStart: number = budget.work;
      for (let pass = 0; pass < FULL_PROBE_MAX_PASSES; pass++) {
        if (budget.work - probeStart > ROOT_PROBE_WORK_CAP) break;
        const before: number = g.unknown;
        const forced: number = probePass(state, g, budget);
        if (forced < 0) return { grid: g, solved: false };
        if (g.unknown === 0) return { grid: g, solved: true };
        if (before - g.unknown < ROOT_PROBE_MIN_FORCE) break;
      }
    }
    const solved: Grid | null = dfs(state, g, budget);
    if (solved !== null) return { grid: solved, solved: true };
    return { grid: g, solved: false };
  } catch (e) {
    if (e instanceof BudgetExhausted) return { grid: g, solved: false };
    throw e;
  }
}

function gridToText(g: Grid, w: number, h: number): string {
  const lines: string[] = [];
  for (let y = 0; y < h; y++) {
    let row: string = '';
    for (let x = 0; x < w; x++) row += g.cells[y * w + x] === 1 ? '#' : '.';
    lines.push(row);
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Main: solve i001..i010 in one run, sharing one deterministic work budget.
// ---------------------------------------------------------------------------

function main(): void {
  const ids: string[] = [];
  try {
    for (const name of readdirSync(INPUT_DIR)) {
      if (/^i\d{3}$/.test(name)) ids.push(name);
    }
  } catch {
    // No input directory: nothing to answer; still exit 0 with no outputs.
  }
  ids.sort();
  const total: Budget = { work: 0, limit: TOTAL_WORK_BUDGET };
  let remaining: number = ids.length;
  for (const id of ids) {
    const path: string = join(INPUT_DIR, id, 'puzzle.txt');
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      remaining--;
      continue;
    }
    const puzzle: Puzzle = parsePuzzle(text);
    // This instance may spend what is left minus a reserve for each instance
    // still to come, but never less than the minimum.
    const cap: number = Math.max(
      MIN_INSTANCE_BUDGET,
      total.limit - total.work - (remaining - 1) * RESERVE_PER_INSTANCE,
    );
    const budget: Budget = { work: 0, limit: Math.min(cap, total.limit - total.work) };
    const { grid, solved } = solvePuzzle(puzzle, budget);
    total.work += budget.work;
    if (STATS) {
      console.error(
        `${id} ${puzzle.width}x${puzzle.height} solved=${solved} work=${budget.work} total=${total.work}`,
      );
    }
    const outDir: string = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'solution.txt'), gridToText(grid, puzzle.width, puzzle.height));
    remaining--;
  }
}

const isEntryPoint: boolean =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) main();

export { parsePuzzle, solveLine, solvePuzzle, gridToText, enumeratePlacements, BudgetExhausted };
