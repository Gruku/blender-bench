import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Use the automatic JSX runtime (as Next does) so component tests need no React import.
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: [
      // `server-only` throws under vitest's default resolution conditions;
      // Next uses the `react-server` condition to make it a no-op. Alias it here.
      {
        find: "server-only",
        replacement: fileURLToPath(new URL("./lib/__mocks__/serverOnly.ts", import.meta.url)),
      },
      // Mirror the tsconfig `@/*` path alias so route/component tests resolve it.
      { find: /^@\//, replacement: fileURLToPath(new URL("./", import.meta.url)) },
    ],
  },
});
