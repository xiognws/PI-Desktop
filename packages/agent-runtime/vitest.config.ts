import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Five seconds is vitest's default and it is too tight for what this suite does: it
    // bundles with esbuild, spawns real process trees, reads provider streams and starts
    // workers. Measured on a loaded machine, five cases that pass in isolation timed out
    // together in a full run — a false regression that costs more than a slower red.
    // A hang still fails, it just takes longer to say so.
    testTimeout: 30_000,
    exclude: [
      "**/node_modules/**",
      "**/.git/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.{idea,cache,output,temp}/**",
    ],
  },
});
