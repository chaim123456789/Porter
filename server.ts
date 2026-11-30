import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getCliArg(flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === flag && i + 1 < process.argv.length) {
      return process.argv[i + 1];
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

const isProduction = process.env.NODE_ENV === 'production';
const cliPort = Number(getCliArg('--port'));
const envPort = Number(process.env.PORT);
const PORT =
  Number.isFinite(cliPort) && cliPort > 0
    ? cliPort
    : isProduction
      ? (Number.isFinite(envPort) && envPort > 0 ? envPort : 3000)
      : (Number.isFinite(envPort) && envPort > 0 && envPort !== 8080 ? envPort : 3000);
const HOST = getCliArg('--host') || '0.0.0.0';

const PUBLIC_CLIENT_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_APPCHECK_SITE_KEY',
  'VITE_APPCHECK_DEBUG',
] as const;

async function startServer() {
  const app = express();

  app.get('/__porter_config', (_req, res) => {
    const config: Record<string, string> = {};
    for (const key of PUBLIC_CLIENT_KEYS) {
      const val = process.env[key];
      config[key] = typeof val === 'string' ? val.trim() : '';
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(config);
  });

  let viteServer: { close: () => Promise<void> } | null = null;

  if (isProduction) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`Porter dev server listening on http://${HOST}:${PORT}`);
  });

  server.on('error', (err) => {
    console.error('Porter dev server failed to listen:', err);
    process.exit(1);
  });

  const shutdown = () => {
    server.close(() => {
      if (viteServer) {
        void viteServer.close().finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
    server.closeAllConnections?.();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Porter dev server startup error:', err);
  process.exit(1);
});
