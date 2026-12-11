import { pathToFileURL } from "url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A shared CI runner is slow enough that a first Chromium start can hit its timeout.
    retry: process.env["CI"] != null ? 2 : 0,
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
    setupFiles: ["__tests__/setup.ts"],
    poolOptions: {
      // Workers exit when the runner dies, instead of filling memory (the file says why).
      forks: { execArgv: ["--import", pathToFileURL("__tests__/exit-with-runner.mjs").href] },
    },
  },
});
