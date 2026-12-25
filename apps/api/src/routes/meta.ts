import { Router } from 'express';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import type { PromptRepository } from '../db/prompts.js';
import type { AssetRepository } from '../db/assets.js';
import type { Asset, AssetKind, Prompt } from '@prompt-forge/shared';
import { sanitizePromptParameters } from '@prompt-forge/shared';
import { parsePromptInput } from '../validation.js';
import { storagePathToFs } from '../uploads.js';

const SAFE_STORAGE_PATH = /^[a-zA-Z0-9._/-]+$/;
// Bounds checked before touching any entry's (decompressed) payload: the raw
// 500mb body cap alone still allows a tiny zip to expand into many GB.
const MAX_IMPORT_ENTRIES = 5_000;
const MAX_IMPORT_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const ASSET_KINDS: AssetKind[] = ['image', 'audio', 'video', 'file'];

interface ExportManifest {
  app: string;
  version: number;
  exportedAt: string;
  prompts: Prompt[];
  assets: Asset[];
}

export function createMetaRouter(repo: PromptRepository): Router {
  const router = Router();

  router.get('/categories', (_req, res) => {
    res.json(repo.categories());
  });

  router.get('/tags', (_req, res) => {
    res.json(repo.tags());
  });

  return router;
}

export function createExportRouter(
  repo: PromptRepository,
  assetRepo: AssetRepository,
  uploadsDir: string,
): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const prompts = repo.list({});
    const assets = assetRepo.listByPrompts(prompts.map((p) => p.id));

    if (req.query.format === 'json') {
      res.json({ app: 'prompt-forge', version: 2, exportedAt: new Date().toISOString(), prompts });
      return;
    }

    const manifest: ExportManifest = {
      app: 'prompt-forge',
      version: 2,
      exportedAt: new Date().toISOString(),
      prompts,
      assets,
    };
    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
    for (const asset of assets) {
      const filePath = storagePathToFs(uploadsDir, asset.storagePath);
      if (!fs.existsSync(filePath)) continue;
      zip.addFile(asset.storagePath, fs.readFileSync(filePath));
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="prompt-forge-export.zip"',
    );
    res.send(zip.toBuffer());
  });

  return router;
}

export function createImportRouter(
  repo: PromptRepository,
  assetRepo: AssetRepository,
  uploadsDir: string,
): Router {
  const router = Router();
  router.use(
    express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '500mb' }),
  );

  function importZip(zipBuffer: Buffer): { imported: number; skipped: number; assets: number } {
    let zip: AdmZip;
    try {
      zip = new AdmZip(zipBuffer);
    } catch {
      throw new Error('invalid archive');
    }

    // Validate the central directory first: entry count and declared
    // (uncompressed) sizes are known without inflating anything.
    let entries: AdmZip.IZipEntry[];
    try {
      entries = zip.getEntries();
    } catch {
      throw new Error('invalid archive');
    }
    if (entries.length > MAX_IMPORT_ENTRIES) {
      throw new Error(`archive has too many entries (max ${MAX_IMPORT_ENTRIES})`);
    }
    let declaredBytes = 0;
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      declaredBytes += entry.header.size;
      if (declaredBytes > MAX_IMPORT_UNCOMPRESSED_BYTES) {
        throw new Error('archive expands beyond the import size limit');
      }
    }

    const manifestEntry = zip.getEntry('manifest.json');
    if (!manifestEntry) {
      throw new Error('invalid archive: manifest.json missing');
    }
    if (manifestEntry.header.size > MAX_MANIFEST_BYTES) {
      throw new Error('invalid archive: manifest.json is too large');
    }
    const manifest = JSON.parse(manifestEntry.getData().toString('utf8')) as ExportManifest;
    if (!Array.isArray(manifest.prompts)) {
      throw new Error('invalid archive: manifest.prompts missing');
    }
    const manifestAssets = Array.isArray(manifest.assets) ? manifest.assets : [];

    let imported = 0;
    let skipped = 0;
    let assets = 0;
    const createdPromptIds: string[] = [];
    const writtenFiles: string[] = [];

    try {
      for (const p of manifest.prompts) {
        const parsed = parsePromptInput(p);
        if (!parsed.ok || !parsed.value) {
          skipped++;
          continue;
        }
        const created = repo.create(parsed.value);
        imported++;
        createdPromptIds.push(created.id);

        let firstImageId: string | null = null;
        let firstImageHasGenParams = false;
        for (const asset of manifestAssets) {
          if (asset.promptId !== p.id) continue;
          if (!SAFE_STORAGE_PATH.test(asset.storagePath)) {
            skipped++;
            continue;
          }
          const entry = zip.getEntry(asset.storagePath);
          if (!entry || entry.isDirectory) {
            skipped++;
            continue;
          }
          const newAssetId = randomUUID();
          const newStoragePath = `${created.id}/${newAssetId}${path.extname(asset.storagePath)}`;
          const dest = storagePathToFs(uploadsDir, newStoragePath);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, entry.getData());
          writtenFiles.push(dest);
          const kind = ASSET_KINDS.includes(asset.kind as AssetKind)
            ? (asset.kind as AssetKind)
            : 'file';
          const metadata =
            asset.metadata && typeof asset.metadata === 'object' && !Array.isArray(asset.metadata)
              ? asset.metadata
              : {};
          const stored = assetRepo.create({
            promptId: created.id,
            kind,
            fileName:
              typeof asset.fileName === 'string' && asset.fileName.trim()
                ? asset.fileName
                : path.basename(asset.storagePath),
            storagePath: newStoragePath,
            metadata,
            sortOrder:
              typeof asset.sortOrder === 'number' && Number.isFinite(asset.sortOrder)
                ? asset.sortOrder
                : 0,
          });
          if (kind === 'image' && firstImageId === null) {
            // repo.create 自己生成 id(返回值才是真实 id,newAssetId 只是
            // storagePath 文件名),溯源必须用返回值。
            firstImageId = stored.id;
            // 首图自带 genParams 时条目级参数不覆盖它(与 v14 迁移同语义)。
            firstImageHasGenParams =
              typeof metadata.genParams !== 'undefined';
          }
          assets++;
        }

        // v14 之前的导出把生成参数放在条目上;导入时搬到首张图,与 v14
        // 迁移同语义。首图已带 genParams 或条目无图时丢弃(无图条目的参数
        // 描述的是那次未落图的生成,与"参数宿主是图"的设计一致)。
        // 数值参数先归一成字符串再过 sanitize——旧 t2i 重生成写在条目级的
        // seed/steps/cfg 是数字,直接 sanitize 会全部丢掉。
        const legacyParams = (p as { parameters?: unknown }).parameters;
        if (
          legacyParams &&
          typeof legacyParams === 'object' &&
          !Array.isArray(legacyParams) &&
          firstImageId !== null &&
          !firstImageHasGenParams
        ) {
          const normalized: Record<string, string> = {};
          for (const [k, v] of Object.entries(
            legacyParams as Record<string, unknown>,
          )) {
            if (typeof v === 'number' && Number.isFinite(v)) normalized[k] = String(v);
            else if (typeof v === 'string') normalized[k] = v;
          }
          const sanitized = sanitizePromptParameters(normalized);
          if (Object.keys(sanitized).length > 0) {
            assetRepo.updateMetadata(firstImageId, { genParams: sanitized });
          }
        }
      }
    } catch (e) {
      // Files are written as we go; a mid-import failure must not leave a
      // half-imported prompt or orphaned bytes behind.
      for (const file of writtenFiles) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* best effort */
        }
      }
      for (const id of createdPromptIds) {
        try {
          repo.delete(id);
        } catch {
          /* best effort */
        }
      }
      throw e;
    }

    return { imported, skipped, assets };
  }

  router.post('/', (req, res) => {
    if (Buffer.isBuffer(req.body)) {
      try {
        const result = importZip(req.body);
        res.status(201).json(result);
      } catch (e) {
        res.status(400).json({ error: e instanceof Error ? e.message : 'invalid archive' });
      }
      return;
    }

    const body = req.body as { prompts?: unknown } | unknown[] | null;
    const rawPrompts = Array.isArray(body)
      ? (body as unknown[])
      : Array.isArray((body as { prompts?: unknown })?.prompts)
        ? ((body as { prompts: unknown[] }).prompts)
        : [];
    const imported: Prompt[] = [];
    let skipped = 0;

    for (const p of rawPrompts) {
      const parsed = parsePromptInput(p);
      if (!parsed.ok || !parsed.value) {
        skipped++;
        continue;
      }
      imported.push(repo.create(parsed.value));
    }

    res.status(201).json({ imported: imported.length, skipped });
  });

  return router;
}
