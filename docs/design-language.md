# Design language

This document is the master for the Port Atlas console's visual and interaction design. `console/src/index.css` is its code counterpart: the tokens there implement what is written here. When the two disagree, this document wins, and both are corrected in the same change. This file states principles and gates only; no external design system is vendored.

## Principles

1. **Floor.** Nothing calls out without a click: GitHub sync and swarm runs are user-started, shown in Runs and logged. No timer, background poll or agent run may start on its own; every run has a record with what started it, when, and its result.
2. **Floor.** Fewer dependencies is a feature; deletion beats addition. Any new UI dependency must pass the licence gate in `AGENTS.md` (MIT required, with owner approval recorded for exceptions) and justify its size in the PR.
3. **Floor.** Tokens only, one master: this document plus `console/src/index.css`. No hard-coded colour, radius, duration or font in a component, and the palette stays a quiet instrument: no shadows, gradients or glass. The palette is Port Atlas own neutral dark slate with a calm steel-blue accent (decision D27, superseding the palette copied under D1): every colour value belongs to this console, while token names, density tiers, radii and the type scale are unchanged. The running colour (`--live`, green) and the focus colour (`--focus`, amber) are decoupled from the accent, so running work and keyboard focus never borrow accent meaning. The bad red keeps its error and failure role with a value remeasured on the slate. The console is dark only in this phase; a light theme is parked because one measured palette serves the faithful loop better than two thin ones. Checked by: `console/src/token-parity.test.ts` pins the token and density blocks of `index.css` to `console/src/__fixtures__/tokens.fixture.json`, pins the slate values, requires the live and focus colours to differ from the accent, and computes measured contrast from the fixture (every text pair at least 4.5 to 1 on every surface, the focus ring at least 3 to 1, with the worst-case ratios recorded as literals); `console/src/design-lint.test.ts` rejects a literal colour, gradient, shadow, `transition: all` or numeric radius in the console sources, and the banned effects in the stylesheet.
4. **Reflex.** Respect the established system; consistency beats polish. The established system is the `index.css` tokens, not any existing hard-coded style: values listed under Known debt are debt, not precedent. Do not restyle an existing surface to express a new idea.
5. Gates are tiered: **Floor** is never waived; **Reflex** is waivable with the reason written in `docs/decisions.md`; **Finish** is judged in review, not gated. The ticket-wins clause in `AGENTS.md` scopes to the vendored rules in `docs/agents/rules/`; it never waives a Floor. No principle is Finish today: Finish is the tier a review uses for judgement calls.
6. **Floor.** Motion and state: no `transition: all`; focus is visible via `:focus-visible`; every transition has a `prefers-reduced-motion` fallback; motion is never the only feedback; exits are shorter than enters; no bounce or overshoot springs. Checked by: the global `:focus-visible` rule and the single reduced-motion block in `index.css`, plus the `transition: all` guard in `design-lint.test.ts`.
7. **Floor.** Text survives reality: text wraps or scrolls rather than clipping its container; truncated text stays reachable through a title, tooltip or expand affordance; meaning is never carried by colour alone (a status is a word plus a shape, not a hue).
8. **Floor** for the render, **Reflex** for the cold review. Verify in a real render at 900x600, 1280x800 and 1600x1000. Then a cold review by someone who has not seen the change. Checked by: the real-render check (`pnpm render:check`), which serves the built console in a real browser at the three sizes and writes screenshots to `.cache/render/<width>x<height>/` for review; the cold review is a named person in the PR.
9. **Reflex.** An output replaces the last good one only after every check passes. A failed check carries an error code, never silent partial output.
10. **Floor.** No asset (font, icon, image) enters without recorded provenance and licence. System fonts only, no font files. Icons are inline SVG, never emoji.

## Views and archetypes

Each view commits to one archetype; mixing two in one view is a design failure. The archetype decides the layout, the keyboard model and the states the view must carry.

| view | archetype | question it answers |
|---|---|---|
| Overview | Dashboard | How far along, and what is risky? |
| Items | Work queue | What exists, and what do I do next? |
| Board | Work queue | Where is work stuck? |
| Review | Work queue | Which proposed mappings are right? |
| Tickets | Ledger | What demand does this trace to? |
| Port map | Explorer | How do source, target and ontology relate? The list view groups by tier from route-carried fields. |
| Features | Explorer | What did mining discover, and what already covers it? |
| Flows | Explorer | How is a feature used, step by step? |
| Checklist | Editable tree | What remains, and what do agents consume? |
| Runs | Job history | Can I trust the data on screen? |
| Proof detail | Proof record | For one item, what does the evidence prove, and which gate is open? One item inspected in gate order: evidence sections first (behaviour checks, tier conformance, exceptions, leanness, queue and criteria state), gate actions last, keyboard follows reading order. The editable criteria section lives here and is the only place criteria move (draft, attach, convert, waive, approve), with reading-order keys holding inside its fields. Reached from Board cards (and Items when that screen lands), as its own full-screen route, never a panel, drawer or modal. |

## Density

Three tiers, persisted per view and applied as `data-density` on the view root. The stylesheet owns the values; a view never sets row height itself.

| tier | row height | cell padding | attribute |
|---|---|---|---|
| Compact | 32px | 8px | `data-density="compact"` |
| Default | 40px | 12px | absent or `data-density="default"` |
| Comfortable | 48px | 16px | `data-density="comfortable"` |

Rows are whole pixels, and every target is at least 24x24 at every tier.

## Provenance

Every fact on screen carries one provenance label, written in text:

- **Parsed**: read from a repo or document by a deterministic extractor. No review needed.
- **AI proposed**: produced by a swarm or model. It stays a proposal until you accept, edit or reject it.
- **Confirmed by you**: accepted by a person, with the accepting action recorded.
- **Override**: a person's value wins over derivation; the derived value stays available on request.

Provenance is never implied by colour alone; the label is written. A fact with no provenance is a bug.

## Jobs

Every long action is a job with one state: `queued`, `running`, `succeeded`, `failed`, `partial`, `cancelled`.

- Progress is shown only with a real total ("slice 12 of 48"); otherwise show the phase label, not a guess.
- A running job's progress is capped at 95 percent until it reaches a terminal state.
- `partial` names what succeeded and what did not.
- `failed` carries an error code, a retry action and what was preserved.
- Cancel is available while `queued` or `running`; retry resumes failed slices only.

## Copy

- Buttons say verb plus object ("Sync GitHub", "Build the graph"), never "OK", "Submit" or a bare noun.
- Error anatomy: what failed, why, what to do, what was preserved, and an error code.
- Empty state: what goes here, and exactly one action.
- Forbidden: "Something went wrong", "Invalid input", "Are you sure?", "Coming soon".

## Known debt

None open. The Floor violations that exist today are listed here; no new violation may be added, and the list may only go down. The multi-size render check that principle 8 requires now exists as `pnpm render:check`, so it is no longer debt.

## Master and overrides

A per-view exception is allowed only as an override recorded in `docs/decisions.md`. Each override states the view, the rule number, why the rule cannot hold there, and what replaces it. An unrecorded exception is a Floor failure.

Recorded overrides: the principle 8 cold review (Reflex tier, a named person in the pull request) is waived for spec #90 and its UI/UX phase tickets under decision D28 in `docs/decisions.md`, where advisor approval recorded on spec issue #90 replaces that review for this phase only. No other override is open.

## Assets

Every asset enters with recorded provenance and licence (rule 10). The current set:

| asset | source | licence | record |
|---|---|---|---|
| fonts | none shipped; `--font-ui` and `--font-mono` name system families only | not applicable, no font files | `console/src/index.css` |
| icons | hand-drawn inline SVG strokes in `console/src/kit/Icon.tsx`, drawn for this project at 16 by 16 with no icon set imported and no dependency added | project-owned | `console/src/kit/Icon.tsx`, recorded under Floor rule 10; reconsider a library only if the glyph count passes about 40 |

Adding a font file or an icon set goes through the licence gate in `AGENTS.md` first.

## Design review format

Findings are ranked most severe first. Floor violations come above Reflex, and Reflex above Finish. Each finding is one table row. Prose findings and unranked lists are not used.

| # | file:line | rule | finding | fix |
|---|-----------|------|---------|-----|

Close the table with a count line by tier, for example: `Floor 0 · Reflex 0 · Finish 0`.
