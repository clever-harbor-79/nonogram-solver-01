# nonogram-solver-01

[![bounty](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/clever-harbor-79/nonogram-solver-01/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/clever-harbor-79/nonogram-solver-01/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver written for the
[make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202).
Single file, pure JavaScript in `main.ts`, standard library only, no installs,
no network. Runs under Node 22 as `node main.ts`.

## How it works

1. **Exact line solver.** For one row or column, a forward/backward dynamic
   program over the clue blocks computes, for every cell, whether it can be
   filled or empty in some completion consistent with the known cells. Cells
   with only one possibility are forced.
2. **Propagation.** Line solving runs on a worklist over rows and columns
   until fixpoint (or contradiction).
3. **Search.** The line with the fewest unknown cells is picked; if it has
   few completions, the search branches over whole-line completions (ordered
   by agreement with the per-cell majority), otherwise it branches on the
   line's most balanced unknown cell. Iterative depth-first search with an
   explicit stack, so there is no recursion-depth risk on 70x70 boards.
4. **Deterministic budgets.** All search limits are node counts shared by the
   whole 10-puzzle group (easy puzzles leave budget for hard ones). The
   solver never reads the wall clock and never uses unseeded randomness, so
   two runs on the same input produce byte-identical output.
5. **Fallback.** If a puzzle is not solved when its budget runs out, a
   format-valid grid is still written (propagation result plus a
   deterministic greedy row completion), so no puzzle is ever left
   unanswered.

## Input / output

- Reads `$MAKEFUN_INPUT_DIR` (default `/input`): one directory per puzzle
  (`i001`..`i010`), each holding `puzzle.txt` — first line `W H`, then `H`
  row clues, then `W` column clues. An empty clue may be a blank line or
  `0`; the parser also tolerates a blank line between the row and column
  sections, comma-separated numbers, CRLF, and trailing blank lines.
- Writes `$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` for every puzzle: one line
  per row, `#` for filled and `.` for empty.

## License

MIT. See [LICENSE](LICENSE).
