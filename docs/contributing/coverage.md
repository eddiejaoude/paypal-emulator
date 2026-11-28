# Coverage floors and the ratchet rule

The detail behind
[Floors and the ratchet rule](../../CONTRIBUTING.md#floors-and-the-ratchet-rule)
in CONTRIBUTING.md: what each floor in `coverage-floors.json` gates, why
branches are gated, how the unit and e2e halves' branches are merged, and the
arithmetic and measurements behind each headroom band.

`coverage-floors.json` holds the minimum percentages:

- `unit.lines`: the unit suite alone, enforced in `vitest.config.mts`'s `onEnd`
  and therefore by any run with coverage on, which means `npm run test:unit`.
  Lines only, deliberately: this is the pre-commit inner loop, and the merged
  gate below already holds branches over the same code.
- `e2e.lines`: the e2e half alone, before the merge, enforced by
  `scripts/coverage-e2e.mjs` against `coverage/e2e/lcov.info` as the last step
  of `npm run test:e2e:coverage`. Lines only, like `unit.lines`. It exists so
  a drop in what the e2e suite reaches fails under its own name, rather than
  surfacing as a merged scope under its floor with nothing pointing at the
  e2e half (#976, #1007).
- `total`, and one entry per scope (`lib/**`, `app/**`, `components/**`) on
  the merged report, each gating **`lines` and `branches`** (enforced by the
  gate). The three scopes exist because a single average hides a whole layer:
  the client state machines under `components/**` can rot for a while without
  moving `total` by a point.

**Why branches are gated as well** (#309): line coverage reached 93% while
branch coverage sat at 74%, and a line floor cannot tell the difference. The
clearest case in the tree at the time was `lib/tunnel-webhook.ts`, taken from
18.9% to 100% lines by tests that left it at 44.7% branches: they covered every
path and fewer than half the decisions. Branch floors are set by the same
ratchet rule as line floors (below), and are compared against
`branchesPct` in `scripts/coverage-common.mjs`, which counts one outcome per
`BRDA:` record and treats an outcome the run never reached as missed.

**How the two halves' branches are merged** (#976): by source construct, not
by monocart. monocart keeps both halves' copy of a branch unless the offsets
each half mapped back to the source match exactly, and the unit half (Vitest's
transform) and the e2e half (a minified Turbopack build) rarely agree, so the
merged report counted about unit plus e2e branches: 21742 against 12477 and
13391 on one real run, and a branch floor that moved with what the e2e half
happened to hit. `coverage:merge` therefore rebuilds the `BRDA:` records of
`coverage/merged/lcov.info` with `unionBranches` in
`scripts/coverage-common.mjs`. The population comes from each file's own
syntax tree (if/else, ternaries, logical operands, switch cases, default
values), so one tree always has the same count. It is close to monocart's
count but not identical: `branchConstructs` names the two shapes where they
differ. An outcome is taken when either half reported a taken branch inside
it. The skipped body of an `if` is also taken when a taken branch lies inside
the statement after it, if the `if` sits in a statement list and its body
always leaves. Reported locations that fit no outcome are dropped, and the
merge step prints how many of those had a positive count. On that run's data
the union is 14177 outcomes and every scope's branch figure rose (`total`
77.50 to 86.01); `DA:` records are untouched. monocart's own HTML report still
shows its double count.

The branch floors in `coverage-floors.json` were set against monocart's
double-counted population, so the union left them well below what it
measures. They were re-based to the union population in #1011, as decided on
#976, by the ratchet rule below, from the gate run on `a5d20b76`: `total`
87.59% to a floor of 87 (was 75), `lib/**` 89.99% to 89 (was 77), `app/**`
81.30% to 81 (was 69) and `components/**` 85.04% to 84 (was 75). The line
floors were not part of that decision and were left as they were; raising
`app/**` and `components/**` lines by the same rule is #1145.

Functions are **not** gated. They were 89% when #309 measured them, and a third
metric per scope is three more numbers to maintain without a failure named that
it would have caught; branches are where the untested decisions were. Revisit
with a case, not with a preference.

**Floors only ever ratchet up, and only as far as still leaves headroom.** When
a measured figure can support an integer floor above the current one while
leaving at least 0.25 points clear, the PR prints "bump the floor". Raise the
floor to the greatest such integer: the measured figure's integer part when its
fractional part is at least 0.25, and one less otherwise. Never to the figure it
just measured, and a PR may never lower a floor, except `e2e.lines` under its
own rule below.

The rule is the same for `unit.lines`, on the line `npm run test:unit` prints
after its coverage summary: "bump the floor to 95 in coverage-floors.json
(unit.lines)" names the integer to take, worked out the same way. Both
surfaces read their states and their wording from
`scripts/coverage-common.mjs` (`floorState`, `FLOOR_NOTES`), so the table and
the unit line cannot drift into two sentences for one state (#442).

The 0.25 qualification is the gate's own headroom band (see the paragraph
below), and it is there because an integer floor leaves exactly the fractional
part of the measured figure as headroom. Without it the rule tells a developer
to set a floor the very next run names as a defect: on the merged report this
paragraph was written against, all three rows the gate invited a bump on would
have landed inside the band, `app/**` lines 92.05 leaving 0.05, `total`
branches 76.21 leaving 0.21 and `components/**` branches 76.23 leaving 0.23.
A ratchet that the next push is refused for is #427 one step earlier.

The hint stays advisory rather than becoming a failure, decided in #309: every
line margin in this repository is under one point (`app/**` had 0.40), so a
gate that failed on a floor left below measured would charge the next unrelated
PR for headroom it did not create. Every `coverage.exclude`/source-filter
exemption carries a one-line justification (see `scripts/coverage-common.mjs`).

**The e2e floor keeps a 5 point margin instead** (#1007). The 0.25 point
band does not apply to `e2e.lines`, and the merged gate never reads it. The
e2e figure moves for honest reasons: a pull request whose new code only unit
tests reach lowers it with nothing wrong. So the floor sits 5 points under
the measured e2e figure, rounded down to a whole number
(`E2E_MARGIN_POINTS` in `scripts/coverage-e2e.mjs`). Two healthy runs
differed by 0.37 points, and the run that lost an input sat 22.76 points
under them, so 5 points catches that loss and leaves room for ordinary
movement. The floor may be raised when the figure sits more than 5 points
above it, to the greatest integer that still leaves 5 points clear; the e2e
step prints "the floor may be raised to 81" (or whichever integer) when one
exists. It is never lowered without a recorded reason: a pull request that
lowers it states the measured figure and why in its body.

**A floor with no headroom is named, not refused** (#428). A row within 0.25
points of its floor prints "no headroom for the next merge, add tests" rather
than "ok", because a floor equal to the figure that set it does not gate the
branch that raised it: merging adds that branch's own lines to the population,
so the deficit lands on whoever pushes next. That is #427, where `lib/**`
branches passed at 77.00 against a floor of 77 and the same code measured
76.98 once merged, with `.husky/pre-push` then refusing everybody. The note
names the action that is available whoever reads it: adding tests is, and
lowering the floor never is. It is advisory like "bump the floor", so it
cannot change an exit code and can never refuse a floor somebody raised
correctly.

The unit floor names the same state on every run with coverage on, as a line
reading "Unit line coverage 94.10% is 0.10 points above the floor 94%: no
headroom for the next merge, add tests" (#442). It matters more there, not
less: `.husky/pre-commit` runs `npm run test:unit`, so a `unit.lines` floor
with no headroom refuses the next developer's commit, not their push. The line
is advisory too: the refusal below the floor is still the only path that sets
an exit code, and `tests/unit/coverage-floors.test.ts` holds that for every
state. A figure clear of the band prints nothing, so the inner loop stays
quiet until there is something to do.

The unit band is 0.25 points by measurement, not by copying the merged one:
across the 20 merges to `main` before #442 that touched `lib/`, `app/` or
`components/`, `unit.lines` moved by 0.00 at 13 of them, its largest single
move was a 0.15 drop and its deepest run of drops was 0.17, so 0.25 is the
smallest quarter point that outlasts the worst drawdown seen. The two bands are
separate constants (`UNIT_HEADROOM_POINTS` and `MERGED_HEADROOM_POINTS`) so a
later measurement can move one without the other.

The gate's table names the metric per row and says which file it read, because
`coverage:merge` prints monocart's own line percentage in the same step and the
two differ by over a point: monocart counts the lines its v8-to-source mapping
produced, the gate counts `DA:` records from `coverage/merged/lcov.info`. The
gate's numbers are the authoritative ones. monocart's branch percentage is not
printed at all, because the lcov's branches are the union above, not monocart's.
