import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  build: {
    rollupOptions: {
      input: { index: resolve(__dirname, "index.html"), run: resolve(__dirname, "run.html"), how: resolve(__dirname, "how.html") },
    },
  },
});
