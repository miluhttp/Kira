import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'frontend',
  plugins: [react()],
  build: { outDir: '../dist/public', emptyOutDir: true, target: 'es2020' },
  server: { fs: { allow: [fileURLToPath(new URL('.', import.meta.url))] } },
});
