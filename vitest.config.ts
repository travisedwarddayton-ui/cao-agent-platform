import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Tests run in node, not jsdom — graph + node logic, not the UI.
    environment: 'node',
    // No globals — explicit imports keep things honest.
    globals: false,
    // Pin the reconciliation backend to Mongo for the existing suite: those
    // tests mock ../src/db/mongo.js, and the store logic is backend-shared, so
    // exercising the Mongo path keeps their mocks authoritative AND prevents any
    // accidental writes to the real CAO LanceDB. The dedicated Lance suite
    // (reconciliation-lance.test.ts) opts back into `lance` with a temp dir.
    env: { RECON_STORE: 'mongo' },
  },
});
