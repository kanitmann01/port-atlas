---
repository: nexuus-bot
path: docs/north-star-path.md
commit: 3ceb16c595926c218d3b38bf26670e78dc229801
lines: 46-56
---
## 3. The eight statements

Status key: **proven** (every platform and assertion has evidence on a fresh
profile), **partial** (some evidence, some gap), **in progress** (work is landing,
no run yet), **not proven** (no behavioural evidence yet).

| # | Statement (plan wording, abridged) | Status | Evidence today | Still missing |
| --- | --- | --- | --- | --- |
| 1 | **Arrival.** Install on a clean machine, launch, no Python anywhere; the desk asks only for the AI key and what data to read. | Partial | Packaged arrival e2e (`e2e/arrival.spec.ts`: only the key and data-source asks, no Python process); the Windows `smoke` job writes its screenshot and JSON, retained only on failure ([spec-38-interfaces.md](engagement/spec-38-interfaces.md) notes this); `.github/workflows/package.yml` builds unsigned installers on all three platforms. | Clean-machine install on all three platforms not established. Windows runtime evidence is the CI `smoke` and `real-install` jobs; macOS has only the package build. |
| 2 | **It already knows.** On open, the agent says what changed and what matters, and writes that brief itself. | Not proven | The brief is model-written: `src/main/brief/agent-brief.ts` makes a ledgered `brief` model call over the deterministic data (`composeBrief`) and stored memory (D85). Tests use a stub model. | No recorded real-model run of agent-authored behaviour; `evals/brief.eval.ts` has no recorded run. A fresh install cannot reach a model (section 5). |
| 3 | **One conversation.** The agent has tools, streams answers with sources, and proposes actions for approval. | Partial | Ask box, streaming answer with source names, approval card and outbound ledger are merged (D66, D72). Packaged `e2e/ask.spec.ts` streams an answer with a source, approves one action and dismisses another, against a stub model endpoint. | No real-model run, so agent-chosen tool use is not shown; no macOS run. |
