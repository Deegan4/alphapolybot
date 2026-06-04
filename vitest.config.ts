import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    // Keep test discovery within the working tree — ignore copies of the repo
    // that live inside git worktrees under .claude/ (e.g. agent worktrees).
    exclude: ['**/node_modules/**', '**/dist/**', '.claude/**'],
  },
})
