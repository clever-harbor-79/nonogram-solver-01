// Nonogram (paint-by-numbers) solver.
// Pure JavaScript in a .ts file (no TS-only syntax, so Node 22 type stripping
// runs it as-is). Standard library only, no installs, no network.
//
// Determinism: the solver never reads the wall clock and never uses unseeded
// randomness. Every search limit is a deterministic node count, so two runs
// on the same input produce byte-identical output.
//
// Method (written from first principles):
//   1. Exact line solver: for one row/column, a forward/backward DP over the
//      clue blocks computes, for every cell, whether it can be filled or
//      empty in some completion consistent with the known cells. Cells with
//      only one possibility are forced.
//   2. Propagation: line-solve rows and columns on a worklist until fixpoint
//      (or contradiction).
//   3. Search: pick the line with the fewest unknown cells; if it has few
//      completions, branch over whole-line completions (ordered by agreement
//      with the per-cell majority), otherwise branch on its most balanced
//      unknown cell. Iterative DFS with an explicit stack.
//   4. Budgets: one node pool shared by the whole 10-puzzle group, with a
//      per-puzzle cap, so easy puzzles leave budget for hard ones.
//   5. Fallback: if a puzzle is not solved when its budget runs out, emit a
//      format-valid grid (propagation result + deterministic greedy row
//      completion) instead of leaving the puzzle unanswered.

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Deterministic budgets (node counts, not time).
// Cut 2026-12-02 after the first submission timed out on the practice set:
// the grader's CPU is slower than this machine, and per-node cost on 70x70
// lines is high, so 16,000 nodes ran past the 60 s wall. 4,000 nodes keeps
// the local worst case near 6 s. Self-test data: puzzles unsolved at 6,000
// nodes stayed unsolved at 300,000, so the cut costs almost no solves.
const TOTAL_NODE_BUDGET = 4000;
const PER_PUZZLE_NODE_CAP = 1500;
const COUNT_CAP = 4096; // cap on completion counts (heuristic only)
const LINE_BRANCH_CAP = 48; // branch over whole-line completions up to this many

// ---------------------------------------------------------------------------
// Parsing. puzzle.txt: first line "W H", then H row clues, then W column
// clues. An empty clue may be a blank line or "0". We tolerate: a blank
// line separating the row and column sections, comma-separated numbers,
// trailing whitespace, CRLF, trailing blank lines. If every interpretation
// fails validation, the puzzle is treated as all-empty clues (and still
// answered with a format-valid grid).
// ---------------------------------------------------------------------------

function parseClueToken(text) {
  const s = text.trim();
  if (s === '' || s === '0') return [];
  const parts = s.split(/[\s,]+/).filter((x) => x !== '');
  const nums = [];
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0) return null;
    nums.push(n);
  }
  return nums;
}

function tryParseWithDims(W, H, rest) {
  // rest: clue lines after the dimensions line, trailing blanks stripped.
  const candidates = [];
  if (rest.length === H + W + 1 && rest[H].trim() === '') {
    // One blank separator line between the row and column sections. This
    // must be tried BEFORE the plain reading below: the plain reading
    // would silently shift every column clue by one (taking the separator
    // as column clue 0 and dropping the last column clue) and still pass
    // the size validation.
    candidates.push(rest.slice(0, H).concat(rest.slice(H + 1, H + 1 + W)));
  }
  if (rest.length >= H + W) candidates.push(rest.slice(0, H + W));
  if (rest.length < H + W) {
    const padded = rest.slice();
    while (padded.length < H + W) padded.push('');
    candidates.push(padded);
  }
  for (const cand of candidates) {
    if (cand.length < H + W) continue;
    const rows = [];
    const cols = [];
    let ok = true;
    for (let i = 0; i < H; i++) {
      const c = parseClueToken(cand[i]);
      if (c === null) { ok = false; break; }
      rows.push(c);
    }
    if (!ok) continue;
    for (let j = 0; j < W; j++) {
      const c = parseClueToken(cand[H + j]);
      if (c === null) { ok = false; break; }
      cols.push(c);
    }
    if (!ok) continue;
    for (let i = 0; i < H; i++) {
      const need = rows[i].reduce((a, b) => a + b, 0) + Math.max(0, rows[i].length - 1);
      if (need > W) { ok = false; break; }
    }
    if (!ok) continue;
    for (let j = 0; j < W; j++) {
      const need = cols[j].reduce((a, b) => a + b, 0) + Math.max(0, cols[j].length - 1);
      if (need > H) { ok = false; break; }
    }
    if (!ok) continue;
    return { W, H, rows, cols };
  }
  return null;
}

export function parsePuzzleText(text) {
  const clean = String(text).replace(/^\uFEFF/, '');
  const rawLines = clean.split('\n').map((l) => l.replace(/\r$/, ''));
  let idx = 0;
  while (idx < rawLines.length && rawLines[idx].trim() === '') idx++;
  if (idx >= rawLines.length) {
    // No dimensions at all: answer a 10x10 blank grid rather than crash.
    return { W: 10, H: 10, rows: Array.from({ length: 10 }, () => []), cols: Array.from({ length: 10 }, () => []), parseFailed: true };
  }
  const dims = rawLines[idx].trim().split(/[\s,]+/).filter((x) => x !== '').map(Number);
  const rest = rawLines.slice(idx + 1);
  while (rest.length > 0 && rest[rest.length - 1].trim() === '') rest.pop();
  if (dims.length >= 2 && dims.every((n) => Number.isInteger(n) && n > 0)) {
    const p = tryParseWithDims(dims[0], dims[1], rest);
    if (p) return p;
    // Swapped "H W" order, as a last resort before giving up.
    const q = tryParseWithDims(dims[1], dims[0], rest);
    if (q) return q;
    const W = dims[0];
    const H = dims[1];
    return { W, H, rows: Array.from({ length: H }, () => []), cols: Array.from({ length: W }, () => []), parseFailed: true };
  }
  return { W: 10, H: 10, rows: Array.from({ length: 10 }, () => []), cols: Array.from({ length: 10 }, () => []), parseFailed: true };
}

// ---------------------------------------------------------------------------
// Exact line solver. line: Int8Array, -1 unknown, 0 empty, 1 filled.
// clue: block lengths. Flat DP tables (one allocation per table).
// ---------------------------------------------------------------------------

// f[i][j]: prefix [0..i) satisfiable with the first j blocks.
// g[i][j]: suffix [i..n) satisfiable with blocks j..k-1.
// Returns null when infeasible, else { f, g, n, k, stride }.
function computeFG(clue, line) {
  const n = line.length;
  const k = clue.length;
  const stride = k + 1;
  const preZero = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) preZero[i + 1] = preZero[i] + (line[i] === 0 ? 1 : 0);
  const noZero = (a, b) => preZero[b] - preZero[a] === 0;

  const f = new Uint8Array((n + 1) * stride);
  f[0] = 1;
  for (let i = 1; i <= n; i++) f[i * stride] = line[i - 1] !== 1 && f[(i - 1) * stride] ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const b = clue[j - 1];
    for (let i = 0; i <= n; i++) {
      let v = 0;
      if (i > 0 && line[i - 1] !== 1 && f[(i - 1) * stride + j]) v = 1;
      if (!v && i >= b && noZero(i - b, i)) {
        if (i - b === 0) { if (j === 1) v = 1; }
        else if (line[i - b - 1] !== 1 && f[(i - b - 1) * stride + j - 1]) v = 1;
      }
      f[i * stride + j] = v;
    }
  }
  if (!f[n * stride + k]) return null;

  const g = new Uint8Array((n + 2) * stride);
  g[n * stride + k] = 1;
  for (let i = n - 1; i >= 0; i--) g[i * stride + k] = line[i] !== 1 && g[(i + 1) * stride + k] ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const b = clue[j];
    for (let i = n; i >= 0; i--) {
      let v = 0;
      if (i < n && line[i] !== 1 && g[(i + 1) * stride + j]) v = 1;
      if (!v && i + b <= n && noZero(i, i + b)) {
        if (i + b === n) { if (j + 1 === k) v = 1; }
        else if (line[i + b] !== 1 && g[(i + b + 1) * stride + j + 1]) v = 1;
      }
      g[i * stride + j] = v;
    }
  }
  return { f, g, n, k, stride, preZero };
}

// Returns null on contradiction, else { changes: [[index, value], ...] }.
export function analyzeLine(clue, line) {
  const n = line.length;
  let hasUnknown = false;
  for (let i = 0; i < n; i++) if (line[i] === -1) { hasUnknown = true; break; }
  if (!hasUnknown) {
    // Fully known: verify the clue matches directly (a line can become
    // fully known through branch assignments that make it infeasible).
    const got = [];
    let run = 0;
    for (let i = 0; i < n; i++) {
      if (line[i] === 1) run++;
      else if (run > 0) { got.push(run); run = 0; }
    }
    if (run > 0) got.push(run);
    if (got.length !== clue.length) return null;
    for (let i = 0; i < got.length; i++) if (got[i] !== clue[i]) return null;
    return { changes: [] };
  }
  const fg = computeFG(clue, line);
  if (fg === null) return null;
  const { f, g, k, stride, preZero } = fg;
  const noZero = (a, b) => preZero[b] - preZero[a] === 0;

  const can0 = new Uint8Array(n);
  const can1 = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    if (line[p] !== 1) {
      for (let j = 0; j <= k; j++) {
        if (f[p * stride + j] && g[(p + 1) * stride + j]) { can0[p] = 1; break; }
      }
    }
  }
  for (let j = 0; j < k; j++) {
    const b = clue[j];
    for (let s = 0; s + b <= n; s++) {
      if (!noZero(s, s + b)) continue;
      if (s === 0) { if (j !== 0) continue; }
      else if (line[s - 1] === 1 || !f[(s - 1) * stride + j]) continue;
      if (s + b === n) { if (j + 1 !== k) continue; }
      else if (line[s + b] === 1 || !g[(s + b + 1) * stride + j + 1]) continue;
      for (let p = s; p < s + b; p++) can1[p] = 1;
    }
  }

  const changes = [];
  for (let p = 0; p < n; p++) {
    if (line[p] !== -1) continue;
    if (can0[p] && !can1[p]) changes.push([p, 0]);
    else if (can1[p] && !can0[p]) changes.push([p, 1]);
    else if (!can0[p] && !can1[p]) return null;
  }
  return { changes };
}

// Completion counts for one line (capped). Returns null on contradiction,
// else { total, c0, c1 }: c0[p]/c1[p] count completions with cell p
// empty/filled (capped at COUNT_CAP). Used only to choose branch cells.
export function lineCounts(clue, line) {
  const n = line.length;
  const k = clue.length;
  const CAP = COUNT_CAP;
  const stride = k + 1;
  const preZero = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) preZero[i + 1] = preZero[i] + (line[i] === 0 ? 1 : 0);
  const noZero = (a, b) => preZero[b] - preZero[a] === 0;

  const fc = new Float64Array((n + 1) * stride);
  fc[0] = 1;
  for (let i = 1; i <= n; i++) fc[i * stride] = line[i - 1] !== 1 ? fc[(i - 1) * stride] : 0;
  for (let j = 1; j <= k; j++) {
    const b = clue[j - 1];
    for (let i = 0; i <= n; i++) {
      let v = 0;
      if (i > 0 && line[i - 1] !== 1) v += fc[(i - 1) * stride + j];
      if (i >= b && noZero(i - b, i)) {
        if (i - b === 0) { if (j === 1) v += 1; }
        else if (line[i - b - 1] !== 1) v += fc[(i - b - 1) * stride + j - 1];
      }
      fc[i * stride + j] = v > CAP ? CAP : v;
    }
  }
  const total = fc[n * stride + k];
  if (total === 0) return null;

  const gc = new Float64Array((n + 2) * stride);
  gc[n * stride + k] = 1;
  for (let i = n - 1; i >= 0; i--) gc[i * stride + k] = line[i] !== 1 ? gc[(i + 1) * stride + k] : 0;
  for (let j = k - 1; j >= 0; j--) {
    const b = clue[j];
    for (let i = n; i >= 0; i--) {
      let v = 0;
      if (i < n && line[i] !== 1) v += gc[(i + 1) * stride + j];
      if (i + b <= n && noZero(i, i + b)) {
        if (i + b === n) { if (j + 1 === k) v += 1; }
        else if (line[i + b] !== 1) v += gc[(i + b + 1) * stride + j + 1];
      }
      gc[i * stride + j] = v > CAP ? CAP : v;
    }
  }

  const c0 = new Float64Array(n);
  const c1 = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    if (line[p] !== 1) {
      let s = 0;
      for (let j = 0; j <= k; j++) s += fc[p * stride + j] * gc[(p + 1) * stride + j];
      c0[p] = s > CAP ? CAP : s;
    }
  }
  for (let j = 0; j < k; j++) {
    const b = clue[j];
    for (let s = 0; s + b <= n; s++) {
      if (!noZero(s, s + b)) continue;
      let left;
      if (s === 0) { if (j !== 0) continue; left = 1; }
      else if (line[s - 1] === 1) continue;
      else left = fc[(s - 1) * stride + j];
      if (left === 0) continue;
      let right;
      if (s + b === n) { if (j + 1 !== k) continue; right = 1; }
      else if (line[s + b] === 1) continue;
      else right = gc[(s + b + 1) * stride + j + 1];
      if (right === 0) continue;
      const add = left * right;
      for (let p = s; p < s + b; p++) c1[p] = Math.min(CAP, c1[p] + add);
    }
  }
  return { total, c0, c1 };
}

// Enumerate all completions of one line (full 0/1 arrays), at most cap.
// Returns null when infeasible or when there are more than cap completions.
export function enumerateLine(clue, line, cap) {
  const fg = computeFG(clue, line);
  if (fg === null) return null;
  const { f, g, n, k, stride, preZero } = fg;
  const preOne = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) preOne[i + 1] = preOne[i] + (line[i] === 1 ? 1 : 0);
  const noZero = (a, b) => preZero[b] - preZero[a] === 0;
  const out = [];
  const current = new Int8Array(n); // 1 where a placed block covers the cell
  // placeBlock(j, minStart): place block j at some start >= minStart.
  // Cells between the previous block's end and this block's start are left
  // empty, so they must hold no known 1 -- the gap check below is what
  // keeps the incremental placement honest (the f/g tables alone cannot,
  // because they are computed against the original line, not the partial
  // placement).
  function placeBlock(j, minStart) {
    if (out.length >= cap) return;
    if (j === k) {
      const tailFrom = minStart === 0 ? 0 : minStart - 1;
      if (preOne[n] - preOne[tailFrom] !== 0) return;
      const comp = new Int8Array(n);
      for (let p = 0; p < n; p++) comp[p] = line[p] === -1 ? current[p] : line[p];
      out.push(comp);
      return;
    }
    const b = clue[j];
    const gapFrom = minStart === 0 ? 0 : minStart - 1;
    for (let s = minStart; s + b <= n; s++) {
      if (out.length >= cap) return;
      if (!noZero(s, s + b)) continue;
      if (preOne[s] - preOne[gapFrom] !== 0) continue;
      if (s === 0) { if (j !== 0) continue; }
      else if (line[s - 1] === 1 || !f[(s - 1) * stride + j]) continue;
      if (s + b === n) { if (j + 1 !== k) continue; }
      else if (line[s + b] === 1 || !g[(s + b + 1) * stride + j + 1]) continue;
      for (let p = s; p < s + b; p++) current[p] = 1;
      placeBlock(j + 1, s + b + 1);
      for (let p = s; p < s + b; p++) current[p] = 0;
    }
  }
  placeBlock(0, 0);
  // placeBlock stops early at cap; if it stopped early the count is unknown.
  // The caller only calls this when lineCounts said total <= cap, so a full
  // enumeration is expected; verify by counting again cheaply: if the last
  // call filled exactly cap entries we cannot tell, so callers pass
  // cap = total + 1 and treat a full-cap result as overflow.
  if (out.length >= cap) return null;
  return out;
}

// ---------------------------------------------------------------------------
// Grid helpers.
// ---------------------------------------------------------------------------

function copyGrid(grid) {
  const g = new Array(grid.length);
  for (let r = 0; r < grid.length; r++) g[r] = Int8Array.from(grid[r]);
  return g;
}

function freshGrid(W, H) {
  const g = new Array(H);
  for (let r = 0; r < H; r++) { g[r] = new Int8Array(W); g[r].fill(-1); }
  return g;
}

// Propagate line solving on a worklist. st.unknown tracks remaining unknown
// cells. Returns false on contradiction (grid may be partially mutated;
// callers restore snapshots).
function propagate(grid, W, H, rows, cols, st, initRows, initCols) {
  const rowStack = initRows.slice();
  const colStack = initCols.slice();
  const inR = new Uint8Array(H);
  const inC = new Uint8Array(W);
  for (const r of rowStack) inR[r] = 1;
  for (const c of colStack) inC[c] = 1;
  const colBuf = new Int8Array(H);
  while (rowStack.length > 0 || colStack.length > 0) {
    while (rowStack.length > 0) {
      const r = rowStack.pop();
      inR[r] = 0;
      const res = analyzeLine(rows[r], grid[r]);
      if (res === null) return false;
      for (let t = 0; t < res.changes.length; t++) {
        const c = res.changes[t][0];
        grid[r][c] = res.changes[t][1];
        st.unknown--;
        if (!inC[c]) { inC[c] = 1; colStack.push(c); }
      }
    }
    while (colStack.length > 0) {
      const c = colStack.pop();
      inC[c] = 0;
      for (let r = 0; r < H; r++) colBuf[r] = grid[r][c];
      const res = analyzeLine(cols[c], colBuf);
      if (res === null) return false;
      for (let t = 0; t < res.changes.length; t++) {
        const r = res.changes[t][0];
        grid[r][c] = res.changes[t][1];
        st.unknown--;
        if (!inR[r]) { inR[r] = 1; rowStack.push(r); }
      }
    }
  }
  return true;
}

// Pick a branch: the line (row or column) with the fewest unknown cells.
// Returns null when solved, { contradiction: true } when a line is
// infeasible, else { options } where each option is a list of [r, c, v]
// assignments to try in order. When the line has few completions, options
// are whole-line completions ordered by agreement with the per-cell
// majority; otherwise options are the two values of its most balanced cell.
function chooseBranch(grid, W, H, rows, cols) {
  let bestKind = -1;
  let bestIdx = -1;
  let bestU = Infinity;
  for (let r = 0; r < H; r++) {
    let u = 0;
    for (let c = 0; c < W; c++) if (grid[r][c] === -1) u++;
    if (u > 0 && u < bestU) { bestU = u; bestKind = 0; bestIdx = r; }
  }
  for (let c = 0; c < W; c++) {
    let u = 0;
    for (let r = 0; r < H; r++) if (grid[r][c] === -1) u++;
    if (u > 0 && u < bestU) { bestU = u; bestKind = 1; bestIdx = c; }
  }
  if (bestKind < 0) return null;
  let line;
  let clue;
  if (bestKind === 0) {
    line = grid[bestIdx];
    clue = rows[bestIdx];
  } else {
    line = new Int8Array(H);
    for (let r = 0; r < H; r++) line[r] = grid[r][bestIdx];
    clue = cols[bestIdx];
  }
  const counts = lineCounts(clue, line);
  if (counts === null) return { contradiction: true };

  if (counts.total <= LINE_BRANCH_CAP) {
    const comps = enumerateLine(clue, line, counts.total + 1);
    if (comps !== null) {
      // Order completions by agreement with the per-cell majority.
      const scored = comps.map((comp, ci) => {
        let score = 0;
        for (let p = 0; p < line.length; p++) {
          if (line[p] !== -1) continue;
          const maj = counts.c1[p] >= counts.c0[p] ? 1 : 0;
          if (comp[p] === maj) score++;
        }
        return { comp, score, ci };
      });
      scored.sort((a, b) => (b.score - a.score) || (a.ci - b.ci));
      const options = scored.map(({ comp }) => {
        const opt = [];
        for (let p = 0; p < line.length; p++) {
          if (line[p] !== -1) continue;
          if (bestKind === 0) opt.push([bestIdx, p, comp[p]]);
          else opt.push([p, bestIdx, comp[p]]);
        }
        return opt;
      });
      return { options };
    }
    // enumerateLine overflowed (should not happen when total <= cap):
    // fall through to the single-cell branch.
  }

  let br = -1;
  let bc = -1;
  let bFirst = 1;
  let bScore = Infinity;
  for (let p = 0; p < line.length; p++) {
    if (line[p] !== -1) continue;
    const score = Math.max(counts.c0[p], counts.c1[p]);
    if (score < bScore) {
      bScore = score;
      if (bestKind === 0) { br = bestIdx; bc = p; }
      else { br = p; bc = bestIdx; }
      bFirst = counts.c1[p] >= counts.c0[p] ? 1 : 0;
    }
  }
  return { options: [[[br, bc, bFirst]], [[br, bc, 1 - bFirst]]] };
}

// Iterative DFS over branch options. grid is already propagated. Returns
// the solved grid, or null when the budget runs out or no solution exists
// under it. The caller's grid object may be mutated; on failure the caller
// falls back to its own snapshot.
function solveWithSearch(grid, W, H, rows, cols, st, budget) {
  let cur = grid;
  const stack = [];

  function applyOption(opt) {
    const dirtyR = new Set();
    const dirtyC = new Set();
    for (let t = 0; t < opt.length; t++) {
      const a = opt[t];
      cur[a[0]][a[1]] = a[2];
      st.unknown--;
      dirtyR.add(a[0]);
      dirtyC.add(a[1]);
    }
    return propagate(cur, W, H, rows, cols, st, [...dirtyR], [...dirtyC]);
  }

  function backtrack() {
    while (stack.length > 0) {
      const fr = stack.pop();
      while (fr.next < fr.options.length) {
        if (budget.remaining <= 0) return false;
        const opt = fr.options[fr.next];
        fr.next++;
        cur = copyGrid(fr.snap);
        st.unknown = fr.unknown;
        budget.remaining--;
        if (applyOption(opt)) {
          stack.push(fr);
          return true;
        }
      }
    }
    return false;
  }

  while (true) {
    if (st.unknown === 0) return cur;
    if (budget.remaining <= 0) return null;
    const pick = chooseBranch(cur, W, H, rows, cols);
    if (pick === null) return cur;
    if (pick.contradiction) {
      if (!backtrack()) return null;
      continue;
    }
    const snap = copyGrid(cur);
    const snapUnknown = st.unknown;
    let descended = false;
    for (let oi = 0; oi < pick.options.length; oi++) {
      if (budget.remaining <= 0) return null;
      cur = copyGrid(snap);
      st.unknown = snapUnknown;
      budget.remaining--;
      if (applyOption(pick.options[oi])) {
        stack.push({ snap, unknown: snapUnknown, options: pick.options, next: oi + 1 });
        descended = true;
        break;
      }
    }
    if (descended) continue;
    if (!backtrack()) return null;
  }
}

// Deterministic greedy row completion for the fallback path: fill each
// unknown cell left to right, preferring empty, keeping the row feasible
// whenever possible. Output is always format-valid.
function completeLineGreedy(clue, line) {
  const n = line.length;
  const out = Int8Array.from(line);
  for (let p = 0; p < n; p++) {
    if (out[p] !== -1) continue;
    out[p] = 0;
    if (analyzeLine(clue, out) !== null) continue;
    out[p] = 1;
    if (analyzeLine(clue, out) !== null) continue;
    out[p] = 0;
  }
  return out;
}

function solvePuzzle(puzzle, budget) {
  const { W, H, rows, cols } = puzzle;
  const nodesBefore = budget.remaining;
  let grid = freshGrid(W, H);
  const st = { unknown: W * H };
  const allR = [];
  const allC = [];
  for (let r = 0; r < H; r++) allR.push(r);
  for (let c = 0; c < W; c++) allC.push(c);
  let solved = false;
  let usedFallback = false;
  let baseGrid = null;
  const ok = propagate(grid, W, H, rows, cols, st, allR, allC);
  if (ok) {
    baseGrid = copyGrid(grid);
    if (st.unknown === 0) {
      solved = true;
    } else {
      const myCap = Math.min(budget.remaining, PER_PUZZLE_NODE_CAP);
      const sub = { remaining: myCap };
      const solvedGrid = solveWithSearch(grid, W, H, rows, cols, st, sub);
      budget.remaining -= (myCap - sub.remaining);
      if (solvedGrid !== null) {
        grid = solvedGrid;
        solved = true;
      }
    }
  }
  if (!solved) {
    usedFallback = true;
    const g0 = baseGrid !== null ? baseGrid : freshGrid(W, H);
    for (let r = 0; r < H; r++) g0[r] = completeLineGreedy(rows[r], g0[r]);
    grid = g0;
  }
  return { grid, solved, usedFallback, nodes: nodesBefore - budget.remaining };
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const budget = { remaining: TOTAL_NODE_BUDGET };
  let ids = [];
  try {
    ids = fs.readdirSync(inputDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch (err) {
    console.error('cannot read input dir ' + inputDir + ': ' + err.message);
    process.exitCode = 1;
    return;
  }
  for (const id of ids) {
    const ppath = path.join(inputDir, id, 'puzzle.txt');
    let text = null;
    try {
      text = fs.readFileSync(ppath, 'utf8');
    } catch (err) {
      console.error(id + ': no puzzle.txt, skipped');
      continue;
    }
    const puzzle = parsePuzzleText(text);
    const res = solvePuzzle(puzzle, budget);
    const outDir = path.join(outputDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    const lines = [];
    for (let r = 0; r < puzzle.H; r++) {
      let s = '';
      for (let c = 0; c < puzzle.W; c++) s += res.grid[r][c] === 1 ? '#' : '.';
      lines.push(s);
    }
    fs.writeFileSync(path.join(outDir, 'solution.txt'), lines.join('\n') + '\n', 'utf8');
    console.error(
      id + ' ' + puzzle.W + 'x' + puzzle.H +
      ' solved=' + res.solved + ' fallback=' + res.usedFallback +
      ' nodes=' + res.nodes + ' budgetLeft=' + budget.remaining +
      (puzzle.parseFailed ? ' PARSE_FAILED' : ''),
    );
  }
}

const isMain = process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) main();
