// @ts-check
import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// Dev-only: `astro dev` only serves room codes returned by getStaticPaths, so an
// arbitrary `/room/<code>` 404s. This rewrites every /room/<code> request to the
// single generated shell — mirroring what the Go server does in production. The
// browser URL is untouched, so the client still reads the real code from it.
const roomDevRewrite = {
  name: 'zmeet-room-dev-rewrite',
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      const url = req.url || '';
      if (/^\/room\/[^/?#]+/.test(url) && !/^\/room\/r(\/|$|\?)/.test(url)) {
        req.url = '/room/r/';
      }
      next();
    });
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://zmeet.in',
  build: {
    // emit `/room/<code>/index.html` style directories so the Go server can map cleanly
    format: 'directory',
  },
  vite: {
    plugins: [tailwindcss(), roomDevRewrite],
    server: {
      // During `astro dev`, forward API + signaling traffic to the Go backend.
      proxy: {
        '/api': {
          target: 'http://localhost:8080',
          changeOrigin: true,
        },
        '/ws': {
          target: 'ws://localhost:8080',
          ws: true,
          changeOrigin: true,
        },
      },
    },
  },
});
