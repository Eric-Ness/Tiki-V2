import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/__tests__/**/*.test.ts'],
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/__tests__/**'],
      reporter: [['text', { skipFull: true }], 'text-summary', 'html'],
      thresholds: { 100: true },
    },
  },
});
