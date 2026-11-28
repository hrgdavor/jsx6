import { setValue, getValue, domWithScope, insert, insertAttr } from '@jsx6/jsx6'
import { mergeValue, $State } from '@jsx6/signal'

import { define } from './JsxW.js'

/**
 * JsxW2 — the bucket-first copy of `JsxW`.
 *
 * The four buckets are real instance fields, declared by the component itself, not aliases assigned
 * later from a generic getter:
 *
 * ```js
 * class FruitPicker extends JsxW2 {
 *   $v = $State({ selected: [] })
 *   $s = $State({ expanded: false })
 *   $cfg = Object.freeze({ max: 3 })
 *   $d = $State({ countLabel: $C(() => `${this.$v.selected().length} selected`) })
 * }
 * ```
 *
 * A subclass may override any of the defaults; a simple-value component can make `$v` a plain signal
 * (`$v = signal(false)`) instead of a `$State` object. `$cfg` and `$d` are ordinary frozen/plain
 * objects unless the component needs reactive config/derived signals; they are still declared on the
 * class immediately so a reader sees the whole contract at the type/class surface.
 *
 * Unlike `JsxW`, the constructor deliberately does **not** build content while `isConnected` is true:
 * subclass field initializers run after `super()` returns, so building there would call `tpl()` before
 * the buckets exist. Content is built by `connectedCallback`, after all subclass fields are ready.
 *
 * `getState()`/`snapshot()`/`toJSON()` are part of this base: they read `$v`/`$s`, copy `$cfg` and
 * resolve every `$d` signal to plain data. A component adds extra rows by overriding `stateExtras()`,
 * never by reimplementing the state export.
 *
 * A component may also set `static template = (component) => JSX`; that pure template receives the
 * component and returns the DOM template, while `tpl()` remains available for inline templates.
 */
export class JsxW2 extends HTMLElement {
  static {
    define('jsx6-wc2', this)
  }

  /** Value bucket: a `$State` object, or a plain signal for a simple-value component. */
  $v = $State({})
  /** State bucket: transient, instance-owned UI state. */
  $s = $State({})
  /** Read-only mount configuration; replace with the component's frozen config object. */
  $cfg = Object.freeze({})
  /** Derived signals/values; replace with the component's frozen derived object. */
  $d = Object.freeze({})

  /**
   * Optional form-like object (see `linkForm`). Consumer code can assign it; when present,
   * getValue/setValue read and write that object instead of `$v`.
   * @type {any}
   */
  form
  /** @type {any} */
  __pending

  constructor(attr, children, parent, shadow, shadowOptions) {
    super()
    this.__pending = { attr, children, parent, shadow, shadowOptions }
    // A custom element's constructor must not add attributes or children. Content waits for
    // connectedCallback so subclass bucket fields are initialized first.
  }

  connectedCallback() {
    this.__buildContent()
  }

  __buildContent() {
    const pending = this.__pending
    if (!pending) return
    this.__pending = null
    const { attr, children, parent, shadow, shadowOptions } = pending
    if (shadow) {
      this.attachShadow({ ...shadowOptions, mode: 'open' })
      globalThis.activateJsxInspector?.(this.shadowRoot)
    }
    // Buckets/config/data are prepared before the template binds its event handlers. The component
    // itself is the controller: behavior methods live on this instance.
    this.setup(attr || {}, children, parent)
    const template = typeof this.constructor.template === 'function' ? this.constructor.template : null
    if (template) insertAttr(attr || {}, this, this, this)
    let tpl = domWithScope(this, () =>
      template ? template(this) : this.tpl(attr || {}, children, parent),
    )
    if (typeof tpl === 'function') {
      this.__init = () => {
        insert(this.shadowRoot || this, tpl())
      }
    } else {
      insert(this.shadowRoot || this, tpl)
    }
    this.onCreate()
  }

  onCreate() {}

  /**
   * Initialize buckets/config/items before the template is built. Override when the component needs
   * normalized config or per-item state.
   *
   * @param {Object} attr attributes and properties passed to the component
   * @param {Array<any>} children children passed to the component
   * @param {Object} [parent] scope of the parent component
   */
  setup(attr, children, parent) {}

  /**
   * Builds the content of the component. Override in a subclass. The component is the controller, so
   * behavior methods are available on `this`.
   *
   * @param {Object} attr attributes and properties passed to the component
   * @param {Array<any>} children children passed to the component
   * @param {Object} [parent] scope of the parent component (see `domWithScope`)
   */
  tpl(attr, children, parent) {
    insertAttr(attr, this, this, this)
    insert(this, children)
  }

  initState(values = {}) {
    this.$s = $State(values)
    return this.$s
  }

  getValue() {
    return this.form ? getValue(this.form) : this.$v()
  }

  setValue(value) {
    if (this.form) setValue(this.form, value)
    else this.$v(value)
  }

  mergeValue(value) {
    mergeValue(this.$v, value)
  }

  mergeState(value) {
    mergeValue(this.$s, value)
  }

  /**
   * Read every bucket as plain data. `$v`/`$s` are read through their signal, `$cfg` is copied and
   * every `$d` entry is read (a derived map normally holds signals), so a test can assert the
   * component contract without reaching into signal wrappers.
   *
   * A component with extra rows (for example per-item state) overrides `stateExtras()`; it does not
   * reimplement `getState()`.
   *
   * @returns {object}
   */
  getState() {
    const extras = typeof this.stateExtras === 'function' ? this.stateExtras() : null
    return {
      value: snapshotValue(readBucket(this.$v)),
      state: snapshotValue(readBucket(this.$s)),
      config: snapshotValue(readBucket(this.$cfg)),
      derived: snapshotDerived(this.$d),
      ...(extras && typeof extras === 'object' ? extras : {}),
    }
  }

  /** Component-specific rows added to `getState()`; override when needed. @returns {object|null} */
  stateExtras() {
    return null
  }

  snapshot() {
    return this.getState()
  }

  toJSON() {
    return this.getState()
  }

  /**
   * https://gomakethings.com/how-to-write-a-web-component/
   * @param {*} event
   */
  handleEvent(event) {
    this[`on${event.type}`](event)
  }
}

/** @param {unknown} value */
function readBucket(value) {
  return typeof value === 'function' ? value() : value
}

/** @param {unknown} value */
function snapshotValue(value) {
  if (Array.isArray(value)) return value.map(snapshotValue)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshotValue(item)]))
  }
  return value
}

/** @param {unknown} bucket */
function snapshotDerived(bucket) {
  if (!bucket || typeof bucket !== 'object') return {}
  return Object.fromEntries(
    Object.entries(bucket).map(([key, value]) => [key, snapshotValue(readBucket(value))]),
  )
}

/** JsxW2 with a shadow root by default. mode:'open' is forced. */
export class JsxWS2 extends JsxW2 {
  static {
    define('jsx6-wcs2', this)
  }

  constructor(attr, children, parent, shadowOptions) {
    super(attr, children, parent, true, shadowOptions)
  }
}


