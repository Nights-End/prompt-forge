import express from 'express';
import { createDb, resolveDataDir } from './db/index.js';
import { PromptRepository } from './db/prompts.js';
import { AssetRepository } from './db/assets.js';
import { ExtDedupeRepository } from './db/extDedupe.js';
import { ConversationRepository } from './db/conversations.js';
import { createPromptsRouter } from './routes/prompts.js';
import { createMetaRouter, createExportRouter, createImportRouter } from './routes/meta.js';
import { createAssetsRouter } from './routes/assets.js';
import { createTrashRouter } from './routes/trash.js';
import { createSettingsRouter } from './routes/settings.js';
import { createLlmRouter } from './routes/llm.js';
import { createWorkshopRouter } from './routes/workshop.js';
import { GenJobRepository } from './db/genJobs.js';
import { createGenRouter } from './i2v/router.js';
import { loadExtConfig } from './ext/config.js';
import { createExtGuard } from './ext/middleware.js';
import { createExtRouter } from './ext/router.js';
import { loadWorkshopConfig } from './workshop/config.js';
import { resolveUploadsDir } from './uploads.js';
import { pruneTrash } from './trash.js';

export function createApp(deps: { fetchImpl?: typeof fetch } = {}) {
  const app = express();
  const db = createDb();
  const repo = new PromptRepository(db);
  const assetRepo = new AssetRepository(db);
  const extDedupeRepo = new ExtDedupeRepository(db);
  const conversationRepo = new ConversationRepository(db);
  const genJobRepo = new GenJobRepository(db);
  const uploadsDir = resolveUploadsDir();

  // /api/ext boundary config (origin allow-list + token hash) is read once per
  // process; the plaintext token and the config both live in the data dir,
  // which .gitignore keeps out of the public repo.
  const extConfig = loadExtConfig(resolveDataDir());

  // 回收站保留期外的东西在启动时清一次:服务是常驻的,不靠定时器
  try {
    const pruned = pruneTrash(uploadsDir);
    if (pruned > 0) console.log(`trash: pruned ${pruned} expired file(s)`);
  } catch (e) {
    console.error('trash prune failed (non-fatal):', e);
  }

  app.locals.db = db;
  app.locals.uploadsDir = uploadsDir;

  app.use(express.json({ limit: '20mb' }));
  // All API responses are JSON or files we control; never let IE/Chrome sniff
  // a different type (uploads can carry arbitrary extensions).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  app.use('/api/prompts', createPromptsRouter(repo, assetRepo, uploadsDir, deps));
  app.use('/api/meta', createMetaRouter(repo));
  app.use('/api/export', createExportRouter(repo, assetRepo, uploadsDir));
  app.use('/api/import', createImportRouter(repo, assetRepo, uploadsDir));
  app.use('/api/assets', createAssetsRouter(assetRepo, uploadsDir));
  app.use('/api/trash', createTrashRouter(uploadsDir));
  app.use('/api/settings', createSettingsRouter());
  app.use('/api/llm', createLlmRouter());
  app.use('/api/workshop', createWorkshopRouter(conversationRepo, { workshopConfig: loadWorkshopConfig() }));

  // Image → video line: submit to the local ComfyUI (Wan2.2 GGUF I2V),
  // poll its queue, and collect the finished mp4 back as a video asset.
  app.use('/api/gen', createGenRouter(repo, assetRepo, genJobRepo, uploadsDir));

  // Write-only surface for the SillyTavern extension: loopback-only binding +
  // origin allow-list + shared token, all enforced by extGuard.
  app.use(
    '/api/ext',
    createExtGuard(() => extConfig),
    createExtRouter(repo, assetRepo, extDedupeRepo, uploadsDir),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  // Body-parser / multer errors -> JSON. 5xx details (paths, SQL, stack) stay
  // in the server log; only 4xx validation messages are echoed to the client.
  app.use(
    (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const raw = err as {
        status?: unknown;
        statusCode?: unknown;
        name?: unknown;
        message?: unknown;
      };
      const candidate =
        typeof raw.status === 'number'
          ? raw.status
          : typeof raw.statusCode === 'number'
            ? raw.statusCode
            : undefined;
      let status = raw.name === 'MulterError' ? 400 : (candidate ?? 500);
      if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;
      if (status >= 500) {
        console.error('[api] unhandled error:', err);
        res.status(500).json({ error: 'internal error' });
        return;
      }
      res.status(status).json({
        error: typeof raw.message === 'string' ? raw.message : 'request failed',
      });
    },
  );

  return app;
}
