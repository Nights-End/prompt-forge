import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { Asset } from '@prompt-forge/shared';
import type { AssetRepository } from '../db/assets.js';
import { storagePathToFs } from '../uploads.js';

const INLINE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  // SVG can carry script, but CSP `sandbox` below neutralises it when opened
  // directly; inside <img> scripts never run, so previews keep working.
  'image/svg+xml',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'audio/flac',
]);

export function createAssetsRouter(
  assetRepo: AssetRepository,
  uploadsDir: string,
): Router {
  const router = Router();

  router.get('/by-prompts', (req, res) => {
    const raw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const ids = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      res.json({});
      return;
    }
    const grouped: Record<string, Asset[]> = {};
    for (const asset of assetRepo.listByPrompts(ids)) {
      (grouped[asset.promptId] ??= []).push(asset);
    }
    res.json(grouped);
  });

  router.get('/:assetId/file', (req, res) => {
    const asset = assetRepo.getById(req.params.assetId);
    if (!asset) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    const filePath = storagePathToFs(uploadsDir, asset.storagePath);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'file missing' });
      return;
    }

    // Uploads keep the client-supplied name and MIME. Serving an .html/.svg
    // inline from this origin would run its script with full API access, so:
    // no sniffing, only a small MIME allow-list may render inline, everything
    // else is forced to download as opaque bytes.
    const declared =
      typeof asset.metadata?.mimeType === 'string'
        ? asset.metadata.mimeType.toLowerCase()
        : '';
    const inline = INLINE_MIME_TYPES.has(declared);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (inline) {
      res.type(declared);
    } else {
      res.setHeader('Content-Type', 'application/octet-stream');
      const name = asset.fileName || path.basename(asset.storagePath);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      );
    }
    res.sendFile(filePath);
  });

  return router;
}
