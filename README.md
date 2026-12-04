# Nonogram solver — MakeFun bounty entry

A nonogram (paint-by-numbers) solver written from scratch in TypeScript,
running as `node main.ts` on Node 22 with no dependencies and no network.

## How it works

1. **Exact DP line solver.** For one row or column, a forward/backward
   dynamic program over (position, blocks placed) decides exactly which
   cells are forced in every placement consistent with the known cells.
2. **Constraint propagation.** Lines are re-solved whenever a crossing
   cell changes, until no line changes any more. Propagation is seeded:
   only lines touching a changed cell are re-solved.
3. **Probing.** For each unknown cell, both values are tried on a clone
   with seeded propagation; a value that contradicts forces the other
   one. Probing passes repeat until a pass changes nothing.
4. **Search.** When propagation and probing stall, the solver branches on
   the line with the fewest placements (counted exactly by a capped DP,
   cached per line pattern): if it has at most 64 placements it branches
   on whole line placements, otherwise on the most balanced unknown cell
   of that line (larger side first).

## Determinism and budget

The search budget is counted in work units (line solves, enumeration
steps, counting calls), never wall-clock time, so two runs on the same
set produce byte-identical outputs. The budget is sized by puzzle area:
small puzzles get 20k, 40–50-cell puzzles 250k, 60–70-cell puzzles 40k
(the big ones do not finish even at 1M work, so their budget is capped
hard to keep the whole set well inside the 60 s wall limit). A solution
file is written for every instance even when the budget runs out
(best-effort grid), so no instance is ever left unanswered.

## Local run (practice set)

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice-set score of this entry: **600,000 (6/10)**, wall ~6 s locally,
deterministic across runs.
