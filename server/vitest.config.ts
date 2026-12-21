import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Le test "live" appelle réellement les API : il est lancé séparément (npm run test:live).
    exclude: ['tests/live.test.ts', 'node_modules/**'],
    testTimeout: 15000,
  },
});
