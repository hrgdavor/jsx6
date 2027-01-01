/**
 * The vendored Sortable entry point: the constructor the move-mode bridge injects into the live
 * frame's realm. The build bundles this module (minified IIFE) and the bridge embeds the result as
 * text; see README.md in this folder for the cut list.
 *
 * The assignment below is deliberate: the bundle runs as a classic script in the frame, so
 * `globalThis` is the frame realm, and publishing the constructor under `Sortable` is exactly what
 * `injectSortable` reads back. (An esbuild `globalName` would publish the module namespace instead
 * of the default export, which is not a constructor.)
 */
import Sortable from './Sortable.js'

if (typeof globalThis !== 'undefined') globalThis.Sortable = Sortable

export default Sortable
