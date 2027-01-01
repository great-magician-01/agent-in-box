import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Keeps loopback test servers off ports that fetch() refuses to connect to.
    setupFiles: ["./src/test-support/fetch-safe-listen.ts"],
  },
});
