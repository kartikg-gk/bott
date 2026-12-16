import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.mjs"],
    // Most tests take well under a second; a busy machine or CI runner can make the heavier
    // ones (whole database upgrades) take several, so the limit leaves room for that while
    // still catching a test that hangs.
    testTimeout: 20_000,
  },
});
