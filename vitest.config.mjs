import { defineConfig } from 'vitest/config';

// The engine suites are plain node scripts (tests/*.mjs, no test framework) and
// are run by `pnpm test` after vitest. Vitest owns the small, fast, data-driven
// units: the contract corpus, schema validity, and one HTTP integration path.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.mjs'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: 'default',
  },
});
