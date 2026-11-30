import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { bootstrapOwnerFromEnv, initDatabase } from './server/db.ts';
import { createApp } from './server/app.ts';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

async function bootstrap() {
  const db = initDatabase();
  const ownerBootstrap = bootstrapOwnerFromEnv(db);
  if (ownerBootstrap.status === 'created') {
    console.log('Initial Owner account bootstrapped securely from environment variables.');
  } else if (ownerBootstrap.status === 'already_exists') {
    console.log('Owner bootstrap skipped: an Owner account already exists.');
  }
  const app = createApp(db);

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MBM Maasha Allah Building Materials platform listening on http://localhost:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
