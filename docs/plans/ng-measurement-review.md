<!-- SilicTS performance notes. Project license not selected. -->

# What the native measurements establish

Reviewed 2026-12-21 UTC. The following observations concern older ES3C28P
runs. See the [final COM8 comparison](reference-board-ng.md#final-extended-comparison-on-com8) for
the newer changes. The two boards, build profiles and revisions have
different baselines.

## Where the 7% came from

[Session 81](native-integration-results.md) compared `db25b0eb6` with
`5d2f11549` on **extended only**. Use each case's candidate time divided
by its control time, then take the geometric mean. Exclude the round
itself. Each operation and table size has equal weight, regardless of
the number of calls a real application makes.

| Selection from the same run | Cases | Change in time |
| --- | ---: | ---: |
| Entire extended suite | 34 | −6.99% |
| Exclude the single largest gain, Set insertion at 256 | 33 | −4.72% |
| Exclude Map insertion at all three sizes | 31 | −4.98% |
| Exclude all three Map insertions and all three Set insertions | 28 | −1.25% |
| Only Map and Set | 24 | −10.60% |
| Exclude Map and Set | 10 | +2.26% |

The largest two savings were Set insertion at 256 (−58.0%) and Map
insertion at 256 (−51.6%). Eight-key Map insertion took 1.7% longer.
The full round fell from 62.990 to 59.415 ms. Neither measure predicts
general application speed. The source report on the measuring machine is
`out/waves/ng9-paired-81/verify/report.json`, under `suites[0].cases`.
Exclude `round-ms` and use the unrounded `ratio` field. Remove
`/^(map-set|set-add)-/` for the six insertions.

The [gate rules](roadmap.md#gate-rules) allow small absolute changes
within noise. For example, generator iteration went from 0.078 to
0.094 µs (+20.5%, +0.016 µs). A missing regression flag does not
establish equivalence. Reports now show both deltas, repeated separation
below the absolute threshold and sensitivity to dropping the largest gain
or all Map/Set cases. The pass rule stays the same.

## Scope of the timing limits

The session 78 figure **6 of 17** covered a selected set of limits.
It excluded NG7 and NG8. Session 81 evaluated only ten selected
limits, of which two passed. Do not combine these into a release score.
The [original stage targets](native-gap-analysis.md) overlap and include
requirements besides timing. This is the historical session 78 timing
recount, including those overlaps. The [reporting tool](../../tools/board-kit-roadmap.mjs)
now lists all 60 fixed cycle targets, including missing measurements.
Session 81 measured 30 of those entries and met 11. This tally uses
each stage's own target, independent of the selected session verdict.

| Stage | Targets met | Qualification |
| --- | ---: | --- |
| NG1 | 12/14 plus 2/3 estimated comparisons | Byte scan missed. Int16 and PCM met the estimated 3× limit. |
| NG2 | 6/6 | Insertion tests include more work than just growing storage. |
| NG3 | 6/6 | Fixed benchmark inputs. |
| NG4 | 0/4 | Includes first-use and steady execution. |
| NG5 | 2/2 | Fixed strings. |
| NG6 | 0/2 | Local read and retained store. |
| NG7 | 4/15 | Includes public cursors. |
| NG8 | 0/5 | Includes suspension and iteration. |
| NG9 | 0/5 | Repeated JSON rows. |
| NG10 | 0/1 | Shared retained-store target. This does not authorize D7. |

The three extra cases lack same-build C references in the 59-case
table. Using the [original estimates](design/wave1-es3c28p.md) gives
3.556 / 0.018 = 197.6× for byte scan, 0.140 / 0.068 = 2.06× for
stepped Int16 and 57.7385 / 19.8 = 2.92× for PCM. These ratios compare
against historical C runs on COM8, a different board. Report the original µs as well as the estimate.

## Applications and memory

The [offline comparisons](native-integration-results.md#historical-application-comparisons)
between `4908aadab` and `5ce9266bd` showed the same dashboard checksums
in both orders. Median render time rose from 83.0475 to 84.5495 ms
and from 83.001 to 84.551 ms, about 1.8%. HTTP and Wi-Fi were outside
that measurement. Music's seven muted WAV commands took 59.294 to
44.159 ms to apply (−25.5%). Peer callbacks were effectively flat
at 42.993 to 43.126 ms. These timings cannot answer whether a stream
breaks up or a real slider responds promptly.

Comparing `1dec344fc` to `5ce9266bd` across several stages gives the
following changes. The main benchmark source changed too. Attribute
costs to a specific change only with the same workload on both sides.

| Measurement in bytes | Earlier | Later | Difference |
| --- | ---: | ---: | ---: |
| Main application | 707,632 | 737,056 | +29,424 |
| Timers workload application | 533,872 | 601,728 | +67,856 |
| Timers minimum free main stack | 54,832 | 50,040 | −4,792 |

In session 78 alone Main grew 1,120 bytes and Timers grew 2,880 bytes.
Timers stack headroom matched on that pair. Do not extrapolate that
stack change to each firmware image.

## Numeric decisions

The original example in `0d5d7b019` inferred `f64` for `25.5`.
The later direction was “we should use 32 bit float unless user use
f64”. Commit `7938199c4` changed the example inside the guideline.
The active rule is [f32 for inferred floating work](design/native-numeric-types.md#2-automatic-type-inference).
Explicit f64 operands, destinations and API contracts retain double
precision. Preserve original guidance and identify superseding decisions
separately in future edits.

A count of explicit numeric constructors across tracked TS/TSX examples
found 171 before `169f60bcc`, 322 at that change and 327 at
`01d24f299`. Counts depend on the files and aliases included. This
confirms the increased annotation burden. A total of 340 was not
independently reproduced. Inferred integer array loops, aliases, indexed
reads and nullable collection reads now have
[compiled-width checks](../../tests/numeric-accumulator.test.mjs).
A known integer slot with an integer default can stay integer.
`parseInt` still has to represent NaN and results outside a 32-bit
integer. An unchecked conversion of all calls would change behavior.

## Remaining checks

Use a single revision for a paired run with all three suites. Include
changing data, first-use costs, dashboard latency, music playback and
memory under load. The headless board cannot establish ES3C28P timing.
Host growth tests check reservation counts and quota behavior. The
allocator-only comparison on the board and reference-count removal
approval still require their own evidence.
