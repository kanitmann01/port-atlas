import { defineConfig } from '@playwright/test'

/**
 * Real-browser journeys (ticket #28): the spec #62 loop walked in Chromium
 * at the three render-check sizes. Each test builds its own throwaway
 * fixture workspace and server (see e2e/fixture.ts), so the projects are
 * independent and serial execution is only for stable timings, not shared
 * state. The console build happens once in global setup.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  outputDir: '.cache/playwright/test-results',
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: '900x600', use: { viewport: { width: 900, height: 600 } } },
    { name: '1280x800', use: { viewport: { width: 1280, height: 800 } } },
    { name: '1600x1000', use: { viewport: { width: 1600, height: 1000 } } },
  ],
})
