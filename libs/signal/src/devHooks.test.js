/**
 * Signal creation hooks: the opt-in surface the JSX6 dev registry builds on.
 *
 * The contract pinned here:
 *   - nothing is reported while no hook is installed;
 *   - a signal reports its kind/name and the live listener set (not a snapshot);
 *   - a computed additionally reports its getter and a dependency accessor;
 *   - installing again replaces the hook, uninstalling stops reporting;
 *   - a broken hook is logged and never makes signal creation throw.
 */
import { afterEach, expect, test } from 'bun:test'
import {
  $C,
  hasSignalDevHooks,
  installSignalDevHooks,
  signal,
  subscribe,
  uninstallSignalDevHooks,
} from '../index.js'

afterEach(() => {
  uninstallSignalDevHooks()
})

test('no reports are produced until a hook is installed', () => {
  const before = signal(1)
  expect(before).toBeInstanceOf(Function)
  expect(hasSignalDevHooks()).toBe(false)
})

test('reports signals with a live listener set, and computeds with getter and deps', () => {
  /** @type {Array<[Function, any]>} */
  const seen = []
  const uninstall = installSignalDevHooks((created, info) => seen.push([created, info]))
  expect(hasSignalDevHooks()).toBe(true)

  const $count = signal(1, 'count')
  const signalReport = seen.find(([created]) => created === $count)
  expect(signalReport).toBeTruthy()
  expect(signalReport?.[1].kind).toBe('signal')
  expect(signalReport?.[1].name).toBe('count')
  expect(signalReport?.[1].listeners).toBeInstanceOf(Set)
  expect(signalReport?.[1].listeners.size).toBe(0)

  // the set is handed over by reference, so subscribers show up without a new report
  subscribe($count, () => {})
  expect(signalReport?.[1].listeners.size).toBe(1)

  const $double = $C(() => $count() * 2)
  const computedReport = seen.find(([created]) => created === $double)
  expect(computedReport).toBeTruthy()
  expect(computedReport?.[1].kind).toBe('computed')
  expect(computedReport?.[1].getter).toBeInstanceOf(Function)
  expect(typeof computedReport?.[1].replaceGetter).toBe('function')
  expect(typeof computedReport?.[1].deps).toBe('function')

  // dependencies are read without evaluating the computed
  expect($double()).toBe(2)
  const deps = computedReport?.[1].deps()
  expect(deps.tracked).toContain($count)
  expect(deps.declared).toEqual([])

  // the reported getter is an accessor: a dev replacement is visible without a new report
  const replacement = () => 42
  expect(computedReport?.[1].replaceGetter(replacement).ok).toBe(true)
  expect(computedReport?.[1].getter).toBe(replacement)
  expect($double()).toBe(42)

  uninstall()
  expect(hasSignalDevHooks()).toBe(false)

  const reportsStopped = seen.length
  signal(2)
  expect(seen.length).toBe(reportsStopped)
})

test('installing again replaces the hook and uninstall reports the previous state', () => {
  const first = []
  const second = []
  const uninstallFirst = installSignalDevHooks((created, info) => first.push([created, info]))
  installSignalDevHooks((created, info) => second.push([created, info]))

  signal(1, 'one')
  expect(first.length).toBe(0)
  expect(second.length).toBe(1)

  expect(uninstallFirst()).toBe(true) // it removes the current hook, whichever install made it
  expect(uninstallSignalDevHooks()).toBe(false)
})

test('a throwing hook is logged and never breaks signal creation', () => {
  const errors = []
  const realError = console.error
  console.error = (...args) => errors.push(args)
  try {
    installSignalDevHooks(() => {
      throw new Error('boom')
    })
    expect(() => signal(1)).not.toThrow()
    expect(() => $C(() => 2)).not.toThrow()
  } finally {
    console.error = realError
  }
  expect(errors.length).toBeGreaterThan(0)
})

test('installSignalDevHooks rejects a non-function hook', () => {
  expect(() => installSignalDevHooks(/** @type {any} */ (null))).toThrow()
  expect(() => installSignalDevHooks(/** @type {any} */ ('nope'))).toThrow()
})
