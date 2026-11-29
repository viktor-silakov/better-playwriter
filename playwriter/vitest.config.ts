import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 60000, // 60 seconds for Chrome startup
    // Each browser test file starts its own Chrome and relay. The default (cores - 1) starved them on a busy
    // 10-core Mac and recorder and relay tests failed under load; 7 kept the run at about 2 minutes.
    maxWorkers: 7,
    hookTimeout: 30000,
    exclude: ['dist', 'dist/**/*', 'node_modules/**'],
    setupFiles: ['./vitest.setup.ts'],

    env: {
      PLAYWRITER_NODE_ENV: 'development',
      PLAYWRITER_TELEMETRY: '0',
    },
  },
})
