import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** The dashboard's API inside `npm run dev`, reloaded with its source. */
function api(): Plugin {
  return {
    name: "clausage-api",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/api/")) return next();
        server
          .ssrLoadModule("/server/app.ts")
          .then(({ handleApi }) => (handleApi as typeof import("./server/app").handleApi)(req, res))
          .catch(next);
      });
    },
  };
}

export default defineConfig(({ isSsrBuild }) => ({
  plugins: [react(), tailwindcss(), api()],
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "") } },
  server: { port: 3456, strictPort: true },
  // The core finds its data and helper files next to itself, so it must not be bundled.
  ssr: { external: ["@clausage/core"] },
  // `vite build` makes the pages, `vite build --ssr` the server.
  build: isSsrBuild
    ? { rolldownOptions: { input: "server/index.ts" }, outDir: "dist/server", copyPublicDir: false }
    : { outDir: "dist/client", chunkSizeWarningLimit: 1000 },
}));
