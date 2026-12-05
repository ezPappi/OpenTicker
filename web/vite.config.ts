import { defineConfig } from 'vite';

// In development, `npm run dev` proxies /api to a data service on port 8000.
export default defineConfig({
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:8000', changeOrigin: false, ws: true } },
  },
  preview: {
    port: 4173,
    proxy: { '/api': { target: 'http://127.0.0.1:8000', changeOrigin: false, ws: true } },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 6000,
    reportCompressedSize: false, // gzip-measuring a 4 MB bundle costs memory on small servers
  },
});
