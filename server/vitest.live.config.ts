import { defineConfig } from 'vitest/config';

/** Configuration du test "live" (appels réels à Groq / Gemini). */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/live.test.ts'],
    testTimeout: 30000,
  },
});
