/**
 * The T1 dev patch protocol: named signal/computed/handler patches on a mounted component.
 *
 * The contract pinned here:
 *   - the protocol is inert until the dev registry is enabled;
 *   - a named signal value patch updates every live binding while keeping the signal, DOM and
 *     component identity (no remount, `renderCount` unchanged);
 *   - a computed getter patch keeps identity, recomputes dependents and recollects dependencies;
 *   - a named event handler is auto-registered, its DOM listener stays stable, and a patch changes the
 *     invoked body without re-binding;
 *   - unknown/ambiguous/incompatible/stale/invalid targets refuse with a stable reason;
 *   - a successful patch journals its previous state and `restoreLastGood` puts it back;
 *   - a failed patch never overwrites the last good state.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { $C, signal } from '@jsx6/signal'

import {
  DEV_PATCH_KIND,
  DEV_PATCH_PROTOCOL,
  DEV_PATCH_REASON,
  devPatchCapability,
  isDevPatchAvailable,
  lastGoodPatch,
  patchBinding,
  patchJournal,
  resetPatchJournal,
  resolvePatchTarget,
  restoreLastGood,
} from './devPatch.js'
import {
  disableDevRegistry,
  enableDevRegistry,
  getInstance,
  getSignal,
  listHandlers,
  listInstances,
  listSignals,
  resetDevRegistry,
  setSignalName,
  unregisterHandler,
  unregisterInstance,
} from './devRegistry.js'
import { disposeNode, h, toDom } from './jsx2dom.js'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

beforeEach(() => {
  resetPatchJournal()
  disableDevRegistry()
  resetDevRegistry()
})

afterEach(() => {
  disableDevRegistry()
  resetPatchJournal()
})

/**
 * A mounted function component with one named signal, one named computed and one named event handler.
 * Signals/computeds are created during the render, so they are owned by the component instance.
 *
 * @returns {{
 *   node: any,
 *   instance: any,
 *   get count(): Function,
 *   get double(): Function,
 *   replacement: Function,
 *   lastValue: () => number,
 * }}
 */
function createCounter() {
  /** @type {Function} */
  let $count
  /** @type {Function} */
  let $double
  /** @type {number} */
  let invocations = 0
  function increment() {
    invocations += 1
    $count($count() + 1)
  }
  const replacement = () => {
    invocations += 1
    $count($count() + 10)
  }
  function Counter() {
    $count = signal(0, 'count')
    $double = $C(() => $count() * 2)
    setSignalName($double, 'double')
    return h(
      'section',
      { class: 'counter' },
      h('span', { class: 'count' }, $count),
      h('span', { class: 'double' }, $double),
      h('button', { onclick: increment }, 'inc'),
    )
  }
  const node = toDom(Counter, {}, [])
  const instance = getInstance(node)
  return {
    node,
    instance,
    get count() {
      return $count
    },
    get double() {
      return $double
    },
    replacement,
    lastValue: () => invocations,
  }
}

/** @param {any} node @param {string} selector @returns {any} */
const query = (node, selector) => node.querySelector(selector)

/** @param {any} node @returns {void} */
const click = node => {
  if (typeof node.click === 'function') node.click()
  else node.dispatchEvent(new Event('click'))
}

describe('capability and enablement', () => {
  test('is inert until the dev registry is enabled', async () => {
    expect(isDevPatchAvailable()).toBe(false)
    expect(devPatchCapability()).toMatchObject({
      protocol: DEV_PATCH_PROTOCOL,
      enabled: false,
      reason: DEV_PATCH_REASON.REGISTRY_DISABLED,
    })
    const result = await patchBinding({ kind: 'signal', name: 'count', value: 1 })
    expect(result).toMatchObject({ ok: false, applied: false, reason: 'registry-disabled' })

    const counter = createCounter()
    expect(counter.instance).toBeNull()
    expect(listHandlers()).toEqual([])
  })

  test('enabled reports the protocol, target kinds and a clean reason', () => {
    enableDevRegistry()
    expect(isDevPatchAvailable()).toBe(true)
    const capability = devPatchCapability()
    expect(capability).toMatchObject({ protocol: DEV_PATCH_PROTOCOL, enabled: true, reason: null })
    expect(capability.kinds).toEqual(['signal', 'computed', 'handler'])
  })
})

describe('patch a named signal value', () => {
  test('updates live bindings without remounting or replacing identity', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const count = counter.count
    const countNode = query(counter.node, '.count')
    const doubleNode = query(counter.node, '.double')
    const instanceId = counter.instance.id
    expect(count()).toBe(0)
    expect(countNode.textContent).toBe('0')
    expect(counter.instance.renderCount).toBe(1)

    const result = await patchBinding({
      kind: DEV_PATCH_KIND.SIGNAL,
      name: 'count',
      value: 5,
      ownerInstanceId: instanceId,
    })

    expect(result).toMatchObject({
      ok: true,
      applied: true,
      changed: true,
      kind: 'signal',
      name: 'count',
      protocol: DEV_PATCH_PROTOCOL,
      reason: 'patched',
      stale: false,
    })
    expect(result.previous).toBe(0)
    expect(result.value).toBe(5)
    expect(result.target).toMatchObject({ kind: 'signal', name: 'count', ownerInstanceId: instanceId })
    expect(result.key).toBe(`${instanceId}:signal:count`)

    expect(counter.count).toBe(count)
    expect(count()).toBe(5)
    expect(countNode).toBe(query(counter.node, '.count'))
    expect(countNode.textContent).toBe('5')
    expect(doubleNode.textContent).toBe('10')
    expect(counter.instance.renderCount).toBe(1)
    expect(listInstances()).toHaveLength(1)
    expect(getInstance(instanceId)).toBe(counter.instance)
  })

  test('an unchanged value is a successful no-op and keeps the previous journal entry', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const first = await patchBinding({ kind: 'signal', name: 'count', value: 5 })
    const second = await patchBinding({ kind: 'signal', name: 'count', value: 5 })
    expect(second).toMatchObject({ ok: true, applied: false, changed: false, reason: 'unchanged', key: null })
    expect(lastGoodPatch(first.key)).toMatchObject({ key: first.key, restored: false })
    expect(lastGoodPatch(first.key).previous.value).toBe(0)
    expect(counter.count()).toBe(5)
  })

  test('restoreLastGood puts the previous value back and is one-shot', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const patched = await patchBinding({ kind: 'signal', name: 'count', value: 7 })
    expect(counter.count()).toBe(7)

    const restored = await restoreLastGood(patched.key)
    expect(restored).toMatchObject({
      ok: true,
      applied: true,
      kind: 'signal',
      key: patched.key,
      reason: null,
    })
    expect(counter.count()).toBe(0)
    expect(query(counter.node, '.count').textContent).toBe('0')

    const again = await restoreLastGood(patched.key)
    expect(again).toMatchObject({ ok: false, applied: false, reason: DEV_PATCH_REASON.ALREADY_RESTORED })
  })

  test('restoreLastGood() without a key restores the latest patch', async () => {
    enableDevRegistry()
    const counter = createCounter()
    await patchBinding({ kind: 'signal', name: 'count', value: 3 })
    await patchBinding({ kind: 'signal', name: 'count', value: 9 })
    const restored = await restoreLastGood()
    expect(restored).toMatchObject({ ok: true, applied: true })
    expect(counter.count()).toBe(3)
  })

  test('an unmounted component is a stale target for a classified id', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const signalId = getSignal(counter.count).id
    expect(await patchBinding({ kind: 'signal', name: 'count', targetId: signalId, value: 2 })).toMatchObject(
      { ok: true, applied: true },
    )
    unregisterInstance(counter.instance)
    const stale = await patchBinding({
      kind: 'signal',
      name: 'count',
      targetId: signalId,
      value: 3,
    })
    expect(stale).toMatchObject({
      ok: false,
      applied: false,
      reason: DEV_PATCH_REASON.STALE_TARGET,
      stale: true,
    })
  })
})

describe('patch a computed getter', () => {
  test('keeps identity, recomputes dependents and recollects dependencies', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const double = counter.double
    const doubleNode = query(counter.node, '.double')
    expect(double()).toBe(0)

    const result = await patchBinding({
      kind: DEV_PATCH_KIND.COMPUTED,
      name: 'double',
      getter: () => counter.count() * 3,
    })
    expect(result).toMatchObject({ ok: true, applied: true, kind: 'computed', name: 'double' })
    expect(counter.double).toBe(double)
    expect(double()).toBe(0)
    expect(doubleNode.textContent).toBe('0')

    counter.count(4)
    expect(double()).toBe(12)
    expect(doubleNode.textContent).toBe('12')
    expect(counter.instance.renderCount).toBe(1)

    // The replacement's dependency on `count` was recollected; the old getter is journalled.
    expect(typeof result.previousGetter).toBe('function')
    expect(typeof lastGoodPatch(result.key).previous.getter).toBe('function')
    await restoreLastGood(result.key)
    expect(double()).toBe(8)
    expect(doubleNode.textContent).toBe('8')
  })

  test('a throwing getter refuses with apply-failed and keeps the previous computation', async () => {
    enableDevRegistry()
    const counter = createCounter()
    counter.count(2)
    expect(counter.double()).toBe(4)

    const result = await patchBinding({
      kind: DEV_PATCH_KIND.COMPUTED,
      name: 'double',
      getter: () => {
        throw new Error('boom')
      },
    })
    expect(result).toMatchObject({
      ok: false,
      applied: false,
      reason: DEV_PATCH_REASON.APPLY_FAILED,
    })
    expect(counter.double()).toBe(4)
    expect(query(counter.node, '.double').textContent).toBe('4')
  })
})

describe('patch a registered event handler', () => {
  test('the runtime auto-registers a named handler with a stable listener', () => {
    enableDevRegistry()
    const counter = createCounter()
    const handlers = listHandlers({ ownerInstanceId: counter.instance.id })
    expect(handlers.map(entry => entry.name)).toEqual(['increment'])
    expect(handlers[0].listener).toBeFunction()
    expect(handlers[0].target).toMatchObject({ event: 'click', attr: 'onclick' })
    expect(handlers[0].handler).toBeFunction()
  })

  test('swaps the invoked body without re-binding, re-rendering or losing state', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const button = query(counter.node, 'button')
    const record = listHandlers({ name: 'increment' })[0]
    const listener = record.listener

    click(button)
    expect(counter.count()).toBe(1)
    expect(counter.lastValue()).toBe(1)

    const result = await patchBinding({
      kind: DEV_PATCH_KIND.HANDLER,
      name: 'increment',
      handler: counter.replacement,
    })
    expect(result).toMatchObject({ ok: true, applied: true, kind: 'handler', name: 'increment' })
    expect(result.previous).toBeFunction()
    expect(record.listener).toBe(listener)
    expect(record.handler).toBe(counter.replacement)

    click(button)
    expect(counter.count()).toBe(11)
    expect(counter.lastValue()).toBe(2)
    expect(counter.instance.renderCount).toBe(1)
    expect(query(counter.node, 'button')).toBe(button)

    await restoreLastGood(result.key)
    click(button)
    expect(counter.count()).toBe(12)
  })

  test('an inactive handler record is stale', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const record = listHandlers({ name: 'increment' })[0]
    unregisterHandler(record.id)
    const stale = await patchBinding({
      kind: 'handler',
      name: 'increment',
      targetId: record.id,
      handler: counter.replacement,
    })
    expect(stale).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.STALE_TARGET, stale: true })
  })
})

describe('refusals', () => {
  test('unknown, ambiguous, incompatible, invalid and stale targets carry a reason', async () => {
    enableDevRegistry()
    const counter = createCounter()

    const unknown = await patchBinding({ kind: 'signal', name: 'nope', value: 1 })
    expect(unknown).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.UNKNOWN_TARGET })

    const incompatibleSignal = await patchBinding({ kind: 'signal', name: 'double', value: 1 })
    expect(incompatibleSignal).toMatchObject({
      ok: false,
      reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET,
    })

    const incompatibleComputed = await patchBinding({
      kind: 'computed',
      name: 'count',
      getter: () => 1,
    })
    expect(incompatibleComputed).toMatchObject({
      ok: false,
      reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET,
    })

    const incompatibleHandler = await patchBinding({
      kind: 'handler',
      name: 'count',
      handler: () => {},
    })
    expect(incompatibleHandler).toMatchObject({
      ok: false,
      reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET,
    })

    const invalidKind = await patchBinding(/** @type {any} */ ({ kind: 'nope', name: 'count', value: 1 }))
    expect(invalidKind).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INVALID_REQUEST })

    const invalidName = await patchBinding(/** @type {any} */ ({ kind: 'signal', value: 1 }))
    expect(invalidName).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INVALID_REQUEST })

    const missingValue = await patchBinding(/** @type {any} */ ({ kind: 'signal', name: 'count' }))
    expect(missingValue).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INVALID_REQUEST })

    const invalidGetter = await patchBinding(
      /** @type {any} */ ({ kind: 'computed', name: 'double', getter: 3 }),
    )
    expect(invalidGetter).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INVALID_REQUEST })

    const invalidHandler = await patchBinding(
      /** @type {any} */ ({ kind: 'handler', name: 'increment', handler: 'nope' }),
    )
    expect(invalidHandler).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INVALID_REQUEST })

    // Two anonymous-owner signals with the same name: the name alone is ambiguous.
    signal(1, 'dup')
    signal(2, 'dup')
    const ambiguous = await patchBinding({ kind: 'signal', name: 'dup', value: 3 })
    expect(ambiguous).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.AMBIGUOUS_TARGET })
    const scoped = await patchBinding({
      kind: 'signal',
      name: 'dup',
      ownerInstanceId: counter.instance.id,
      value: 3,
    })
    expect(scoped).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.UNKNOWN_TARGET })

    const signalId = getSignal(counter.count).id
    unregisterInstance(counter.instance)
    const stale = await patchBinding({ kind: 'signal', name: 'count', targetId: signalId, value: 1 })
    expect(stale).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.STALE_TARGET, stale: true })
  })

  test('resolvePatchTarget resolves without applying anything', () => {
    enableDevRegistry()
    const counter = createCounter()
    const resolved = resolvePatchTarget({ kind: 'signal', name: 'count' })
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.target).toMatchObject({ kind: 'signal', name: 'count' })
      expect(counter.count()).toBe(0)
    }
    const refused = resolvePatchTarget({ kind: 'handler', name: 'count', handler: () => {} })
    expect(refused).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.INCOMPATIBLE_TARGET })
  })

  test('a failed patch leaves the last good journal entry untouched', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const good = await patchBinding({ kind: 'signal', name: 'count', value: 4 })
    const failed = await patchBinding({
      kind: 'computed',
      name: 'double',
      getter: () => {
        throw new Error('nope')
      },
    })
    expect(failed.ok).toBe(false)
    expect(lastGoodPatch(good.key)).toMatchObject({ key: good.key, restored: false })
    expect(lastGoodPatch(good.key).previous.value).toBe(0)
    expect(patchJournal()).toHaveLength(1)
    await restoreLastGood(good.key)
    expect(counter.count()).toBe(0)
  })
})

describe('lifecycle', () => {
  test('disposing the node removes the handler record and keeps patching honest', async () => {
    enableDevRegistry()
    const counter = createCounter()
    const record = listHandlers({ name: 'increment' })[0]
    disposeNode(counter.node)
    expect(record.active).toBe(false)
    expect(listHandlers({ name: 'increment' })).toEqual([])
    const result = await patchBinding({
      kind: 'handler',
      name: 'increment',
      targetId: record.id,
      handler: counter.replacement,
    })
    expect(result).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.STALE_TARGET })
  })

  test('resetPatchJournal drops entries but not live bindings', async () => {
    enableDevRegistry()
    const counter = createCounter()
    await patchBinding({ kind: 'signal', name: 'count', value: 2 })
    expect(patchJournal()).toHaveLength(1)
    expect(resetPatchJournal()).toBe(1)
    expect(patchJournal()).toEqual([])
    expect(lastGoodPatch()).toBeNull()
    expect(counter.count()).toBe(2)
    const nothing = await restoreLastGood()
    expect(nothing).toMatchObject({ ok: false, reason: DEV_PATCH_REASON.NOTHING_TO_RESTORE })
  })
})

describe('signal registry lookup', () => {
  test('named signals are filterable by name and kind', () => {
    enableDevRegistry()
    createCounter()
    expect(listSignals({ name: 'count' }).map(entry => entry.kind)).toEqual(['signal'])
    expect(listSignals({ name: 'double' }).map(entry => entry.kind)).toEqual(['computed'])
    expect(listSignals({ name: 'missing' })).toEqual([])
  })
})
