# Signal bindings are not a render boundary

**Status: proposed decision (2026-11-08), with evidence from jsxed plan 41.**
This is the jsx6-side counterpart of
[`jsxed/plan/41-signal-render-antipattern.md`](../../../jsxed/plan/41-signal-render-antipattern.md).
It is deliberately narrow: it describes when returning JSX from a signal callback is wrong, and what to
do instead.

## Decision

A signal callback (`$F`, `$C`, or a wrapper such as `$If`) is for **values**, not for constructing a
dynamic DOM subtree.

```jsx
// wrong: the signal is the render boundary
{$F(row => row.enabled ? <button onclick={...}>{row.label}</button> : null, $row)}

// correct: construct the button once, bind the values
<button
  x-if={$F(row => row.enabled === true, $row)}
  onclick={...}
>
  {$F(row => row.label, $row)}
</button>
```

The DOM node is the identity. Recreating it on every signal change drops focus, selection, listeners,
CSS transitions, third-party widget state, dev source markers and keyed identity.

## Why

JSX6 is an application stack, not a rendering framework. There is no virtual DOM; an update writes the
node it was bound to. That contract is only useful if the node survives normal state changes.

A signal-returned subtree also defeats the surrounding tooling:

- the inspector/dev `_source` markers move to new nodes;
- keyed `Loop2` identity becomes a flat array of anonymous JSX;
- an editor/selection model cannot keep a stable row or handle;
- event handlers are recreated or duplicated;
- a hidden/visible control loses its DOM identity exactly when it needs it.

## What is allowed

- value callbacks: text, class, style, ARIA, booleans, numbers, option lists;
- `$If($signal, valueA, valueB)` — value selection only;
- a static fragment constructed once with no dynamic branch and no identity to preserve;
- a one-shot mount (route entry, initial template) that is not rerun by a signal tick;
- an explicit component mount/unmount at a document or route boundary.

## Preferred patterns

| need                 | pattern                                                              |
| -------------------- | -------------------------------------------------------------------- |
| text                 | `{$F(value => value.text, $value)}` on a stable text node            |
| class / style        | `class={$F(...)}`, `style={$F(...)}`                                 |
| ARIA / disabled      | `aria-expanded={$F(...)}`, `x-disabled={$F(...)}`                    |
| show/hide            | `x-if={$boolean}` / `hidden={$F(...)}` on a stable node              |
| repeated rows        | `<Loop2 value={$rows} keyBy={...} item={...} />`                     |
| conditional section  | stable wrapper + `x-if`/`hidden`, or a dedicated child component     |
| dialog/popover       | create once at the boundary; bind content and visibility             |

`$If` is not a conditional-render API. It returns a branch **value**; it does not remove a DOM node.

## Related forms

### Signal callback returning JSX — error

```jsx
{$C(() => $selected() ? <span class="check">✓</span> : null)}
```

This is the same defect as `$F` returning JSX. Use a stable node and `x-if`/`hidden`.

### Conditional JSX in a template — error unless a component factory

```jsx
{choice.emoji ? <span class="emoji">{choice.emoji}</span> : null}
```

Do not treat this as a safe construction-time exception. Signals exist because values change; a real
SPA template should almost never need a different node shape only at creation. If the variant really is
static, create it once in an explicit **component factory** that returns a reusable component or
template. Creation-time parameters may live in that factory; a signal must not drive the choice.

If the condition can change, use a stable node plus `x-if`. If it is fixed for the item, the stable node
can use the static condition directly. Either way, the template must not conditionally construct
different markup.

### Value-only expressions — allow

```jsx
<span>{choice.label || field.id}</span>
```

No element is constructed in a signal callback.

## Review/PR checker contract

A static or AI-assisted checker should classify:

- **error** — `$F`/`$C`/`$If` callback returns JSX, a fragment, an array of JSX, or `cond ? JSX : null`;
- **error** — conditional JSX in a component template, whether the condition is dynamic or “static”;
  the fixes are a component factory for a real static variant or a stable node + `x-if`/`hidden`;
- **allow** — primitive value branches, static non-branching JSX, keyed `Loop2` item components,
  one-shot mounts that provably run once, and a component factory whose creation-time parameters are
  not signals.

The report must name the reason and the stable-node rewrite. Do not flag every JSX expression.

## Exceptions

A signal-returning JSX callback is acceptable only when the returned subtree is intentionally
disposable and has no identity to preserve: a one-off toast string? No — use a value. A one-time
template constructed at mount and never rerun? That is not a signal callback. If an exception is
proposed, it must name the node lifetime and the lost identity explicitly.

## Review checklist

- Does a signal callback return an element, array or `null`?
- Does the subtree contain a handler, focus, selection, animation, canvas, editor or iframe?
- Does it participate in `Loop2` or the source↔DOM inspector?
- Could the same result be a value on a stable node?
- Is visibility expressed with `hidden`/`x-if`, while construction stays at the component boundary?
- Is there a test proving node identity across a state change?

## Evidence

jsxed plan 41 converted `StructureRow` controls and shell dialogs from signal-returned JSX to stable
nodes with value bindings and `x-if`. The structure row identity test updates row values and asserts
the same button/tag/token nodes are still present. The general audit remains staged; this decision
should gain more examples from other applications before it is treated as a universal style rule.
