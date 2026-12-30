import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist/**"]),
  tseslint.configs.recommended,
  reactHooks.configs.flat.recommended,
  {
    // These run in the browser: the core and the server's code read files, so only their types may be used.
    files: ["client/**", "components/**", "lib/**", "pages/**"],
    ignores: ["**/*.test.*"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [{ group: ["@clausage/core", "@/server/*", "node:*"], allowTypeImports: true, message: "Browser code: import types only." }] },
      ],
    },
  },
]);
