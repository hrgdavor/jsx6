# SortableJS (vendored, cut-down, modern browsers only)

A maintained, vendored copy of [SortableJS](https://github.com/SortableJS/Sortable) **1.15.7**
(MIT, see [LICENSE](./LICENSE)), trimmed to the code the editors actually use. This folder in the
`jsx6` libs is its home and the source of the published `@jsx6/sortable` npm package; consumers
install it from npm and bundle it. The move-mode bridge in the consumer
(`src/preview/sortableBridge.js`) injects the engine into the live frame's realm as an inline
script, because Sortable reads its scroll root, ghost parent and hit tests off the global
`document`: a shell-realm instance pointed at frame elements would scroll and place the wrong
document. Shipping the whole npm UMD blob would carry subsystems the editors never reach, so this
folder holds only the modules and call sites that are used, and the consumer bundles it instead.

**Positioning:** this copy targets **modern browsers only** and keeps the API surface the
consumers use identical (the constructor, its options, `destroy()`, and the start/end/filter
callbacks). Anyone needing legacy-browser support or the plugin system
installs the original `sortablejs` package and uses it as-is.

The package is **published on npm** as `@jsx6/sortable` **1.15.7** (the version tracks upstream
SortableJS; the earlier `0.0.0-stage` entry was the staged-publish placeholder and is superseded).
Consumers depend on the published package; this folder stays the source the cut is maintained and
re-published from. The npm package the cuts were taken against is upstream `sortablejs` (recorded
in `UPSTREAM.json`); it is a diff source, never a consumer dependency.

## Upstream delta and bundle size

Compared with upstream SortableJS 1.15.7, this cut removes the plugin subsystem (including
`PluginManager`, plugin hooks, `Sortable.mount()` and plugin option indirection), IE11/legacy Edge
compatibility branches, and the import of the package version. It **keeps animation**, native and
fallback drag paths, touch delay, grouping and cloning, and the events used by the editors. The
full cut list is below.

| Minified distribution                         | Raw bytes      | Gzip bytes     |
| --------------------------------------------- | -------------: | -------------: |
| Upstream `Sortable.min.js`                    | 45,478         | 15,164         |
| This vendored entry, minified IIFE            | 29,246         | 10,512         |
| Difference                                    | 16,232 (35.7%) | 4,652 (30.7%)  |

The upstream figure is the published `sortablejs@1.15.7/Sortable.min.js` asset; the vendored
figure is `index.js` built with Bun for the browser as a minified IIFE.

## Files

| File                 | Origin                                                                           |
| -------------------- | -------------------------------------------------------------------------------- |
| `Sortable.js`        | upstream `src/Sortable.js`, cut (list below)                                     |
| `utils.js`           | upstream `src/utils.js`, cut                                                     |
| `Animation.js`       | upstream `src/Animation.js`, unmodified (the FLIP sibling shifts)                |
| `EventDispatcher.js` | upstream `src/EventDispatcher.js`, cut                                           |
| `BrowserInfo.js`     | upstream `src/BrowserInfo.js`, cut (two exports removed)                         |
| `index.js`           | entry: publishes the constructor and re-exports it for the consumer bundle       |
| `LICENSE`            | upstream MIT license, unmodified                                                 |
| `UPSTREAM.json`      | the upstream point, the WyHash of every cut file, and the local-change ledger    |
| `refresh.js`         | the maintenance script: hash gate, drift reports, ledger and freshness status    |

`PluginManager.js` is deliberately absent: every cut below removes its uses. Upstream-derived files
keep upstream CRLF so a diff against upstream stays content-only; `index.js`, this README,
`UPSTREAM.json` and `refresh.js` are jsx6-authored and LF.

## Cuts against upstream 1.15.7

1. **The plugin system, entirely.** `PluginManager.js` is not copied; in `Sortable.js` the
   `pluginEvent` definition and all fourteen of its call sites, the `initializePlugins` call, the
   `Sortable.mount` function and the `PluginManager.modifyOption` indirection (option writes become
   direct assignments) are gone; in `EventDispatcher.js` the import and the
   `PluginManager.getEventProperties` spread are gone. Reason: the npm package ships no plugins at
   all (its "complete" build is three bytes larger than its core), and the consumers mount none. The
   `dragOverEvent` seam keeps its call sites with a no-op body so the surrounding code reads as
   upstream.
2. **The version import.** Upstream reads `version` from `../package.json`, a sibling of `src/`; the
   vendored tree has none, so the constant is inlined as `'1.15.7'`.
3. **The legacy browser branches.** Modern browsers only: the IE11/Edge legs of both CustomEvent
   creations (`EventDispatcher.js` and Sortable's `move` event; the `createEvent` fallback is cut),
   the `cssFloat` legacy spelling, the pointer-events IE11 early return, the Edge/IE exclusion in
   the delay path, `utils.js`'s capture-mode negation and the `#1123` transform-walk IE11 skip.
   `BrowserInfo.js` loses the now-unimported `IE11OrLess` and `Edge` exports. The remaining
   browser flags (`Safari`, `IOS`, `FireFox`, `ChromeForAndroid`) stay: they gate modern-browser
   behavior (tap-on-select, pointer support, native DnD quirks), not legacy support.

## What was deliberately NOT cut

The native-drag/`forceFallback` path, touch delay/long-press, `dataTransfer` and the clone
machinery are interleaved with the live gesture code rather than standing apart from it. Cutting
them is surgery on the drag path that a headless probe (one browser, mouse events) cannot fully
verify, so they stay.

**Kept for the future on purpose:** group/pull/put and the add/remove/update events. Reserved
`layout` values in the consumers (slot layouts) will reorder across containers, and that machinery
is core, not plugin: a cut here would throw away the part the roadmap needs.

## How consumers build it

jsxed depends on the published `@jsx6/sortable` package (it linked this folder until 2027-01-01).
Its build pre-pass bundles `index.js` into `.tmp/sortable-vendor.iife.js` (minified IIFE) before
the shell build; a text plugin then maps the `jsxed-sortable-vendor` import in the bridge to that
file as text. The
entry assigns `globalThis.Sortable` itself: the inline script runs in the frame realm, and an
esbuild `globalName` would publish the module namespace instead of the constructor. The result
lands in a lazy chunk, off the startup path. Watch mode rebuilds the shell but not this pre-pass:
a change here needs a fresh consumer build.

## Pulling updates and maintenance

`UPSTREAM.json` records two things: the upstream point this cut was taken from (package, tag,
commit, date) and the WyHash of every upstream-derived file in this folder. `refresh.js` is the
maintenance gate and the update entry point:

- `bun refresh.js` (or `--check`) verifies the cut copy against the recorded hashes: an accidental
  edit to vendored code fails the gate instead of shipping silently. Exit code 1 on mismatch.
- `bun refresh.js --upstream <tag>` (or `--check <tag>`) shallow-clones that tag into a scratch
  directory in the system temp dir (never inside the repository), diffs every cut file against the
  upstream original with `git diff --no-index --numstat`, and lists upstream modules the cut does
  not know about. Drift against the recorded tag is expected (the cuts ARE the difference), so it
  is a report, never a failure.
- `bun refresh.js --adopt <tag>` records the new upstream point and re-records the cut hashes, then
  prints the drift report against the new tag as the re-cut work list. Adopting does NOT re-apply
  the cuts: the two passes below are manual surgery.
- After re-cutting, run `bun refresh.js --record` so the gate follows the new bytes, then the
  consumer checks (below) before treating the update as done.
- `bun refresh.js --status` answers "how up-to-date are we": it validates and prints the
  local-change ledger below, then (via `git ls-remote`, no clone) lists upstream tags newer than
  the recorded point and the default-branch HEAD. Offline it prints the ledger and says so.
  Exit code 1 on ledger problems.

Re-cut passes, in order: the plugin pass (cut 1 above, the fourteen call sites and the two
indirections), then the legacy pass (cut 3 above, listed call by call). Cut 2 is one constant.
The six ported PRs below are the remaining local deltas; when a newer tag is adopted, the
`--upstream` drift report locates each hunk and this section says what each port did.

## The local-change ledger

`UPSTREAM.json`'s `localChanges` array is the record of where this implementation stands against
upstream: one entry per local deviation, so a future "are we up to date" check reads a list
instead of re-deriving it from diffs. Each entry carries `id`, `kind` (`cut`, `patch` or `pr`),
`status` (`included`, `candidate` or `rejected`), the `files` it touches, a one-line `summary`,
the `pr` (`number`, `url`) when it is a PR, and `recordedAt`. The three cuts above are seeded as
`included`; the six ported PRs below are seeded as `included` too. `--adopt` never touches the
ledger; editing it is manual JSON surgery, and `--status` validates the shape (missing fields,
bad kinds/statuses, duplicate ids fail the run).

Workflow when a candidate gets ported: flip its entry to `included`, re-cut the files it lists,
run `--record`, then the consumer checks. When a candidate is passed over, flip it to `rejected`
with the reason appended to its summary; the entry stays so the next survey does not re-litigate
it. When upstream merges one of the carried PRs, adopting the newer tag makes the port part of
the baseline: drop the entry (or mark it `rejected` with "upstreamed in <tag>").

Style rule: upstream style is kept as-is (tabs, upstream formatting); do not run repo formatters or
linters over the upstream-derived files, they would rewrite vendored code and blur the diff against
upstream.

## Ported upstream PRs (surveyed 2027-01-01; all six integrated into this copy)

Upstream is minimally maintained but not dead: 1.15.7 shipped 2026-02-11 after a late-2024 burst,
and a wave of described, tested PRs arrived in Dec 2026. None of the six below is merged upstream
yet, so each port is a local delta this copy carries on top of 1.15.7; the ledger entries
`pr-2497` … `pr-2478` are all `included`. When upstream merges one, adopting the newer tag makes
the port part of the baseline and the ledger entry drops.

| PR                                                        | Fixes                                                                                           | Where it landed in this copy                                                                        |
| --                                                        | -----                                                                                           | -------                                                                                             |
| [#2497](https://github.com/SortableJS/Sortable/pull/2497) | End-drops after the last item skip trailing comments (`nextElementSibling` skips comment nodes) | `Sortable.js` `_onDragOver`: the end-insert reads `target.nextSibling`                              |
| [#2494](https://github.com/SortableJS/Sortable/pull/2494) | Space-separated `chosenClass`/`ghostClass` throw `InvalidCharacterError` on `classList.add()`   | `utils.js`: `R_SPACE` tightened to HTML whitespace, `toggleClass` splits the list and acts per token |
| [#2483](https://github.com/SortableJS/Sortable/pull/2483) | Fallback drag crashes when a framework re-render removes the dragged element mid-drag (#2307)   | `Sortable.js`: `dragEl.parentNode` guards in `nearestEmptyInsertDetectEvent` and `_emulateDragOver` |
| [#2486](https://github.com/SortableJS/Sortable/pull/2486) | Ghost placement assumes LTR rows; mirrors x-coordinates for `direction: rtl`                    | `Sortable.js`: new `_runsRightToLeft`/`_mirrorX` helpers, `rtl` threaded through `_ghostIsFirst`/`_ghostIsLast` and the `_getSwapDirection` inputs |
| [#2459](https://github.com/SortableJS/Sortable/pull/2459) | `insertBefore` destroys node state (video, focus, animations)                                   | `utils.js`: new `insertOrMoveBefore` (feature-detected `moveBefore()`, `insertBefore` fallback) + export; every `Sortable.js` insertion site uses it; the PR's plugin call sites do not exist in this cut |
| [#2478](https://github.com/SortableJS/Sortable/pull/2478) | Authored `transform`/`transition` on dragged cards lost during FLIP animation                   | `Animation.js`: authored style preserved via `sortableAnimationStyle`/`animationOffset`; `Sortable.js`: ghost creation keeps the source's transform and authored origin, ghost sizing uses `offsetWidth`/`offsetHeight`, fallback scale reads the ghost's parent, the `#1276` `translateZ(0)` and the drag-end transform reset are gone |

## Verification (consumer side)

- jsxed `bun test test/preview/sortableMove.test.js` for the pure drop math.
- The jsxed live probe (workspace `.tmp/move-mode-sortable-probe.js`): arm move mode, drag a chip,
  watch the ghost and the sibling shifts, release, and confirm the source edit and the disarm.
- This folder's own gate: `bun refresh.js --check` reports no drift against `UPSTREAM.json`.
