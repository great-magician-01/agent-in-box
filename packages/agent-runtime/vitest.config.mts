import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keeps loopback test servers off ports that fetch() refuses to connect to.
    setupFiles: ["./src/testing/fetch-safe-listen.ts"],
    // Several suites spawn fake CLI/MCP/subagent child processes; the 5s default
    // is too tight for Windows process startup while test files run in parallel.
    testTimeout: 20_000,
  },
});
