import { defineConfig, type Connect } from "vite";
import { resolve } from "node:path";

// On Vercel /agents/<label>/.well-known/agent-card.json is built from ENS by the A2A function (vercel.json rewrite). Locally
// (vite dev / preview, no functions) the same URL serves the static snapshot that function falls back to.
const card: Connect.NextHandleFunction = (req, _res, next) => {
  const m = req.url?.match(/^\/agents\/([a-z0-9-]+)\/\.well-known\/agent-card\.json(\?.*)?$/);
  if (m) req.url = `/agents/${m[1]}/agent-card.snapshot.json`;
  next();
};

export default defineConfig({
  plugins: [{ name: "agent-card-snapshot", configureServer: (s) => { s.middlewares.use(card); }, configurePreviewServer: (s) => { s.middlewares.use(card); } }],
  build: {
    rollupOptions: {
      input: { index: resolve(__dirname, "index.html"), run: resolve(__dirname, "run.html"), how: resolve(__dirname, "how.html") },
    },
  },
});
