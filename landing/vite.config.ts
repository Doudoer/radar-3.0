import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';

// El landing se sirve bajo /landing/ desde el mismo Node que Radar.
const outDir = path.resolve(__dirname, '../dist/landing');

export default defineConfig(() => {
  return {
    base: '/landing/',
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into the build output so root-relative URLs like
      // `${BASE_URL}src/assets/images/...` (e.g. generate_image output) still
      // resolve in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(outDir, 'src/assets');
          if (fs.existsSync(outDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, { recursive: true, force: true });
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      // En dev el landing corre en otro puerto; el contenido editable vive en Radar.
      proxy: {
        '/api': {
          target: process.env.RADAR_API_ORIGIN || 'http://127.0.0.1:3000',
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir,
      emptyOutDir: true,
    },
  };
});
