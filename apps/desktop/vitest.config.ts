import { defineConfig } from 'vitest/config';

/**
 * Vitest config for `apps/desktop`. Most tests target pure helpers, so the
 * default environment is `node`. Tests that mount components are named
 * `*.dom.test.tsx`, start with `// @vitest-environment jsdom` and use the
 * helpers in `src/components/__tests__/dom.tsx`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    setupFiles: ['src/components/__tests__/setup.ts'],
    // Component tests load lazy chunks; the default 5 s is tight on a busy CI runner.
    testTimeout: 20_000,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['node_modules', 'dist', 'src-tauri'],
    coverage: {
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/__tests__/**', 'src/**/*.d.ts'],
      reporter: [['text', { skipFull: true }], 'text-summary', 'html'],
      thresholds: { 100: true },
    },
  },
});
