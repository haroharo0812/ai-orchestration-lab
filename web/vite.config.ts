import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API = process.env.LAB_API ?? 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 4200,
    proxy: {
      '/api': { target: API, changeOrigin: true },
      '/a2a': { target: API, changeOrigin: true },
      '/mcp': { target: API, changeOrigin: true },
      '/.well-known': { target: API, changeOrigin: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
});
