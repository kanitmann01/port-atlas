---
repository: agent-desk
path: docs/PRD.md
commit: bfec47a5e2f591df7410e96da3d77a971a03a2ed
lines: 60-68
---
### S3. Plugin wizard ("Describe a plugin")

- R3.1 Entry: "Add a plugin" button on the dashboard. The wizard is a guided conversation, not a form: Priya types what she wants in plain English.
- R3.2 The agent asks at most 3-5 clarifying questions, each multiple-choice with sensible defaults; it never asks for file paths as text (file picker), never shows JSON, and never uses code vocabulary (`rule/no-redundant-entry`: answers carry forward; the review step shows what was understood).
- R3.3 Output is Class D only: manifest + declarative data source + ui-schema + optional SKILL.md. If the request exceeds the declarative vocabulary, the wizard ends in a designed terminal state: "I can't build this automatically yet. I've sent it as a feature request to [owner]" with the request text preserved and visible (`rule/preserve-user-input`, `rule/empty-state-action` for the dead end).
- R3.4 Dry-run before commit: the wizard renders the actual widget with sample or real data and asks "This is what you'll see every morning. Correct?" (review step, `rule/irreversible-action-safeguard`).
- R3.5 One consolidated approval closes the wizard: what it does, what it reads, what it can never do (no internet, no email, read-only), refresh cadence, and how to remove it. One primary action ("Add widget"), one escape ("Not right; go back", which preserves every answer). No nested dialogs (`rule/no-nested-modals`), no second confirmation after this one (`rule/destructive-proportional`).
- R3.6 Failure states: generation fails after 3 internal attempts (honest escalation, research A8.2 step 6); validation fails (plain language: "the file you picked has no numbers in it; pick the sales workbook"); a needed scope is unavailable (the wizard offers the closest buildable variant and names what it dropped).
- R3.7 New plugins install in pilot mode with a visible "pilot" badge for the first 5 runs.
