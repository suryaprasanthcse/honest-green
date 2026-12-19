import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
      thresholds: {
        lines: 85,
        branches: 85,
        "src/picker/**": { branches: 90 },
        "src/fixer/**": { branches: 90 },
        "src/witness/**": { lines: 95, branches: 90 },
        "src/gatekeeper/**": { lines: 95, branches: 90 },
        "src/tools/**": { lines: 95, branches: 90 },
        "src/workflow/**": { lines: 95, branches: 90 },
        "src/bench/**": { lines: 90, branches: 90 },
        "src/report/**": { lines: 95, branches: 90 },
      },
    },
  },
});
