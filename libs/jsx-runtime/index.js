import { toDom } from '@jsx6/jsx6'

function jsx(tag, { children, ...attr }, key) {
  // See jsx-dev-runtime: esbuild passes the JSX key separately; jsx6's loop key contract is the
  // `key` attribute, so forward it rather than dropping it in production bundles.
  if (key !== undefined && key !== null) attr.key = key
  if (tag === Fragment) return children
  return toDom(tag, attr, children)
}

// will not be called, we intercept the reference and return children in jsxDEV
var Fragment = (attr, children) => children

export { jsx, jsx as jsxs, Fragment }
