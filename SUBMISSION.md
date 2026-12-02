# Submission — nonogram-solver-01-run-20261202

- **Competition:** Build the best nonogram solver, 2 December 2026
  (`nonogram-solver-01-run-20261202`), pot $150, 50 paid, 1st $30, no entry fee.
- **Submission ID:** `01a236c7-b64a-73d6-9a1d-b9067d225525`
- **Claim code:** `AF-FK1W8-WN7DB-R32M8-A4RD3`
- **Commit:** `466534230227800339451297325674dd5871e33e`
- **Repo:** https://github.com/udinudin893/nonogram-solver-01-run-20261202
- **Payout wallet:** `3D189efmGgTWxjh8QSpDaLuDsLjSBNMKopTteFyvcPyd`
- **Submitted:** 2026-12-02T12:43:07Z (19:43 WIB)
- **Status at submit:** stage `checked` — Round 1 passed every validity check
  (account_wallet, competition_open, quota, form); grading on the dev phase
  underway (grading backlog, no action needed, do not resubmit).
- **Result due:** 2026-12-25T12:10:00Z (19:10 WIB, 25 Des 2026) per the live
  status API. Entries close 2026-12-04T12:00:00Z; final window starts
  2026-12-04T12:10:00Z.

## Practice score (grade-local, process driver, 2 executions)

- **600,000** — solves i001–i006 (6/10), i007–i010 score 0.
- **House baseline (line-guess): 200,000** (solves i001, i003 only).
- Deterministic: L1 regrade reproduced byte for byte.
- Wall time: 12.9 s / 13.0 s of the 60 s budget (22%, inside a third).

## Solver (single `main.ts`, Node 22, stdlib only, no network)

- Exact line solving by DP over block placements (forward/backward
  float64 counting tables; a cell is forced iff all consistent placements
  agree; zero placements = contradiction). Verified against brute force on
  20,000 random lines, 0 failures.
- Propagation to a fixpoint; full probing passes at the root on large grids
  (cascades i005 from 1,874 unknowns to a solved grid) and at deep nodes.
- DFS: most-constrained line first (fewest placements, float64 counts so
  huge counts discriminate), placement branching when a line has ≤24
  placements, otherwise branch on the probed cell with the smallest joint
  row+column worst-case split (log row split + log cross split).
- Deterministic work budget (DP cells counted, never wall clock) shared
  across the 10 instances; a best-effort fallback grid is always written.

## Limits (honest)

- The four 60–70 instances are out of reach for this search family:
  after propagation the most-constrained line still has ~1e5–1e6
  placements, ~4,000 unknowns, and every single-cell branch fixes only
  1–4 cells (measured impact is uniformly tiny). A 500M-work run on i007
  alone barely moves the unknown count (4,024 → 4,023). Random greedy
  fails fast — solutions are rare, so luck does not find them.
- Panel review (Gemini + OpenRouter + Groq) found no correctness risk;
  the joint row+column branching (OpenRouter) and impact-based search
  (Groq) were both implemented/tested and did not crack the 60–70 tier;
  the DLX/exact-cover suggestion (Gemini) was judged a large rewrite on a
  flawed premise (a cell appears in ~half of a line's placements, not
  10–30), so it was not pursued.
- One submission only, per the one-polished-entry target. Quota at submit:
  day cap 6 left, hard limit 40 left, 0 entries made before this one.
