import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keeps loopback test servers off ports that fetch() refuses to connect to.
    setupFiles: ["./src/testing/fetch-safe-listen.ts"],
    // Most suites boot a Nest context and a SQLite file per test; on Windows
    // runners the 5s/10s defaults are exceeded under load, with single stalls
    // beyond 10s observed while test files run in parallel.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
