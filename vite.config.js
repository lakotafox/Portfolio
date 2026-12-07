import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
/* Serve public/<app>/index.html for "/<app>/" in dev.
 *
 * Netlify serves a directory's index.html automatically, so /watts/ works in
 * production. Vite's dev server does not — it falls through to the SPA
 * fallback and hands back the portfolio's own index.html, which makes every
 * project link look like it "restarts" the portfolio when you click it.
 * This only affects local testing, but a dev server that lies about routing
 * is worse than no dev server. */
function serveStaticApps() {
  return {
    name: 'serve-public-app-indexes',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = (req.url ?? '').split('?')[0];
        if (url.endsWith('/') && url !== '/') {
          const candidate = path.join(process.cwd(), 'public', url, 'index.html');
          if (fs.existsSync(candidate)) {
            req.url = `${url}index.html`;
          }
        }
        next();
      });
    },
  };
}

/* Dev only: serve the Backtest Beast Yahoo proxy (/api/bars, /api/search) by calling the Netlify function's
 * handler directly, so `vite` works without `netlify dev`. Production uses the redirects in netlify.toml. */
function devBarsProxy() {
  return {
    name: 'dev-backtest-beast-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/api/bars' && url.pathname !== '/api/search') return next();
        try {
          const file = path.join(process.cwd(), 'netlify/functions/bars.mjs');
          // mtime query: pick up edits to the function without restarting the dev server
          const mod = await import(`${pathToFileURL(file).href}?t=${fs.statSync(file).mtimeMs}`);
          const out = await mod.handler({
            httpMethod: req.method,
            path: url.pathname,
            queryStringParameters: Object.fromEntries(url.searchParams),
            headers: req.headers,
          });
          res.statusCode = out.statusCode ?? 200;
          for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
          res.end(out.body ?? '');
        } catch (e) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: String(e?.message ?? e) }));
        }
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), serveStaticApps(), ...(command === 'serve' ? [devBarsProxy()] : [])],
  // PUDDL3 P4RTS components import each other as "@/components/puddl3/<slug>".
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  // Some vault components ship binary assets (3D models, fonts, textures) and
  // import them directly. Without this Rollup tries to parse them as JS and the
  // production build dies — dev never notices, because it lazy-loads.
  assetsInclude: ['**/*.glb', '**/*.gltf', '**/*.hdr', '**/*.exr', '**/*.fbx', '**/*.obj', '**/*.bin'],
  // Backtest Beast's engine worker runs user strategy code. It is emitted into its own folder so public/_headers can
  // give exactly that script a strict Content-Security-Policy (no network, no nested workers): Netlify header paths
  // match whole path segments, so /assets/bb-worker/* catches the worker and nothing of the main app.
  worker: {
    rollupOptions: {
      output: {
        entryFileNames: 'assets/bb-worker/[name]-[hash].js',
        chunkFileNames: 'assets/bb-worker/[name]-[hash].js',
        assetFileNames: 'assets/bb-worker/[name]-[hash][extname]',
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: false, // Don't delete existing files
    rollupOptions: {
      input: {
        main: './index.html',
        backtestBeast: './backtest-beast/index.html'
      }
    }
  }
}))
