# Licensing

Engineering policy and working draft; not legal advice and not reviewed by counsel.

## Boundary

Port Atlas and its first-party source and documentation are proprietary, all
rights reserved. Third-party dependencies retain their own licences; see
`THIRD-PARTY-NOTICES.md`. `package.json` is private and UNLICENSED; this does
not change third-party rights.

## Dependency policy

The shipped allowlist is MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC,
BlueOak-1.0.0 and 0BSD. WTFPL and CC0-1.0 may be selected only as a branch of an
OR expression. `AGENTS.md` keeps the stricter requirement for **new** direct
dependencies: MIT, unless explicitly approved by the owner. The owner approved
these non-MIT direct dependencies: @playwright/test (Apache-2.0, development
only) and TypeScript (Apache-2.0, development only). @biomejs/biome is accepted
on its MIT branch. The owner also approved one external tool that is not an npm
dependency and is never linked or shipped: graphify (PyPI package `graphifyy`
0.9.124, Apache-2.0 with an MIT-licensed component), run only as a
command-line tool on pinned repository exports.

GPL, LGPL, AGPL, SSPL, Commons Clause and unknown or missing licences always
fail, including in development dependencies and in any branch of an SPDX
expression. For AND, every term must pass; for OR, every branch must be
permitted under the allowlist and OR-only rules above. A mixed expression such
as `MPL-2.0 OR MIT` is rejected unless a matching exception is recorded; the
notice must include the selected branch's licence text. Unsupported or
malformed expressions fail closed.

Non-allowlisted licences require an owner-approved recorded exception with a
written rationale, exact dependency/version/licence and scope in
`licensing-exceptions.json`. Exceptions cannot waive the always-fail list and
stale exceptions fail the gate. One exception is carried over from nexuus-bot:
lightningcss and its native platform packages (MPL-2.0), approved solely as
build tools for Tailwind 4 and Vite, which may not be distributed. No other
non-allowlisted package is present in the current tree.

Vendored font files fail the licence gate. There is no asset approval
mechanism; adding a font requires a reviewed licence and an appropriate guard.

## Reviewed licence texts

Some packages declare a licence but publish no licence file. When the notice
generation reports `licence text is missing`, record the upstream text
verbatim in `third-party-licences/<name>-<version>-<licence>.txt`, with a
header naming the repository, path and commit it came from, and register it in
`reviewedTexts` in `scripts/check-licenses.mjs` keyed by `name@version`. The
gate checks that the recorded text matches the selected licence terms; a
missing or mismatching text fails. The owner confirms each recorded text.
Remove the entry when a later version of the package ships its licence file.
Two texts are recorded for production packages that omit theirs:
react-compiler-runtime@1.0.0 and react-remove-scroll-bar@2.3.8.

## Checks

`pnpm check:licenses` checks the full installed dependency tree for always-fail
licences and unapproved licences, and the production dependency tree against
the allowlist. It does not build the app or inspect bundles, so bundled assets
and embedded dependencies require separate release review. `pnpm
check:licenses --write` regenerates `THIRD-PARTY-NOTICES.md`; the default
`--check` fails on stale notices and exceptions. The notice covers pnpm's
production dependencies. An OR selection must carry its permitted text.
Packages with no licence file in their published package fail the notice
generation; resolve these gaps before distribution.
