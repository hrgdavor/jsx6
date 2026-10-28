/**
 * Dev-only runtime registry for pinpoint editing and live inspection.
 *
 * ## Why it exists
 *
 * The runtime has no persistent identity: a component is constructed, renders its DOM and is then
 * anonymous. A precision editor (jsxed's pinpoint engine) needs the opposite — it has to answer
 * "which component instance rendered this node", "what is the current value of that signal", and
 * "what happens if I replace this method" **without re-rendering**. This module keeps those
 * identities while it is enabled.
 *
 * ## Enablement (the module is inert by default)
 *
 * Importing this module does nothing. A host turns it on in one of two ways:
 *
 * ```js
 * // 1. a plain global, set before the app bundle runs (works for an injected dev bridge)
 * globalThis.JSX6_DEV_REGISTRY = true
 *
 * // 2. the explicit API (any time after import)
 * import { enableDevRegistry } from '@jsx6/jsx6'
 * enableDevRegistry()
 * ```
 *
 * `disableDevRegistry()` turns the hooks back off (and clears records by default);
 * `resetDevRegistry()` clears records while staying enabled. When a host enables the registry, the
 * API object is also published as `globalThis.JSX6_DEV_REGISTRY_API` unless `{global:false}` is
 * passed, so an injected bridge can use it without importing the package.
 *
 * ## Cost when disabled
 *
 * Every hook in the runtime is `if (devRegistryEnabled) …` where `devRegistryEnabled` is an ESM
 * live binding: one boolean test, no allocation, no property read. The signal package has its own
 * equivalent gate (`signalDevHooksEnabled`). A production build that never enables the registry
 * therefore behaves exactly as before.
 *
 * ## Record shapes
 *
 * Instance: `{id, type, typeName, sourceRef, parentId, rootNodes, renderCount, instance, …}`.
 * Signal: `{id, ownerInstanceId, sourceRef, kind, value, dependencies, subscribers, …}`.
 * See the JSDoc typedefs below for the exact fields; the extra fields on an instance (`source`,
 * `instance`, `_…`) are either the original `_source` object or internal bookkeeping.
 *
 * ## Limitations (kept explicit; the pinpoint engine may fall back to a full refresh)
 *
 * - One function-component invocation = one instance. jsx6 has no component re-render, so
 *   `renderCount` stays 1; a value-only signal edit never increments it.
 * - A source reference is the JSX **usage site** (`_source`), not an element path plus key/index
 *   path; repeated elements at one site share a `sourceRef` and are reported as ambiguous by
 *   `instancesBySourceRef`.
 * - Custom elements created directly (`new MyElement()`) or upgraded from parsed HTML are not
 *   registered; JSX-created ones (`<my-element>`) are, and their `__buildContent()` is wrapped so
 *   the internals created by the template get the element as `parentId`.
 * - Unregistration follows jsx6's own disposal contract: `remove()`, `replace()`, `replaceContent()`
 *   and `disposeNode()` unregister. Detaching with raw DOM calls (`el.remove()`) does not, exactly
 *   like jsx6's bindings.
 * - Signals are attributed to the instance whose render created them and are marked `ephemeral`;
 *   call `markSignalStable()` for a signal that survives re-renders (for example one stored on
 *   `this`). Only "choose a different signal for a binding" uses the registry; it rewires the live
 *   binding and does not write source (jsxed persists that edit).
 */
import {
  isObservable,
  isSignalish,
  mergeValueSymbol,
  observeNow,
  signal as createSignal,
  signalName,
  signalTrace,
  subscribe,
} from '@jsx6/signal'
import { installSignalDevHooks, uninstallSignalDevHooks } from '@jsx6/signal'
import { addDisposer } from './dispose.js'

// #region types
/**
 * @typedef {Object} DevInstance
 * @property {string} id monotonic `i1`, `i2`, … — readable in a console, stable for the mount
 * @property {any} type component type (function/class) or the custom-element constructor
 * @property {string} typeName display name (`Panel`, `jsx6-probe-w`, …)
 * @property {string|null} sourceRef `file:line:column` of the JSX usage site, when known
 * @property {any} source the original `_source` object (`{fileName, lineNumber, columnNumber}`)
 * @property {string|null} parentId id of the enclosing instance at creation time
 * @property {Node[]} rootNodes top-level DOM nodes this instance produced
 * @property {number} renderCount mounts/template builds; a value edit never changes it
 * @property {any} instance the live component object (null for a function component)
 * @property {boolean} unregistered true once the record has been released
 * @property {Set<string>} _children ids of nested instances
 * @property {Set<string>} _signalIds ids of signals attributed to this instance
 * @property {Set<string>} _bindingIds ids of bindings owned by this instance
 * @property {Set<string>} _methodIds ids of methods owned by this instance
 * @property {Set<string>} _handlerIds ids of named handlers owned by this instance
 * @property {WeakSet<object>} _rootDisposers nodes that already carry this instance's disposer
 * @property {boolean} _custom true for a registered custom element
 */

/**
 * @typedef {Object} DevSignal
 * @property {string} id `s1`, `s2`, …
 * @property {Function} signal the callable signal
 * @property {'signal'|'computed'} kind
 * @property {string} name label/name when known, otherwise `''`
 * @property {string|null} ownerInstanceId instance whose render created it (null when outside)
 * @property {string|null} sourceRef owner's source, or a traced creation site when tracing is on
 * @property {boolean} ephemeral true when created during a render and not marked stable
 * @property {boolean} placeholder true while this is a dev placeholder
 * @property {string|null} placeholderId the placeholder record when `placeholder` is true
 * @property {Set<Function>|null} listeners the live listener set, when the creator supplied it
 * @property {any} getter for a computed: the user function it was built from
 * @property {(() => {tracked: Function[], declared: Function[]})|null} depsFn
 * @property {number} createdAt `Date.now()` of registration
 * @property {any} value live value (read at inspection time, never a snapshot)
 * @property {string[]} dependencies for a computed: ids of its current dependencies
 * @property {Array<{id: string, ownerInstanceId: string|null, kind: string}>} subscribers bindings
 * @property {number} listenerCount raw listener count (includes computed dependency edges)
 */

/**
 * @typedef {Object} SignalRegistrationInfo
 * @property {'signal'|'computed'} [kind]
 * @property {string} [name]
 * @property {string|null} [ownerInstanceId]
 * @property {string|null} [sourceRef]
 * @property {boolean} [ephemeral]
 * @property {boolean} [placeholder]
 * @property {string|null} [placeholderId]
 * @property {Set<Function>} [listeners]
 * @property {Function} [getter]
 * @property {() => {tracked: Function[], declared: Function[]}} [deps]
 * @property {{text: string, file: string, line: number, column: number}|null} [origin] creation site
 *   reported by the signal dev hook when origin capture is on
 */

/**
 * @typedef {Object} DevBinding
 * @property {string} id `b1`, `b2`, …
 * @property {Function|null} signal the signal (or plain getter function) currently observed
 * @property {Function} apply writes the current value to the target
 * @property {Function|null} unsubscribe current subscription release
 * @property {() => boolean} dispose release the subscription and unregister the binding
 * @property {string|null} ownerInstanceId instance that owns the rendered binding
 * @property {string} kind `attr`, `text` or a caller label
 * @property {any} target plain description (`{node, attr}`) for inspection
 * @property {boolean} active
 */

/**
 * @typedef {Object} DevMethod
 * @property {string} id `m1`, `m2`, …
 * @property {any} target the object/class the method was registered from
 * @property {any} holder the object that owns the property (instance, prototype or class)
 * @property {string} name
 * @property {'instance'|'prototype'|'static'} kind
 * @property {Function|undefined} original the implementation found at registration time
 * @property {Function|undefined} current the implementation currently installed
 * @property {any} type instance constructor or the class itself
 * @property {string|null} ownerInstanceId when registered from a live instance
 * @property {string|null} sourceRef
 * @property {boolean} replaced
 * @property {boolean} placeholder
 * @property {string|null} placeholderId
 */

/**
 * A named event handler registered on a mounted component (or on the element itself).
 *
 * The runtime registers every **named** `on*` listener automatically while the registry is enabled:
 * the DOM listener is a stable dispatcher, so a T1 patch (`devPatch.js`) swaps `handler` without
 * touching the element, the listener identity or the component state.
 *
 * @typedef {Object} DevHandler
 * @property {string} id `h1`, `h2`, …
 * @property {string} name the source-level handler name (`onToggle`), never the attribute name
 * @property {Function} handler the implementation currently invoked
 * @property {Function|null} listener the stable DOM listener the runtime installed, when auto-registered
 * @property {any} target plain description (`{node, event, attr}`) for inspection
 * @property {string|null} ownerInstanceId instance whose template registered the handler
 * @property {string|null} sourceRef owner's source ref, or an explicit one
 * @property {boolean} replaced true once a dev patch replaced the implementation
 * @property {boolean} active false after the record's disposal
 * @property {() => boolean} dispose release the record (the node still owns the DOM listener)
 */

/**
 * @typedef {Object} DevPlaceholder
 * @property {string} id `p1`, `p2`, …
 * @property {'signal'|'method'} kind
 * @property {Function|null} signal the placeholder signal, for `kind:'signal'`
 * @property {string|null} signalId
 * @property {string|null} methodId
 * @property {any} target the method target, for `kind:'method'`
 * @property {any} holder
 * @property {string} name
 * @property {Function|undefined} original
 * @property {string|null} ownerInstanceId
 * @property {string|null} sourceRef
 * @property {any} placeholderTarget the real signal after replacement, or null
 * @property {Function|null} unsubscribeMirror
 * @property {boolean} replaced
 * @property {boolean} removed
 */
// #endregion types

/** Marks a custom element whose `__buildContent` is dev-wrapped (own property, dev only). */
const BUILD_WRAPPED = Symbol.for('jsx6DevBuildContentWrapped')

/**
 * Methods of the jsx6/jsxW base classes that are framework plumbing rather than component logic.
 * Auto-registration skips them so an inspector lists a component's own methods, not the whole base
 * API. Explicit `registerMethod()` can still register any of them.
 */
const BASE_METHODS = new Set([
  'constructor',
  'tpl',
  'getValue',
  'setValue',
  'mergeValue',
  'setParent',
  'addEventListener',
  'getAttribute',
  'setAttribute',
  'hasAttribute',
  'removeAttribute',
  'getBoundingClientRect',
  'appendChild',
  'connectedCallback',
  'disconnectedCallback',
  'adoptedCallback',
  'attributeChangedCallback',
  '__buildContent',
  'onCreate',
  'initState',
  'mergeState',
  'handleEvent',
])

// #region state
/** Live enablement flag; imported as a live binding by jsx2dom/Jsx6. */
export let devRegistryEnabled = false

let autoMethodsEnabled = true

/** @type {DevInstance[]} */
const stack = []

/** @type {Map<string, DevInstance>} */
let instances = new Map()
/** @type {WeakMap<any, Set<string>>} */
let instancesByTypeMap = new WeakMap()
/** @type {Map<string, Set<string>>} */
let instancesBySource = new Map()
/** @type {WeakMap<object, DevInstance>} */
let instanceByObject = new WeakMap()
/** @type {WeakMap<object, Set<DevInstance>>} */
let rootNodeIndex = new WeakMap()

/** @type {Map<string, DevSignal>} */
const signals = new Map()
/** @type {WeakMap<Function, DevSignal>} */
let signalByIdentity = new WeakMap()
/** @type {Map<string, Set<string>>} */
const signalsByOwner = new Map()
/** @type {Map<string, Set<string>>} */
const signalsBySource = new Map()

/** @type {Map<string, DevBinding>} */
let bindings = new Map()
/** @type {WeakMap<Function, Set<string>>} */
let bindingsBySignal = new WeakMap()
/** @type {Map<string, Set<string>>} */
let bindingsByOwner = new Map()

/** @type {Map<string, DevMethod>} */
let methods = new Map()
/** @type {WeakMap<object, Map<string, string>>} */
let methodsByTarget = new WeakMap()
/** @type {Map<string, Set<string>>} */
let methodsByOwner = new Map()

/** @type {Map<string, DevHandler>} */
let handlers = new Map()
/** @type {Map<string, Set<string>>} */
let handlersByOwner = new Map()
/** @type {Map<string, Set<string>>} */
const handlersByName = new Map()

/** @type {Map<string, DevPlaceholder>} */
const placeholders = new Map()

let nextInstanceId = 0
let nextSignalId = 0
let nextBindingId = 0
let nextMethodId = 0
let nextHandlerId = 0
let nextPlaceholderId = 0
// #endregion state

// #region helpers
/** @param {any} value @returns {boolean} */
const isWeakKey = value => value !== null && (typeof value === 'object' || typeof value === 'function')

/** @param {any} value @returns {boolean} */
const isNodeLike = value => !!value && typeof value === 'object' && typeof value.nodeType === 'number'

/** True for a `$State` proxy: probing it for other keys would create child signals. */
const isStateProxy = value => {
  try {
    return typeof value?.[mergeValueSymbol] === 'function'
  } catch {
    return false
  }
}

/** True for anything carrying the signal subscribe protocol (a `$State` proxy included). */
const isSignalFunction = value => {
  try {
    return isSignalish(value)
  } catch {
    return false
  }
}

/**
 * Add `value` to the Set stored under `key` in a Map or WeakMap.
 *
 * @template T
 * @param {Map<any, Set<T>>|WeakMap<any, Set<T>>} map
 * @param {any} key
 * @param {T} value
 */
const addToMapSet = (map, key, value) => {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

/**
 * Remove `value` from the Set stored under `key`; drop the (now empty) entry.
 *
 * @template T
 * @param {Map<any, Set<T>>|WeakMap<any, Set<T>>} map
 * @param {any} key
 * @param {T} value
 */
const removeFromMapSet = (map, key, value) => {
  const set = map.get(key)
  if (!set) return
  set.delete(value)
  if (!set.size) map.delete(key)
}

/**
 * Normalize anything a component rendered into the list of top-level DOM nodes.
 *
 * @param {any} value node, array, component (`.el`) or null
 * @param {Node[]} [out]
 * @returns {Node[]}
 */
const flattenRoots = (value, out = []) => {
  if (!value) return out
  if (value instanceof Array) {
    for (const item of value) flattenRoots(item, out)
    return out
  }
  if (isNodeLike(value)) {
    if (!out.includes(value)) out.push(value)
    return out
  }
  if (value.el && value.el !== value) flattenRoots(value.el, out)
  return out
}

/**
 * A stable string key for a JSX `_source`-shaped location.
 *
 * @param {any} source `{fileName,lineNumber,columnNumber}`, `{file,line,column}` or a ready string
 * @returns {string|null}
 */
export function devSourceRef(source) {
  if (!source) return null
  if (typeof source === 'string') return source
  const file = source.fileName || source.file || ''
  if (!file) return null
  return `${file}:${source.lineNumber ?? source.line ?? 0}:${source.columnNumber ?? source.column ?? 0}`
}

/** @param {any} type @returns {string} */
const typeNameOf = type => {
  if (typeof type === 'function') return type.name || 'anonymous'
  if (typeof type === 'string') return type
  return 'component'
}

/** @param {any} $signal @returns {{value?: any, error?: string}} */
const safeRead = $signal => {
  try {
    return { value: $signal() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * A traced creation site, when tracing is on. Never probes a `$State` proxy.
 *
 * @param {Function} $signal
 * @returns {string|null}
 */
const tracedOrigin = $signal => {
  try {
    if (isStateProxy($signal)) return null
    return signalTrace($signal)?.origin?.text || null
  } catch {
    return null
  }
}

/** @returns {DevInstance|null} the innermost instance currently rendering */
const currentFrame = () => {
  while (stack.length && stack[stack.length - 1].unregistered) stack.pop()
  return stack.length ? stack[stack.length - 1] : null
}

/** @param {DevInstance} record */
const pushRecord = record => {
  // A record can be pushed twice by a nested build (custom-element wrapper + explicit push);
  // keeping duplicates out makes the pop below unambiguous.
  if (stack[stack.length - 1] !== record) stack.push(record)
}

/** @param {DevInstance} record */
const popRecord = record => {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i] === record) {
      stack.splice(i, 1)
      return
    }
  }
}
// #endregion helpers

// #region instances
/**
 * Attach the live component object to its record, index it and (optionally) register its methods.
 *
 * @param {DevInstance} record
 * @param {any} instance
 */
const attachInstanceObject = (record, instance) => {
  if (instance === null || instance === undefined) return
  record.instance = instance
  if (isWeakKey(instance)) instanceByObject.set(instance, record)
  // A custom element (`JsxW` subclass) builds its content later, on insertion. Wrap the build so
  // the internals created by the template see this element as their parent, no matter whether the
  // element was created from a JSX string tag or as a component class (`<MyElement/>`).
  if (typeof instance === 'object') {
    const buildContent = /** @type {any} */ (instance).__buildContent
    if (typeof buildContent === 'function') {
      // Construction is not a render for a custom element whose template still has to build; the
      // wrapped build below counts it. A connected element built in its constructor is already at 1.
      if (/** @type {any} */ (instance).__pending) record.renderCount = 0
      wrapBuildContent(record, instance, buildContent)
    }
  }
  if (autoMethodsEnabled && typeof instance === 'object') registerInstanceMethodsFor(record)
}

/**
 * @param {Object} options
 * @param {any} [options.type]
 * @param {string} [options.typeName]
 * @param {any} [options.source]
 * @param {string|null} [options.sourceRef]
 * @param {string|null} [options.parentId]
 * @param {any} [options.instance]
 * @param {number} [options.renderCount]
 * @returns {DevInstance}
 */
const addInstance = ({
  type,
  typeName,
  source = null,
  sourceRef,
  parentId = null,
  instance = null,
  renderCount,
}) => {
  const id = `i${++nextInstanceId}`
  const ref = sourceRef !== undefined ? sourceRef : devSourceRef(source)
  const parent = parentId && instances.has(parentId) ? instances.get(parentId) : null
  /** @type {DevInstance} */
  const record = {
    id,
    type: type ?? (instance && instance.constructor) ?? null,
    typeName: typeName || typeNameOf(type ?? (instance && instance.constructor)),
    sourceRef: ref || null,
    source: source || null,
    parentId: parent ? parent.id : null,
    rootNodes: [],
    renderCount: renderCount ?? 1,
    instance: null,
    unregistered: false,
    _children: new Set(),
    _signalIds: new Set(),
    _bindingIds: new Set(),
    _methodIds: new Set(),
    _handlerIds: new Set(),
    _rootDisposers: new WeakSet(),
    _custom: false,
  }
  instances.set(id, record)
  if (isWeakKey(record.type)) addToMapSet(instancesByTypeMap, record.type, id)
  if (record.sourceRef) addToMapSet(instancesBySource, record.sourceRef, id)
  if (parent) parent._children.add(id)
  if (instance) attachInstanceObject(record, instance)
  return record
}

/**
 * Index the roots of an instance and make sure disposing any of them unregisters the instance.
 *
 * @param {DevInstance} record
 * @param {any} nodes
 * @returns {Node[]}
 */
const applyRoots = (record, nodes) => {
  const roots = flattenRoots(nodes)
  for (const old of record.rootNodes) {
    if (!roots.includes(old)) removeFromMapSet(rootNodeIndex, old, record)
  }
  record.rootNodes = roots
  for (const node of roots) {
    addToMapSet(rootNodeIndex, node, record)
    if (!record._rootDisposers.has(node)) {
      record._rootDisposers.add(node)
      addDisposer(node, () => dropInstance(record.id))
    }
  }
  return roots
}

/**
 * Resolve an instance by id, record, component object or root node.
 *
 * @param {any} target
 * @returns {DevInstance|null}
 */
export function getInstance(target) {
  if (!target) return null
  if (typeof target === 'string') return instances.get(target) || null
  if (typeof target !== 'object' && typeof target !== 'function') return null
  const direct = instanceByObject.get(target)
  if (direct) return direct
  if (instances.get(target.id) === target) return target
  if (isNodeLike(target)) {
    const set = rootNodeIndex.get(target)
    return set ? firstOf(set) : null
  }
  if (target.el) {
    const byEl = instanceByObject.get(target.el)
    if (byEl) return byEl
    if (isNodeLike(target.el)) {
      const set = rootNodeIndex.get(target.el)
      if (set) return firstOf(set)
    }
  }
  return null
}

/** @param {Set<DevInstance>|Set<string>} set @returns {any} */
const firstOf = set => {
  for (const value of set) return value
  return null
}

/**
 * Manually register an instance. Component creation is hooked automatically; this is for a host
 * bridge that mounts something the runtime cannot see (for example a custom-element wrapper).
 *
 * @param {Partial<DevInstance> & {rootNodes?: any, source?: any}} [options]
 * @returns {DevInstance|null}
 */
export function registerInstance(options = {}) {
  if (!devRegistryEnabled) return null
  if (!options || (options.type === undefined && !options.instance)) return null
  const record = addInstance({
    type: options.type,
    typeName: options.typeName,
    source: options.source,
    sourceRef: options.sourceRef,
    parentId: options.parentId !== undefined ? options.parentId : (currentFrame()?.id ?? null),
    instance: options.instance,
    renderCount: options.renderCount,
  })
  if (options.rootNodes) applyRoots(record, options.rootNodes)
  return record
}

/**
 * Release one instance and everything the registry attributed to it. Idempotent.
 *
 * @param {any} target id, record, component or root node
 * @returns {boolean}
 */
export function unregisterInstance(target) {
  if (!devRegistryEnabled) return false
  return dropInstance(target)
}

/**
 * Internal unregistration: also used by node disposers, so it must work after the registry was
 * disabled (a page can be torn down in any order).
 *
 * @param {any} target
 * @returns {boolean}
 */
function dropInstance(target) {
  const record = getInstance(target)
  if (!record || record.unregistered) return false
  record.unregistered = true
  popRecord(record)

  for (const childId of [...record._children]) dropInstance(childId)
  if (record.parentId) {
    const parent = instances.get(record.parentId)
    if (parent) parent._children.delete(record.id)
  }

  for (const node of record.rootNodes) removeFromMapSet(rootNodeIndex, node, record)

  for (const bindingId of [...record._bindingIds]) dropBinding(bindingId)
  for (const signalId of [...record._signalIds]) dropSignal(signalId)
  for (const methodId of [...record._methodIds]) dropMethod(methodId)
  for (const handlerId of [...record._handlerIds]) dropHandler(handlerId)
  // Placeholders are dev-owned mirrors whose subscription may be used by other components; they
  // are released explicitly (`removePlaceholder`) or by a full reload, never by an unmount here.
  // Dropping the records is observation-only: it must not unsubscribe live DOM bindings, because
  // `unregisterInstance()` may be called by a host while the component is still rendered.

  record._children.clear()
  record._signalIds.clear()
  record._bindingIds.clear()
  record._methodIds.clear()
  record._handlerIds.clear()
  record.rootNodes = []

  if (record.type && isWeakKey(record.type)) removeFromMapSet(instancesByTypeMap, record.type, record.id)
  if (record.sourceRef) removeFromMapSet(instancesBySource, record.sourceRef, record.id)
  if (isWeakKey(record.instance)) instanceByObject.delete(record.instance)
  instances.delete(record.id)
  return true
}

/**
 * Replace the recorded root nodes (used when a component's output is re-created outside the
 * creation hook).
 *
 * @param {any} target
 * @param {any} nodes
 * @returns {boolean}
 */
export function setInstanceRoots(target, nodes) {
  if (!devRegistryEnabled) return false
  const record = getInstance(target)
  if (!record) return false
  applyRoots(record, nodes)
  return true
}

/**
 * Update the source metadata of an already registered instance.
 *
 * @param {any} target
 * @param {any} source `_source` object or a ready `file:line:column` string
 * @returns {boolean}
 */
export function setInstanceSource(target, source) {
  if (!devRegistryEnabled) return false
  const record = getInstance(target)
  if (!record) return false
  const ref = devSourceRef(source)
  if (record.sourceRef) removeFromMapSet(instancesBySource, record.sourceRef, record.id)
  record.source = typeof source === 'object' ? source : record.source
  record.sourceRef = ref
  if (ref) addToMapSet(instancesBySource, ref, record.id)
  return true
}

/** @returns {DevInstance[]} registered instances, in creation order */
export function listInstances() {
  return [...instances.values()]
}

/**
 * Instances of one component type (function/class/custom-element constructor) or, when a string is
 * passed, instances whose `typeName` matches.
 *
 * @param {any} type
 * @returns {DevInstance[]}
 */
export function instancesByType(type) {
  if (typeof type === 'string') return listInstances().filter(record => record.typeName === type)
  if (!isWeakKey(type)) return []
  const ids = instancesByTypeMap.get(type)
  if (!ids) return []
  return [...ids].flatMap(id => {
    const record = instances.get(id)
    return record ? [record] : []
  })
}

/**
 * Instances rendered from one JSX location. Repeated elements at the same source share the ref, so
 * more than one instance here means "ambiguous target" for pinpoint purposes.
 *
 * @param {any} sourceRef string or `_source` object
 * @returns {DevInstance[]}
 */
export function instancesBySourceRef(sourceRef) {
  const ref = devSourceRef(sourceRef)
  if (!ref) return []
  const ids = instancesBySource.get(ref)
  if (!ids) return []
  return [...ids].flatMap(id => {
    const record = instances.get(id)
    return record ? [record] : []
  })
}

/**
 * Instances registered with exactly this root node.
 *
 * @param {any} node
 * @returns {DevInstance[]}
 */
export function instancesForNode(node) {
  const value = node && !isNodeLike(node) && node.el ? node.el : node
  if (!isNodeLike(value)) return []
  const set = rootNodeIndex.get(value)
  return set ? [...set] : []
}

/**
 * Nearest enclosing registered instance for a node (walks `parentNode` and shadow-root `host`).
 * When several instances share a root node the first registered one wins; inspect
 * `instancesForNode()` for the full set.
 *
 * @param {any} node
 * @returns {DevInstance|null}
 */
export function closestInstanceForNode(node) {
  let current = node && !isNodeLike(node) && node.el ? node.el : node
  while (current && typeof current === 'object') {
    const set = rootNodeIndex.get(current)
    if (set && set.size) return firstOf(set)
    current = current.parentNode || current.host || null
  }
  return null
}
// #endregion instances

// #region component hooks
/**
 * Open an instance record around component creation/rendering. Called by `toDom` and by the
 * `Jsx6` constructor.
 *
 * `adopt: true` lets a class constructor claim the record `toDom` opened for the same type instead
 * of creating a second one; the constructor then knows `this` before `tpl()` runs, which is what
 * makes nested children and their signals point at the right parent.
 *
 * @param {any} type
 * @param {any} [source]
 * @param {any} [instance]
 * @param {{adopt?: boolean}} [options]
 * @returns {DevInstance|null}
 */
export function beginComponent(type, source, instance, options = {}) {
  if (!devRegistryEnabled) return null
  if (options.adopt) {
    const top = currentFrame()
    if (top && top.type === type && !top.instance && !top.unregistered) {
      if (instance) attachInstanceObject(top, instance)
      return top
    }
  }
  const record = addInstance({
    type,
    source,
    parentId: currentFrame()?.id ?? null,
    instance: instance ?? null,
  })
  pushRecord(record)
  return record
}

/**
 * Close a component record: bind the produced roots, set the live instance when there is one, and
 * pop the render stack. Safe to call twice (the `Jsx6` constructor and `toDom` both do).
 *
 * @param {DevInstance|null} record
 * @param {any} [value] output node/array/component
 * @param {any} [instance] live component object, when different from `value`
 * @returns {DevInstance|null}
 */
export function endComponent(record, value, instance) {
  if (!record) return null
  if (!record.unregistered) {
    if (instance !== undefined && instance !== null) attachInstanceObject(record, instance)
    if (value !== undefined && value !== null) {
      const roots = flattenRoots(value)
      if (roots.length) applyRoots(record, roots)
    }
  }
  popRecord(record)
  return record
}

/**
 * Abort a component record after a construction/render error.
 *
 * @param {DevInstance|null} record
 * @returns {boolean}
 */
export function abandonComponent(record) {
  if (!record) return false
  popRecord(record)
  return dropInstance(record.id)
}

/**
 * Register a JSX-created custom element (`<my-element>`). The element is upgraded synchronously by
 * `document.createElement` when its class is defined; an unknown hyphenated tag is not registered.
 *
 * The element's own `__buildContent` is wrapped (dev only) so the template build runs with the
 * element as the current instance: internals created there get the right `parentId`, and
 * `renderCount` counts real builds rather than element construction.
 *
 * @param {any} element
 * @param {string} tag
 * @param {any} [source]
 * @returns {DevInstance|null}
 */
export function registerCustomElement(element, tag, source) {
  if (!devRegistryEnabled) return null
  if (!element || typeof element !== 'object' || typeof tag !== 'string' || !tag.includes('-')) return null
  const existing = instanceByObject.get(element)
  if (existing) return existing
  const type = element.constructor
  if (!type || type === HTMLElement || type === Object) return null

  const record = addInstance({
    type,
    typeName: tag || typeNameOf(type),
    source,
    parentId: currentFrame()?.id ?? null,
    instance: element,
  })
  record._custom = true
  applyRoots(record, [element])
  const buildContent = /** @type {any} */ (element).__buildContent
  const pending = !!(/** @type {any} */ (element).__pending)
  record.renderCount = typeof buildContent === 'function' && pending ? 0 : 1
  return record
}

/**
 * @param {DevInstance} record
 * @param {any} element
 * @param {Function} original
 */
const wrapBuildContent = (record, element, original) => {
  const target = /** @type {any} */ (element)
  if (target[BUILD_WRAPPED]) return
  target[BUILD_WRAPPED] = true
  target.__buildContent = function (...args) {
    if (!devRegistryEnabled || record.unregistered) return original.apply(this, args)
    const wasPending = !!target.__pending
    pushRecord(record)
    try {
      const out = original.apply(this, args)
      if (wasPending) record.renderCount++
      return out
    } finally {
      popRecord(record)
    }
  }
}

/**
 * Push an existing record for the duration of `fn` (used for a custom element's inherited
 * attributes). Does not create a new instance and does not change `renderCount`.
 *
 * @template T
 * @param {DevInstance} record
 * @param {() => T} fn
 * @returns {T}
 */
export function withInstanceContext(record, fn) {
  if (!record || !devRegistryEnabled) return fn()
  pushRecord(record)
  try {
    return fn()
  } finally {
    popRecord(record)
  }
}

/** @returns {string|null} id of the instance whose render is currently running */
export function getCurrentInstanceId() {
  return currentFrame()?.id ?? null
}

/** @returns {DevInstance|null} the instance whose render is currently running */
export function getCurrentInstance() {
  return currentFrame()
}
// #endregion component hooks

// #region signals
/**
 * Register a signal (normally done by the creation hook installed by `enableDevRegistry`).
 *
 * @param {Function} $signal
 * @param {SignalRegistrationInfo} [info]
 * @returns {DevSignal|null}
 */
export function registerSignal($signal, info = {}) {
  if (!devRegistryEnabled) return null
  return addSignal($signal, info)
}

/**
 * Internal registration used by the creation hook; also lazily registers a signal a binding or a
 * computed dependency refers to that was created before the registry was enabled.
 *
 * @param {Function} $signal
 * @param {SignalRegistrationInfo} [info]
 * @returns {DevSignal|null}
 */
const addSignal = ($signal, info = {}) => {
  if (!isSignalFunction($signal) || isStateProxy($signal)) return null
  const existing = signalByIdentity.get($signal)
  if (existing) return existing

  const ownerId = info.ownerInstanceId !== undefined ? info.ownerInstanceId : (currentFrame()?.id ?? null)
  const owner = ownerId ? instances.get(ownerId) : null
  const ephemeral =
    info.ephemeral !== undefined ? !!info.ephemeral : ownerId !== null && ownerId !== undefined

  /** @type {DevSignal} */
  const entry = {
    id: `s${++nextSignalId}`,
    signal: $signal,
    kind: info.kind || (/** @type {any} */ ($signal).__computed ? 'computed' : 'signal'),
    name: info.name || signalName($signal),
    ownerInstanceId: ownerId ?? null,
    sourceRef: info.sourceRef || info.origin?.text || tracedOrigin($signal) || owner?.sourceRef || null,
    ephemeral,
    placeholder: !!info.placeholder,
    placeholderId: info.placeholderId ?? null,
    listeners: info.listeners || null,
    getter: info.getter || null,
    depsFn: info.deps || null,
    createdAt: Date.now(),
    get value() {
      return safeRead($signal).value
    },
    get dependencies() {
      if (!entry.depsFn) return []
      /** @type {string[]} */
      const ids = []
      try {
        const deps = entry.depsFn() || { tracked: [], declared: [] }
        for (const dep of [...(deps.tracked || []), ...(deps.declared || [])]) {
          if (typeof dep !== 'function') continue
          const depEntry =
            signalByIdentity.get(dep) || addSignal(dep, { ownerInstanceId: null, ephemeral: false })
          if (depEntry && !ids.includes(depEntry.id)) ids.push(depEntry.id)
        }
      } catch (error) {
        console.error('jsx6 dev registry: reading dependencies failed', error)
      }
      return ids
    },
    get subscribers() {
      const ids = bindingsBySignal.get($signal)
      if (!ids) return []
      /** @type {Array<{id: string, ownerInstanceId: string|null, kind: string}>} */
      const out = []
      for (const id of ids) {
        const binding = bindings.get(id)
        if (binding)
          out.push({ id: binding.id, ownerInstanceId: binding.ownerInstanceId, kind: binding.kind })
      }
      return out
    },
    get listenerCount() {
      return entry.listeners ? entry.listeners.size : 0
    },
  }

  signals.set(entry.id, entry)
  signalByIdentity.set($signal, entry)
  if (entry.ownerInstanceId) {
    addToMapSet(signalsByOwner, entry.ownerInstanceId, entry.id)
    const ownerRecord = instances.get(entry.ownerInstanceId)
    if (ownerRecord) ownerRecord._signalIds.add(entry.id)
  }
  if (entry.sourceRef) addToMapSet(signalsBySource, entry.sourceRef, entry.id)
  return entry
}

/**
 * Unregister one signal. Bindings that still reference it keep working (the registry is
 * observation-only); only the inspection record is released.
 *
 * @param {any} target id, entry or signal function
 * @returns {boolean}
 */
export function unregisterSignal(target) {
  if (!devRegistryEnabled) return false
  return dropSignal(target)
}

/** @param {any} target @returns {boolean} */
function dropSignal(target) {
  const entry = resolveSignal(target)
  if (!entry) return false
  signals.delete(entry.id)
  if (isWeakKey(entry.signal)) signalByIdentity.delete(entry.signal)
  if (entry.ownerInstanceId) {
    removeFromMapSet(signalsByOwner, entry.ownerInstanceId, entry.id)
    const owner = instances.get(entry.ownerInstanceId)
    if (owner) owner._signalIds.delete(entry.id)
  }
  if (entry.sourceRef) removeFromMapSet(signalsBySource, entry.sourceRef, entry.id)
  // Bindings that still observe this signal keep working and stay registered (their DOM output is
  // real); their own disposal releases the subscription. Unregistering them here would leak the
  // subscription of an unrelated owner that passed the signal across components.
  return true
}

/**
 * @param {any} target id, entry or signal function
 * @returns {DevSignal|null}
 */
export function getSignal(target) {
  return resolveSignal(target)
}

/** @param {any} target @returns {DevSignal|null} */
const resolveSignal = target => {
  if (!target) return null
  if (typeof target === 'string') return signals.get(target) || null
  if (typeof target === 'function') return signalByIdentity.get(target) || null
  if (typeof target === 'object' && target.id && signals.get(target.id) === target) return target
  if (typeof target === 'object' && target.signal) return signalByIdentity.get(target.signal) || null
  return null
}

/**
 * @param {{ownerInstanceId?: string|null, kind?: string, name?: string, sourceRef?: string|null}} [filter]
 * @returns {DevSignal[]}
 */
export function listSignals(filter = {}) {
  let out = [...signals.values()]
  if (filter.ownerInstanceId !== undefined)
    out = out.filter(entry => entry.ownerInstanceId === filter.ownerInstanceId)
  if (filter.kind) out = out.filter(entry => entry.kind === filter.kind)
  if (filter.name !== undefined) out = out.filter(entry => entry.name === filter.name)
  if (filter.sourceRef !== undefined) out = out.filter(entry => entry.sourceRef === filter.sourceRef)
  return out
}

/**
 * @param {any} instance target instance (id, record, component)
 * @returns {DevSignal[]}
 */
export function signalsByInstance(instance) {
  const record = getInstance(instance)
  if (!record) return []
  return [...record._signalIds].flatMap(id => {
    const entry = signals.get(id)
    return entry ? [entry] : []
  })
}

/**
 * @param {any} sourceRef
 * @returns {DevSignal[]}
 */
export function signalsBySourceRef(sourceRef) {
  const ref = devSourceRef(sourceRef)
  if (!ref) return []
  const ids = signalsBySource.get(ref)
  if (!ids) return []
  return [...ids].flatMap(id => {
    const entry = signals.get(id)
    return entry ? [entry] : []
  })
}

/**
 * Mark a signal as stable (not re-created by every render). "Choose this signal" is only safe for
 * stable signals; the registry still records inline ones so they can be inspected.
 *
 * @param {any} target
 * @returns {DevSignal|null}
 */
export function markSignalStable(target) {
  if (!devRegistryEnabled) return null
  const entry = resolveSignal(target)
  if (!entry) return null
  entry.ephemeral = false
  return entry
}

/**
 * Give an already registered signal/computed a registry name.
 *
 * `signal(value, name)` and `createComputed(fn, {name})` name a binding at creation; this is the
 * dev-tooling counterpart for a signal created without one (for example `$C(fn)`), so a host that
 * derives the name from source can make the binding addressable for the T1 patch protocol
 * ({@link import('./devPatch.js').patchBinding}). It changes the registry label only; the callable
 * signal, its value and every subscription stay untouched.
 *
 * @param {any} target signal id, registry entry or signal function
 * @param {string} name non-empty registry name
 * @returns {boolean} whether the name was set
 */
export function setSignalName(target, name) {
  if (!devRegistryEnabled) return false
  if (typeof name !== 'string' || !name) return false
  const entry = resolveSignal(target)
  if (!entry) return false
  entry.name = name
  return true
}

/**
 * Read a registered signal's current value. Never throws.
 *
 * @param {any} target id, entry or signal function
 * @returns {{ok: true, value: any, signal: DevSignal}|{ok: false, value: undefined, reason: string, error?: string}}
 */
export function readSignalValue(target) {
  const entry = resolveSignal(target)
  if (!entry) return { ok: false, value: undefined, reason: 'unknown-signal' }
  const read = safeRead(entry.signal)
  if (read.error !== undefined)
    return { ok: false, value: undefined, reason: 'read-failed', error: read.error }
  return { ok: true, value: read.value, signal: entry }
}

/**
 * Convenience form of {@link readSignalValue} that returns the raw value (or `undefined`).
 *
 * @param {any} target
 * @returns {any}
 */
export function getSignalValue(target) {
  return readSignalValue(target).value
}

/**
 * Set a registered signal's value through the real signal, so bindings update without re-rendering.
 * A computed is read-only (`applied:false, reason:'computed-read-only'`); it has no writable state.
 *
 * @param {any} target id, entry or signal function
 * @param {any} value
 * @returns {{ok: boolean, applied: boolean, previous?: any, value?: any, reason?: string, error?: string}}
 */
export function setSignalValue(target, value) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const entry = resolveSignal(target)
  if (!entry) return { ok: false, applied: false, reason: 'unknown-signal' }

  const placeholder = entry.placeholderId ? placeholders.get(entry.placeholderId) : null
  if (placeholder && placeholder.kind === 'signal' && typeof placeholder.placeholderTarget === 'function') {
    if (/** @type {any} */ (placeholder.placeholderTarget).__computed) {
      return { ok: true, applied: false, reason: 'computed-read-only' }
    }
    const previous = safeRead(entry.signal).value
    try {
      if (isSignalFunction(placeholder.placeholderTarget)) placeholder.placeholderTarget(value)
      else entry.signal(value)
    } catch (error) {
      return { ok: false, applied: false, reason: 'write-failed', error: errorMessage(error) }
    }
    return { ok: true, applied: true, previous, value: safeRead(entry.signal).value }
  }

  if (entry.kind === 'computed') return { ok: true, applied: false, reason: 'computed-read-only' }

  const previous = safeRead(entry.signal).value
  let changed
  try {
    changed = entry.signal(value)
  } catch (error) {
    return { ok: false, applied: false, reason: 'write-failed', error: errorMessage(error) }
  }
  return {
    ok: true,
    applied: changed === true,
    previous,
    value: safeRead(entry.signal).value,
    reason: changed === true ? undefined : 'unchanged',
  }
}

/** @param {any} error @returns {string} */
const errorMessage = error => (error instanceof Error ? error.message : String(error))

/**
 * Replace a computed signal's compute function live. This is the computed counterpart of
 * {@link setSignalValue}: the value stays read-only, only the logic that produces it changes.
 *
 * The registry resolves `target` to a **computed** entry and delegates to the signal package's
 * dev-only `$computed.replaceGetter()`, which releases the old dependency edges, recollects them,
 * recomputes and notifies live subscribers. A plain signal is refused with `not-computed` — writing
 * its value is {@link setSignalValue}'s job.
 *
 * @param {any} target signal id, registry entry or signal function
 * @param {Function} getter the replacement compute function (evaluate source in the caller's realm)
 * @returns {{ok: boolean, applied: boolean, signalId: string|null, changed: boolean, previous?: any, previousGetter?: Function|null, value?: any, reason?: string, error?: string}}
 */
export function replaceComputedGetter(target, getter) {
  if (!devRegistryEnabled) {
    return { ok: false, applied: false, signalId: null, changed: false, reason: 'registry-disabled' }
  }
  const entry = resolveSignal(target)
  if (!entry) {
    return { ok: false, applied: false, signalId: null, changed: false, reason: 'unknown-signal' }
  }
  if (entry.kind !== 'computed') {
    return { ok: false, applied: false, signalId: entry.id, changed: false, reason: 'not-computed' }
  }
  const replaceGetter = /** @type {any} */ (entry.signal)?.replaceGetter
  if (typeof replaceGetter !== 'function') {
    return {
      ok: false,
      applied: false,
      signalId: entry.id,
      changed: false,
      reason: 'replace-unsupported',
    }
  }
  if (typeof getter !== 'function') {
    return { ok: false, applied: false, signalId: entry.id, changed: false, reason: 'not-a-function' }
  }
  // `replaceGetter` reports the previous *value*; keep the previous *getter* too so a host can
  // restore a rejected T1 patch (`devPatch.js#restoreLastGood`).
  const previousGetter = typeof entry.getter === 'function' ? entry.getter : null
  let result
  try {
    result = replaceGetter(getter)
  } catch (error) {
    return {
      ok: false,
      applied: false,
      signalId: entry.id,
      changed: false,
      reason: 'replace-failed',
      error: errorMessage(error),
    }
  }
  if (!result || result.ok !== true) {
    return {
      ok: false,
      applied: false,
      signalId: entry.id,
      changed: false,
      reason: result?.reason || 'replace-failed',
      ...(typeof result?.error === 'string' ? { error: result.error } : {}),
    }
  }
  // Keep the registry record truthful: a later snapshot/inspection reads the current getter.
  entry.getter = getter
  return {
    ok: true,
    applied: result.applied === true,
    signalId: entry.id,
    changed: result.changed === true,
    previous: result.previous,
    previousGetter,
    value: result.value,
    ...(typeof result.reason === 'string' ? { reason: result.reason } : {}),
  }
}
// #endregion signals

// #region bindings
/**
 * Register a DOM binding: "this signal currently feeds this target". The jsx6 runtime registers its
 * attribute and text bindings automatically; the registry can then rewire one live.
 *
 * @param {{signal?: any, apply?: Function, unsubscribe?: Function|null, ownerInstanceId?: string|null, kind?: string, target?: any}} [options]
 * @returns {DevBinding|null}
 */
export function registerBinding(options = {}) {
  if (!devRegistryEnabled) return null
  return addBinding(options)
}

/**
 * @param {{signal?: any, apply?: Function, unsubscribe?: Function|null, ownerInstanceId?: string|null, kind?: string, target?: any}} [options]
 * @returns {DevBinding|null}
 */
const addBinding = (options = {}) => {
  const signal = options.signal ?? null
  const apply = options.apply
  if (typeof apply !== 'function') return null
  const ownerId =
    options.ownerInstanceId !== undefined ? options.ownerInstanceId : (currentFrame()?.id ?? null)
  /** @type {DevBinding} */
  const entry = {
    id: `b${++nextBindingId}`,
    signal,
    apply,
    unsubscribe: options.unsubscribe || null,
    ownerInstanceId: ownerId ?? null,
    kind: options.kind || 'binding',
    target: options.target || null,
    active: true,
    dispose: () => false,
  }
  entry.dispose = () => {
    if (!entry.active) return false
    entry.active = false
    try {
      entry.unsubscribe?.()
    } catch (error) {
      console.error('jsx6 dev registry: binding dispose failed', error)
    }
    dropBinding(entry)
    return true
  }
  bindings.set(entry.id, entry)
  if (entry.ownerInstanceId) {
    addToMapSet(bindingsByOwner, entry.ownerInstanceId, entry.id)
    const owner = instances.get(entry.ownerInstanceId)
    if (owner) owner._bindingIds.add(entry.id)
  }
  if (isWeakKey(signal)) addToMapSet(bindingsBySignal, signal, entry.id)
  if (isSignalFunction(signal) && !isStateProxy(signal)) addSignal(signal)
  return entry
}

/**
 * Release a binding and its subscription.
 *
 * @param {any} target id, entry or the observed signal
 * @returns {boolean}
 */
export function unregisterBinding(target) {
  if (!devRegistryEnabled) return false
  const entry = resolveBinding(target)
  if (!entry) return false
  return entry.dispose()
}

/** @param {any} target @returns {boolean} */
function dropBinding(target) {
  const entry = resolveBinding(target)
  if (!entry) return false
  bindings.delete(entry.id)
  if (entry.ownerInstanceId) {
    removeFromMapSet(bindingsByOwner, entry.ownerInstanceId, entry.id)
    const owner = instances.get(entry.ownerInstanceId)
    if (owner) owner._bindingIds.delete(entry.id)
  }
  if (isWeakKey(entry.signal)) removeFromMapSet(bindingsBySignal, entry.signal, entry.id)
  return true
}

/**
 * @param {any} target id, entry, signal or `{node, attr}` description
 * @returns {DevBinding|null}
 */
export function getBinding(target) {
  return resolveBinding(target)
}

/** @param {any} target @returns {DevBinding|null} */
const resolveBinding = target => {
  if (!target) return null
  if (typeof target === 'string') return bindings.get(target) || null
  if (typeof target === 'object' && target.id && bindings.get(target.id) === target) return target
  if (typeof target === 'function') {
    const ids = bindingsBySignal.get(target)
    if (!ids) return null
    for (const id of ids) {
      const entry = bindings.get(id)
      if (entry) return entry
    }
  }
  return null
}

/**
 * @param {{ownerInstanceId?: string|null, kind?: string, signal?: any}} [filter]
 * @returns {DevBinding[]}
 */
export function listBindings(filter = {}) {
  let out = [...bindings.values()]
  if (filter.ownerInstanceId !== undefined)
    out = out.filter(entry => entry.ownerInstanceId === filter.ownerInstanceId)
  if (filter.kind) out = out.filter(entry => entry.kind === filter.kind)
  if (filter.signal) out = out.filter(entry => entry.signal === filter.signal)
  return out
}

/**
 * Choose a different signal for one live binding: unsubscribe the old signal, subscribe the new one
 * and apply its value immediately. The target DOM updates without re-executing the component; the
 * source is not changed (the host persists the edit).
 *
 * @param {any} target binding id/entry
 * @param {Function} nextSignal
 * @returns {{ok: boolean, applied: boolean, previous?: any, signal?: any, binding?: DevBinding, reason?: string, error?: string}}
 */
export function chooseSignal(target, nextSignal) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const entry = resolveBinding(target)
  if (!entry || !entry.active) return { ok: false, applied: false, reason: 'unknown-binding' }
  if (!isSignalFunction(nextSignal)) return { ok: false, applied: false, reason: 'not-a-signal' }
  const previous = entry.signal
  if (previous === nextSignal) return { ok: true, applied: false, reason: 'same-signal', binding: entry }

  try {
    entry.unsubscribe?.()
  } catch (error) {
    return { ok: false, applied: false, reason: 'unsubscribe-failed', error: errorMessage(error) }
  }
  if (isWeakKey(previous)) removeFromMapSet(bindingsBySignal, previous, entry.id)
  entry.signal = nextSignal
  try {
    // `observeNow` applies the current value immediately, so the DOM is consistent before return.
    entry.unsubscribe = observeNow(nextSignal, entry.apply) || null
  } catch (error) {
    entry.signal = previous
    if (isWeakKey(previous)) addToMapSet(bindingsBySignal, previous, entry.id)
    entry.unsubscribe = null
    return { ok: false, applied: false, reason: 'subscribe-failed', error: errorMessage(error) }
  }
  addToMapSet(bindingsBySignal, nextSignal, entry.id)
  if (!isStateProxy(nextSignal)) addSignal(nextSignal)
  return { ok: true, applied: true, previous, signal: nextSignal, binding: entry }
}

/**
 * Choose a different signal for every binding of one owner that currently observes `currentSignal`.
 * This is the "choose a signal for an owner" form; it is deliberately scoped so unrelated bindings
 * are untouched.
 *
 * @param {any} owner instance id/record/component
 * @param {any} currentSignal signal function or signal id
 * @param {Function} nextSignal
 * @returns {{ok: boolean, applied: boolean, results: any[], reason?: string}}
 */
export function chooseSignalForOwner(owner, currentSignal, nextSignal) {
  if (!devRegistryEnabled) return { ok: false, applied: false, results: [], reason: 'registry-disabled' }
  const record = getInstance(owner)
  if (!record) return { ok: false, applied: false, results: [], reason: 'unknown-instance' }
  const current = resolveSignal(currentSignal)
  const currentFn = current ? current.signal : typeof currentSignal === 'function' ? currentSignal : null
  if (!currentFn) return { ok: false, applied: false, results: [], reason: 'unknown-signal' }
  const ids = [...(bindingsByOwner.get(record.id) || [])]
  const results = []
  for (const id of ids) {
    const binding = bindings.get(id)
    if (binding && binding.signal === currentFn) results.push(chooseSignal(binding, nextSignal))
  }
  const applied = results.some(result => result.applied)
  return { ok: true, applied, results }
}
// #endregion bindings

// #region methods
/**
 * Register a method reference for inspection/replacement.
 *
 * @param {any} target live instance, class, or prototype object
 * @param {string} name
 * @param {{ownerInstanceId?: string|null, sourceRef?: string|null, instance?: boolean, static?: boolean, implementation?: Function, placeholder?: boolean}} [options]
 * @returns {DevMethod|null}
 */
export function registerMethod(target, name, options = {}) {
  if (!devRegistryEnabled) return null
  return addMethod(target, name, options)
}

/**
 * @param {any} target
 * @param {string} name
 * @param {{ownerInstanceId?: string|null, sourceRef?: string|null, instance?: boolean, static?: boolean, implementation?: Function, placeholder?: boolean}} [options]
 * @returns {DevMethod|null}
 */
const addMethod = (target, name, options = {}) => {
  if (!target || typeof name !== 'string') return null
  const isClass = typeof target === 'function' && !!target.prototype && !options.instance
  const staticMethod = isClass && !!options.static
  /** @type {any} */
  const holder = isClass ? (staticMethod ? target : target.prototype) : target
  if (!holder || (typeof holder !== 'object' && typeof holder !== 'function')) return null

  const existingId = methodsByTarget.get(holder)?.get(name)
  if (existingId) return methods.get(existingId) || null

  /** @type {any} */
  const original = holder[name]
  if (typeof original !== 'function' && typeof options.implementation !== 'function') return null

  const kind = isClass ? (staticMethod ? 'static' : 'prototype') : 'instance'
  const ownerId =
    options.ownerInstanceId !== undefined
      ? options.ownerInstanceId
      : isClass
        ? null
        : (instanceByObject.get(target)?.id ?? null)
  const owner = ownerId ? instances.get(ownerId) : null

  /** @type {DevMethod} */
  const record = {
    id: `m${++nextMethodId}`,
    target,
    holder,
    name,
    kind,
    original: typeof original === 'function' ? original : undefined,
    current: typeof options.implementation === 'function' ? options.implementation : original,
    type: isClass ? target : (target && target.constructor) || null,
    ownerInstanceId: ownerId ?? null,
    sourceRef: options.sourceRef !== undefined ? options.sourceRef : (owner?.sourceRef ?? null),
    replaced: false,
    placeholder: !!options.placeholder,
    placeholderId: null,
  }
  if (typeof options.implementation === 'function') {
    holder[name] = options.implementation
    record.replaced = true
  }
  methods.set(record.id, record)
  let targetMap = methodsByTarget.get(holder)
  if (!targetMap) {
    targetMap = new Map()
    methodsByTarget.set(holder, targetMap)
  }
  targetMap.set(name, record.id)
  if (record.ownerInstanceId) {
    addToMapSet(methodsByOwner, record.ownerInstanceId, record.id)
    const ownerRecord = instances.get(record.ownerInstanceId)
    if (ownerRecord) ownerRecord._methodIds.add(record.id)
  }
  return record
}

/**
 * Register the methods a component instance actually carries: its own data-property functions and
 * the functions declared on its prototype chain (stopping before `HTMLElement.prototype`). Base
 * jsx6/jsxW plumbing and `_`-prefixed names are skipped; register those explicitly if needed.
 *
 * @param {any} instance
 * @param {{prototype?: boolean, include?: string[]|Set<string>, exclude?: string[]|Set<string>}} [options]
 * @returns {DevMethod[]}
 */
export function registerInstanceMethods(instance, options = {}) {
  if (!devRegistryEnabled) return []
  const record = instanceByObject.get(instance) || null
  const out = []
  const include = options.include ? new Set(options.include) : null
  const exclude = options.exclude ? new Set(options.exclude) : new Set()
  const wanted = (/** @type {string} */ name) => {
    if (name === 'constructor' || BASE_METHODS.has(name) || exclude.has(name)) return false
    if (name.startsWith('_')) return false
    return !include || include.has(name)
  }
  /** @param {any} holder */
  const collect = holder => {
    for (const name of Object.getOwnPropertyNames(holder)) {
      if (!wanted(name)) continue
      const descriptor = Object.getOwnPropertyDescriptor(holder, name)
      if (!descriptor || typeof descriptor.value !== 'function') continue
      const method = addMethod(instance, name, {
        ownerInstanceId: record?.id ?? null,
        sourceRef: record?.sourceRef ?? null,
        instance: true,
      })
      if (method && !out.includes(method)) out.push(method)
    }
  }
  if (typeof instance !== 'object' && typeof instance !== 'function') return out
  collect(instance)
  if (options.prototype !== false) {
    let proto = Object.getPrototypeOf(instance)
    while (proto && proto !== Object.prototype) {
      const constructor = proto.constructor
      if (
        typeof HTMLElement !== 'undefined' &&
        (proto === HTMLElement.prototype || constructor === HTMLElement)
      )
        break
      collect(proto)
      proto = Object.getPrototypeOf(proto)
    }
  }
  return out
}

/**
 * Auto-registration for an instance record; called when the live object is attached.
 *
 * @param {DevInstance} record
 */
const registerInstanceMethodsFor = record => {
  if (!record.instance || typeof record.instance !== 'object') return
  registerInstanceMethods(record.instance)
}

/**
 * Replace a method on a live instance or (for a class/prototype target) for existing and future
 * instances where their property lookup still reaches the prototype.
 *
 * @param {any} target method id, or an instance/class target with a name
 * @param {any} nameOrFn function when `target` is an id, method name otherwise
 * @param {Function} [maybeFn] function when `target` is an object/class
 * @returns {{ok: boolean, applied: boolean, previous?: Function, current?: Function, method?: DevMethod, affectedInstances?: number, reason?: string, error?: string}}
 */
export function replaceMethod(target, nameOrFn, maybeFn) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  /** @type {DevMethod|null} */
  let record = null
  /** @type {Function|undefined} */
  let implementation
  if (typeof target === 'string') {
    record = methods.get(target) || null
    implementation = /** @type {Function|undefined} */ (nameOrFn)
  } else if (
    target &&
    (typeof target === 'object' || typeof target === 'function') &&
    typeof nameOrFn === 'string'
  ) {
    record = findMethod(target, nameOrFn)
    implementation = maybeFn
    if (!record) record = addMethod(target, nameOrFn, {})
  }
  if (!record) return { ok: false, applied: false, reason: 'unknown-method' }
  if (typeof implementation !== 'function') return { ok: false, applied: false, reason: 'not-a-function' }

  const previous = record.holder[record.name]
  try {
    record.holder[record.name] = implementation
  } catch (error) {
    return { ok: false, applied: false, reason: 'write-failed', error: errorMessage(error) }
  }
  record.current = implementation
  record.replaced = true
  const affectedInstances = record.kind === 'instance' ? 1 : instancesByType(record.type).length
  return { ok: true, applied: true, previous, current: implementation, method: record, affectedInstances }
}

/**
 * @param {any} target @param {string} name @returns {DevMethod|null}
 */
const findMethod = (target, name) => {
  const isClass = typeof target === 'function' && !!target.prototype
  const holder = isClass ? target.prototype : target
  const id = methodsByTarget.get(holder)?.get(name)
  return id ? methods.get(id) || null : null
}

/**
 * @param {any} target method id, or instance/class
 * @param {string} [name]
 * @returns {DevMethod|null}
 */
export function getMethod(target, name) {
  if (typeof target === 'string') return methods.get(target) || null
  if (name) return findMethod(target, name)
  return null
}

/**
 * @param {{ownerInstanceId?: string|null, type?: any, name?: string}} [filter]
 * @returns {DevMethod[]}
 */
export function listMethods(filter = {}) {
  let out = [...methods.values()]
  if (filter.ownerInstanceId !== undefined)
    out = out.filter(record => record.ownerInstanceId === filter.ownerInstanceId)
  if (filter.type !== undefined) out = out.filter(record => record.type === filter.type)
  if (filter.name) out = out.filter(record => record.name === filter.name)
  return out
}

/** @param {any} target @returns {boolean} */
function dropMethod(target) {
  const record = getMethod(target)
  if (!record) return false
  methods.delete(record.id)
  const holder = record.holder
  const map = methodsByTarget.get(holder)
  if (map) {
    if (map.get(record.name) === record.id) map.delete(record.name)
    if (!map.size) methodsByTarget.delete(holder)
  }
  if (record.ownerInstanceId) {
    removeFromMapSet(methodsByOwner, record.ownerInstanceId, record.id)
    const owner = instances.get(record.ownerInstanceId)
    if (owner) owner._methodIds.delete(record.id)
  }
  return true
}
// #endregion methods

// #region handlers
/**
 * Register a named event handler so the T1 dev patch protocol (`devPatch.js`) can address it.
 *
 * The jsx6 runtime calls this automatically for every **named** `on*` listener while the registry is
 * enabled (see `jsx2dom.js#insertAttr`). A host can also register one explicitly — a class method
 * installed with `addEventListener`, a handler forwarded to a child, or a test fixture.
 *
 * The record is observation/control metadata: disposing it never removes a DOM listener (the node's
 * own disposer does that) and never changes `handler`.
 *
 * @param {{name?: string, handler?: Function, listener?: Function|null, target?: any, ownerInstanceId?: string|null, sourceRef?: string|null}} [options]
 * @returns {DevHandler|null}
 */
export function registerHandler(options = {}) {
  if (!devRegistryEnabled) return null
  return addHandler(options)
}

/**
 * @param {{name?: string, handler?: Function, listener?: Function|null, target?: any, ownerInstanceId?: string|null, sourceRef?: string|null}} [options]
 * @returns {DevHandler|null}
 */
const addHandler = (options = {}) => {
  const name = typeof options.name === 'string' ? options.name : ''
  const handler = options.handler
  if (!name || typeof handler !== 'function') return null
  const ownerId =
    options.ownerInstanceId !== undefined ? options.ownerInstanceId : (currentFrame()?.id ?? null)
  const owner = ownerId ? instances.get(ownerId) : null
  /** @type {DevHandler} */
  const entry = {
    id: `h${++nextHandlerId}`,
    name,
    handler,
    listener: typeof options.listener === 'function' ? options.listener : null,
    target: options.target || null,
    ownerInstanceId: ownerId ?? null,
    sourceRef: options.sourceRef !== undefined ? options.sourceRef : owner ? (owner.sourceRef ?? null) : null,
    replaced: false,
    active: true,
    dispose: () => false,
  }
  entry.dispose = () => {
    if (!entry.active) return false
    entry.active = false
    dropHandler(entry)
    return true
  }
  handlers.set(entry.id, entry)
  addToMapSet(handlersByName, entry.name, entry.id)
  if (entry.ownerInstanceId) {
    addToMapSet(handlersByOwner, entry.ownerInstanceId, entry.id)
    const ownerRecord = instances.get(entry.ownerInstanceId)
    if (ownerRecord) ownerRecord._handlerIds.add(entry.id)
  }
  return entry
}

/**
 * Replace a registered handler's implementation in place. The DOM listener, element, owner instance
 * and every other handler stay unchanged; the next event dispatch calls `next`.
 *
 * @param {any} target handler id, record, or a handler/listener function
 * @param {Function} next
 * @returns {{ok: boolean, applied: boolean, previous?: Function, current?: Function, handler?: DevHandler, reason?: string}}
 */
export function replaceHandler(target, next) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const entry = resolveHandler(target)
  if (!entry || !entry.active) return { ok: false, applied: false, reason: 'unknown-handler' }
  if (typeof next !== 'function') return { ok: false, applied: false, reason: 'not-a-function' }
  const previous = entry.handler
  entry.handler = next
  entry.replaced = true
  return { ok: true, applied: true, previous, current: next, handler: entry }
}

/**
 * @param {any} target handler id, record, or a handler/listener function
 * @returns {DevHandler|null}
 */
export function getHandler(target) {
  return resolveHandler(target)
}

/**
 * @param {any} target @returns {DevHandler|null}
 */
const resolveHandler = target => {
  if (!target) return null
  if (typeof target === 'string') return handlers.get(target) || null
  if (typeof target === 'object' && target.id && handlers.get(target.id) === target) return target
  if (typeof target === 'function') {
    for (const entry of handlers.values()) {
      if (entry.handler === target || entry.listener === target) return entry
    }
  }
  return null
}

/**
 * @param {{ownerInstanceId?: string|null, name?: string, sourceRef?: string|null}} [filter]
 * @returns {DevHandler[]}
 */
export function listHandlers(filter = {}) {
  let out = [...handlers.values()]
  if (filter.ownerInstanceId !== undefined)
    out = out.filter(entry => entry.ownerInstanceId === filter.ownerInstanceId)
  if (filter.name !== undefined) out = out.filter(entry => entry.name === filter.name)
  if (filter.sourceRef !== undefined) out = out.filter(entry => entry.sourceRef === filter.sourceRef)
  return out
}

/**
 * Release one handler record. Idempotent; does not remove its DOM listener.
 *
 * @param {any} target @returns {boolean}
 */
export function unregisterHandler(target) {
  if (!devRegistryEnabled) return false
  const entry = resolveHandler(target)
  if (!entry) return false
  return entry.dispose()
}

/** @param {any} target @returns {boolean} */
function dropHandler(target) {
  const entry = resolveHandler(target)
  if (!entry) return false
  handlers.delete(entry.id)
  removeFromMapSet(handlersByName, entry.name, entry.id)
  if (entry.ownerInstanceId) {
    removeFromMapSet(handlersByOwner, entry.ownerInstanceId, entry.id)
    const owner = instances.get(entry.ownerInstanceId)
    if (owner) owner._handlerIds.delete(entry.id)
  }
  return true
}
// #endregion handlers

// #region placeholders
/**
 * Install a dev placeholder signal. It is a real signal (subscribers work normally); later
 * {@link replacePlaceholderSignal} makes it mirror a real implementation **without changing the
 * function identity the bindings hold**, so subscribers and identity are preserved.
 *
 * @param {{value?: any, name?: string, ownerInstanceId?: string|null, sourceRef?: string|null}} [options]
 * @returns {Function|null} the placeholder signal
 */
export function installPlaceholderSignal(options = {}) {
  if (!devRegistryEnabled) return null
  const name = options.name || 'placeholder'
  const $placeholder = createSignal(options.value, name)
  const entry = getSignal($placeholder) || addSignal($placeholder, { kind: 'signal', name })
  if (!entry) return null
  entry.ephemeral = false
  entry.placeholder = true
  if (options.ownerInstanceId !== undefined && options.ownerInstanceId !== entry.ownerInstanceId) {
    if (entry.ownerInstanceId) removeFromMapSet(signalsByOwner, entry.ownerInstanceId, entry.id)
    entry.ownerInstanceId = options.ownerInstanceId
    if (entry.ownerInstanceId) addToMapSet(signalsByOwner, entry.ownerInstanceId, entry.id)
  }
  if (options.sourceRef) entry.sourceRef = options.sourceRef

  /** @type {DevPlaceholder} */
  const record = {
    id: `p${++nextPlaceholderId}`,
    kind: 'signal',
    signal: $placeholder,
    signalId: entry.id,
    methodId: null,
    target: null,
    holder: null,
    name,
    original: undefined,
    ownerInstanceId: entry.ownerInstanceId,
    sourceRef: entry.sourceRef,
    placeholderTarget: null,
    unsubscribeMirror: null,
    replaced: false,
    removed: false,
  }
  placeholders.set(record.id, record)
  entry.placeholderId = record.id
  return $placeholder
}

/**
 * Back a placeholder signal with the real implementation.
 *
 * - a signal/computed: its current value is copied and the placeholder mirrors later changes;
 * - any other value: the placeholder value is set once.
 *
 * The placeholder function object (and therefore every binding holding it) stays the same.
 *
 * @param {any} target placeholder signal or placeholder id
 * @param {any} implementation signal/computed, or a plain value
 * @returns {{ok: boolean, applied: boolean, placeholder?: DevPlaceholder, reason?: string, error?: string}}
 */
export function replacePlaceholderSignal(target, implementation) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const record = resolvePlaceholder(target)
  if (!record || record.kind !== 'signal' || !record.signal) {
    return { ok: false, applied: false, reason: 'unknown-placeholder' }
  }
  record.unsubscribeMirror?.()
  record.unsubscribeMirror = null
  try {
    if (isObservable(implementation)) {
      const read = safeRead(implementation)
      if (read.error !== undefined)
        return { ok: false, applied: false, reason: 'read-failed', error: read.error }
      record.signal(read.value)
      record.placeholderTarget = implementation
      record.unsubscribeMirror =
        subscribe(implementation, () => {
          const next = safeRead(implementation)
          if (next.error === undefined) record.signal?.(next.value)
        }) || null
      record.replaced = true
      return { ok: true, applied: true, placeholder: record }
    }
    record.signal(implementation)
    record.placeholderTarget = null
    record.replaced = true
    const entry = record.signalId ? signals.get(record.signalId) : null
    if (entry) entry.ephemeral = false
    return { ok: true, applied: true, placeholder: record }
  } catch (error) {
    return { ok: false, applied: false, reason: 'replace-failed', error: errorMessage(error) }
  }
}

/**
 * Remove a placeholder signal: stop mirroring and unregister the signal. Subscribers of the
 * placeholder are left untouched (the signal function keeps working as a normal signal).
 *
 * @param {any} target
 * @returns {{ok: boolean, applied: boolean, reason?: string}}
 */
export function removePlaceholderSignal(target) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const record = resolvePlaceholder(target)
  if (!record || record.kind !== 'signal') return { ok: false, applied: false, reason: 'unknown-placeholder' }
  record.unsubscribeMirror?.()
  record.unsubscribeMirror = null
  if (record.signalId) dropSignal(record.signalId)
  placeholders.delete(record.id)
  record.removed = true
  return { ok: true, applied: true }
}

/**
 * Install a placeholder method on a live instance or a class prototype. It behaves like a normal
 * method (so call sites keep working) until {@link replacePlaceholderMethod} installs the real
 * implementation, or {@link removePlaceholderMethod} restores the original.
 *
 * @param {any} target instance, class or prototype
 * @param {string} name
 * @param {{implementation?: Function, ownerInstanceId?: string|null, sourceRef?: string|null, instance?: boolean, static?: boolean}} [options]
 * @returns {DevMethod|null} the method record (also accepted by the replace/remove functions)
 */
export function installPlaceholderMethod(target, name, options = {}) {
  if (!devRegistryEnabled) return null
  const implementation = options.implementation || function placeholderMethod() {}
  // Register the reference first (or reuse the existing record), then install the stub. Existing
  // records deliberately ignore `implementation` in `addMethod()`, so the replacement is explicit.
  const existing = findMethod(target, name)
  let method = addMethod(target, name, { ...options, implementation })
  if (!method) return null
  // "What was live before the placeholder" is the original for a fresh record (where `addMethod`
  // installed the stub) and the current implementation for an already-registered method.
  const previous = existing ? existing.current : method.original
  if (previous !== implementation) {
    const replaced = replaceMethod(method.id, implementation)
    if (!replaced.applied) return null
    method = replaced.method || method
  }
  method.placeholder = true
  /** @type {DevPlaceholder} */
  const record = {
    id: `p${++nextPlaceholderId}`,
    kind: 'method',
    signal: null,
    signalId: null,
    methodId: method.id,
    target,
    holder: method.holder,
    name,
    original: previous,
    ownerInstanceId: method.ownerInstanceId,
    sourceRef: method.sourceRef,
    placeholderTarget: null,
    unsubscribeMirror: null,
    replaced: false,
    removed: false,
  }
  placeholders.set(record.id, record)
  method.placeholderId = record.id
  return method
}

/**
 * Replace a placeholder method with the real implementation (same target/name, so live call sites
 * and future instances see it according to the target that was registered).
 *
 * @param {any} target placeholder id, method record or placeholder
 * @param {Function} implementation
 * @returns {{ok: boolean, applied: boolean, previous?: Function, current?: Function, method?: DevMethod, reason?: string}}
 */
export function replacePlaceholderMethod(target, implementation) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const record = resolvePlaceholder(target)
  if (!record || record.kind !== 'method' || !record.methodId) {
    return { ok: false, applied: false, reason: 'unknown-placeholder' }
  }
  const result = replaceMethod(record.methodId, implementation)
  if (result.ok) {
    record.replaced = true
    if (result.method) {
      result.method.placeholder = false
      result.method.placeholderId = null
    }
    placeholders.delete(record.id)
  }
  return result
}

/**
 * Restore the original method of a placeholder (or remove it when there was no original).
 *
 * @param {any} target placeholder id, method record or placeholder
 * @returns {{ok: boolean, applied: boolean, reason?: string}}
 */
export function removePlaceholderMethod(target) {
  if (!devRegistryEnabled) return { ok: false, applied: false, reason: 'registry-disabled' }
  const record = resolvePlaceholder(target)
  if (!record || record.kind !== 'method') return { ok: false, applied: false, reason: 'unknown-placeholder' }
  const method = record.methodId ? methods.get(record.methodId) : null
  if (method) {
    if (record.original === undefined) {
      try {
        delete method.holder[method.name]
      } catch {
        method.holder[method.name] = undefined
      }
      method.current = undefined
    } else {
      method.holder[method.name] = record.original
      method.current = record.original
    }
    method.placeholder = false
    method.placeholderId = null
  }
  placeholders.delete(record.id)
  record.removed = true
  return { ok: true, applied: true }
}

/**
 * Dispatch by placeholder kind: signal or method. Works with the value returned by either install
 * function, the placeholder id, or the placeholder record.
 *
 * @param {any} target
 * @param {any} implementation
 * @returns {any}
 */
export function replacePlaceholder(target, implementation) {
  const record = resolvePlaceholder(target)
  if (!record) return { ok: false, applied: false, reason: 'unknown-placeholder' }
  return record.kind === 'signal'
    ? replacePlaceholderSignal(record.id, implementation)
    : replacePlaceholderMethod(record.id, implementation)
}

/** @param {any} target @returns {{ok: boolean, applied: boolean, reason?: string}} */
export function removePlaceholder(target) {
  const record = resolvePlaceholder(target)
  if (!record) return { ok: false, applied: false, reason: 'unknown-placeholder' }
  return record.kind === 'signal' ? removePlaceholderSignal(record.id) : removePlaceholderMethod(record.id)
}

/** @param {any} target @returns {DevPlaceholder|null} */
export function getPlaceholder(target) {
  return resolvePlaceholder(target)
}

/** @returns {DevPlaceholder[]} */
export function listPlaceholders() {
  return [...placeholders.values()]
}

/**
 * @param {any} target placeholder id, placeholder record, signal, method record or method id
 * @returns {DevPlaceholder|null}
 */
const resolvePlaceholder = target => {
  if (!target) return null
  if (typeof target === 'string') {
    if (placeholders.has(target)) return placeholders.get(target) || null
    const signal = signals.get(target)
    if (signal?.placeholderId) return placeholders.get(signal.placeholderId) || null
    const method = methods.get(target)
    if (method?.placeholderId) return placeholders.get(method.placeholderId) || null
    return null
  }
  if (typeof target === 'object') {
    if (target.id && placeholders.get(target.id) === target) return target
    if (target.placeholderId) return placeholders.get(target.placeholderId) || null
    if (target.methodId) return placeholders.get(target.methodId) || null
    if (target.signalId) {
      const entry = signals.get(target.signalId)
      if (entry?.placeholderId) return placeholders.get(entry.placeholderId) || null
    }
  }
  if (typeof target === 'function') {
    const signal = signalByIdentity.get(target)
    if (signal?.placeholderId) return placeholders.get(signal.placeholderId) || null
  }
  return null
}
// #endregion placeholders

// #region lifecycle
/** @returns {boolean} whether dev instrumentation is currently active */
export function isDevRegistryEnabled() {
  return devRegistryEnabled
}

/**
 * Turn the registry on and install the signal creation hook. Idempotent.
 *
 * The flag may also be set by the host page before the bundle runs:
 * `globalThis.JSX6_DEV_REGISTRY = true` (or an options object) — this module reads it once at the
 * end of its own evaluation, so a host that imports the package normally needs no extra call.
 *
 * @param {{methods?: boolean, origins?: boolean, global?: boolean}} [options]
 * @returns {typeof devRegistry}
 */
export function enableDevRegistry(options = {}) {
  if (options && options.methods !== undefined) autoMethodsEnabled = !!options.methods
  if (devRegistryEnabled) return devRegistry
  devRegistryEnabled = true
  // A host that inspects/live-patches bindings needs a creation site even for unnamed signals and
  // computeds; `origins: false` opts out of the (dev-only) stack capture.
  installSignalDevHooks(onSignalCreated, { origins: !options || options.origins !== false })
  if (!options || options.global !== false) {
    ;/** @type {any} */ (globalThis).JSX6_DEV_REGISTRY_API = devRegistry
  }
  return devRegistry
}

/**
 * Turn the registry off and remove the signal hook. By default the collected records are released
 * too (the next `enableDevRegistry()` starts clean); pass `{clear:false}` to keep them inspectable.
 *
 * @param {{clear?: boolean}} [options]
 * @returns {boolean} whether the registry was enabled
 */
export function disableDevRegistry(options = {}) {
  const wasEnabled = devRegistryEnabled
  devRegistryEnabled = false
  uninstallSignalDevHooks()
  try {
    delete (/** @type {any} */ (globalThis).JSX6_DEV_REGISTRY_API)
  } catch {
    /* ignore */
  }
  if (!options || options.clear !== false) resetDevRegistry()
  return wasEnabled
}

/**
 * Clear every record and counter. Any node disposers registered earlier become no-ops. The registry
 * stays enabled if it was enabled.
 *
 * @returns {void}
 */
export function resetDevRegistry() {
  for (const record of [...instances.values()]) dropInstance(record.id)
  for (const id of [...bindings.keys()]) dropBinding(id)
  for (const id of [...signals.keys()]) dropSignal(id)
  for (const id of [...methods.keys()]) dropMethod(id)
  for (const id of [...handlers.keys()]) dropHandler(id)
  // Placeholder mirrors keep updating their (live) placeholder signals: clearing the records is a
  // diagnostic reset, not a teardown of application behavior. A page reload clears them for real.
  placeholders.clear()
  stack.length = 0

  instances = new Map()
  instancesByTypeMap = new WeakMap()
  instancesBySource = new Map()
  instanceByObject = new WeakMap()
  rootNodeIndex = new WeakMap()
  signalByIdentity = new WeakMap()
  signalsByOwner.clear()
  signalsBySource.clear()
  bindings = new Map()
  bindingsBySignal = new WeakMap()
  bindingsByOwner = new Map()
  methods = new Map()
  methodsByTarget = new WeakMap()
  methodsByOwner = new Map()
  handlers = new Map()
  handlersByName.clear()
  handlersByOwner.clear()

  nextInstanceId = 0
  nextSignalId = 0
  nextBindingId = 0
  nextMethodId = 0
  nextHandlerId = 0
  nextPlaceholderId = 0
}

/**
 * The hook installed into `@jsx6/signal`: every created signal/computed becomes inspectable.
 *
 * @param {Function} $signal
 * @param {SignalRegistrationInfo} info
 */
const onSignalCreated = ($signal, info) => {
  if (!devRegistryEnabled) return
  try {
    addSignal($signal, info)
  } catch (error) {
    // Inspection must never break signal creation.
    console.error('jsx6 dev registry: registering a signal failed', error)
  }
}

/**
 * One object a dev bridge can expose without importing every named function. Methods are the same
 * functions exported above.
 */
export const devRegistry = {
  enable: enableDevRegistry,
  disable: disableDevRegistry,
  reset: resetDevRegistry,
  isEnabled: isDevRegistryEnabled,
  instances: listInstances,
  instance: getInstance,
  instancesByType,
  instancesBySourceRef,
  instancesForNode,
  closestInstanceForNode,
  setInstanceRoots,
  setInstanceSource,
  signals: listSignals,
  signal: getSignal,
  signalsByInstance,
  signalsBySourceRef,
  readSignalValue,
  getSignalValue,
  setSignalValue,
  replaceComputedGetter,
  markSignalStable,
  setSignalName,
  bindings: listBindings,
  binding: getBinding,
  chooseSignal,
  chooseSignalForOwner,
  methods: listMethods,
  method: getMethod,
  registerMethod,
  registerInstanceMethods,
  replaceMethod,
  handlers: listHandlers,
  handler: getHandler,
  registerHandler,
  replaceHandler,
  unregisterHandler,
  placeholders: listPlaceholders,
  placeholder: getPlaceholder,
  installPlaceholderSignal,
  replacePlaceholderSignal,
  removePlaceholderSignal,
  installPlaceholderMethod,
  replacePlaceholderMethod,
  removePlaceholderMethod,
  replacePlaceholder,
  removePlaceholder,
  sourceRef: devSourceRef,
}

// Host opt-in: a page that sets this global before the app bundle runs gets instrumentation with no
// import of its own. This is the only module-level side effect, and it is inert unless the host set
// the flag.
const hostFlag = /** @type {any} */ (globalThis).JSX6_DEV_REGISTRY
if (hostFlag) {
  enableDevRegistry(typeof hostFlag === 'object' && hostFlag !== null ? hostFlag : {})
}
// #endregion lifecycle
