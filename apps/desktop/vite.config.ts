import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

import { RHYME_DATA_PATH, rhymeDataCache } from "./scripts/rhyme-data.mjs";

/**
 * The rhyming dictionary's data file, built from data/rhymes and served beside the page (features/rhymes). The dev
 * server rebuilds it when a source file in data/rhymes changes.
 */
function rhymeData(): Plugin {
  const data = rhymeDataCache();
  return {
    name: "cold-open-rhyme-data",
    configureServer(server) {
      server.middlewares.use(`/${RHYME_DATA_PATH}`, (_request, response) => {
        response.setHeader("Content-Type", "application/octet-stream");
        response.end(data());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: RHYME_DATA_PATH, source: data() });
    },
  };
}

// The renderer. Main and preload are bundled by scripts/build.mjs with esbuild. Paths are absolute so the build
// works from any directory.
export default defineConfig({
  root: fileURLToPath(new URL("src/renderer", import.meta.url)),
  base: "./",
  plugins: [react(), rhymeData()],
  build: {
    outDir: fileURLToPath(new URL("dist/renderer", import.meta.url)), emptyOutDir: true, target: "chrome140",
    rollupOptions: { input: ["index.html", "import-pdf.html"].map(file =>
      fileURLToPath(new URL(`src/renderer/${file}`, import.meta.url))) },
  },
  server: { port: 5199, strictPort: true },
});
