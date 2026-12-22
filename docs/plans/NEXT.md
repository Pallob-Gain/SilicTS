<!-- SilicTS planning document. Project license not selected. -->

# Native-performance checkpoint

## Working agreement

Continue through the final roadmap stage and its verification unless the user asks to pause or a genuine blocker requires their input. Progress reports, passing checkpoints and local commits are intermediate steps. Keep updates brief and reserve the full `npm test` and `cargo test --workspace` runs for the final stage (NG10), as the user ordered. That departs from the AGENTS.md sentence requiring both for changes crossing the compiler/runtime boundary; NG1's AGENTS.md update amends it ([principles](roadmap.md#principles-for-the-ng-stages)). Prefer compile-time proofs and prioritize MCU performance, then RAM, then flash.

Since 2026-12-14 the remaining work follows stages NG1 to NG10 of the [native-gap analysis](native-gap-analysis.md#5-the-final-plan), adopted in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10) together with the external review of the same day. The roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) shows which stage carries each open S2a to S5 item. Judge every stage by the [gate rules](roadmap.md#gate-rules): the overall improvement of each suite decides, small absolute changes within noise are acceptable, and no significant regression in a frequently executed operation may hide behind a suite-wide gain.

## Start here on dev_claude

`dev_claude` continues from `a4177d444`, the last commit on `dev_pending`. It is
local and unpushed. It completes the remaining NG and N1 work.
[changes.md](changes.md#completion-of-the-ng-stages-on-dev_claude-from-2026-12-22-utc)
records what landed. `node tools/board-kit.mjs analyze` prints all 60 cycle limits
for a sealed session. The baseline meets 32 of them.

Work runs in one branch per topic. Each gets an independent adversarial review and
a fix pass before it merges into `dev_claude`.

| Branch | Stages | Content |
|---|---|---|
| `claude/ng-loops` | NG1, NG7, N1 | Inline checkpoint poll, strip-mined loops, buffer windows |
| `claude/ng-records` | NG6 | Record allocation, alignment, field loads and reference counts |
| `claude/ng-props` | NG5, NG6 | Property reads, checked parameters, string accounting |
| `claude/ng-json` | NG9 | String scanning, shape cache, typed readers and writers |
| `claude/ng-async` | NG4, NG8 | Suspension, resumption, reactions and timers |
| `claude/ng-collections` | NG7, NG2 | Map and Set insertion, probes and iteration, growth control |
| `claude/ng-controls` | NG10 | C and C++ ports, extra controls, full board matrix |

After those merge:

0. Remove old-format support. The user decided on 2026-12-21 that only the current
   package format has to work. The local inventory `out/claude/analysis/old-formats.json`
   lists each item with a second reader's verdict. Start with the independent items
   (resource read v1, the whole-package fixed loader, implicit onboard touch, short
   manifest schemas, `legacy-fonts`). Then rebuild the Rust fixtures as UVM40 and
   remove the version branches of the reader and verifier with them. Keep board policy
   versions 1 to 3, JSON schema versions, native binding versions and the external
   C-library ABIs, which current builds still use.
1. Read state slots inline. The runtime rejects a state write of a different type,
   so the declared initial value fixes the kind of a slot. Record the dependency of
   a binding exactly as the helper does.
2. Replace the whole-program collector proofs with one graph that admits cycles made
   once at startup, then track only cycle-capable types. The gate is
   `cycleCollector: omitted` in the benchmark images.
3. Give every remaining managed helper site a reason in the linked audit.
4. Evaluate D7 with its receipt. It stays off if the gate fails.
5. Run a paired ES3C28P session against `a4177d444`, the full NG10 matrix, then
   `npm test` and `cargo test --workspace` once on the final revision.

## Rules that are easy to miss

- Local commits are approved for this work, always without an attribution line.
  Never push without the user's explicit approval.
- Never read or print the `config.ts` of `wifi-server`, `music` or `voice-assistant`.
  Never run the Voice Assistant simulator, and never flash Voice Assistant or Echo Bot.
- The branches `claude/modest-dhawan-85cc00` and `claude/nice-lamarr-536cca` carry
  attribution lines. Rewrite those messages before merging either.
- Start firmware builds from PowerShell. ESP-IDF rejects the shell variables of Git Bash.
- Keep the PC responsive during a board session. When it is saturated, the port opens
  late and the first lines of a short suite are lost.
- Worktrees link `.cache`, `.uvm` and `node_modules` to the main checkout. Remove the
  links before deleting a worktree.
- The [other rules](README.md#rules-for-whoever-continues) and
  [AGENTS.md](../../AGENTS.md) apply as well.

Earlier handoffs are in [the checkpoint history](checkpoints.md).
