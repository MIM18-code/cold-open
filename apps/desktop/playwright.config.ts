import { defineConfig } from "@playwright/test";

// End-to-end tests drive the built Electron app. Run `npm run test:e2e` (builds first).
// One worker unless told otherwise: `npm run test:e2e` runs more, and keeps the @alone tests apart (scripts/e2e.mjs).
export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/temp.ts",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
});
