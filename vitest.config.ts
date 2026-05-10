import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Tests run in node, not jsdom — graph + node logic, not the UI.
    environment: 'node',
    // No globals — explicit imports keep things honest.
    globals: false,
  },
});
