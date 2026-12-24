import { defineConfig } from 'tsdown'

const PROTOBUF_INQUIRE_SHIM_ID = '\0protobufjs-inquire-shim'

// Replace `@protobufjs/inquire` (which calls `eval("quire".replace(/^/, "re"))`
// to probe Node-only optional deps `buffer` and `long`) with a browser-safe
// no-op shim. `protobufjs/minimal` cleanly falls back to Uint8Array when
// `inquire` returns null, eliminating Rollup/Rolldown `EVAL` warnings and
// strict-CSP violations in both the ESM bundle and classic Worker IIFE.
const protobufInquireShimPlugin = {
  name: 'protobufjs-inquire-shim',
  resolveId(source: string) {
    if (source === '@protobufjs/inquire') {
      return PROTOBUF_INQUIRE_SHIM_ID
    }
    return null
  },
  load(id: string) {
    if (id === PROTOBUF_INQUIRE_SHIM_ID) {
      return 'module.exports = function inquire() { return null };'
    }
    return null
  }
}

const commonConfig = {
  format: ['esm'] as any,
  minify: true,
  outDir: 'dist',
  target: ['chrome60', 'safari11', 'firefox60', 'edge18'],
  plugins: [protobufInquireShimPlugin],
  define: {
    'import.meta.env.DEV': 'false'
  }
}

export default defineConfig([
  // Main library build
  {
    ...commonConfig,
    // Keep WebGL separate so older Rolldown versions can drop the entire
    // module, including earcut's mutually recursive helpers.
    entry: {
      index: 'src/index.ts',
      webgl: 'src/player/renderers/webgl/index.ts'
    },
    dts: true,
    clean: true
  },
  // Worker build - separate to avoid code splitting
  {
    ...commonConfig,
    format: ['iife'],
    entry: { 'parser-worker': 'src/parser/index.ts' },
    platform: 'browser',
    noExternal: ['fflate'],
    unbundle: false,
    skipNodeModulesBundle: false,
    dts: false,
    clean: false
  }
])
