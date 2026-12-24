import { defineConfig } from 'vite'

/** pnpm exec vite --config __test__/sections.vite.config.ts */
export default defineConfig({
  root: new URL('../', import.meta.url).pathname,
  resolve: { alias: { '@': new URL('../src', import.meta.url).pathname } },
  optimizeDeps: { entries: ['__test__/sections-browser.html'] },
  server: { host: '127.0.0.1', port: 5187 }
})
