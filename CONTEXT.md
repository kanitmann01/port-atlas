# Context

Plain words for the port, so everyone means the same thing. Product definition and authority order live in `docs/vision.md`; this glossary defines its terms.

## Faithful transfer

Moving a piece of work from the old system to the new system so that what people can see, do, and rely on stays the same. A deliberate difference is not part of a faithful transfer unless it is recorded as an exception. The goal is sameness of behaviour, not sameness with what the new system hopes to become later.

## Observable fidelity

How faithfully the new behaviour matches the old behaviour where it can be seen or relied on. This covers what people read, the results they get, how errors behave, and promises made to other systems. How the inside is arranged can follow the customs of the new home.

## Exception

A deliberate difference from the old behaviour, approved by the owner and kept visible on the item. An exception says what the old behaviour was, what the new behaviour does instead, and why the difference is allowed. Done never hides an exception.

## Acceptance criteria

The written statements, agreed before porting starts, of what the old system does now and what the new system must do in its place. Each statement can be checked. The owner approves the criteria before porting begins, so the goalposts are fixed before code moves.

## Advisor note

A warning left by a helper that only looks and suggests. It changes nothing. It points at something risky to watch when checking, such as a neighbouring piece that might be affected or tangled code that needs a recorded choice. Every advisor note must become a named check in the criteria or be waived by the owner.

## Job sheet

The full set of instructions for porting one piece of work. It names the exact old material to translate, the behaviour to preserve and the checks to run, the customs of the new system, what done means, any approved exceptions, and the advisor notes with what was decided about each one.

## Queue and gates

The queue is the ordered line of job sheets waiting to be ported, arranged so that a piece moves only after the pieces it depends on. Gates are the stops in that line where approval is needed before work moves on: approval of the criteria, approval of any exceptions, and the owner's final confirmation that the work is done. Work in the queue is waiting, in progress, being checked, blocked, or done, and only a limited number of helpers work at once.

## Tier 0 capability

The top level of the map: what the system does, grouped by business area and its sections. This is the level at which the owner chooses which piece to port, in business terms rather than code terms.

## Tier 1 component

The next level of the map: the main parts of the system and how they connect to each other, from what people use, through the working parts behind it, to where information is kept and any outside services involved.

## Tier 2 code connections

The next level of the map: the pieces of code inside each part, and which piece uses, calls, or depends on which other piece. This level shows the internal connections that must survive the move.

## Discovered feature

A piece of the source the mining pass found and the owner accepted in Review. It is recorded as found, overlapping features included, and it moves nothing by itself: no port item, queue entry or board card is created. Features are the raw material the owner selects from.

## Migration unit

One executable piece of the move: a single source file's nodes grouped into one port item when the owner selects them. A discovered feature spanning several files becomes several units, one file at a time, and never pulls unselected files in. Two units never own the same source node.

## Tier 3 data points

The finest level of the map: each individual piece of information inside a piece of code, where it comes from, how it changes, and where it goes. This level shows that the handling of information itself is preserved, not only what appears on the surface.

## Done

The owner has confirmed that the piece is ported. Done means the agreed behaviour was checked against the new system and passed, the new piece sits in the same place at every tier as the old piece or the difference is an approved exception, and leanness has been recorded. No helper, and no passing check on its own, can declare done.
