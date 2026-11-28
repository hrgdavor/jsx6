# Setup: from `bun add` to a running app

## 1. Install

```sh
bun add @jsx6/jsx6 @jsx6/signal @jsx6/w
```

That is the whole dependency list for the base stack: `@jsx6/jsx6` brings the JSX runtimes and
`@jsx6/signal-dom` with it, and `@jsx6/w` brings the component base class. `@jsx6/signal` itself has
**zero dependencies** ([libs/signal/package.json](../../libs/signal/package.json)).

The `@jsx6/*` packages are versioned in lockstep — see [MODULE_VERSIONING.md](../../MODULE_VERSIONING.md).
`@jsx6/jsx6`, `@jsx6/signal`, `@jsx6/w`, `@jsx6/jsx-runtime` and `@jsx6/jsx-dev-runtime` ship **raw ESM
source** (`index.js` → `src/*.js`, plus generated `dist/*.d.ts`), so nothing in `node_modules` needs a
JSX transform.

## 2. Build: JSX is the only requirement

The libraries need no plugin and no compiler of their own; they need a bundler that can transform JSX.
This is the configuration both apps in this repository build with:

[../../apps/nodditor/src_build/esbDef.js](../../apps/nodditor/src_build/esbDef.js#region:esbDef)

```js
export const esbDef = {
  tsconfig: `tsconfig-custom.json`,
  jsx: 'automatic',
  jsxImportSource: '@jsx6',
  format: 'esm',
  loader: { '.js': 'tsx', '.jsx': 'tsx' },
  bundle: true,
  minify: true,
  skipExisting: true,
  sourcemap: true,
}
```

What each line is for:

| option                                          | why                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `jsx: 'automatic'` + `jsxImportSource: '@jsx6'` | `<div/>` compiles to `jsx('div', …)` from **`@jsx6/jsx-runtime`**, which calls `toDom` — the DOM is built, not described |
| `jsxDev: true` (dev builds only)                | resolves `@jsx6/jsx-dev-runtime` instead: errors are logged with `file:line:column`, and a right-click in the page can jump to the JSX source |
| `loader: { '.js': 'tsx', '.jsx': 'tsx' }`       | lets `.js`/`.jsx` files contain JSX (this repository keeps JSX in both)        |
| `format: 'esm'`                                 | the packages are ESM; the CJS entry (`cjs/index.js`) exists only for `require` |
| `tsconfig: 'tsconfig-custom.json'`              | see below — the near-empty config given to esbuild so the editor's `jsx: "preserve"` cannot fight it |

With the esbuild CLI the same thing is:

```sh
esbuild src/index.jsx --bundle --format=esm --outdir=build --jsx=automatic \
  --jsx-import-source=@jsx6 --loader:.js=tsx --loader:.jsx=tsx
```

## 3. TypeScript and the editor

The apps keep two tsconfigs. `tsconfig.json` is what the editor and `tsc` (declaration emit) read.
A correct editor config for a JSX6 app has two parts: the compiler options, and the JSX6 JSX surface.

```json
{
  "compilerOptions": {
    "jsx": "preserve",
    "allowJs": true,
    "checkJs": false,
    "strict": false,
    "noImplicitAny": false,
    "noImplicitThis": false,
    "noEmit": true,
    "skipLibCheck": true,
    "target": "ESNext",
    "module": "node16",
    "moduleResolution": "node16"
  },
  "include": ["index.js", "src", "src/**/*.d.ts"]
}
```

Copy [`jsx6.d.ts`](./jsx6.d.ts) to your source tree (for example `src/jsx6.d.ts`):

```ts
declare namespace JSX {
  type Element = any
  interface ElementClass { tpl: (...args: any[]) => any }
  interface ElementAttributesProperty { props: unknown }
  interface ElementChildrenAttribute { children: unknown }
  interface IntrinsicElements { [elementName: string]: any }
}
```

Why both are needed:

* `"jsx": "preserve"` — TypeScript must not emit JSX; the bundler does the transform. Without this,
  TypeScript falls back to React's JSX mode and reports `react/jsx-runtime`.
* The ambient `JSX` namespace — TypeScript has no built-in JSX model. Without it, it reports
  `JSX.IntrinsicElements` / implicit `any` errors for every tag. JSX6 returns DOM/`any`, so the
  permissive index signature is the correct surface, not a React shim.
* `jsxImportSource: "@jsx6"` belongs to the **bundler** configuration (`jsx: 'automatic'`), not to
  the editor's `jsx: "preserve"` config. It does not supply the JSX type namespace.
* `checkJs: false`, `strict: false` and `noImplicitAny: false` are the **autocomplete-only** profile:
  TypeScript still powers completion, hover and imports, but does not turn an untyped JSX6 project
  into a wall of implicit-`any` diagnostics. Tighten these only after adding component types.
* `apps/nodditor/tsconfig-custom.json` is literally `{}`: esbuild is pointed at it so it cannot pick up
  `"jsx": "preserve"` from the real config ([typescript.notes.md](../../typescript.notes.md)).

Verify the editor setup independently of the bundler:

```sh
tsc --noEmit -p .
```

Once this passes, the editor gets normal JS/JSX completion, hover and imports. Untyped JS function
components are still `any`; to check their props, add JSDoc on the component or a `.d.ts`:

```js
/** @param {{ label: string, active?: boolean }} attr */
export function Button(attr) { … }
```

For a `JsxW` class component, TypeScript reads JSX attributes from the instance `props` property.
Add a type-only field and the contract:

```js
/** @typedef {import('./Button.types').ButtonProps} ButtonProps */
export class Button extends JsxW {
  /** @type {ButtonProps} */
  props
  // ...
}
```

```ts
export interface ButtonProps {
  label: string
  active?: boolean
  onchange?: (active: boolean) => void
}
```

The ambient JSX surface in [jsx6.d.ts](./jsx6.d.ts) declares `ElementClass.tpl` and
`ElementAttributesProperty.props` to match `JsxW`; the `props` field is type-only and is not read at
runtime.

For the signal buckets, type a carrier field with **shallow key aliases**; values can stay `any`:

```ts
export type InfoCardValueBucket = {
  id: any
  title: any
  summary: any
  tags: any
  // …
}
```

```js
export class InfoCard extends JsxW {
  /** @type {InfoCardValueBucket} */
  valueBucket

  tpl(attr) {
    this.valueBucket = this.$v
    const $v = this.valueBucket // keys complete: $v.title, $v.status, …
    // …
  }
}
```

The field assignment is runtime-real (it is the same `$v` proxy) but the **type is deliberately
shallow**. This gives bucket-key autocomplete without promising a second signal type system; tighten
a field value only when it is worth documenting.

If you run tests with Bun, `bun test` transforms JSX itself and reads `bunfig.toml` **from the process
cwd**, so the package that contains the tests needs:

```toml
jsxImportSource = "@jsx6"
```

Without it Bun defaults to React and fails on a missing `jsxDEV`/`Fragment`
([apps/nodditor/bunfig.toml](../../apps/nodditor/bunfig.toml)).

### Author preference: TypeScript is for autocomplete, not strictness

For JSX6 application projects, the repository author's default is **there is no TypeScript type
checking gate**. TypeScript is configured as a language-service/autocomplete aid:

- `checkJs: false`
- `strict: false`
- `noImplicitAny: false`
- `noImplicitThis: false`
- `skipLibCheck: true`
- `jsx: "preserve"` with the ambient `JSX` types from [`jsx6.d.ts`](./jsx6.d.ts)

Do not “fix” an untyped JSX6 app by turning on `strict`/`checkJs`/`noImplicitAny` or by adding
React-style JSX types. Add JSDoc or component `.d.ts` types only where a specific component's props
are worth documenting. The build still uses the automatic JSX6 runtime; the editor config is not the
runtime config.

This is a **project default**, not a claim that types are useless. A project that deliberately wants
type checking may opt in, but it must not change the JSX6 build/runtime configuration or add a React
shim to satisfy TypeScript.

## 4. Mount the application

`insert(parent, child)` is the single insertion primitive — it normalises components, arrays and
signals, and returns what it inserted. `addToBody`/`addToHead` are the one-line aliases:

```jsx
import { addToBody, insert } from '@jsx6/jsx6'

addToBody(<div class="app">{/* your app */}</div>)
// same as insert(document.body, …)
```

JSX fragments work (`<>…</>` returns the children), and so does a document that wires things up after
upgrade: the components are custom elements, so a host without JSX can declare `<my-thing>` in HTML and
set its properties from JS.

## 5. What you do not need

* **No SSR.** Server-side rendering is explicitly unsupported; there is no hydration path and no
  compromise made for one ([README.md](../../README.md#L83)).
* **No signal compiler/plugin.** Signals are plain functions; the transform only handles JSX.
* **No special jsx6 bundler plugin** — the same options work in esbuild, Vite or Rollup, as long as the
  automatic runtime is pointed at `@jsx6`.
* **No node_modules transform**: the published packages contain no JSX.

## 6. Verify the setup

```sh
bun run dev                    # or however your app starts; the page should render
cd libs/jsx6 && bun check      # type-check the package you are working in
```

Type checking is Bun's built-in checker: it reads that directory's `tsconfig.json`, uses all cores, and
never writes files. Declaration emit is the only thing left for `tsc`, and on Windows a bare `tsc` may
be the *Service Control* executable, not TypeScript — so always go through Bun, which resolves the
workspace copy ([README.md](../../README.md#L91)):

```sh
cd libs/jsx6 && bun run types  # tsc, emits dist/*.d.ts only
```

If the page renders but nothing is reactive, the usual causes are a `jsxImportSource` that points at
React's runtime, or an attribute written with a capitalised handler name in a codebase that expects
lowercase (both work, but the repository convention is `onclick`, `onne-move-done`, …). See
[agent-rules.md](./agent-rules.md).

Next: [signals.md](./signals.md) for the reactivity model, then [components.md](./components.md) for JSX
and the DOM contract.