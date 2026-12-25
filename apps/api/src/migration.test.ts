import { test, beforeAll, afterAll, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createDb } from './db/index.js';

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-forge-migrate-'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function newDbPath(): string {
  // 每个库独占一个子目录:parameters-archive-v14.json 落在 DB 同目录,
  // 共享目录会让前一个测试的存档污染后一个的断言。
  const dir = fs.mkdtempSync(path.join(tmpDir, 'case-'));
  return path.join(dir, 'migrate.db');
}

// v8 那批单图搬运测试已随条目级 parameters 列一起退役:新库 v1→v15
// 一步到位,列不存在。v14/v15 的行为用「造一个 v13 生产库形态,再走
// createDb 升级」的完整真实路径来测。
function makeV13Db(): { dbPath: string; db: Database.Database } {
  const dbPath = newDbPath();
  process.env.DB_PATH = dbPath;
  const db = createDb(); // 建到 v15
  // 回拨成 v13 生产库形态:parameters 列在(isDefault 已在 v13 删掉)。
  db.prepare(
    "ALTER TABLE prompts ADD COLUMN parameters TEXT NOT NULL DEFAULT '{}'",
  ).run();
  db.pragma('user_version = 13');
  return { dbPath, db };
}

function insertPrompt(
  db: Database.Database,
  id: string,
  parameters: Record<string, string> | null,
  type = 'multimodal',
): void {
  const now = new Date().toISOString();
  if (parameters === null) {
    db.prepare(
      `INSERT INTO prompts
         (id, title, content, category, tags, variables, variablePools, isFavorite, type, createdAt, updatedAt)
       VALUES (?, 'title', 'content', 'general', '[]', '[]', '{}', 0, ?, ?, ?)`,
    ).run(id, type, now, now);
  } else {
    db.prepare(
      `INSERT INTO prompts
         (id, title, content, category, tags, variables, variablePools, isFavorite, type, parameters, createdAt, updatedAt)
       VALUES (?, 'title', 'content', 'general', '[]', '[]', '{}', 0, ?, ?, ?, ?)`,
    ).run(id, type, JSON.stringify(parameters), now, now);
  }
}

function insertAsset(
  db: Database.Database,
  id: string,
  promptId: string,
  metadata: Record<string, unknown>,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO assets
       (id, promptId, kind, fileName, storagePath, metadata, sortOrder, createdAt)
     VALUES (?, ?, 'image', 'img.png', ?, ?, 0, ?)`,
  ).run(id, promptId, `${promptId}/${id}.png`, JSON.stringify(metadata), now);
}

test('schema 到 v15,条目级 parameters 与 isDefault 列均已删除', () => {
  process.env.DB_PATH = newDbPath();
  const db = createDb();
  expect(db.pragma('user_version', { simple: true })).toBe(15);
  const columns = db.prepare('PRAGMA table_info(prompts)').all() as { name: string }[];
  expect(columns.some((c) => c.name === 'isDefault')).toBe(false);
  expect(columns.some((c) => c.name === 'parameters')).toBe(false);
  db.close();
});

test('v14→v15 升级:多图条目参数搬首图,零图与冲突参数进存档,列被删除', () => {
  const { dbPath, db } = makeV13Db();
  // p1:多图带参数 → 首图 a1 获得 genParams,a2 不动
  insertPrompt(db, 'p1', { model: 'Krea2', steps: '8' });
  insertAsset(db, 'a1', 'p1', { size: 1, mimeType: 'image/png' });
  insertAsset(db, 'a2', 'p1', { size: 2, mimeType: 'image/png' });
  // p2:零图带参数 → 进存档,条目保留
  insertPrompt(db, 'p2', { model: 'SDXL', steps: '30' });
  // p3:首图已有 genParams → 参数不覆盖,进存档
  insertPrompt(db, 'p3', { model: 'Old' });
  insertAsset(db, 'a3', 'p3', { genParams: { model: 'Existing' } });
  // p4:空参数条目 → 不动
  insertPrompt(db, 'p4', null);
  db.close();

  // 走真实升级路径(v13 → v15)
  process.env.DB_PATH = dbPath;
  const upgraded = createDb();
  expect(upgraded.pragma('user_version', { simple: true })).toBe(15);

  const a1 = upgraded
    .prepare('SELECT metadata FROM assets WHERE id = ?')
    .get('a1') as { metadata: string };
  expect(JSON.parse(a1.metadata).genParams).toEqual({ model: 'Krea2', steps: '8' });
  const a2 = upgraded
    .prepare('SELECT metadata FROM assets WHERE id = ?')
    .get('a2') as { metadata: string };
  expect(JSON.parse(a2.metadata)).not.toHaveProperty('genParams');
  const a3 = upgraded
    .prepare('SELECT metadata FROM assets WHERE id = ?')
    .get('a3') as { metadata: string };
  expect(JSON.parse(a3.metadata).genParams).toEqual({ model: 'Existing' });

  const columns = upgraded.prepare('PRAGMA table_info(prompts)').all() as { name: string }[];
  expect(columns.some((c) => c.name === 'parameters')).toBe(false);
  expect(upgraded.prepare('SELECT count(*) c FROM prompts WHERE id IN (?,?)').get('p1', 'p2') as { c: number }).toMatchObject({ c: 2 });

  // 存档:零图(p2)+ 首图已带参数(p3),p1/p4 不进存档
  const archivePath = path.join(path.dirname(dbPath), 'parameters-archive-v14.json');
  expect(fs.existsSync(archivePath)).toBe(true);
  const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as {
    promptId: string;
    reason?: string;
  }[];
  expect(archived.map((a) => a.promptId).sort()).toEqual(['p2', 'p3']);

  // 幂等:再次打开不再发生任何事(版本号挡住重跑)
  upgraded.close();
  const again = createDb();
  expect(again.pragma('user_version', { simple: true })).toBe(15);
  again.close();
});

test('v7 库全链升级:v8 搬单图,v14 收多图/零图,v15 删列', () => {
  // 覆盖 v8 的 migrateGenParamsToAssets 数据语义(此前只在空库上路过):
  // 造 v7 形态库(有 isDefault、无 variablePools/ext_dedupe/gen_jobs),
  // 走 createDb 全链到 v15。
  const dbPath = newDbPath();
  process.env.DB_PATH = dbPath;
  const db = createDb(); // 建满 v15
  db.exec(`
    ALTER TABLE prompts DROP COLUMN variablePools;
    ALTER TABLE prompts ADD COLUMN parameters TEXT NOT NULL DEFAULT '{}';
    ALTER TABLE prompts ADD COLUMN isDefault INTEGER NOT NULL DEFAULT 0;
    DROP TABLE ext_dedupe;
    DROP TABLE gen_jobs;
  `);
  db.pragma('user_version = 7');
  // v7 形态没有 variablePools 列,用 v7 版插入语句
  const now = new Date().toISOString();
  const ins7 = db.prepare(
    `INSERT INTO prompts
       (id, title, content, category, tags, variables, isFavorite, type, parameters, createdAt, updatedAt)
     VALUES (?, 'title', 'content', 'general', '[]', '[]', 0, 'multimodal', ?, ?, ?)`,
  );
  const P7 = (id: string, params: Record<string, string>) => ins7.run(id, JSON.stringify(params), now, now);
  // p8:单图带参数 → v8 搬进那张图并清条目
  P7('p8', { model: 'SDXL', steps: '30' });
  insertAsset(db, 'a8', 'p8', {});
  // p9:多图带参数 → v8 不动,v14 搬首图
  P7('p9', { model: 'Flux' });
  insertAsset(db, 'a9', 'p9', {});
  insertAsset(db, 'a10', 'p9', {});
  // p11:零图带参数 → v14 进存档
  P7('p11', { model: 'Old' });
  db.close();

  process.env.DB_PATH = dbPath;
  const upgraded = createDb();
  expect(upgraded.pragma('user_version', { simple: true })).toBe(15);
  const gp = (id: string) =>
    JSON.parse(
      (upgraded.prepare('SELECT metadata FROM assets WHERE id = ?').get(id) as { metadata: string }).metadata,
    ).genParams;
  expect(gp('a8')).toEqual({ model: 'SDXL', steps: '30' }); // v8 的功劳
  expect(gp('a9')).toEqual({ model: 'Flux' }); // v14 的功劳
  expect(gp('a10')).toBeUndefined();
  const columns = upgraded.prepare('PRAGMA table_info(prompts)').all() as { name: string }[];
  expect(columns.some((c) => c.name === 'parameters')).toBe(false);
  expect(columns.some((c) => c.name === 'isDefault')).toBe(false);
  const archivePath = path.join(path.dirname(dbPath), 'parameters-archive-v14.json');
  const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as { promptId: string }[];
  expect(archived.map((a) => a.promptId)).toEqual(['p11']);
  upgraded.close();
});

test('空参数与纯文字 v13 库升级:无存档文件,条目原样保留', () => {
  const { dbPath, db } = makeV13Db();
  insertPrompt(db, 'p9', null);
  insertPrompt(db, 'p10', null, 'text');
  db.close();

  process.env.DB_PATH = dbPath;
  const upgraded = createDb();
  const count = upgraded
    .prepare('SELECT count(*) c FROM prompts')
    .get() as { c: number };
  expect(count.c).toBe(2);
  upgraded.close();

  const archivePath = path.join(path.dirname(dbPath), 'parameters-archive-v14.json');
  expect(fs.existsSync(archivePath)).toBe(false);
});
