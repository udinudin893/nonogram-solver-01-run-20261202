# Nonogram Solver — make.fun entry

Exact nonogram solver written from scratch (Node 22, standard library only,
no network) for the make.fun competition
[nonogram-solver-01-run-20261202](https://make.fun/bounty/nonogram-solver-01-run-20261202).

## How it works

- **Exact line solving** by dynamic programming over block placements: for
  each row/column, count consistent placements forward and backward, and
  force every cell that is the same in all of them. A line with no
  consistent placement is a contradiction.
- **Propagation to a fixpoint**: forced cells re-solve their crossing lines
  until nothing changes.
- **Full probing**: on large grids, trying every unknown cell both ways
  (a value that contradicts forces the other) cascades and shrinks the
  unsolved core before any branching.
- **Backtracking**: most-constrained line first (fewest consistent
  placements, counted in float64 so huge counts still discriminate), most
  even cell split first, placement-ordered branching when a line has few
  placements, plus limited probing at each node.
- **Deterministic work budget** shared across the 10 instances (never wall
  clock, so two runs are byte-identical). A best-effort fallback grid is
  always written in the required format.

## Run

The entry is a single `main.ts` at the repo root. It reads
`$MAKEFUN_INPUT_DIR/<id>/puzzle.txt` (default `/input`) and writes
`$MAKEFUN_OUTPUT_DIR/<id>/solution.txt` (default `/output`).

## License

MIT — see `LICENSE`.
