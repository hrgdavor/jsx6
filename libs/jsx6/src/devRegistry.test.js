/**
 * The dev registry: instances, signals, bindings, methods and placeholders.
 *
 * The contract pinned here:
 *   - importing/using the registry is inert until a host enables it (no records, no globals);
 *   - component creation registers instances with type/source/parent/root identity, and jsx6's own
 *     disposal unregisters them;
 *   - signals created during a render are attributed to that instance and marked ephemeral;
 *   - a registered signal can be read/written without re-rendering, and a live DOM binding can be
 *     rewired to another signal;
 *   - methods can be replaced on a live instance and on a class (future instances);
 *   - signal/method placeholders keep identity/subscribers and can be replaced or removed.
 */
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { $C, observeNow, signal } from '@jsx6/signal'

import {
  chooseSignal,
  chooseSignalForOwner,
  devRegistryEnabled,
  devSourceRef,
  disableDevRegistry,
  enableDevRegistry,
  getBinding,
  getCurrentInstanceId,
  getInstance,
  getMethod,
  getSignal,
  getSignalValue,
  instancesBySourceRef,
  instancesByType,
  installPlaceholderMethod,
  installPlaceholderSignal,
  listBindings,
  listInstances,
  listMethods,
  markSignalStable,
  readSignalValue,
  registerInstance,
  registerMethod,
  removePlaceholderMethod,
  removePlaceholderSignal,
  replaceComputedGetter,
  replaceMethod,
  replacePlaceholderMethod,
  replacePlaceholderSignal,
  resetDevRegistry,
  setInstanceSource,
  setSignalValue,
  unregisterInstance,
} from './devRegistry.js'
import { disposeNode, h, toDom } from './jsx2dom.js'
import { Jsx6 } from './Jsx6.js'

GlobalRegistrator.register()
afterAll(() => GlobalRegistrator.unregister())

beforeEach(() => {
  disableDevRegistry()
  resetDevRegistry()
})

afterEach(() => {
  disableDevRegistry()
})

/** An `_source`-shaped fixture, with a distinct location per test. */
const sourceAt = (line, fileName = 'demo.jsx') => ({ fileName, lineNumber: line, columnNumber: 3 })

// ---------------------------------------------------------------------------------------------
// enablement
// ---------------------------------------------------------------------------------------------

test('is inert until a host enables it', () => {
  const $count = signal(1, 'count')
  class Panel extends Jsx6 {}

  const panel = new Panel()

  expect(devRegistryEnabled).toBe(false)
  expect(listInstances()).toEqual([])
  expect(getInstance(panel)).toBeNull()
  expect(getSignal($count)).toBeNull()
  expect(getSignalValue($count)).toBeUndefined()
  expect(/** @type {any} */ (globalThis).JSX6_DEV_REGISTRY_API).toBeUndefined()
})

test('enable/disable toggle the flag and publish the bridge API', () => {
  const api = enableDevRegistry()

  expect(devRegistryEnabled).toBe(true)
  expect(api.isEnabled()).toBe(true)
  expect(/** @type {any} */ (globalThis).JSX6_DEV_REGISTRY_API).toBe(api)

  expect(disableDevRegistry()).toBe(true)
  expect(devRegistryEnabled).toBe(false)
  expect(/** @type {any} */ (globalThis).JSX6_DEV_REGISTRY_API).toBeUndefined()
})

test('devSourceRef normalizes `_source` objects and strings', () => {
  expect(devSourceRef(sourceAt(7))).toBe('demo.jsx:7:3')
  expect(devSourceRef({ file: 'a.jsx', line: 2, column: 9 })).toBe('a.jsx:2:9')
  expect(devSourceRef('already:1:2')).toBe('already:1:2')
  expect(devSourceRef(null)).toBeNull()
  expect(devSourceRef({ nope: true })).toBeNull()
})

// ---------------------------------------------------------------------------------------------
// instances
// ---------------------------------------------------------------------------------------------

test('registers a Jsx6 subclass created through toDom with source, roots and parent', () => {
  enableDevRegistry()
  const Inner = () => h('b', null, 'inner')

  class Panel extends Jsx6 {
    tpl() {
      return h('section', { class: 'panel' }, h(Inner))
    }
  }

  const panel = toDom(Panel, {}, [], sourceAt(10))
  const record = getInstance(panel)

  expect(record).toBeTruthy()
  expect(record?.type).toBe(Panel)
  expect(record?.typeName).toBe('Panel')
  expect(record?.sourceRef).toBe('demo.jsx:10:3')
  expect(record?.parentId).toBeNull()
  expect(record?.rootNodes).toEqual([panel.el])
  expect(record?.renderCount).toBe(1)

  // the child was created while the panel was the current instance
  const inner = instancesByType(Inner)[0]
  expect(inner).toBeTruthy()
  expect(inner.parentId).toBe(record?.id)
  expect(record?._children.has(inner.id)).toBe(true)

  // reverse lookups
  expect(instancesBySourceRef(sourceAt(10))).toEqual([record])
  expect(getInstance(panel.el)).toBe(record)
  expect(instancesByType('Panel')).toEqual([record])

  // disposal unregisters the instance and its children
  disposeNode(panel.el)
  expect(getInstance(panel)).toBeNull()
  expect(instancesByType(Inner)).toEqual([])
})

test('registers function components by invocation, with the usage-site source', () => {
  enableDevRegistry()
  const Leaf = () => h('i', null, 'leaf')
  const Parent = () => h('div', { class: 'p' }, h(Leaf))

  const parentNode = toDom(Parent, {}, [], sourceAt(20))
  const parent = instancesByType(Parent)[0]
  const leaf = instancesByType(Leaf)[0]

  expect(parent?.sourceRef).toBe('demo.jsx:20:3')
  expect(parent?.rootNodes).toEqual([parentNode])
  expect(parent?.instance).toBeNull()
  expect(leaf?.parentId).toBe(parent?.id)
  expect(leaf?.rootNodes).toEqual([parentNode.firstElementChild])

  // nearest-instance lookup walks from a descendant to its component root
  expect(getInstance(/** @type {any} */ (parentNode.firstElementChild))).toBe(leaf)
  expect(instancesByType(Parent).length).toBe(1)

  // each invocation is a new instance; repeated renders do not mutate the old record
  const second = toDom(Parent, {}, [], sourceAt(21))
  expect(instancesByType(Parent).length).toBe(2)
  expect(instancesByType(Parent).map(record => record.sourceRef)).toEqual(['demo.jsx:20:3', 'demo.jsx:21:3'])

  disposeNode(parentNode)
  disposeNode(second)
})

test('a directly constructed Jsx6 is registered too, without a source', () => {
  enableDevRegistry()
  class Direct extends Jsx6 {}

  const direct = new Direct()
  const record = getInstance(direct)

  expect(record).toBeTruthy()
  expect(record?.typeName).toBe('Direct')
  expect(record?.sourceRef).toBeNull()
  expect(record?.parentId).toBeNull()
  expect(record?.rootNodes).toEqual([direct.el])

  disposeNode(direct.el)
  expect(getInstance(direct)).toBeNull()
})

test('JSX-created custom elements are registered as instances', () => {
  enableDevRegistry()
  class DevProbeElement extends HTMLElement {}
  customElements.define('x-dev-registry-probe', DevProbeElement)

  const element = h('x-dev-registry-probe')
  const record = getInstance(element)

  expect(record).toBeTruthy()
  expect(record?.type).toBe(DevProbeElement)
  expect(record?.typeName).toBe('x-dev-registry-probe')
  expect(record?.rootNodes).toEqual([element])
  expect(instancesByType(DevProbeElement)).toEqual([record])

  disposeNode(element)
  expect(getInstance(element)).toBeNull()
})

test('a custom element build runs with the element as parent and counts as a render', () => {
  enableDevRegistry()
  const Child = () => h('i', null, 'child')

  class BuildProbeElement extends HTMLElement {
    constructor() {
      super()
      this.__pending = true
    }
    connectedCallback() {
      this.__buildContent()
    }
    __buildContent() {
      if (!this.__pending) return
      this.__pending = false
      this.appendChild(h(Child))
    }
  }
  customElements.define('x-dev-build-probe', BuildProbeElement)

  const element = h('x-dev-build-probe')
  const elementRecord = getInstance(element)
  expect(elementRecord?.renderCount).toBe(0) // content not built yet

  document.body.appendChild(element)
  expect(elementRecord?.renderCount).toBe(1)
  expect(element.querySelector('i')?.textContent).toBe('child')

  const child = instancesByType(Child)[0]
  expect(child?.parentId).toBe(elementRecord?.id)
  expect(elementRecord?._children.has(child.id)).toBe(true)

  disposeNode(element)
  expect(getInstance(element)).toBeNull()
  expect(instancesByType(Child)).toEqual([])
  element.remove()
})

test('a custom element created as a component class is registered before its build', () => {
  enableDevRegistry()
  const Child = () => h('em', null, 'class child')

  class ClassProbeElement extends HTMLElement {
    constructor() {
      super()
      this.__pending = true
    }
    connectedCallback() {
      this.__buildContent()
    }
    __buildContent() {
      if (!this.__pending) return
      this.__pending = false
      this.appendChild(h(Child))
    }
  }
  customElements.define('x-dev-class-probe', ClassProbeElement)

  const element = toDom(ClassProbeElement, {}, [], sourceAt(60))
  const elementRecord = getInstance(element)

  expect(elementRecord?.sourceRef).toBe('demo.jsx:60:3')
  expect(elementRecord?.renderCount).toBe(0) // construction is not the template build

  document.body.appendChild(element)
  expect(elementRecord?.renderCount).toBe(1)
  expect(instancesByType(Child)[0]?.parentId).toBe(elementRecord?.id)

  disposeNode(element)
  expect(instancesByType(Child)).toEqual([])
  element.remove()
})

test('registerInstance/unregisterInstance support manual mounts and source updates', () => {
  enableDevRegistry()
  const root = document.createElement('div')
  const record = registerInstance({
    type: 'manual',
    typeName: 'Manual',
    source: sourceAt(30),
    rootNodes: [root],
  })

  expect(record).toBeTruthy()
  expect(getInstance(record?.id)).toBe(record)
  expect(getInstance(root)).toBe(record)
  expect(instancesBySourceRef(sourceAt(30))).toEqual([record])

  setInstanceSource(record, sourceAt(31))
  expect(record?.sourceRef).toBe('demo.jsx:31:3')
  expect(instancesBySourceRef(sourceAt(30))).toEqual([])

  expect(unregisterInstance(record)).toBe(true)
  expect(unregisterInstance(record)).toBe(false)
  expect(getInstance(root)).toBeNull()
})

test('the current instance is visible while a component renders', () => {
  enableDevRegistry()
  /** @type {any} */
  let seen = 'not-called'
  class Probe extends Jsx6 {
    tpl() {
      seen = getCurrentInstanceId()
      return h('div')
    }
  }

  const probe = new Probe()
  expect(seen).toBe(getInstance(probe)?.id)
  expect(getCurrentInstanceId()).toBeNull()
})

// ---------------------------------------------------------------------------------------------
// signals
// ---------------------------------------------------------------------------------------------

test('signals created during a render are attributed and marked ephemeral', () => {
  enableDevRegistry()
  /** @type {Function} */
  let $count
  /** @type {Function} */
  let $double

  class Counter extends Jsx6 {
    tpl() {
      $count = signal(1, 'count')
      $double = $C(() => $count() * 2)
      return h('div', null, $count)
    }
  }

  const counter = new Counter()
  const counterRecord = getInstance(counter)
  const count = getSignal($count)
  const computed = getSignal($double)

  expect(count?.kind).toBe('signal')
  expect(count?.name).toBe('count')
  expect(count?.ownerInstanceId).toBe(counterRecord?.id)
  // Origin capture is on by default for the registry: a signal's source ref is its creation site,
  // not the component usage site (that is the point — an unnamed signal gets a source ref).
  expect(count?.sourceRef).toMatch(/devRegistry\.test\.js:\d+:\d+$/)
  expect(count?.ephemeral).toBe(true)
  expect(count?.listeners).toBeInstanceOf(Set)

  expect(readSignalValue($count).value).toBe(1)
  const written = setSignalValue($count, 5)
  expect(written.applied).toBe(true)
  expect(written.previous).toBe(1)
  expect(counter.el.textContent).toBe('5')
  expect(counterRecord?.renderCount).toBe(1)

  // a computed is read-only for the registry
  expect($double()).toBe(10)
  expect(computed?.kind).toBe('computed')
  expect(computed?.dependencies).toContain(count?.id)
  const computedWrite = setSignalValue($double, 99)
  expect(computedWrite.applied).toBe(false)
  expect(computedWrite.reason).toBe('computed-read-only')

  // stable marking
  markSignalStable($count)
  expect(getSignal($count)?.ephemeral).toBe(false)

  // instance disposal releases the signals attributed to it
  disposeNode(counter.el)
  expect(getSignal($count)).toBeNull()
  expect(getSignal($double)).toBeNull()
})

test('replaceComputedGetter recomputes a live computed and rewires its dependencies', () => {
  enableDevRegistry()
  const $a = signal(2, 'a')
  const $b = signal(10, 'b')
  const $double = $C(() => $a() * 2)
  const entry = getSignal($double)
  const seen = []
  const stop = observeNow($double, () => seen.push($double()))
  expect($double()).toBe(4)
  seen.length = 0

  const result = replaceComputedGetter(entry?.id, () => $b() + 1)
  expect(result).toMatchObject({
    ok: true,
    applied: true,
    signalId: entry?.id,
    changed: true,
    previous: 4,
    value: 11,
  })
  expect($double()).toBe(11)
  expect(seen).toEqual([11])
  expect(entry?.getter).toBeInstanceOf(Function)

  // The new dependency drives it and the old one no longer does.
  $a(50)
  expect($double()).toBe(11)
  $b(20)
  expect($double()).toBe(21)
  expect(seen).toEqual([11, 21])

  // Signal object targets work too, and refusals stay plain data.
  expect(replaceComputedGetter($double, () => 7)).toMatchObject({
    ok: true,
    applied: true,
    signalId: entry?.id,
    changed: true,
    value: 7,
  })
  expect(replaceComputedGetter('nope', () => 1).reason).toBe('unknown-signal')
  expect(replaceComputedGetter($a, () => 1).reason).toBe('not-computed')
  expect(replaceComputedGetter($double, /** @type {any} */ (null)).reason).toBe('not-a-function')

  stop()
  disableDevRegistry()
  expect(replaceComputedGetter(entry?.id, () => 1).reason).toBe('registry-disabled')
})

test('a signal created outside a render is unattributed and stable', () => {
  enableDevRegistry()
  const $outside = signal('x', 'outside')
  const entry = getSignal($outside)

  expect(entry?.ownerInstanceId).toBeNull()
  expect(entry?.ephemeral).toBe(false)
  expect(entry?.value).toBe('x')
})

test('signals created before enable are registered lazily when a binding uses them', () => {
  const $title = signal('before')
  enableDevRegistry()

  const el = h('span', { title: $title })
  expect(getSignal($title)).toBeTruthy()
  expect(el.getAttribute('title')).toBe('before')
  disposeNode(el)
})

test('chooseSignal rewires one live binding without re-rendering', () => {
  enableDevRegistry()
  const $a = signal('a', 'a')
  const $b = signal('b', 'b')
  let renders = 0

  const View = () => {
    renders++
    return h('span', { title: $a }, $a)
  }
  const el = toDom(View, {}, [], sourceAt(40))
  const record = instancesByType(View)[0]
  const bindings = listBindings({ ownerInstanceId: record?.id })

  expect(bindings.length).toBe(2) // attribute + text
  const attrBinding = bindings.find(binding => binding.kind === 'attr')
  expect(attrBinding).toBeTruthy()

  const result = chooseSignal(attrBinding, $b)
  expect(result.applied).toBe(true)
  expect(el.getAttribute('title')).toBe('b')
  expect(el.textContent).toBe('a') // the text binding was not touched
  expect(renders).toBe(1)

  $a('a2')
  expect(el.getAttribute('title')).toBe('b')
  $b('b2')
  expect(el.getAttribute('title')).toBe('b2')

  // the text binding can be rewired as well
  const textBinding = getBinding(bindings.find(binding => binding.kind === 'text')?.id || '')
  expect(textBinding).toBeTruthy()
  expect(chooseSignal(textBinding, $b).applied).toBe(true)
  expect(el.textContent).toBe('b2')

  expect(result.binding?.signal).toBe($b)
  disposeNode(el)
})

test('chooseSignalForOwner rewires the owner-scoped bindings only', () => {
  enableDevRegistry()
  const $a = signal(1, 'a')
  const $b = signal(2, 'b')

  const View = () => h('div', { title: $a }, $a)
  const el = toDom(View, {}, [], sourceAt(41))
  const record = instancesByType(View)[0]

  const result = chooseSignalForOwner(record, $a, $b)
  expect(result.applied).toBe(true)
  expect(result.results.length).toBe(2)
  expect(el.getAttribute('title')).toBe('2')
  expect(el.textContent).toBe('2')

  disposeNode(el)
})

// ---------------------------------------------------------------------------------------------
// methods
// ---------------------------------------------------------------------------------------------

test('instance methods are auto-registered and replaceable live; class methods affect future instances', () => {
  enableDevRegistry()
  class Mode extends Jsx6 {
    tpl() {
      return h('b', null, this.label())
    }
    label() {
      return 'original'
    }
  }

  const live = new Mode()
  const record = getInstance(live)
  const registered = listMethods({ ownerInstanceId: record?.id }).find(method => method.name === 'label')

  expect(registered).toBeTruthy()
  expect(registered?.kind).toBe('instance')
  expect(live.label()).toBe('original')
  expect(live.el.textContent).toBe('original')

  const instanceReplace = replaceMethod(live, 'label', () => 'live')
  expect(instanceReplace.applied).toBe(true)
  expect(live.label()).toBe('live')

  const classReplace = replaceMethod(Mode, 'label', () => 'class')
  expect(classReplace.applied).toBe(true)
  expect(classReplace.affectedInstances).toBe(1)
  expect(new Mode().label()).toBe('class')
  // the live instance has its own override, so the prototype change does not shadow it
  expect(live.label()).toBe('live')

  // explicit registration also works for a method that auto-registration would skip
  const tplMethod = registerMethod(Mode, 'tpl')
  expect(tplMethod?.kind).toBe('prototype')
  expect(getMethod(Mode, 'tpl')).toBe(tplMethod)

  expect(replaceMethod('does-not-exist', () => 1).reason).toBe('unknown-method')
  expect(replaceMethod(live, 'label', /** @type {any} */ ('not a function')).reason).toBe('not-a-function')

  disposeNode(live.el)
})

test('method placeholders install, replace and restore the previous implementation', () => {
  enableDevRegistry()
  class Mode extends Jsx6 {
    tpl() {
      return h('b', null, this.label())
    }
    label() {
      return 'original'
    }
  }

  const instance = new Mode()
  const placeholder = installPlaceholderMethod(instance, 'label', { implementation: () => 'stub' })

  expect(placeholder).toBeTruthy()
  expect(instance.label()).toBe('stub')
  expect(placeholder?.placeholder).toBe(true)

  const replaced = replacePlaceholderMethod(placeholder, () => 'real')
  expect(replaced.applied).toBe(true)
  expect(instance.label()).toBe('real')

  // a second placeholder restores the implementation that was live when it was installed
  const second = installPlaceholderMethod(instance, 'label', { implementation: () => 'temp' })
  expect(instance.label()).toBe('temp')
  expect(removePlaceholderMethod(second).applied).toBe(true)
  expect(instance.label()).toBe('real')

  disposeNode(instance.el)
})

// ---------------------------------------------------------------------------------------------
// placeholders: signals
// ---------------------------------------------------------------------------------------------

test('a placeholder signal keeps its identity/subscribers when backed by a real signal', () => {
  enableDevRegistry()
  const $real = signal('real', 'real')
  const $placeholder = installPlaceholderSignal({ name: 'placeholder', value: 'pending' })
  let renders = 0

  const View = () => {
    renders++
    return h('span', null, $placeholder)
  }
  const el = toDom(View, {}, [], sourceAt(50))
  const record = instancesByType(View)[0]

  expect($placeholder).toBeTruthy()
  expect(el.textContent).toBe('pending')
  expect(getSignal($placeholder)?.placeholder).toBe(true)
  expect(listBindings({ ownerInstanceId: record?.id }).length).toBe(1)

  const replaced = replacePlaceholderSignal($placeholder, $real)
  expect(replaced.applied).toBe(true)
  expect(el.textContent).toBe('real')

  $real('next')
  expect(el.textContent).toBe('next')

  // writes through the placeholder registry go to the real signal and mirror back
  const written = setSignalValue($placeholder, 'written')
  expect(written.applied).toBe(true)
  expect(el.textContent).toBe('written')
  expect($real()).toBe('written')

  expect(getSignal($placeholder)?.placeholder).toBe(true)
  expect(removePlaceholderSignal($placeholder).applied).toBe(true)
  expect(getSignal($placeholder)).toBeNull()
  expect(renders).toBe(1)

  disposeNode(el)
})

// ---------------------------------------------------------------------------------------------
// registry lifecycle
// ---------------------------------------------------------------------------------------------

test('reset clears every collection and lets the registry be re-enabled cleanly', () => {
  enableDevRegistry()
  const $sig = signal(1, 'sig')
  class Panel extends Jsx6 {
    tpl() {
      return h('div')
    }
  }
  const panel = new Panel()

  expect(listInstances().length).toBe(1)
  expect(getSignal($sig)).toBeTruthy()

  resetDevRegistry()
  expect(listInstances()).toEqual([])
  expect(getSignal($sig)).toBeNull()
  expect(devRegistryEnabled).toBe(true) // stays enabled

  const again = new Panel()
  expect(getInstance(again)?.id).toBe('i1') // counters restart
  disposeNode(again.el)
})

test('disable({clear:false}) keeps records inspectable but stops new registrations', () => {
  enableDevRegistry()
  class Panel extends Jsx6 {
    tpl() {
      return h('div')
    }
  }
  const panel = new Panel()
  const record = getInstance(panel)

  disableDevRegistry({ clear: false })
  expect(devRegistryEnabled).toBe(false)
  expect(getInstance(panel)).toBe(record)

  const later = new Panel()
  expect(getInstance(later)).toBeNull()
})

test('reset/disable only drop records and never tear down live DOM bindings', () => {
  enableDevRegistry()
  const $value = signal('a', 'value')
  const element = h('span', { title: $value }, $value)

  expect(getSignal($value)).toBeTruthy()
  expect(listBindings().length).toBe(2)

  resetDevRegistry()
  expect(getSignal($value)).toBeNull()
  expect(listBindings()).toEqual([])

  // the running app keeps updating: the registry was observation-only
  $value('b')
  expect(element.getAttribute('title')).toBe('b')
  expect(element.textContent).toBe('b')

  // disabling is equally non-destructive
  enableDevRegistry()
  disableDevRegistry()
  $value('c')
  expect(element.getAttribute('title')).toBe('c')
  expect(element.textContent).toBe('c')

  disposeNode(element)
})
