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
  { ignores: ["dist/**", "coverage/**", "node_modules/**"] },
);
