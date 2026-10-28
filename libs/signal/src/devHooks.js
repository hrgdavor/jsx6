/**
 * Optional creation hooks for signal dev tooling — the signal package's half of the JSX6 dev
 * registry (see `@jsx6/jsx6`'s `src/devRegistry.js`).
 *
 * The signal package intentionally knows nothing about components, instances or the DOM. It only
 * reports *that* a signal or computed was created, together with the few facts it already owns:
 * the kind, the optional name, the live listener set, and (for a computed) its getter, a dependency
 * accessor and the dev-only `replaceGetter` function. A tool that wants instance attribution
 * installs the hook and decides.
 *
 * ## Cost model
 *
 * There is exactly **one** hook slot and one boolean test on the two creation paths
 * (`prepareSignal` and `createComputed`). While no hook is installed the boolean is false, so no
 * object is allocated, no property is read and no function is called. That is the same shape as
 * the existing `signalsTraced` gate in `src/trace.js`.
 *
 * ## Failure isolation
 *
 * A hook is dev tooling, never part of the signal contract: an exception it throws is caught and
 * logged, because a broken inspector must not make `signal()`/`$C()` throw.
 */

/**
 * Facts handed to the creation hook. Everything except `kind`/`listeners` is optional because not
 * every signal flavour has it.
 *
 * @typedef {Object} SignalCreateInfo
 * @property {'signal'|'computed'} kind
 * @property {string} [name] the optional name passed to `signal(value, name)` / the computed name
 * @property {Set<Function>} listeners the live listener set of the signal
 * @property {Function} [getter] for a computed: the user function it was built from (a getter, so it
 *   reports the current function after a `replaceGetter`)
 * @property {(fn: Function) => {ok: boolean, applied: boolean, changed: boolean, reason?: string}} [replaceGetter]
 *   for a computed: the dev-only live getter replacement
 * @property {() => {tracked: Function[], declared: Function[]}} [deps] for a computed: current
 *   dependencies, read without evaluating the computed
 * @property {{text: string, file: string, line: number, column: number}|null} [origin] the creation
 *   site when the host opted into origin capture (`installSignalDevHooks(hook, {origins: true})`)
 */

/**
 * @typedef {(signal: Function, info: SignalCreateInfo) => void} SignalCreateHook
 */

/** The installed hook, or `null`. @type {SignalCreateHook|null} */
let createHook = null

/**
 * Whether the installed hook wants a creation-site capture for every signal/computed. Separate from
 * `traceSignals`: tracing is a debugger feature that only records *named* signals, while a dev registry
 * needs a source ref for every binding it may patch. Default false (no stack capture, no allocation).
 *
 * @type {boolean}
 */
export let signalDevOriginsEnabled = false

/**
 * The live "a hook is installed" flag. `src/signal.js` and `src/computed.js` read this as an ESM
 * live binding, so it is one monomorphic boolean test on the creation path.
 *
 * @type {boolean}
 */
export let signalDevHooksEnabled = false

/**
 * Install (or replace) the creation hook.
 *
 * @param {SignalCreateHook} hook called synchronously for every signal/computed created after this
 * @param {{origins?: boolean}} [options] `origins: true` also captures a creation site for every
 *   signal/computed and hands it to the hook as `info.origin` (dev-only stack capture)
 * @returns {() => void} uninstall; idempotent
 */
export function installSignalDevHooks(hook, options = {}) {
  if (typeof hook !== 'function') throw new Error('installSignalDevHooks: hook must be a function')
  createHook = hook
  signalDevOriginsEnabled = options?.origins === true
  signalDevHooksEnabled = true
  return uninstallSignalDevHooks
}

/**
 * Remove the creation hook. Signals created afterwards are not reported. Records already handed to
 * the hook are owned by that hook and are intentionally left untouched (the same rule tracing has).
 *
 * @returns {boolean} whether a hook was installed
 */
export function uninstallSignalDevHooks() {
  const had = createHook !== null
  createHook = null
  signalDevHooksEnabled = false
  signalDevOriginsEnabled = false
  return had
}

/** @returns {boolean} whether a creation hook is currently installed */
export const hasSignalDevHooks = () => createHook !== null

/**
 * Report a created signal to the installed hook. Called only while {@link signalDevHooksEnabled} is
 * true, so it must not be used as the enablement test.
 *
 * @param {Function} $signal
 * @param {SignalCreateInfo} info
 */
export function notifySignalCreated($signal, info) {
  const hook = createHook
  if (!hook) return
  try {
    hook($signal, info)
  } catch (error) {
    console.error('signal dev hook failed', error)
  }
}
