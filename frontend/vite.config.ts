import { defineConfig } from "vite";

export default defineConfig({
  // The 3D relief view (MapLibre, ~1 MB) is its own chunk, loaded on demand: no warning for it.
  build: { chunkSizeWarningLimit: 1200 },
  server: {
    port: 5173,
    proxy: { "/api": "http://127.0.0.1:8000" },
  },
});
