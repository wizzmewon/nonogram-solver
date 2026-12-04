// Nonogram solver, written from scratch for the MakeFun nonogram bounty.
// Method: exact DP line solver + constraint propagation + line-placement
// branching search (branch on a whole line's placement, never on one cell
// unless every line has too many placements).
//
// Fully deterministic: the search budget is counted in work units (line
// solves + enumeration steps), never wall-clock time. No clock reads, no
// randomness, no environment-dependent behaviour. Same input always gives
// the same output bytes.
//
// Input : $MAKEFUN_INPUT_DIR/<id>/puzzle.txt (or /input/<id>/puzzle.txt)
// Output: $MAKEFUN_OUTPUT_DIR/<id>/solution.txt (or /output/<id>/solution.txt)
// A solution file is written for EVERY instance, even when the search runs
// out of budget (best-effort grid), so no instance is left unanswered.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Work budget per puzzle, counted in line solves + enumeration steps +
// counting calls. The budget is sized by the puzzle: medium puzzles are
// the ones probing + search can actually finish (the practice 40-50
// puzzles needed up to ~75k work), so they get headroom; the 60-70
// puzzles do not finish even at 1M work, so their budget is capped hard
// to keep the whole set well inside the 60 s wall budget (see
// SESSION_LOG.md). Deterministic: a pure function of width x height.
let budget = 20000;
function budgetFor(w: number, h: number): number {
  const cells = w * h;
  if (cells < 1200) return 20000; // 15-25 and 20-30 a side
  if (cells < 2600) return 250000; // 40-50 a side
  return 40000; // 60-70 a side
}

let work = 0;

interface Puzzle {
  id: string;
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

// ---------------------------------------------------------------------------
// Exact line solver (DP over positions x blocks).
// A line has length n, block lengths b[0..k-1], and known cells
// (0 unknown, 1 filled, 2 empty). Returns whether the line is feasible
// and, for every cell, what is forced (0 = not forced, 1 = filled,
// 2 = empty). A cell is forced exactly when it has the same value in
// every placement consistent with the known cells.
// ---------------------------------------------------------------------------

// Scratch tables, reused across calls (single-threaded, no reentrancy).
const MAXN = 128;
const MAXK = 128;
const F = new Uint8Array((MAXK + 1) * (MAXN + 1));
const B = new Uint8Array((MAXK + 1) * (MAXN + 1));
const KNOWN = new Uint8Array(MAXN);
const FORCED = new Uint8Array(MAXN);
const PREF_FILL = new Int32Array(MAXN + 1);
const PREF_NO_FILL = new Int32Array(MAXN + 1);
const FILLABLE = new Uint8Array(MAXN);
const EMPTYABLE = new Uint8Array(MAXN);

// Placement counting (capped): CF/CB mirror the F/B tables of solveLine
// but count placements instead of deciding feasibility. Used only to pick
// a good branching line/cell; the counts are exact up to CAP_COUNT.
const CAP_COUNT = 1000000;
const CF = new Float64Array((MAXK + 1) * (MAXN + 1));
const CB = new Float64Array((MAXK + 1) * (MAXN + 1));
const FILLCOUNT = new Float64Array(MAXN);

// Placement-count cache: (line, known-pattern hash) -> count. Counts
// only guide branching, never correctness, so a hash collision can only
// pick a worse branch, never a wrong answer. Most lines are untouched
// by a branch, so their counts repeat across nodes.
const COUNT_CACHE = new Map<number, number>();
const COUNT_CACHE_MAX = 100000;
function hashKnown(known: Uint8Array, n: number): number {
  let h = 2166136261;
  for (let i = 0; i < n; i++) {
    h ^= known[i];
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function solveLine(n: number, blocks: number[], known: Uint8Array): { feasible: boolean; forced: Uint8Array } {
  const k = blocks.length;
  for (let i = 0; i < n; i++) {
    PREF_FILL[i + 1] = PREF_FILL[i] + (known[i] === FILLED ? 1 : 0);
    PREF_NO_FILL[i + 1] = PREF_NO_FILL[i] + (known[i] === EMPTY ? 1 : 0);
  }
  const noFilled = (l: number, r: number): boolean => PREF_FILL[r] - PREF_FILL[l] === 0;
  const noEmpty = (l: number, r: number): boolean => PREF_NO_FILL[r] - PREF_NO_FILL[l] === 0;
  const stride = MAXN + 1;
  const at = (j: number, i: number): number => j * stride + i;

  // Forward: F[j][i] = blocks 0..j-1 placed within [0..i), cell i-1 empty (or i==0).
  for (let j = 0; j <= k; j++) for (let i = 0; i <= n; i++) F[at(j, i)] = 0;
  F[at(0, 0)] = 1;
  for (let i = 1; i <= n; i++) F[at(0, i)] = F[at(0, i - 1)] && known[i - 1] !== FILLED ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const b = blocks[j - 1];
    for (let i = 0; i <= n; i++) {
      let ok = 0;
      if (i > 0 && F[at(j, i - 1)] && known[i - 1] !== FILLED) ok = 1; // extend gap
      if (!ok) {
        // block j-1 occupies [s, s+b); separator at s+b consumed -> i = s+b+1
        const sA = i - b - 1;
        if (sA >= 0 && F[at(j - 1, sA)] && noEmpty(sA, sA + b) && known[sA + b] !== FILLED) ok = 1;
        // or block ends exactly at the line end: i == n, s = n-b
        if (!ok && i === n) {
          const sB = i - b;
          if (sB >= 0 && F[at(j - 1, sB)] && noEmpty(sB, n)) ok = 1;
        }
      }
      F[at(j, i)] = ok;
    }
  }

  // Backward: B[j][i] = from state (i cells consumed, j blocks placed,
  // cell i-1 empty or i==0) the line can be completed to (n, k).
  for (let j = 0; j <= k; j++) for (let i = 0; i <= n; i++) B[at(j, i)] = 0;
  B[at(k, n)] = 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = k; j >= 0; j--) {
      let ok = 0;
      if (known[i] !== FILLED && B[at(j, i + 1)]) ok = 1; // gap cell
      if (!ok && j < k) {
        const b = blocks[j];
        if (i + b <= n && noEmpty(i, i + b)) {
          if (i + b === n) ok = B[at(j + 1, n)];
          else if (known[i + b] !== FILLED) ok = B[at(j + 1, i + b + 1)];
        }
      }
      B[at(j, i)] = ok;
    }
  }

  const feasible = B[at(0, 0)] === 1;
  // A cell can be filled exactly when some block of some valid placement
  // covers it: block j starting at s covers [s, s+b[j]). Mark every cell
  // covered by a start s that is reachable (F) and completable (B).
  // A cell can be empty as a gap cell, or as the separator right after a
  // block: the separator of a valid block start is emptyable too.
  for (let p = 0; p < n; p++) { FILLABLE[p] = 0; EMPTYABLE[p] = 0; }
  for (let j = 0; j < k; j++) {
    const b = blocks[j];
    for (let s = 0; s + b <= n; s++) {
      if (!F[at(j, s)] || !noEmpty(s, s + b)) continue;
      let nextOk = 0;
      if (s + b === n) nextOk = B[at(j + 1, n)];
      else if (known[s + b] !== FILLED) nextOk = B[at(j + 1, s + b + 1)];
      if (!nextOk) continue;
      for (let p = s; p < s + b; p++) FILLABLE[p] = 1;
      if (s + b < n) EMPTYABLE[s + b] = 1;
    }
  }
  for (let p = 0; p < n; p++) {
    let canEmpty = EMPTYABLE[p];
    if (!canEmpty) {
      for (let j = 0; j <= k; j++) {
        if (F[at(j, p)] && known[p] !== FILLED && B[at(j, p + 1)]) { canEmpty = 1; break; }
      }
    }
    const canFill = FILLABLE[p];
    FORCED[p] = canFill && !canEmpty ? FILLED : canEmpty && !canFill ? EMPTY : UNKNOWN;
  }
  return { feasible, forced: FORCED };
}

// ---------------------------------------------------------------------------
// Placement counting for one line. countForward returns the number of
// placements consistent with the known cells (capped at CAP_COUNT) and
// fills CF. fillCounts fills FILLCOUNT[p] with the number of placements
// where cell p is filled, and returns the total.
// ---------------------------------------------------------------------------
function countForward(n: number, blocks: number[], known: Uint8Array): number {
  const k = blocks.length;
  for (let i = 0; i < n; i++) {
    PREF_FILL[i + 1] = PREF_FILL[i] + (known[i] === FILLED ? 1 : 0);
    PREF_NO_FILL[i + 1] = PREF_NO_FILL[i] + (known[i] === EMPTY ? 1 : 0);
  }
  const noEmpty = (l: number, r: number): boolean => PREF_NO_FILL[r] - PREF_NO_FILL[l] === 0;
  const stride = MAXN + 1;
  const at = (j: number, i: number): number => j * stride + i;
  work++;
  for (let j = 0; j <= k; j++) for (let i = 0; i <= n; i++) CF[at(j, i)] = 0;
  CF[at(0, 0)] = 1;
  for (let i = 1; i <= n; i++) CF[at(0, i)] = known[i - 1] !== FILLED ? CF[at(0, i - 1)] : 0;
  for (let j = 1; j <= k; j++) {
    const b = blocks[j - 1];
    for (let i = 0; i <= n; i++) {
      let v = 0;
      if (i > 0 && known[i - 1] !== FILLED) v += CF[at(j, i - 1)];
      const sA = i - b - 1;
      if (sA >= 0 && noEmpty(sA, sA + b) && known[sA + b] !== FILLED) v += CF[at(j - 1, sA)];
      if (i === n) {
        const sB = i - b;
        if (sB >= 0 && noEmpty(sB, n)) v += CF[at(j - 1, sB)];
      }
      CF[at(j, i)] = Math.min(CAP_COUNT, v);
    }
  }
  return CF[at(k, n)];
}

function fillCounts(n: number, blocks: number[], known: Uint8Array): number {
  countForward(n, blocks, known);
  const k = blocks.length;
  const stride = MAXN + 1;
  const at = (j: number, i: number): number => j * stride + i;
  const noEmpty = (l: number, r: number): boolean => PREF_NO_FILL[r] - PREF_NO_FILL[l] === 0;
  work++;
  for (let j = 0; j <= k; j++) for (let i = 0; i <= n; i++) CB[at(j, i)] = 0;
  CB[at(k, n)] = 1;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = k; j >= 0; j--) {
      let v = 0;
      if (known[i] !== FILLED) v += CB[at(j, i + 1)];
      if (j < k) {
        const b = blocks[j];
        if (i + b <= n && noEmpty(i, i + b)) {
          if (i + b === n) v += CB[at(j + 1, n)];
          else if (known[i + b] !== FILLED) v += CB[at(j + 1, i + b + 1)];
        }
      }
      CB[at(j, i)] = Math.min(CAP_COUNT, v);
    }
  }
  const total = CF[at(k, n)];
  for (let p = 0; p < n; p++) FILLCOUNT[p] = 0;
  for (let j = 0; j < k; j++) {
    const b = blocks[j];
    for (let s = 0; s + b <= n; s++) {
      if (CF[at(j, s)] === 0 || !noEmpty(s, s + b)) continue;
      let next = 0;
      if (s + b === n) next = CB[at(j + 1, n)];
      else if (known[s + b] !== FILLED) next = CB[at(j + 1, s + b + 1)];
      if (next === 0) continue;
      const ways = Math.min(CAP_COUNT, CF[at(j, s)] * next);
      for (let p = s; p < s + b; p++) FILLCOUNT[p] = Math.min(CAP_COUNT, FILLCOUNT[p] + ways);
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Placement enumeration for one line (used to pick a branching line).
// Returns all full-line patterns consistent with the known cells, or null
// when there are more than `cap` of them. Patterns are Uint8Array(n) of
// FILLED/EMPTY, in lexicographic order of block starts (deterministic).
// ---------------------------------------------------------------------------
function enumeratePlacements(n: number, blocks: number[], known: Uint8Array, cap: number): Uint8Array[] | null {
  const k = blocks.length;
  const out: Uint8Array[] = [];
  const suffixMin = new Int32Array(k + 1);
  suffixMin[k] = 0;
  for (let j = k - 1; j >= 0; j--) suffixMin[j] = suffixMin[j + 1] + blocks[j] + (j + 1 < k ? 1 : 0);
  const pat = new Uint8Array(n).fill(EMPTY);

  const rec = (j: number, start: number): boolean => {
    if (out.length > cap) return false;
    if (j === k) {
      for (let i = start; i < n; i++) if (known[i] === FILLED) return true; // trailing filled cell: invalid
      out.push(pat.slice());
      return out.length <= cap;
    }
    const b = blocks[j];
    const maxStart = n - suffixMin[j];
    for (let s = start; s <= maxStart; s++) {
      let gapOk = true;
      for (let i = start; i < s; i++) if (known[i] === FILLED) { gapOk = false; break; }
      if (!gapOk) break; // a filled cell in the gap blocks every later start too
      let fit = true;
      for (let i = s; i < s + b; i++) if (known[i] === EMPTY) { fit = false; break; }
      if (!fit) continue;
      if (s + b < n && known[s + b] === FILLED) continue; // separator must be empty
      for (let i = s; i < s + b; i++) pat[i] = FILLED;
      work++;
      const keepGoing = rec(j + 1, s + b + 1);
      for (let i = s; i < s + b; i++) pat[i] = EMPTY;
      if (!keepGoing) return false;
    }
    return true;
  };
  rec(0, 0);
  if (out.length > cap) return null;
  return out;
}

// ---------------------------------------------------------------------------
// Propagation: repeatedly solve every line whose cells changed until no
// line changes any more. Returns 'solved' | 'stalled' | 'contradiction'.
// Mutates grid in place. When `seeds` (cell indices) is given, only the
// rows/columns touching those cells start in the queue: the caller
// guarantees the rest of the grid is already at a fixpoint, so only
// lines crossing a changed cell can deduce anything new. This makes both
// DFS nodes and probing cheap: one changed cell re-solves a handful of
// lines instead of the whole grid.
// ---------------------------------------------------------------------------
function propagate(grid: Uint8Array, w: number, h: number, rows: number[][], cols: number[][], seeds: number[] | null = null): string {
  const total = h + w;
  const inQueue = new Uint8Array(total);
  const queue: number[] = [];
  const enqueue = (id: number): void => {
    if (!inQueue[id]) { queue.push(id); inQueue[id] = 1; }
  };
  if (seeds === null) {
    for (let i = 0; i < total; i++) enqueue(i);
  } else {
    for (const cell of seeds) {
      enqueue(Math.floor(cell / w)); // its row
      enqueue(h + (cell % w)); // its column
    }
  }
  let head = 0;
  while (head < queue.length) {
    if (work >= budget) return 'stalled';
    const id = queue[head++];
    inQueue[id] = 0;
    const isRow = id < h;
    const idx = isRow ? id : id - h;
    const n = isRow ? w : h;
    const blocks = isRow ? rows[idx] : cols[idx];
    for (let i = 0; i < n; i++) KNOWN[i] = isRow ? grid[idx * w + i] : grid[i * w + idx];
    work++;
    const { feasible, forced } = solveLine(n, blocks, KNOWN);
    if (!feasible) return 'contradiction';
    for (let i = 0; i < n; i++) {
      if (forced[i] !== UNKNOWN && KNOWN[i] === UNKNOWN) {
        const gi = isRow ? idx * w + i : i * w + idx;
        grid[gi] = forced[i];
        const cross = isRow ? h + i : i;
        if (!inQueue[cross]) { queue.push(cross); inQueue[cross] = 1; }
      }
    }
  }
  for (let i = 0; i < w * h; i++) if (grid[i] === UNKNOWN) return 'stalled';
  return 'solved';
}

// ---------------------------------------------------------------------------
// Depth-first search with line-placement branching. Returns a solved grid
// or null (contradiction or budget spent). Mutates its input grid.
// ---------------------------------------------------------------------------
function search(grid: Uint8Array, w: number, h: number, rows: number[][], cols: number[][], seeds: number[] | null = null): Uint8Array | null {
  const st = propagate(grid, w, h, rows, cols, seeds);
  if (st === 'contradiction') return null;
  if (st === 'solved') return grid;
  if (work >= budget) return null;

  // Pick the line with the fewest placements (>1) using exact DP counts
  // (cheap), enumerating placements only for that one line. Rows first,
  // lowest index first; stop early on a 2-placement line (best possible).
  let bestIsRow = true;
  let bestIdx = -1;
  let bestTotal = Infinity;
  outer: for (let pass = 0; pass < 2; pass++) {
    const isRow = pass === 0;
    const count = isRow ? h : w;
    const n = isRow ? w : h;
    for (let idx = 0; idx < count; idx++) {
      let hasUnknown = false;
      for (let i = 0; i < n; i++) {
        const v = isRow ? grid[idx * w + i] : grid[i * w + idx];
        if (v === UNKNOWN) { hasUnknown = true; break; }
      }
      if (!hasUnknown) continue;
      const blocks = isRow ? rows[idx] : cols[idx];
      for (let i = 0; i < n; i++) KNOWN[i] = isRow ? grid[idx * w + i] : grid[i * w + idx];
      const lineId = isRow ? idx : h + idx;
      const key = lineId * 4294967296 + hashKnown(KNOWN, n);
      let total = COUNT_CACHE.get(key);
      if (total === undefined) {
        total = countForward(n, blocks, KNOWN);
        if (COUNT_CACHE.size >= COUNT_CACHE_MAX) COUNT_CACHE.clear();
        COUNT_CACHE.set(key, total);
      }
      if (total < bestTotal) {
        bestTotal = total;
        bestIsRow = isRow;
        bestIdx = idx;
        if (bestTotal === 2) break outer;
      }
      if (work >= budget) return null;
    }
  }
  if (bestIdx < 0) return null; // stalled implies unknowns exist; unreachable

  const bn = bestIsRow ? w : h;
  const bblocks = bestIsRow ? rows[bestIdx] : cols[bestIdx];
  for (let i = 0; i < bn; i++) KNOWN[i] = bestIsRow ? grid[bestIdx * w + i] : grid[i * w + bestIdx];

  if (bestTotal <= 64) {
    const pls = enumeratePlacements(bn, bblocks, KNOWN, 64);
    if (pls !== null) {
      for (const pl of pls) {
        if (work >= budget) return null;
        const g2 = grid.slice();
        const changed: number[] = [];
        for (let i = 0; i < bn; i++) {
          const gi = bestIsRow ? bestIdx * w + i : i * w + bestIdx;
          if (g2[gi] === UNKNOWN) changed.push(gi);
          g2[gi] = pl[i];
        }
        const r = search(g2, w, h, rows, cols, changed);
        if (r) return r;
      }
      return null;
    }
    // Enumeration disagrees with the count (should not happen); fall
    // through to cell branching below.
  }

  // Many placements: branch on the most balanced unknown cell of the
  // chosen line (counts from the DP), larger side first.
  const total = fillCounts(bn, bblocks, KNOWN);
  let bestCell = -1;
  let bestBalance = Infinity;
  let bestFillFirst = true;
  for (let i = 0; i < bn; i++) {
    if (KNOWN[i] !== UNKNOWN) continue;
    const fc = FILLCOUNT[i];
    const ec = total - fc;
    const bal = Math.max(fc, ec);
    if (bal < bestBalance) {
      bestBalance = bal;
      bestCell = i;
      bestFillFirst = fc >= ec;
    }
  }
  if (bestCell < 0) return null;
  const gi = bestIsRow ? bestIdx * w + bestCell : bestCell * w + bestIdx;
  const order = bestFillFirst ? [FILLED, EMPTY] : [EMPTY, FILLED];
  for (const v of order) {
    if (work >= budget) return null;
    const g2 = grid.slice();
    g2[gi] = v;
    const r = search(g2, w, h, rows, cols, [gi]);
    if (r) return r;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Probing: for each unknown cell (row-major, deterministic), try both
// values on a clone with seeded propagation. If one value contradicts,
// the other is forced in the real grid. If a trial solves the puzzle,
// return that grid. Returns 'solved' with the solved grid, 'changed'
// when at least one cell was forced, or 'none'. Only the contradiction
// case justifies a deduction; anything a trial merely implies stays
// conditional and is discarded with the clone.
// ---------------------------------------------------------------------------
function probePass(grid: Uint8Array, w: number, h: number, rows: number[][], cols: number[][]): { status: string; solved: Uint8Array | null } {
  let changed = false;
  for (let cell = 0; cell < w * h; cell++) {
    if (work >= budget) break;
    if (grid[cell] !== UNKNOWN) continue;
    for (const v of [FILLED, EMPTY]) {
      if (work >= budget) break;
      const trial = grid.slice();
      trial[cell] = v;
      const st = propagate(trial, w, h, rows, cols, [cell]);
      if (st === 'solved') return { status: 'solved', solved: trial };
      if (st === 'contradiction') {
        grid[cell] = v === FILLED ? EMPTY : FILLED;
        changed = true;
        // Keep the real grid at a fixpoint so later probes see the
        // consequences of this forced cell.
        const st2 = propagate(grid, w, h, rows, cols, [cell]);
        if (st2 === 'solved') return { status: 'solved', solved: grid };
        if (st2 === 'contradiction') return { status: 'none', solved: null };
        break; // the other value is forced; no need to try it
      }
      // 'stalled': no information; try the other value.
    }
  }
  return { status: changed ? 'changed' : 'none', solved: null };
}

// ---------------------------------------------------------------------------
// Puzzle parsing and driver.
// ---------------------------------------------------------------------------
function parsePuzzle(id: string, text: string): Puzzle {
  const rawLines = text.split('\n');
  // Drop a trailing empty line from the final newline.
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') rawLines.pop();
  const [w, h] = rawLines[0].trim().split(/\s+/).map(Number);
  const parseClue = (line: string): number[] => {
    const t = (line ?? '').trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let i = 0; i < h; i++) rows.push(parseClue(rawLines[1 + i] ?? ''));
  for (let i = 0; i < w; i++) cols.push(parseClue(rawLines[1 + h + i] ?? ''));
  return { id, w, h, rows, cols };
}

function solvePuzzle(p: Puzzle): string[] {
  work = 0;
  budget = budgetFor(p.w, p.h);
  COUNT_CACHE.clear();
  const grid = new Uint8Array(p.w * p.h); // all UNKNOWN
  let solved: Uint8Array | null = null;
  const st = propagate(grid, p.w, p.h, p.rows, p.cols, null);
  if (st === 'solved') {
    solved = grid;
  } else if (st !== 'contradiction') {
    // Probing passes until a pass changes nothing (or the budget ends).
    for (let pass = 0; pass < 20; pass++) {
      if (work >= budget) break;
      const pr = probePass(grid, p.w, p.h, p.rows, p.cols);
      if (pr.status === 'solved' && pr.solved) { solved = pr.solved; break; }
      if (pr.status !== 'changed') break;
      let anyUnknown = false;
      for (let i = 0; i < p.w * p.h; i++) if (grid[i] === UNKNOWN) { anyUnknown = true; break; }
      if (!anyUnknown) { solved = grid; break; }
    }
    if (!solved && work < budget) solved = search(grid, p.w, p.h, p.rows, p.cols, null);
  }
  const out = solved ?? grid;
  const rows: string[] = [];
  for (let y = 0; y < p.h; y++) {
    let line = '';
    for (let x = 0; x < p.w; x++) line += out[y * p.w + x] === FILLED ? '#' : '.';
    rows.push(line);
  }
  return rows;
}

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(I).sort()) {
    const text = readFileSync(join(I, id, 'puzzle.txt'), 'utf8');
    const puzzle = parsePuzzle(id, text);
    const rows = solvePuzzle(puzzle);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), rows.join('\n') + '\n');
  }
}

main();
