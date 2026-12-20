import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  resolve: { alias: [{ find: /^@\/jig\//, replacement: root }] },
  test: {
    environment: "node",
    include: ["__tests__/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "__tests__/host/**", "jig/**"],
    globalSetup: ["__tests__/setup/host.ts"],
    maxWorkers: process.env.CI ? 2 : undefined,
    testTimeout: process.env.CI ? 20_000 : undefined,
  },
});
