/*
 * JSX surface for JSX6 projects.
 *
 * Copy this file into the project's source tree (for example `src/jsx6.d.ts`) and make sure the
 * project tsconfig includes it. JSX6 builds DOM directly and has no framework-owned Element/props
 * model, so intrinsic elements and the element result are permissive here.
 *
 * TypeScript only needs this file for JSX parsing/language tooling. The JSX transform still comes
 * from the bundler (`jsx: 'automatic'`, `jsxImportSource: '@jsx6'`), never from TypeScript.
 */
declare namespace JSX {
  type Element = any

  interface ElementClass {
    tpl: (...args: any[]) => any
  }

  interface ElementAttributesProperty {
    props: unknown
  }

  interface ElementChildrenAttribute {
    children: unknown
  }

  interface IntrinsicElements {
    [elementName: string]: any
  }
}
