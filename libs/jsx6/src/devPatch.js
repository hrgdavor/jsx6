/**
 * Dev-only **T1 runtime patch protocol** for named component bindings.
 *
 * Plan 22's feedback tiers call a named signal value, computed getter or event handler a "T1 edit":
 * the mount already has a live binding, so the edit can be applied to that binding **without
 * re-rendering or remounting the component**. This module is the minimal protocol over the records
 * `devRegistry.js` already keeps:
 *
 * | request `kind` | target record | applied through |
 * | -------------- | ------------- | --------------- |
 * | `signal`       | a signal with that name | `setSignalValue()` (identity preserved) |
 * | `computed`     | a computed with that name | `replaceComputedGetter()` |
 * | `handler`      | a named event handler | `replaceHandler()` (stable DOM listener) |
 *
 * ```js
 * import { enableDevRegistry, patchBinding } from '@jsx6/jsx6'
 * enableDevRegistry()
 *
 * patchBinding({ kind: 'signal', name: 'count', value: 3, ownerInstanceId: 'i2' })
 * patchBinding({ kind: 'computed', name: 'label', getter: () => $open() ? 'Close' : 'Open' })
 * patchBinding({ kind: 'handler', name: 'onToggle', handler: onToggleV2 })
 * ```
 *
 * ## Why names are explicit
 *
 * A signal is a function and its source variable name is not recoverable at runtime (`signal(false)`
 * creates an anonymous function). A target therefore has a **registered name**: `signal(value, name)`,
 * `createComputed(fn, {name})`, or a named `on*` handler (the runtime registers `onclick={onToggle}`
 * automatically while the registry is enabled). jsxed's plan-22 cleanup shape already uses named
 * declarations and named handlers; an anonymous/inline binding is intentionally **not** addressable
 * and refuses, so the shell keeps its T2 fallback.
 *
 * ## Refusals are data
 *
 * The function never throws. A refusal is a frozen result with a stable `reason`
 * ({@link DEV_PATCH_REASON}):
 *
 * - `registry-disabled` — the dev registry was never enabled;
 * - `invalid-request` — bad `kind`/`name`/payload;
 * - `unknown-target` — no registered target with that name (and owner, when given);
 * - `ambiguous-target` — more than one target matches; pass `ownerInstanceId` or `targetId`;
 * - `incompatible-target` — the target exists but is not the requested kind (signal vs computed vs
 *   handler);
 * - `stale-target` — `targetId` (or the owner instance) is gone, or the record is inactive;
 * - `apply-failed` — the underlying registry operation failed (nothing is partially applied);
 * - `unchanged` — the signal already held the value (success, `applied: false`).
 *
 * ## Last-good
 *
 * Every successful patch journals its **previous** value/getter/handler. `restoreLastGood(key)` (or
 * `restoreLastGood()` for the latest patch) applies that previous state through the same API, which is
 * the runtime half of the plan's "keep the last good render": a host that validates a T1 patch and
 * rejects it can put the binding back without a transform. A failed patch never overwrites the journal
 * (so a failed edit leaves the last good state addressable), and a restore is one-shot
 * (`already-restored` on a second call).
 *
 * ## Cost
 *
 * Importing this module costs nothing at runtime; every function returns early while the registry is
 * disabled. The protocol has no timers, no DOM access and no transport: a host (jsxed's preview
 * bridge, a dev console, a test) calls it directly with plain data plus the two function payloads.
 *
 * @typedef {'signal'|'computed'|'handler'} DevPatchKind
 *
 * @typedef {object} DevPatchRequest
 * @property {DevPatchKind} kind target kind
 * @property {string} name registered binding name (`count`, `label`, `onToggle`)
 * @property {any} [value] the new signal value (`kind: 'signal'`; `undefined` is a value)
 * @property {Function} [getter] the new compute function (`kind: 'computed'`)
 * @property {Function} [handler] the new handler implementation (`kind: 'handler'`)
 * @property {string|null} [ownerInstanceId] restrict the lookup to one component instance
 * @property {string|null} [targetId] the registry id the caller classified against; a missing/different
 *   record is a `stale-target` refusal
 * @property {string|null} [sourceRef] restrict the lookup to a source ref (`file:line:column`)
 * @property {string} [key] explicit last-good key (default: owner/kind/name)
 *
 * @typedef {object} DevPatchTarget
 * @property {string} id registry id (`s1`, `h2`, …)
 * @property {DevPatchKind} kind
 * @property {string} name
 * @property {string|null} ownerInstanceId
 * @property {string|null} sourceRef
 *
 * @typedef {object} DevPatchResult
 * @property {boolean} ok
 * @property {boolean} applied the binding changed (false for `unchanged`, missing/stale targets)
 * @property {boolean} changed alias of `applied` with the signal semantics
 * @property {number} protocol always {@link DEV_PATCH_PROTOCOL}
 * @property {DevPatchKind|null} kind
 * @property {string|null} name
 * @property {DevPatchTarget|null} target
 * @property {any} [previous] previous value/getter/handler (never serialized by a transport)
 * @property {Function|null} [previousGetter] computed only: the previous compute function
 * @property {any} [value] value after the patch (signal only)
 * @property {string|null} reason stable refusal code, `patched`, `unchanged`, or null
 * @property {string|null} detail human-readable detail/reason
 * @property {boolean} stale true only for `stale-target`
 * @property {number} sequence patch sequence (0 for a refusal before any patch)
 * @property {string|null} key last-good key of the applied patch
 */

import {
  devRegistry,
  devRegistryEnabled,
  getHandler,
  getInstance,
  getSignal,
  listHandlers,
  listSignals,
  replaceComputedGetter,
  replaceHandler,
  setSignalValue,
} from './devRegistry.js'

/** Version of the request/result shape. A host advertises the capability it can execute. */
export const DEV_PATCH_PROTOCOL = 1

/** Target kinds. */
export const DEV_PATCH_KIND = Object.freeze({
  SIGNAL: 'signal',
  COMPUTED: 'computed',
  HANDLER: 'handler',
})

/** Stable refusal/result codes. */
export const DEV_PATCH_REASON = Object.freeze({
  REGISTRY_DISABLED: 'registry-disabled',
  INVALID_REQUEST: 'invalid-request',
  UNKNOWN_TARGET: 'unknown-target',
  AMBIGUOUS_TARGET: 'ambiguous-target',
  INCOMPATIBLE_TARGET: 'incompatible-target',
  STALE_TARGET: 'stale-target',
  APPLY_FAILED: 'apply-failed',
  NOTHING_TO_RESTORE: 'nothing-to-restore',
  ALREADY_RESTORED: 'already-restored',
  PATCHED: 'patched',
  UNCHANGED: 'unchanged',
})

const KINDS = new Set(Object.values(DEV_PATCH_KIND))

/**
 * @typedef {object} PatchJournalEntry
 * @property {string} key
 * @property {number} sequence
 * @property {DevPatchKind} kind
 * @property {string} name
 * @property {string} targetId
 * @property {string|null} ownerInstanceId
 * @property {{value?: any, getter?: Function|null, handler?: Function}} previous
 * @property {boolean} restored
 * @property {number} at
 */

/** @type {Map<string, PatchJournalEntry>} */
const journal = new Map()
/** @type {string|null} */
let latestKey = null
let sequence = 0

/** @param {unknown} value @returns {boolean} */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} kind
 * @returns {DevPatchKind|null}
 */
function normalizeKind(kind) {
  return typeof kind === 'string' && KINDS.has(/** @type {DevPatchKind} */ (kind))
    ? /** @type {DevPatchKind} */ (kind)
    : null
}

/**
 * @param {any} entry signal registry entry
 * @returns {DevPatchKind}
 */
function signalKind(entry) {
  return entry.kind === 'computed' ? 'computed' : 'signal'
}

/**
 * @param {any} entry
 * @param {DevPatchKind} kind
 * @returns {DevPatchTarget}
 */
function targetOf(entry, kind) {
  return Object.freeze({
    id: entry.id,
    kind,
    name: entry.name,
    ownerInstanceId: entry.ownerInstanceId ?? null,
    sourceRef: entry.sourceRef ?? null,
  })
}

/**
 * @param {any} request
 * @returns {{ok: true, kind: DevPatchKind, name: string, ownerInstanceId: string|null, sourceRef: string|null, targetId: string|null, key: string}|{ok: false, reason: string, detail: string}}
 */
function normalizeRequest(request) {
  if (!isRecord(request)) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INVALID_REQUEST,
      detail: 'A patch request object is required.',
    }
  }
  const kind = normalizeKind(request.kind)
  if (!kind) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INVALID_REQUEST,
      detail: `kind must be one of ${[...KINDS].join(', ')}.`,
    }
  }
  const name = typeof request.name === 'string' ? request.name.trim() : ''
  if (!name) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INVALID_REQUEST,
      detail: 'A non-empty binding name is required.',
    }
  }
  for (const field of ['ownerInstanceId', 'targetId', 'sourceRef']) {
    const value = request[field]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.INVALID_REQUEST,
        detail: `${field} must be a string or null.`,
      }
    }
  }
  const ownerInstanceId = typeof request.ownerInstanceId === 'string' ? request.ownerInstanceId : null
  const sourceRef = typeof request.sourceRef === 'string' ? request.sourceRef : null
  const targetId = typeof request.targetId === 'string' ? request.targetId : null
  const key =
    typeof request.key === 'string' && request.key ? request.key : `${ownerInstanceId || '-'}:${kind}:${name}`
  return { ok: true, kind, name, ownerInstanceId, sourceRef, targetId, key }
}

/**
 * A patch needs its kind-specific payload. Target resolution deliberately does not check it, so
 * `resolvePatchTarget`/`restoreLastGood` can resolve a binding without a payload.
 *
 * @param {any} request
 * @param {DevPatchKind} kind
 * @returns {{ok: true}|{ok: false, reason: string, detail: string}}
 */
function validatePayload(request, kind) {
  if (!isRecord(request)) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INVALID_REQUEST,
      detail: 'A patch request object is required.',
    }
  }
  if (kind === DEV_PATCH_KIND.SIGNAL) {
    if (!Object.hasOwn(request, 'value')) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.INVALID_REQUEST,
        detail: 'A signal patch needs a value (pass `value: undefined` for an undefined value).',
      }
    }
    return { ok: true }
  }
  if (kind === DEV_PATCH_KIND.COMPUTED) {
    if (typeof request.getter !== 'function') {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.INVALID_REQUEST,
        detail: 'A computed patch needs a getter function.',
      }
    }
    return { ok: true }
  }
  if (typeof request.handler !== 'function') {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INVALID_REQUEST,
      detail: 'A handler patch needs a handler function.',
    }
  }
  return { ok: true }
}

/**
 * Resolve a request to exactly one live target. Refuses when the target is unknown, ambiguous, of the
 * wrong kind or stale. Pure lookup: it never applies anything.
 *
 * @param {DevPatchRequest} request
 * @returns {{ok: true, kind: DevPatchKind, name: string, key: string, target: DevPatchTarget, entry: any}|{ok: false, reason: string, detail: string, kind: DevPatchKind|null, name: string|null, target?: DevPatchTarget|null}}
 */
export function resolvePatchTarget(request) {
  const normalized = normalizeRequest(request)
  if (!normalized.ok) {
    return {
      ok: false,
      reason: normalized.reason,
      detail: normalized.detail,
      kind: isRecord(request) && typeof request.kind === 'string' ? /** @type {any} */ (request.kind) : null,
      name: isRecord(request) && typeof request.name === 'string' ? request.name : null,
    }
  }
  if (!devRegistryEnabled) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.REGISTRY_DISABLED,
      detail: 'The JSX6 dev registry is not enabled.',
      kind: normalized.kind,
      name: normalized.name,
    }
  }

  const { kind, name, ownerInstanceId, sourceRef, targetId, key } = normalized

  /** @type {any} */
  let entry = null
  if (targetId) {
    const signal = getSignal(targetId)
    const handler = signal ? null : getHandler(targetId)
    entry = signal || handler || null
    /** @param {any} record @returns {DevPatchKind} */
    const kindOfRecord = record => (record.handler ? DEV_PATCH_KIND.HANDLER : signalKind(record))
    if (!entry) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.STALE_TARGET,
        detail: `The target ${targetId} is no longer registered.`,
        kind,
        name,
      }
    }
    if (entry.name !== name) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.STALE_TARGET,
        detail: `The target ${targetId} is now named "${String(entry.name)}", not "${name}".`,
        kind,
        name,
        target: targetOf(entry, kindOfRecord(entry)),
      }
    }
  } else {
    /** @type {Array<{kind: DevPatchKind, entry: any}>} */
    const candidates = []
    for (const signal of listSignals({ name })) {
      if (ownerInstanceId !== null && signal.ownerInstanceId !== ownerInstanceId) continue
      if (sourceRef !== null && signal.sourceRef !== sourceRef) continue
      candidates.push({ kind: signalKind(signal), entry: signal })
    }
    for (const handler of listHandlers({ name })) {
      if (ownerInstanceId !== null && handler.ownerInstanceId !== ownerInstanceId) continue
      if (sourceRef !== null && handler.sourceRef !== sourceRef) continue
      candidates.push({ kind: DEV_PATCH_KIND.HANDLER, entry: handler })
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.UNKNOWN_TARGET,
        detail: `No registered ${kind} binding named "${name}"${ownerInstanceId ? ` in ${ownerInstanceId}` : ''}.`,
        kind,
        name,
      }
    }
    const matching = candidates.filter(candidate => candidate.kind === kind)
    if (matching.length === 0) {
      const found = [...new Set(candidates.map(candidate => candidate.kind))].join(', ')
      return {
        ok: false,
        reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET,
        detail: `"${name}" is registered as ${found}, not ${kind}.`,
        kind,
        name,
      }
    }
    if (matching.length > 1) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.AMBIGUOUS_TARGET,
        detail: `${matching.length} ${kind} bindings are named "${name}"; pass ownerInstanceId or targetId.`,
        kind,
        name,
      }
    }
    entry = matching[0].entry
  }

  const actualKind = entry.handler ? DEV_PATCH_KIND.HANDLER : signalKind(entry)
  if (actualKind !== kind) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET,
      detail: `The target "${name}" is a ${actualKind}, not a ${kind}.`,
      kind,
      name,
      target: targetOf(entry, actualKind),
    }
  }
  if (entry.active === false || entry.unregistered === true) {
    return {
      ok: false,
      reason: DEV_PATCH_REASON.STALE_TARGET,
      detail: `The target "${name}" is no longer active.`,
      kind,
      name,
    }
  }
  if (entry.ownerInstanceId) {
    const owner = getInstance(entry.ownerInstanceId)
    if (!owner || owner.unregistered) {
      return {
        ok: false,
        reason: DEV_PATCH_REASON.STALE_TARGET,
        detail: `The component ${entry.ownerInstanceId} that owned "${name}" is unmounted.`,
        kind,
        name,
      }
    }
  }
  return { ok: true, kind, name, key, target: targetOf(entry, kind), entry }
}

/**
 * @param {any} request
 * @param {string} reason
 * @param {string} detail
 * @param {Partial<DevPatchResult>} [extra]
 * @returns {DevPatchResult}
 */
function failure(request, reason, detail, extra = {}) {
  return Object.freeze({
    ok: false,
    applied: false,
    changed: false,
    protocol: DEV_PATCH_PROTOCOL,
    kind: isRecord(request) && typeof request.kind === 'string' ? request.kind : null,
    name: isRecord(request) && typeof request.name === 'string' ? request.name : null,
    target: null,
    reason,
    detail,
    stale: reason === DEV_PATCH_REASON.STALE_TARGET,
    sequence,
    key: null,
    ...extra,
  })
}

/**
 * @param {DevPatchKind} kind
 * @param {any} entry
 * @param {DevPatchRequest} request
 * @returns {Promise<{ok: boolean, applied: boolean, changed: boolean, previous?: any, previousGetter?: Function|null, value?: any, reason?: string, detail?: string}>}
 */
async function applyPatch(kind, entry, request) {
  if (kind === DEV_PATCH_KIND.SIGNAL) {
    const result = setSignalValue(entry.id, request.value)
    if (result.ok !== true) {
      return {
        ok: false,
        applied: false,
        changed: false,
        reason: DEV_PATCH_REASON.APPLY_FAILED,
        detail: `The signal write failed (${result.reason || 'unknown'}).`,
      }
    }
    return {
      ok: true,
      applied: result.applied === true,
      changed: result.applied === true,
      previous: result.previous,
      value: result.value,
      reason: result.applied === true ? DEV_PATCH_REASON.PATCHED : DEV_PATCH_REASON.UNCHANGED,
    }
  }
  if (kind === DEV_PATCH_KIND.COMPUTED) {
    const result = replaceComputedGetter(entry.id, /** @type {Function} */ (request.getter))
    if (result.ok !== true) {
      return {
        ok: false,
        applied: false,
        changed: false,
        reason: DEV_PATCH_REASON.APPLY_FAILED,
        detail: `The computed getter replacement failed (${result.reason || 'unknown'}).`,
      }
    }
    return {
      ok: true,
      applied: result.applied === true,
      changed: result.changed === true,
      previous: result.previous,
      previousGetter: result.previousGetter,
      value: result.value,
      reason: result.applied === true ? DEV_PATCH_REASON.PATCHED : DEV_PATCH_REASON.UNCHANGED,
    }
  }
  const result = replaceHandler(entry.id, /** @type {Function} */ (request.handler))
  if (result.ok !== true) {
    return {
      ok: false,
      applied: false,
      changed: false,
      reason: DEV_PATCH_REASON.APPLY_FAILED,
      detail: `The handler replacement failed (${result.reason || 'unknown'}).`,
    }
  }
  return {
    ok: true,
    applied: result.applied === true,
    changed: result.applied === true,
    previous: result.previous,
    reason: DEV_PATCH_REASON.PATCHED,
  }
}

/**
 * Apply one T1 patch to one named binding. Never throws; a refusal is a frozen result with a stable
 * `reason`. On success the previous state is journalled for {@link restoreLastGood}.
 *
 * @param {DevPatchRequest} request
 * @returns {Promise<DevPatchResult>}
 */
export async function patchBinding(request) {
  if (!devRegistryEnabled) {
    return failure(request, DEV_PATCH_REASON.REGISTRY_DISABLED, 'The JSX6 dev registry is not enabled.')
  }
  const normalized = normalizeRequest(request)
  if (!normalized.ok) {
    return failure(request, normalized.reason, normalized.detail)
  }
  const payload = validatePayload(request, normalized.kind)
  if (!payload.ok) {
    return failure(request, payload.reason, payload.detail)
  }
  const resolved = resolvePatchTarget(request)
  if (!resolved.ok) {
    return failure(
      request,
      resolved.reason,
      resolved.detail,
      resolved.target ? { target: resolved.target } : {},
    )
  }
  const applied = await applyPatch(resolved.kind, resolved.entry, request)
  if (!applied.ok) {
    return failure(
      request,
      applied.reason || DEV_PATCH_REASON.APPLY_FAILED,
      applied.detail || 'Patch failed.',
      {
        target: resolved.target,
      },
    )
  }

  sequence += 1
  const changed = applied.applied === true
  if (changed) {
    /** @type {{value?: any, getter?: Function|null, handler?: Function}} */
    const previous = {}
    if (resolved.kind === DEV_PATCH_KIND.SIGNAL) previous.value = applied.previous
    else if (resolved.kind === DEV_PATCH_KIND.COMPUTED) {
      previous.getter = typeof applied.previousGetter === 'function' ? applied.previousGetter : null
    } else previous.handler = applied.previous
    journal.set(resolved.key, {
      key: resolved.key,
      sequence,
      kind: resolved.kind,
      name: resolved.name,
      targetId: resolved.target.id,
      ownerInstanceId: resolved.target.ownerInstanceId,
      previous,
      restored: false,
      at: Date.now(),
    })
    latestKey = resolved.key
  }

  return Object.freeze({
    ok: true,
    applied: changed,
    changed,
    protocol: DEV_PATCH_PROTOCOL,
    kind: resolved.kind,
    name: resolved.name,
    target: resolved.target,
    previous: applied.previous,
    ...(resolved.kind === DEV_PATCH_KIND.SIGNAL ? { value: applied.value } : {}),
    ...(resolved.kind === DEV_PATCH_KIND.COMPUTED ? { previousGetter: applied.previousGetter ?? null } : {}),
    reason: applied.reason || (changed ? DEV_PATCH_REASON.PATCHED : DEV_PATCH_REASON.UNCHANGED),
    detail: null,
    stale: false,
    sequence,
    key: changed ? resolved.key : null,
  })
}

/**
 * The last successful patch for a key (or the latest patch overall), or null.
 *
 * @param {string} [key]
 * @returns {PatchJournalEntry|null}
 */
export function lastGoodPatch(key = undefined) {
  const target = typeof key === 'string' && key ? key : latestKey
  if (!target) return null
  const entry = journal.get(target)
  if (!entry) return null
  return Object.freeze({
    ...entry,
    previous: Object.freeze({ ...entry.previous }),
  })
}

/**
 * Every journal entry, in patch order.
 *
 * @returns {PatchJournalEntry[]}
 */
export function patchJournal() {
  return [...journal.values()].map(entry =>
    Object.freeze({ ...entry, previous: Object.freeze({ ...entry.previous }) }),
  )
}

/**
 * Put a binding back to the state recorded by its last successful patch. This is the runtime's
 * "last-good" fallback: the host validates a T1 patch and calls this when the result is not accepted.
 *
 * @param {string} [key] journal key, or the latest patch when omitted
 * @returns {Promise<{ok: boolean, applied: boolean, kind: DevPatchKind|null, key: string|null, targetId: string|null, reason: string|null, detail: string|null}>}
 */
export async function restoreLastGood(key = undefined) {
  const targetKey = typeof key === 'string' && key ? key : latestKey
  if (!targetKey) {
    return {
      ok: false,
      applied: false,
      kind: null,
      key: null,
      targetId: null,
      reason: DEV_PATCH_REASON.NOTHING_TO_RESTORE,
      detail: 'No successful patch is journalled.',
    }
  }
  const entry = journal.get(targetKey)
  if (!entry) {
    return {
      ok: false,
      applied: false,
      kind: null,
      key: targetKey,
      targetId: null,
      reason: DEV_PATCH_REASON.NOTHING_TO_RESTORE,
      detail: `No patch is journalled for "${targetKey}".`,
    }
  }
  if (entry.restored) {
    return {
      ok: false,
      applied: false,
      kind: entry.kind,
      key: entry.key,
      targetId: entry.targetId,
      reason: DEV_PATCH_REASON.ALREADY_RESTORED,
      detail: 'This patch was already restored.',
    }
  }
  const resolved = resolvePatchTarget({
    kind: entry.kind,
    name: entry.name,
    targetId: entry.targetId,
  })
  if (!resolved.ok) {
    return {
      ok: false,
      applied: false,
      kind: entry.kind,
      key: entry.key,
      targetId: entry.targetId,
      reason: resolved.reason,
      detail: resolved.detail,
    }
  }
  const applied = await applyPatch(entry.kind, resolved.entry, /** @type {any} */ (entry.previous))
  if (!applied.ok) {
    return {
      ok: false,
      applied: false,
      kind: entry.kind,
      key: entry.key,
      targetId: entry.targetId,
      reason: applied.reason || DEV_PATCH_REASON.APPLY_FAILED,
      detail: applied.detail || 'Restore failed.',
    }
  }
  entry.restored = true
  return {
    ok: true,
    applied: applied.applied === true,
    kind: entry.kind,
    key: entry.key,
    targetId: entry.targetId,
    reason: null,
    detail: null,
  }
}

/**
 * Drop every journal entry. The registry records and the live bindings are untouched.
 *
 * @returns {number} how many entries were dropped
 */
export function resetPatchJournal() {
  const count = journal.size
  journal.clear()
  latestKey = null
  return count
}

/**
 * The T1 capability a host should advertise. `enabled` is true only while the dev registry is on; the
 * protocol version and target kinds travel with it so an older/newer host can refuse honestly.
 *
 * @returns {{protocol: number, enabled: boolean, kinds: ReadonlyArray<DevPatchKind>, reason: string|null}}
 */
export function devPatchCapability() {
  const enabled = devRegistryEnabled === true
  const kinds = /** @type {DevPatchKind[]} */ (Object.values(DEV_PATCH_KIND))
  return Object.freeze({
    protocol: DEV_PATCH_PROTOCOL,
    enabled,
    kinds: Object.freeze(kinds),
    reason: enabled ? null : DEV_PATCH_REASON.REGISTRY_DISABLED,
  })
}

/** @returns {boolean} whether a T1 patch can be attempted right now */
export function isDevPatchAvailable() {
  return devRegistryEnabled === true
}

/** The module's debug handle, mirroring `devRegistry` for hosts that expose one object. */
export const devPatch = Object.freeze({
  protocol: DEV_PATCH_PROTOCOL,
  capability: devPatchCapability,
  isAvailable: isDevPatchAvailable,
  resolve: resolvePatchTarget,
  patch: patchBinding,
  lastGood: lastGoodPatch,
  journal: patchJournal,
  restore: restoreLastGood,
  reset: resetPatchJournal,
})

// A host that only has the registry API object (jsxed's preview bridge reads
// `globalThis.JSX6_DEV_REGISTRY_API`) can still reach the protocol when this module is loaded.
// `@jsx6/jsx6` re-exports this module from `index.js`; a bundler that tree-shakes it can be forced to
// keep it by importing `patchBinding`/`devPatch` explicitly.
Object.assign(devRegistry, {
  devPatch,
  patchBinding,
  resolvePatchTarget,
  lastGoodPatch,
  restoreLastGood,
  resetPatchJournal,
  devPatchCapability,
})
