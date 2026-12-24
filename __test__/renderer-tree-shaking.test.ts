import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build as buildLibrary } from 'tsdown'
import { build } from 'vite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import configs from '../tsdown.config'

let outDir: string

beforeAll(async () => {
  // Build the distributed ESM first: lowering static fields can introduce
  // side effects that are absent when bundling the TypeScript source directly.
  outDir = await mkdtemp(resolve('node_modules/.svga-renderers-'))
  const library = configs[0]
  await buildLibrary({
    ...library,
    config: false,
    outDir,
    dts: false,
    logLevel: 'silent',
    plugins: [
      library.plugins,
      {
        name: 'stub-wasm-bindings',
        resolveId(id) {
          if (id.endsWith('/svga_wasm.js')) return '\0wasm'
        },
        load(id) {
          if (id === '\0wasm') return 'export default async function init() {}'
        }
      }
    ]
  })
})

afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true })
})

it.each([false, true])(
  'bundles WebGL dependencies only when requested (WebGL=%s)',
  async (webgl) => {
    const names = webgl ? 'Player, Parser, WebGLRenderer' : 'Player, Parser'
    const input = resolve(outDir, 'consumer.mjs')
    await writeFile(
      input,
      `import { ${names} } from './index.mjs'; window.api = { ${names} }`
    )
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      build: { write: false, rolldownOptions: { input } }
    })
    const chunks = (Array.isArray(result) ? result : [result])
      .flatMap((output) => ('output' in output ? output.output : []))
      .filter((file) => file.type === 'chunk')
    expect(chunks.some((chunk) => chunk.isEntry)).toBe(true)
    expect(
      chunks.some((chunk) =>
        chunk.moduleIds.some((id) => id.includes('/earcut/'))
      )
    ).toBe(webgl)
    expect(chunks.some((chunk) => chunk.code.includes('.createShader('))).toBe(
      webgl
    )
  }
)
