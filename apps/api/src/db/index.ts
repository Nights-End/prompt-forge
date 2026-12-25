import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveDataDir(): string {
  const env = process.env.DB_PATH;
  if (env) return path.dirname(path.resolve(env));
  const dataDir = path.resolve(__dirname, '../../data');
  fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function resolveDbPath(): string {
  const env = process.env.DB_PATH;
  if (env) return env;
  return path.join(resolveDataDir(), 'prompt-forge.db');
}

// Ordered schema migrations. Each index corresponds to PRAGMA user_version.
// Only migrations with an index greater than the current user_version run.
const MIGRATIONS: string[] = [
  // v1: initial prompts table
  `
    CREATE TABLE IF NOT EXISTS prompts (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      content     TEXT NOT NULL,
      description TEXT,
      category    TEXT NOT NULL DEFAULT 'general',
      tags        TEXT NOT NULL DEFAULT '[]',
      variables   TEXT NOT NULL DEFAULT '[]',
      isFavorite  INTEGER NOT NULL DEFAULT 0,
      createdAt   TEXT NOT NULL,
      updatedAt   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_prompts_category ON prompts(category);
    CREATE INDEX IF NOT EXISTS idx_prompts_createdAt ON prompts(createdAt);
  `,
  // v2: prompt type + asset files
  `
    ALTER TABLE prompts ADD COLUMN type TEXT NOT NULL DEFAULT 'multimodal';

    CREATE TABLE IF NOT EXISTS assets (
      id          TEXT PRIMARY KEY,
      promptId    TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      fileName    TEXT NOT NULL,
      storagePath TEXT NOT NULL,
      metadata    TEXT NOT NULL DEFAULT '{}',
      sortOrder   INTEGER NOT NULL DEFAULT 0,
      createdAt   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_assets_promptId ON assets(promptId);
  `,
  // v3: workshop conversations + messages
  `
    CREATE TABLE IF NOT EXISTS conversations (
      id         TEXT PRIMARY KEY,
      promptId   TEXT REFERENCES prompts(id) ON DELETE SET NULL,
      title      TEXT NOT NULL DEFAULT '',
      providerId TEXT NOT NULL DEFAULT 'cloud',
      presetId   TEXT NOT NULL DEFAULT 'tags',
      extraSystemPrompt TEXT NOT NULL DEFAULT '',
      createdAt  TEXT NOT NULL,
      updatedAt  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_promptId ON conversations(promptId);

    CREATE TABLE IF NOT EXISTS conversation_messages (
      id             TEXT PRIMARY KEY,
      conversationId TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role           TEXT NOT NULL,
      content        TEXT NOT NULL,
      createdAt      TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation
      ON conversation_messages(conversationId, createdAt);
  `,
  // v4: search toggle + multimodal content
  `
    ALTER TABLE conversations ADD COLUMN enableSearch INTEGER NOT NULL DEFAULT 0;

    ALTER TABLE conversation_messages ADD COLUMN multimodal_content TEXT;
  `,
  // v5: default prompt flag
  `
    ALTER TABLE prompts ADD COLUMN isDefault INTEGER NOT NULL DEFAULT 0;
  `,
  // v6: prompt generation parameters
  `
    ALTER TABLE prompts ADD COLUMN parameters TEXT NOT NULL DEFAULT '{}';
  `,
  // v7: variable pools for batch rendering
  `
    ALTER TABLE prompts ADD COLUMN variablePools TEXT NOT NULL DEFAULT '{}';
  `,
  // v8: no schema change; generation params move to asset metadata
  // (data migration runs in migrateGenParamsToAssets after schema migration)
  '-- v8: data-only migration (gen params to assets)',
  // v9: dedupe ledger for the /api/ext write surface. The PRIMARY KEY is what
  // makes external ingest idempotent — a replayed request finds the original
  // row instead of creating a second prompt.
  `
    CREATE TABLE IF NOT EXISTS ext_dedupe (
      dedupeKey   TEXT PRIMARY KEY,
      contentHash TEXT NOT NULL,
      promptId    TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      createdAt   TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ext_dedupe_contentHash ON ext_dedupe(contentHash);
  `,
  // v10: i2v video generation jobs (image → Wan2.2 video via ComfyUI)
  `
    CREATE TABLE IF NOT EXISTS gen_jobs (
      id            TEXT PRIMARY KEY,
      promptId      TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
      sourceAssetId TEXT NOT NULL,
      comfyPromptId TEXT,
      status        TEXT NOT NULL DEFAULT 'pending',
      error         TEXT,
      outputAssetId TEXT,
      createdAt     TEXT NOT NULL,
      updatedAt     TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gen_jobs_asset ON gen_jobs(sourceAssetId);
    CREATE INDEX IF NOT EXISTS idx_gen_jobs_status ON gen_jobs(status);
  `,
  // v11: quality column for i2v jobs ('fast' = GGUF ~13min, 'hq' = fp8 ~35min).
  // 2026-12-05: hq 档连根砍,代码不再读写此列(历史行保留),新行走 DEFAULT 'fast'。
  // Must survive restarts: the poll loop resubmits from this column.
  `ALTER TABLE gen_jobs ADD COLUMN quality TEXT NOT NULL DEFAULT 'fast';`,
  // v12: t2i 重生成任务(2026-12-05)。kind 区分 i2v/t2i;params 存 JSON
  // (t2i 的正文与采样参数——重启重提交要从 job 还原,不能只靠 prompt.content,
  // 因为重生成允许改正文而产物归属可能另建条目)。
  `
    ALTER TABLE gen_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'i2v';
    ALTER TABLE gen_jobs ADD COLUMN params TEXT;
  `,
  // v13: drop the unused `isDefault` column. The "set default prompt" feature
  // was removed; nothing has read or written this column since, so keeping it
  // would only make schema dumps misleading.
  `ALTER TABLE prompts DROP COLUMN isDefault;`,
  // v14: no schema change; finish the genParams move begun in v8 — this time
  // covering multi-image prompts (params go to the first image, the one the
  // entry was created with) and zero-image prompts (params are archived to
  // data/parameters-archive-v14.json, the entry survives as a pure prompt).
  // (data migration runs in migrateGenParamsFinal after schema migration)
  '-- v14: data-only migration (finish genParams to assets + archive)',
  // v15: drop the deprecated `parameters` column. Generation parameters live
  // exclusively on assets (metadata.genParams) since v14; the ext ingest
  // surface now writes them per-image, so the prompt-level copy is dead.
  `ALTER TABLE prompts DROP COLUMN parameters;`,
];

function migrate(db: Database.Database): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      // v8 is data-only: run the genParams migration exactly once, inside the
      // versioned transaction, so it cannot re-scan on every startup.
      if (v === 7) migrateGenParamsToAssets(db);
      // v14 likewise: one-shot sweep of everything v8 left behind.
      if (v === 13) migrateGenParamsFinal(db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

// Moves generation parameters from single-image multimodal prompts into the
// image asset's metadata.genParams, clearing the prompt-level copy. Prompts
// with zero or multiple images (and images that already carry genParams) are
// left untouched. Note: the clear of prompts.parameters is one-way and runs
// only during the v7 -> v8 upgrade, so pre-v8 rollback cannot see the moved
// data on those prompts.
export function migrateGenParamsToAssets(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT id, parameters FROM prompts
       WHERE type = 'multimodal' AND parameters IS NOT NULL AND parameters != '{}'`,
    )
    .all() as { id: string; parameters: string }[];
  if (rows.length === 0) return;

  const getImages = db.prepare(
    `SELECT id, metadata FROM assets
     WHERE promptId = ? AND kind = 'image'
     ORDER BY sortOrder ASC, createdAt ASC`,
  );
  const updateAsset = db.prepare('UPDATE assets SET metadata = ? WHERE id = ?');
  const clearPrompt = db.prepare(`UPDATE prompts SET parameters = '{}' WHERE id = ?`);

  db.transaction(() => {
    for (const row of rows) {
      const images = getImages.all(row.id) as { id: string; metadata: string }[];
      if (images.length !== 1) continue;
      let parameters: unknown;
      try {
        parameters = JSON.parse(row.parameters) as unknown;
      } catch {
        continue;
      }
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
        continue;
      }
      let metadata: Record<string, unknown>;
      try {
        metadata = JSON.parse(images[0].metadata) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
      if (metadata.genParams !== undefined) continue;
      metadata.genParams = parameters;
      updateAsset.run(JSON.stringify(metadata), images[0].id);
      clearPrompt.run(row.id);
    }
  })();
}

// v14 sweep: finish what v8 started. For every prompt still carrying
// parameters: with images, the params move onto the first image (the one the
// entry was created with; an image that already has genParams is never
// overwritten); with zero images, the params are archived to
// data/parameters-archive-v14.json and the entry survives as a pure prompt.
// v15 then drops the column. Prompts whose parameters are already '{}' are
// not touched.
export function migrateGenParamsFinal(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT id, title, parameters FROM prompts
       WHERE parameters IS NOT NULL AND parameters != '{}'`,
    )
    .all() as { id: string; title: string; parameters: string }[];
  if (rows.length === 0) return;

  const getImages = db.prepare(
    `SELECT id, metadata FROM assets
     WHERE promptId = ? AND kind = 'image'
     ORDER BY sortOrder ASC, createdAt ASC`,
  );
  const updateAsset = db.prepare('UPDATE assets SET metadata = ? WHERE id = ?');

  const archivedAt = new Date().toISOString();
  const archived: { promptId: string; title: string; parameters: unknown; reason?: string; archivedAt: string }[] = [];

  db.transaction(() => {
    for (const row of rows) {
      let parameters: unknown;
      try {
        parameters = JSON.parse(row.parameters) as unknown;
      } catch {
        // 坏 JSON 的行也进存档(原文保留)——v15 删列后这是唯一副本。
        archived.push({
          promptId: row.id,
          title: row.title,
          parameters: row.parameters,
          reason: 'parameters is not valid JSON',
          archivedAt,
        });
        continue;
      }
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
        archived.push({
          promptId: row.id,
          title: row.title,
          parameters: row.parameters,
          reason: 'parameters is not a JSON object',
          archivedAt,
        });
        continue;
      }
      const images = getImages.all(row.id) as { id: string; metadata: string }[];
      if (images.length === 0) {
        archived.push({ promptId: row.id, title: row.title, parameters, archivedAt });
        continue;
      }
      let metadata: Record<string, unknown>;
      try {
        metadata = JSON.parse(images[0].metadata) as Record<string, unknown>;
      } catch {
        metadata = {};
      }
      if (metadata.genParams !== undefined) {
        archived.push({
          promptId: row.id,
          title: row.title,
          parameters,
          reason: 'first image already carries genParams',
          archivedAt,
        });
        continue;
      }
      metadata.genParams = parameters;
      updateAsset.run(JSON.stringify(metadata), images[0].id);
    }
  })();

  if (archived.length > 0) {
    const dest = path.join(resolveDataDir(), 'parameters-archive-v14.json');
    fs.writeFileSync(dest, JSON.stringify(archived, null, 2));
  }
}

export function createDb(): Database.Database {
  const dbPath = resolveDbPath();
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  migrate(db);

  return db;
}
