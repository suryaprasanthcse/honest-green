import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    rules: { "@typescript-eslint/no-explicit-any": "error" },
  },
  {
    files: [
      "src/picker/**/*.ts",
      "src/fixer/**/*.ts",
      "src/witness/**/*.ts",
      "src/gatekeeper/**/*.ts",
      "src/tools/**/*.ts",
      "src/workflow/**/*.ts",
      "src/report/**/*.ts",
      "src/bench/**/*.ts",
      "src/config/policy.ts",
      "src/cli.ts",
    ],
    rules: {
      complexity: ["error", 14],
      "no-nested-ternary": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.property.name='sort'][arguments.length=0]",
          message: "Pass an explicit compare function to sort.",
        },
      ],
    },
  },
  { ignores: ["dist/**", "coverage/**", "node_modules/**"] },
);
