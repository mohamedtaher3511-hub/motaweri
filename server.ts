import 'dotenv/config';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createMotaweriApp } from './src/server/app.ts';
import { assertProductionSecrets } from './src/server/security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer() {
  assertProductionSecrets();
  const app = createMotaweriApp();
  const PORT = process.env.PORT || 3000;

  // Vite Frontend Middleware / Static Serve
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(path.join(distPath, 'index.html'))) {
      app.use(express.static(distPath));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path === '/health' || req.path.startsWith('/downloads')) {
          return next();
        }
        return res.sendFile(path.resolve(distPath, 'index.html'));
      });
    } else {
      app.get('/', (_req, res) => {
        res.redirect('/api/health');
      });
    }
  }

  const portNum = Number(PORT) || 3000;
  app.listen(portNum, '0.0.0.0', () => {
    console.log(`[MOTAWERI] Self-hosted server (Phase 2) running on port ${portNum}`);
  });
}

startServer();
