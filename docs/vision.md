# Port Atlas vision

Port Atlas is a software-agnostic framework for moving software from one
programming language or platform to another, intact. You point it at one
repository (the source) and one new repository (the target). It maps the
source completely, lets a human select what moves, gets the behaviour of the
selected piece written down and approved before any code is written, has
coding agents rewrite that piece one-to-one in the target only, and requires
proof before anything is called done: behaviour checks on the new code plus
the same position in the same ontology at every tier. The source is pinned
read-only and never revisited after its piece is ported. What happens to the
old project afterwards is the human's business, outside the tool.

This document is the single authority on what the product is. If any other
document disagrees with it, this document wins. Decision history lives in
`docs/decisions.md`; plain-word definitions live in `CONTEXT.md`; the
realignment spec is issue #62. Superseded material (the original spec #1
framing and the archived HTML prototype) has been removed from the tree so
that no reader, human or agent, can mistake it for current guidance.

## The problem

Moving software between languages by hand and by memory fails quietly.
An agent or a developer told to "clone this exactly" sees only what fits in
context, drops or invents what it never saw, judges its own work, and leaves
no record of what was skipped. For a small file that is acceptable. For a
real application, moved piece by piece over weeks by several agents, there
is no inventory, no agreed definition of "same behaviour", no independent
check, and no proof of what remains. Executives asked "how far along is the
migration, and what exactly has moved?" get impressions instead of evidence.

Port Atlas removes those failure modes:

1. **Complete inventory first.** The source (and target) are extracted into
   one knowledge graph in four tiers before any porting work is selected:
   Tier 0, what the system does, grouped by business capability; Tier 1, the
   component architecture (user interface to backend to data storage and
   services); Tier 2, code connections (which class, function and module
   calls or depends on which); Tier 3, data points inside functions (where
   each value comes from, how it changes, where it goes).
2. **Selection by a human, on the visual map.** The owner reviews the map
   and selects which module moves now. Selection is the include decision:
   a selected piece becomes a tracked port item moving toward the queue.
   Everything not selected stays visibly remaining on the map and board.
   A deliberate exclusion is recorded (skip with a decision reference), so
   "not moving" is a decision on the record, never an oversight.
3. **Criteria before code.** For the selected piece, agents draft acceptance
   criteria: current behaviour (read from the old code) beside expected
   behaviour (the same behaviour in the new code). An advisor agent reads
   only the module being touched, changes nothing, and leaves risk notes.
   Every advisor note must become a named check in the criteria or be
   waived by the owner before the criteria gate can pass. The owner
   approves the criteria revision. The goalposts are fixed before code
   moves.
4. **One-to-one translation under control.** Porting is performed by coding
   agents (one or a swarm), each handed one immutable job sheet: exact
   source pointers, behaviour to preserve with its checks, target
   conventions, done meaning, approved exceptions, advisor dispositions.
   Work waits in a dependency-ordered queue with an assignment limit, so
   two agents never port the same piece and pieces move after their
   dependencies. Agents work only inside the new target project.
5. **Proof, not promises.** A piece is done only when all of these hold:
   behaviour checks actually run against the new code pass (unit,
   integration, or recorded manual scenarios, each tied to a criterion,
   with an evidence pointer); per-tier conformance shows the new item in
   the same ontology position as its old item using six distinct outcomes
   (matched, mismatched, genuinely-not-applicable with a positive
   structural-absence rationale tied to its tier, slice-grounded evidence
   and owner approval, extraction-unavailable,
   missing expected functionality, or an explicitly approved exception), with
   extraction gaps blocking complete conformance and Done; deliberate
   differences are exceptions approved by the owner
   and kept visible on the item; leanness is recorded per finished item
   (single-use helpers, production and test sizes, breaches approved);
   and the owner personally confirms done. No ticket state, link, checkbox,
   green run, or free-text note substitutes for any part of that proof.
6. **Traceability throughout.** Every finished piece traces back: old item,
   criteria revision, advisor notes and dispositions, job sheet, checks,
   exceptions, tier positions, proof record. The record survives agent
   changes because it lives in the registry, not in a conversation.

## The executive surface

The proof above is worthless if only engineers can read it. The console is
the executive proof surface, and it is part of the product definition, not
decoration on the engine:

- **Port Map (list and canvas).** The four tiers rendered visually. This is
  where selection happens: the owner picks what moves, sees what each piece
  contains and connects to, and sees conformance (the six outcomes of D35)
  as shape plus label, never colour alone. Unselected work stays
  visible as remaining scope.
- **Board.** Derived columns only (waiting, in progress, being checked,
  blocked, done), computed from queue, criteria gate and proof state.
  Columns are never stored and never moved by hand; a card there is a
  claim with evidence behind it.
- **Overview and charts.** Counts by lifecycle, board column, queue state
  and per-tier conformance; scope over time by board state (done means the
  full proof record, defined on the chart itself) and burn as cost
  observability only. Executives read progress here; the definitions are
  printed on the surface so the numbers cannot be misread later.
- **Proof detail.** The evidence-first page for one item: criteria,
  advisor notes and dispositions, behaviour checks with evidence pointers,
  per-tier conformance, visible exceptions, leanness, queue state, and
  only then the gate actions (exception approval, genuine-inapplicability
  approval, done confirmation), guarded by a proof digest so stale approvals
  are refused.
- **Features.** Every discovered feature (a mined entry accepted in
  Review) browsable in full with its evidence and its coverage against
  the port items: the discovery stage of the journey, and a selection
  entry beside the Port Map file selection.
- **Items, Review, Runs, Checklist, Tickets, Flows.** The work queue with
  filters and bulk selection; the proposal review queue where mined and
  mapped items are accepted or rejected with reasons; the run history
  showing every machine action including interrupted jobs; the checklist
  agents tick only with proof references; the read-only ticket ledger;
  and the flows describing how users move through the system.

An executive should be able to open the console, look at the map, and
answer without asking an engineer: what exists, what have we selected to
move, what is included, what is excluded and why, what is proven done,
what is merely claimed, and what remains.

## Principles

- **Software-agnostic, pair by settings.** Repository names, paths, roles
  and adapter choices come from workspace settings. The pair tracked in
  this repository's example config is a proving case only. The same loop
  serves any organisation moving any application between any languages.
- **Faithful transfer.** The standard is sameness of observable behaviour
  with today’s source: inputs, outputs, interactions, state, errors, and
  user-visible or contractual wording. Internal code shape follows the new
  project’s conventions. The target's future goals are never port criteria
  or verification evidence.
- **Source frozen.** The source is read once from pinned copies. It is
  never edited, never executed as proof, and never revisited after a piece
  is ported. All writes happen in the new target project (swarm runs
  execute in run folders or target worktrees, never in the source).
- **The advisor only advises.** The advisor reads the module being touched
  (or, after the port, the new code against the criteria), changes nothing,
  and leaves notes. Notes that are not converted to checks or waived block
  the gate. Coders never grade their own homework silently.
- **Owner gates stay human.** Criteria approval, exception approval,
  genuine-inapplicability approval, leanness breach approval, and final done
  confirmation belong to the owner. Agents prepare and check; the owner
  decides.
- **Done never hides a deviation.** Exceptions ride on the item, counted
  and visible, even when the item is done.
- **Lean target.** Bloat is recorded per finished item and breaches need
  owner approval, like exceptions. New dependencies are MIT-licensed and
  justified; the framework does not reinvent maintained components without
  recording why.
- **Local-first and private.** One owner, one machine, 127.0.0.1, per-launch
  session token. No hosted service, no remote access in this product.

## What "minimum viable" means here

The minimum viable product is one real piece, from a repository the tool
has never been tuned for, moved live through the whole loop above: mapped
graph built, module selected on the visual map, criteria drafted and
approved, advisor notes dispositioned, job sheet queued and assigned, one
real coding agent porting it into a new target repository while the source
stays byte-identical, behaviour checks run on the new code, per-tier
conformance proposed by the mapping task and accepted in Review, proof
recorded, charts populated from the run’s own events, and the owner
confirming done. Canvas, mapping and charts are inside that demonstration
because executives must see selection, conformance and progress; they are
requirements, not polish to be cut when time is short.

Anything that does not serve that demonstration or the loop it proves is
backlog, however interesting. Polish, journeys, audits and performance
suites earn their way back in only after the loop is proven live.

## Reading order for agents

1. This document (`docs/vision.md`): what the product is and why.
2. `CONTEXT.md`: plain-word definitions of the domain terms.
3. `docs/decisions.md`: the decision log (rows marked superseded are history,
   not guidance).
4. Issue #62 (spec): the faithful-transfer realignment and its tickets.
5. `docs/reference.md`: commands, interfaces, security model, adapters.
6. `docs/design-language.md`: console design rules, when doing UI work.

Do not read superseded spec #1 as guidance; where it conflicts with #62 and
this document, it loses. There is no prototype HTML in the tree any more:
the running console under the render check is the visual reference.
