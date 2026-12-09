import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // The root .env is the source of truth for the API port in dev too.
  const env = loadEnv(mode, path.resolve(import.meta.dirname, '..'), '');
  const apiTarget =
    env.VITE_API_TARGET ?? `http://127.0.0.1:${env.APP_PORT ?? process.env.APP_PORT ?? '3000'}`;
  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: Number(env.VITE_PORT ?? process.env.VITE_PORT ?? 5175),
      strictPort: false,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: false,
          ws: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
    },
  };
});
