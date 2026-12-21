import { defineConfig } from 'vite'
import path from 'path'

// Builds the hosted dry-run bot (src/server) into one self-contained Node
// bundle: every dependency is inlined, so the runtime image needs only Node.
export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  // Never inline VITE_* values from a stray .env into the bundle
  envDir: false,
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: 'src/server/main.ts',
    outDir: 'dist-server',
    target: 'node22',
    copyPublicDir: false,
    rollupOptions: { output: { entryFileNames: 'main.js' } },
  },
})
