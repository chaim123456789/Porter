import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { defineConfig, loadEnv } from 'vite';

const rootDir = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const loaded = loadEnv(mode, process.cwd(), '');
  const getEnv = (key: string): string => {
    const val = process.env[key] ?? loaded[key] ?? '';
    return typeof val === 'string' ? val.trim() : '';
  };

  const buildStamp = new Date().toISOString();

  return {
    define: {
      __PORTER_BUILD_STAMP__: JSON.stringify(buildStamp),
      'import.meta.env.VITE_FIREBASE_API_KEY': JSON.stringify(getEnv('VITE_FIREBASE_API_KEY')),
      'import.meta.env.VITE_FIREBASE_AUTH_DOMAIN': JSON.stringify(getEnv('VITE_FIREBASE_AUTH_DOMAIN')),
      'import.meta.env.VITE_FIREBASE_PROJECT_ID': JSON.stringify(getEnv('VITE_FIREBASE_PROJECT_ID')),
      'import.meta.env.VITE_FIREBASE_STORAGE_BUCKET': JSON.stringify(getEnv('VITE_FIREBASE_STORAGE_BUCKET')),
      'import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID': JSON.stringify(getEnv('VITE_FIREBASE_MESSAGING_SENDER_ID')),
      'import.meta.env.VITE_FIREBASE_APP_ID': JSON.stringify(getEnv('VITE_FIREBASE_APP_ID')),
      'import.meta.env.VITE_APPCHECK_SITE_KEY': JSON.stringify(getEnv('VITE_APPCHECK_SITE_KEY')),
      'import.meta.env.VITE_APPCHECK_DEBUG': JSON.stringify(getEnv('VITE_APPCHECK_DEBUG')),
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." still resolve in production builds.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(rootDir, 'dist');
          const srcAssets = path.resolve(rootDir, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, { recursive: true, force: true });
          }

          // Inject built JS and CSS bundle paths into dist/sw.js so the service worker
          // pre-stores the complete compiled app shell for offline relaunches.
          const swPath = path.resolve(distDir, 'sw.js');
          const assetsDir = path.resolve(distDir, 'assets');
          if (fs.existsSync(swPath) && fs.existsSync(assetsDir)) {
            const builtAssets = fs
              .readdirSync(assetsDir)
              .filter((name) => /\.(js|css)$/i.test(name))
              .map((name) => `/assets/${name}`);
            const swSource = fs.readFileSync(swPath, 'utf8');
            const updatedSw = swSource.replace(
              '/*__BUILT_SHELL_ASSETS__*/[]',
              JSON.stringify(builtAssets)
            );
            fs.writeFileSync(swPath, updatedSw, 'utf8');
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(rootDir, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio.
      hmr: false,
      ws: false,
      allowedHosts: true,
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
