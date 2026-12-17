import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react()],
  test: {
    // Node is the default: the CLI, tracker and server tests need no DOM.
    // A console test opts into jsdom with a `// @vitest-environment jsdom`
    // docblock as its first line.
    environment: 'node',
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'console/src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      // Coverage is of product source, not "files a test happened to import":
      // include lists every source file, so an untested module reports 0%
      // instead of disappearing from the report.
      include: ['src/**/*.{ts,tsx}', 'console/src/**/*.{ts,tsx}'],
      exclude: [
        // The two entry points only run as processes: the CLI bootstrap and
        // the console mount. Nothing imports them in a test.
        'src/cli/main.ts',
        'console/src/main.tsx',
        // Test files and type declarations are not product code.
        'src/**/*.test.{ts,tsx}',
        'console/src/**/*.test.{ts,tsx}',
        '**/*.d.ts',
      ],
      reporter: ['text', 'json-summary'],
      reportsDirectory: './coverage',
      reportOnFailure: true,
      thresholds: {
        statements: 80,
        branches: 75,
        functions: 80,
        lines: 80,
      },
    },
  },
})
