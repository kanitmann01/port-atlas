---
repository: nexuus-bot
path: docs/north-star-evidence.md
commit: 3ceb16c595926c218d3b38bf26670e78dc229801
lines: 15-24
---
1. **Arrival:** `e2e/arrival.spec.ts` runs on all three in the packaged jobs and
   produces `arrival.png` and `arrival.json`. It checks the two asks and the
   absence of Python in the app's process tree, not a clean-machine install.
   The Windows `real-install` job separately writes results in the job; it does
   not establish clean-machine arrival on all platforms or retain its results.
2. **It already knows:** `e2e/brief.spec.ts` exercises the opening brief and
   workbook changes on all three packaged jobs, writing `brief.png` but no
   JSON assertion log. It has no configured model. The real-model
   `evals/brief.eval.ts` is part of `pnpm eval`, not run by any CI job; it has
   no CI artifact. Agent-authored prioritisation is not established.
