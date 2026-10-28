# Dev patch protocol (T1)

`src/devPatch.js` is the dev-only **T1 runtime patch protocol**: it applies a source edit that changes
one *named binding* — a signal value, a computed getter or a named event handler — to the already
mounted component, without re-rendering or remounting it. It is the jsx6 half of plan 22's feedback
tier T1 ("runtime patch, debounced 0–80 ms"); jsxed routes an edit here and falls back to its
structural T2 transform when this protocol refuses.

```js
import { enableDevRegistry, patchBinding, restoreLastGood } from '@jsx6/jsx6'

enableDevRegistry()
const patched = await patchBinding({ kind: 'signal', name: 'count', value: 3 })
if (!patched.ok) {
  // keep the last good state: the binding was not changed
}
await restoreLastGood(patched.key) // put the previous value back
```

The protocol is built on the records the dev registry (`src/devRegistry.js`) keeps; importing either
module is inert until a host enables the registry.

## Enabling

```js
import { enableDevRegistry } from '@jsx6/jsx6'
enableDevRegistry()
```

or, before the app bundle evaluates, `globalThis.JSX6_DEV_REGISTRY = true`. The protocol returns
`{ok: false, reason: 'registry-disabled'}` while the registry is off, and
`devPatchCapability().enabled` is false so a host can advertise/withhold T1 honestly.

`enableDevRegistry()` publishes the API object as `globalThis.JSX6_DEV_REGISTRY_API`. When
`@jsx6/jsx6`'s `devPatch.js` is loaded, the protocol functions are also attached to that object
(`patchBinding`, `resolvePatchTarget`, `lastGoodPatch`, `restoreLastGood`, `resetPatchJournal`,
`devPatchCapability`, `devPatch`), so a bridge that only has the global can use them. A bundler that
tree-shakes the module never sees them; import `patchBinding`/`devPatch` explicitly when that matters.

## Names are explicit

A target is addressed by a **registered name**, not by the source variable name (a signal is an
anonymous function at runtime):

- `signal(value, name)` names a signal;
- `createComputed(fn, { name })` names a computed (or `setSignalName($computed, 'label')` for a
  computed created as `$C(fn)`);
- `onclick={onToggle}` (a named function) is registered automatically while the registry is enabled;
  an anonymous inline handler is not registered (it has no name to target, so the host keeps T2).

`setSignalName(target, name)` is the dev-tooling counterpart for signals/computeds created without a
name. It changes the registry label only; the callable signal and every subscription are untouched.

## `patchBinding(request)`

Applies one patch and returns a frozen result. It never throws.

| field             | kind                | meaning                                                                              |
| ----------------- | ------------------- | ------------------------------------------------------------------------------------ |
| `kind`            | all                 | `signal` \| `computed` \| `handler`                                                  |
| `name`            | all                 | registered binding name (`count`, `label`, `onToggle`)                               |
| `value`           | `signal`            | the new value (`undefined` is a value; the property must be present)                 |
| `getter`          | `computed`          | the new compute function                                                             |
| `handler`         | `handler`           | the new implementation                                                               |
| `ownerInstanceId` | optional            | restrict the lookup to one mounted component instance                                |
| `targetId`        | optional            | the registry id the caller classified against; a missing/wrong one is `stale-target` |
| `sourceRef`       | optional            | restrict the lookup to `file:line:column`                                            |
| `key`             | optional            | explicit last-good key (default `owner/kind/name`)                                   |

Result:

```js
{
  ok, applied, changed,             // changed === applied; false only for an unchanged signal
  protocol: 1,
  kind, name,
  target: { id, kind, name, ownerInstanceId, sourceRef },
  previous,                         // previous value/getter/handler (never sent over a transport)
  previousGetter,                   // computed only: the previous compute function
  value,                            // signal only: the value after the patch
  reason,                           // 'patched' | 'unchanged' | a refusal code
  detail, stale, sequence, key
}
```

### Applying

- **Signal** — `setSignalValue()` writes the real signal, so every text/attribute binding updates in
  place. The signal function, its listeners and the DOM nodes keep their identity; the component does
  not re-execute (`renderCount` stays 1).
- **Computed** — `replaceComputedGetter()` swaps the compute function, releases the old dependency
  edges, recollects dependencies from the new getter, recomputes and notifies live subscribers. The
  computed stays read-only and keeps its identity. A throwing getter is rolled back by the signal
  library; the refusal is `apply-failed`.
- **Handler** — `replaceHandler()` swaps the implementation behind the stable DOM listener the runtime
  installed for a named `on*` handler. The element, listener identity, owner instance and every other
  handler are unchanged; the next event calls the new body. A handler registered explicitly
  (`registerHandler({name, handler, ownerInstanceId})`) behaves the same.

### Refusals (stable `reason` values)

| reason                | meaning                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `registry-disabled`   | the dev registry was never enabled                                                               |
| `invalid-request`     | bad `kind`/`name`/payload/field type                                                             |
| `unknown-target`      | no registered target with that name (and owner, when given)                                      |
| `ambiguous-target`    | more than one target matches; pass `ownerInstanceId` or `targetId`                               |
| `incompatible-target` | the target exists but is a signal/computed/handler, not the requested one                        |
| `stale-target`        | `targetId` is gone, the name changed, the record is inactive, or the owner instance is unmounted |
| `apply-failed`        | the underlying registry operation failed; nothing was partially applied                          |
| `unchanged`           | success: the signal already held the value (`applied: false`)                                    |

`resolvePatchTarget(request)` performs the same lookup without applying anything and returns
`{ok, kind, name, key, target}` or the same `{ok: false, reason, detail}` refusals. Use it to check a
target before building a patch.

## Last-good

Every successful, *changed* patch journals its previous state:

```js
const patched = await patchBinding({ kind: 'signal', name: 'count', value: 7 })
lastGoodPatch(patched.key)        // { key, kind, name, targetId, previous: { value: 0 }, restored: false, … }
await restoreLastGood(patched.key) // applies previous → count is 0 again
await restoreLastGood(patched.key) // { ok: false, reason: 'already-restored' }
await restoreLastGood()            // no key: the latest journal entry
resetPatchJournal()                // drop the journal; live bindings are untouched
```

A failed patch never overwrites the journal, so the last successful state stays addressable. This is
the runtime half of "validate the patch, keep the last good render": a host that rejects a T1 result
calls `restoreLastGood()` instead of a transform. A restore that cannot resolve its target (unmounted,
renamed) reports `stale-target`/`nothing-to-restore` and changes nothing.

## Lifecycle and cost

- Disposing a node (or unmounting the component) releases its handler records; a later patch by
  `targetId` is `stale-target`. Signals are dropped with their owner instance.
- `resetDevRegistry()`/`disableDevRegistry()` clear the registry records; call `resetPatchJournal()`
  too if you also want the last-good journal gone.
- The protocol is dev-only: no timer, no DOM access, no transport, and every entry point returns early
  while the registry is disabled. Production builds that never enable the registry are unaffected.
- It does **not** re-render, evaluate source from a string, or write source. A transport (a dev bridge)
  must evaluate a new getter/handler body in the preview realm and pass the resulting function; the
  protocol only consumes live functions.

## Limits

- Only **named** bindings are addressable. Inline/anonymous signals and event handlers deliberately
  refuse (`unknown-target`/`ambiguous-target`); the editor's T2 path is the fallback.
- A function component renders once in jsx6; the protocol proves the patch did not re-execute it by
  the unchanged registry `renderCount`, but there is no render-loop metric.
- A patch is only as good as the target's kind semantics: signal writes are value-guarded
  (`===`), a computed patch is read-only, and a handler patch does not change `this`.
- `previous` may hold functions (computed getter/handler). Keep results inside the dev realm; a
  structured-clone transport cannot carry them.

## Tests

`src/devPatch.test.js` (happy-dom, no browser) pins the contract: signal/computed/handler patches on a
mounted component, identity/renderCount preservation, refusal reasons, stale targets, last-good
restore and journal isolation. `src/devRegistry.test.js` covers the underlying registries.
