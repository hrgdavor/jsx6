import { existsSync } from 'fs'
import { watchDir } from './watchDir.js'

export const runBunBuild = async ({
  watch,
  skipExisting = false,
  cjs = false,
  ...bunBuildOptions
}) => {
  const build = async () => {
    const startTime = Date.now()
    try {
      // Primary build (e.g. ESM)
      const result = await Bun.build(bunBuildOptions)

      if (!result.success) {
        console.error('Build failed')
        for (const message of result.logs) {
          console.error(message)
        }
        return
      }

      console.log(`build finished in ${Date.now() - startTime}ms\t ${bunBuildOptions.outdir || bunBuildOptions.outfile || ''}`)

      // Native CJS build if requested and primary wasn't already CJS
      if (cjs && bunBuildOptions.format !== 'cjs') {
        const cjsStartTime = Date.now()
        const cjsOptions = {
          ...bunBuildOptions,
          format: 'cjs',
        }

        // Logical path adjustment: esm -> cjs
        if (cjsOptions.outdir) {
          cjsOptions.outdir = cjsOptions.outdir.replace(/[\\/]esm([\\/]|$)/, '/cjs$1')
        }
        if (cjsOptions.outfile) {
          cjsOptions.outfile = cjsOptions.outfile.replace(/[\\/]esm([\\/]|$)/, '/cjs$1')
          if (!cjsOptions.outfile.endsWith('.cjs')) {
            cjsOptions.outfile = cjsOptions.outfile.replace(/\.js$/, '.cjs')
          }
        }

        const cjsResult = await Bun.build(cjsOptions)
        if (cjsResult.success) {
          console.log(`CJS build finished in ${Date.now() - cjsStartTime}ms\t ${cjsOptions.outdir || cjsOptions.outfile || ''}`)
        } else {
          console.error('CJS build failed')
          for (const message of cjsResult.logs) console.error(message)
        }
      }
    } catch (e) {
      console.error('Build error:', e)
    }
  }

  // Initial build
  if (!(skipExisting && bunBuildOptions.outfile && existsSync(bunBuildOptions.outfile))) {
    await build()
  }

  if (watch) {
    // Simple watch implementation using watchDir helper
    const watchPath = bunBuildOptions.entrypoints[0].split(/[\\/]/).slice(0, -1).join('/') || '.'
    watchDir(watchPath, async () => {
      console.log('File change detected, rebuilding...')
      await build()
    })
  }
}
