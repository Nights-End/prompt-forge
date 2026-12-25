import { test, beforeAll, afterAll, expect } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './app.js';

let server: Server;
let base: string;
let tmpDir: string;
let db: { close: () => void };

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-forge-'));
  process.env.DB_PATH = path.join(tmpDir, 'test.db');
  process.env.ASSET_DIR = path.join(tmpDir, 'uploads');
  process.env.PROVIDER_CONFIG_PATH = path.join(tmpDir, 'provider.json');
  process.env.WORKSHOP_CONFIG_PATH = path.join(tmpDir, 'workshop.json');
  process.env.PROMPTS_CONFIG_PATH = path.join(tmpDir, 'prompts.json');

  const app = createApp();
  db = (app as { locals: { db: { close: () => void } } }).locals.db;
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  server.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function json<T>(
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : (null as T);
  return { status: res.status, data };
}

test('health check', async () => {
  const { status, data } = await json<{ status: string }>('GET', '/api/health');
  expect(status).toBe(200);
  expect(data.status).toBe('ok');
});

test('create + list + variables', async () => {
  const { status, data } = await json('POST', '/api/prompts', {
    title: 'Email',
    content: 'Hi {name}, about {topic}.',
    category: 'writing',
    tags: ['email'],
  });
  expect(status).toBe(201);
  expect(data.variables).toEqual(['name', 'topic']);
  expect(data.type).toBe('multimodal');

  const list = await json('GET', '/api/prompts');
  expect(list.status).toBe(200);
  expect(list.data.length).toBe(1);
});

test('validation rejects missing fields', async () => {
  const { status } = await json('POST', '/api/prompts', { title: '' });
  expect(status).toBe(400);
});

test('validation rejects unknown type', async () => {
  const { status, data } = await json('POST', '/api/prompts', {
    title: 'Bad',
    content: 'x',
    type: 'video',
  });
  expect(status).toBe(400);
  expect(data.error).toContain('type');
});

test('render endpoint', async () => {
  const { status, data } = await json('POST', '/api/prompts/render', {
    content: 'Hi {name}',
    values: { name: 'World' },
  });
  expect(status).toBe(200);
  expect(data.rendered).toBe('Hi World');
  expect(data.assets).toEqual([]);
});

test('update + getById', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Draft',
    content: 'Hello {x}',
  });
  const id = created.data.id;

  const updated = await json('PUT', `/api/prompts/${id}`, {
    title: 'Draft v2',
    content: 'Hello {x} and {y}',
  });
  expect(updated.status).toBe(200);
  expect(updated.data.variables).toEqual(['x', 'y']);

  const got = await json('GET', `/api/prompts/${id}`);
  expect(got.data.title).toBe('Draft v2');
});

test('update preserves variable pools when omitted', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Pooled',
    content: 'Pick {style} in {scene}.',
    variablePools: {
      style: ['cyberpunk', 'steampunk', 'minimal'],
      scene: ['city night', 'desert noon'],
    },
  });
  expect(created.status).toBe(201);
  expect(created.data.variablePools.style).toEqual(['cyberpunk', 'steampunk', 'minimal']);

  const updated = await json('PUT', `/api/prompts/${created.data.id}`, {
    title: 'Pooled v2',
    content: 'Pick {style} in {scene}.',
  });
  expect(updated.status).toBe(200);
  expect(updated.data.variablePools.style).toEqual(['cyberpunk', 'steampunk', 'minimal']);
  expect(updated.data.variablePools.scene).toEqual(['city night', 'desert noon']);
});

test('batch render clamps count and caps total bytes', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Batch',
    content: 'Pick {style}.',
    variablePools: { style: ['a', 'b'] },
  });
  const id = created.data.id;

  const batch = await json('POST', '/api/prompts/render', { promptId: id, count: 3 });
  expect(batch.status).toBe(200);
  expect(batch.data.rendered).toHaveLength(3);

  const clamped = await json('POST', '/api/prompts/render', { promptId: id, count: 9999 });
  expect(clamped.status).toBe(200);
  expect(clamped.data.rendered).toHaveLength(100);

  const big = await json('POST', '/api/prompts', {
    title: 'Big',
    content: `Pick {style}. ${'x'.repeat(30_000)}`,
    variablePools: { style: ['a', 'b'] },
  });
  const capped = await json('POST', '/api/prompts/render', {
    promptId: big.data.id,
    count: 100,
  });
  expect(capped.status).toBe(400);
});

test('search by query', async () => {
  await json('POST', '/api/prompts', {
    title: 'UniqueMarketingPhrase',
    content: 'Something unique',
  });
  const { data } = await json('GET', '/api/prompts?q=UniqueMarketingPhrase');
  expect(data.length).toBe(1);
  expect(data[0].title).toBe('UniqueMarketingPhrase');
});

test('export json + import roundtrip', async () => {
  const exported = await json('GET', '/api/export?format=json');
  expect(exported.data.prompts.length).toBeGreaterThanOrEqual(1);

  const { status, data } = await json('POST', '/api/import', {
    prompts: [{ title: 'Imported', content: 'Imported {z}' }],
  });
  expect(status).toBe(201);
  expect(data.imported).toBe(1);
  expect(data.skipped).toBe(0);
});

test('partial update preserves unmodified metadata', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Meta Prompt',
    content: 'Hello {name}',
    category: 'writing',
    tags: ['a', 'b'],
    description: 'keep me',
    isFavorite: true,
  });
  const id = created.data.id;

  const updated = await json('PUT', `/api/prompts/${id}`, {
    title: 'Meta Prompt v2',
    content: 'Hello {name}',
  });
  expect(updated.data.category).toBe('writing');
  expect(updated.data.tags).toEqual(['a', 'b']);
  expect(updated.data.description).toBe('keep me');
  expect(updated.data.isFavorite).toBe(true);
});

test('prompt generation parameters are ignored: the field is deprecated', async () => {
  // 条目级 parameters 已废弃(参数只住图级 assets.metadata.genParams):
  // 请求里带 parameters 不报错,但也不再持久化到条目上。
  const created = await json('POST', '/api/prompts', {
    title: 'Param Text',
    content: 'x',
    type: 'text',
    parameters: { model: 'SDXL', steps: '30' },
  });
  expect(created.status).toBe(201);
  expect(created.data.parameters).toBeUndefined();

  const fetched = await json('GET', `/api/prompts/${created.data.id}`);
  expect(fetched.data.parameters).toBeUndefined();
});

test('delete', async () => {
  const created = await json('POST', '/api/prompts', { title: 'Temp', content: 'x' });
  const id = created.data.id;
  const del = await fetch(`${base}/api/prompts/${id}`, { method: 'DELETE' });
  expect(del.status).toBe(204);

  const missing = await json('GET', `/api/prompts/${id}`);
  expect(missing.status).toBe(404);
});

test('default category applies to create and explicit category wins', async () => {
  const noDefault = await json('POST', '/api/prompts', {
    title: 'No Category',
    content: 'x',
  });
  expect(noDefault.data.category).toBe('general');

  const saved = await json('PUT', '/api/settings/prompts', {
    defaultCategory: 'NSFW',
  });
  expect(saved.status).toBe(200);
  expect(saved.data.defaultCategory).toBe('NSFW');

  const withDefault = await json('POST', '/api/prompts', {
    title: 'Uses Default',
    content: 'x',
  });
  expect(withDefault.data.category).toBe('NSFW');

  const explicit = await json('POST', '/api/prompts', {
    title: 'Explicit Category',
    content: 'x',
    category: 'writing',
  });
  expect(explicit.data.category).toBe('writing');

  const cleared = await json('PUT', '/api/settings/prompts', {
    defaultCategory: '',
  });
  expect(cleared.status).toBe(200);
  const afterClear = await json('POST', '/api/prompts', {
    title: 'After Clear',
    content: 'x',
  });
  expect(afterClear.data.category).toBe('general');
});

test('create prompt with variablePools', async () => {
  const { status, data } = await json('POST', '/api/prompts', {
    title: 'Pool Test',
    content: 'A {subject} in {style}',
    variablePools: {
      subject: ['cat', 'dog', 'fox'],
      style: ['watercolor', 'oil painting', 'pixel art'],
    },
  });
  expect(status).toBe(201);
  expect(data.variablePools).toEqual({
    subject: ['cat', 'dog', 'fox'],
    style: ['watercolor', 'oil painting', 'pixel art'],
  });

  const got = await json('GET', `/api/prompts/${data.id}`);
  expect(got.data.variablePools).toEqual({
    subject: ['cat', 'dog', 'fox'],
    style: ['watercolor', 'oil painting', 'pixel art'],
  });
});

test('render batch with variablePools', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Batch Render',
    content: 'A {subject} in {style} style',
    variablePools: {
      subject: ['cat', 'dog'],
      style: ['watercolor', 'oil painting'],
    },
  });

  const { status, data } = await json('POST', '/api/prompts/render', {
    promptId: created.data.id,
    count: 5,
  });
  expect(status).toBe(200);
  expect(Array.isArray(data.rendered)).toBe(true);
  expect(data.rendered.length).toBe(5);
  for (const text of data.rendered) {
    expect(typeof text).toBe('string');
    expect(text).not.toContain('{subject}');
    expect(text).not.toContain('{style}');
  }
});

test('render batch without pools returns single string', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'No Pool',
    content: 'Hello {name}',
  });

  const { status, data } = await json('POST', '/api/prompts/render', {
    promptId: created.data.id,
    count: 10,
  });
  expect(status).toBe(200);
  expect(typeof data.rendered).toBe('string');
  expect(data.rendered).toContain('{name}');
});

test('render batch with insufficient pool entries filtered', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Filtered Pool',
    content: 'A {subject} in {style}',
    variablePools: {
      subject: ['cat'],
      style: ['watercolor', 'oil painting'],
    },
  });
  expect(created.data.variablePools).toEqual({
    style: ['watercolor', 'oil painting'],
  });
});

test('export json + import roundtrip preserves variablePools', async () => {
  await json('POST', '/api/prompts', {
    title: 'Pool Export',
    content: 'A {mood} landscape',
    variablePools: { mood: ['serene', 'stormy', 'misty'] },
  });

  const exported = await json('GET', '/api/export?format=json');
  const poolPrompt = exported.data.prompts.find((p: { title: string }) => p.title === 'Pool Export');
  expect(poolPrompt).toBeTruthy();
  expect(poolPrompt.variablePools).toEqual({ mood: ['serene', 'stormy', 'misty'] });

  const { status, data } = await json('POST', '/api/import', {
    prompts: [
      {
        title: 'Reimported Pool',
        content: 'A {color} {shape}',
        variablePools: { color: ['red', 'blue'], shape: ['circle', 'square'] },
      },
    ],
  });
  expect(status).toBe(201);
  expect(data.imported).toBe(1);

  const list = await json('GET', '/api/prompts?q=Reimported+Pool');
  expect(list.data.length).toBe(1);
  expect(list.data[0].variablePools).toEqual({
    color: ['red', 'blue'],
    shape: ['circle', 'square'],
  });
});

test('meta tags aggregates unique tags across prompts', async () => {
  await json('POST', '/api/prompts', {
    title: 'Tagged A',
    content: 'x',
    tags: ['cyberpunk', 'neon', 'night'],
  });
  await json('POST', '/api/prompts', {
    title: 'Tagged B',
    content: 'y',
    tags: ['cyberpunk', 'steampunk'],
  });

  const { status, data } = await json<string[]>('GET', '/api/meta/tags');
  expect(status).toBe(200);
  const set = new Set(data);
  expect(set.has('cyberpunk')).toBe(true);
  expect(set.has('neon')).toBe(true);
  expect(set.has('steampunk')).toBe(true);
  expect(data).toHaveLength(set.size);
});

test('generate-tags rejects prompts without images', async () => {
  const created = await json('POST', '/api/prompts', { title: 'NoImg', content: 'x' });
  const { status, data } = await json('POST', `/api/prompts/${created.data.id}/generate-tags`);
  expect(status).toBe(400);
  expect(data.error).toContain('no image assets');
});

test('templatize rejects without configured provider', async () => {
  fs.writeFileSync(
    path.join(tmpDir, 'provider.json'),
    JSON.stringify({
      cloud: { kind: 'openai-compatible', baseUrl: '', model: '' },
      local: { kind: 'ollama', baseUrl: '', model: '' },
    }),
  );
  const created = await json('POST', '/api/prompts', { title: 'Tpl', content: 'a cat in rain' });
  const { status, data } = await json('POST', `/api/prompts/${created.data.id}/templatize`);
  expect(status).toBe(400);
  expect(data.error).toContain('no LLM provider');
});

test('templatize rejects oversized content', async () => {
  const created = await json('POST', '/api/prompts', {
    title: 'Long',
    content: 'x'.repeat(9000),
  });
  const { status, data } = await json('POST', `/api/prompts/${created.data.id}/templatize`);
  expect(status).toBe(400);
  expect(data.error).toContain('must be at most');
});

test('templatize parses model output into template + variables', async () => {
  fs.writeFileSync(
    path.join(tmpDir, 'provider.json'),
    JSON.stringify({
      cloud: {
        kind: 'openai-compatible',
        baseUrl: 'http://mock-llm',
        model: 'mock-model',
        apiKey: 'mock-key',
      },
      local: { kind: 'ollama', baseUrl: '', model: '' },
    }),
  );
  const mockFetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content:
                '```json\n{"template": "a {风格} of {主体} in {场景}", ' +
                '"variables": [' +
                '{"name": "风格", "values": ["cyberpunk", "steampunk", "minimal"]}, ' +
                '{"name": "主体", "values": ["cat", "wolf", "fox"]}, ' +
                '{"name": "场景", "values": ["neon rain", "desert noon", "snow night"]}' +
                ']}\n```',
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

  const app = createApp({ fetchImpl: mockFetch });
  const server2 = app.listen(0);
  await new Promise((resolve) => server2.once('listening', resolve));
  const addr2 = server2.address() as AddressInfo;
  const base2 = `http://127.0.0.1:${addr2.port}`;

  try {
    const created = await (async () => {
      const res = await fetch(`${base2}/api/prompts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Tpl2', content: 'a cyberpunk cat in neon rain' }),
      });
      return (await res.json()) as { id: string };
    })();

    const res = await fetch(`${base2}/api/prompts/${created.id}/templatize`, {
      method: 'POST',
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      template: string;
      variables: { name: string; values: string[] }[];
    };
    expect(data.template).toContain('{风格}');
    expect(data.variables.length).toBe(3);
    expect(data.variables[0].values[0]).toBe('cyberpunk');
  } finally {
    server2.close();
    (app.locals.db as { close: () => void }).close();
  }
});

test('同毫秒创建的条目按 id 次键排序,分页不重不漏', async () => {
  // 直接写库,保证三条 createdAt 完全相同 —— 导入脚本的真实形态。
  const raw = db as unknown as {
    prepare: (sql: string) => { run: (...args: unknown[]) => void };
  };
  const now = new Date().toISOString();
  const insert = raw.prepare(
    `INSERT INTO prompts
       (id, title, content, category, tags, variables, isFavorite, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const id of ['tie-a', 'tie-b', 'tie-c']) {
    insert.run(id, id, 'x', 'tie', '[]', '[]', 0, now, now);
  }

  const page1 = await json<{ id: string }[]>('GET', '/api/prompts?category=tie&limit=2');
  const page2 = await json<{ id: string }[]>('GET', '/api/prompts?category=tie&limit=2&offset=2');
  const ids = [...page1.data, ...page2.data].map((p) => p.id);
  expect(ids).toEqual(['tie-c', 'tie-b', 'tie-a']);
});

test('搜索把 % 和 _ 当字面量', async () => {
  await json('POST', '/api/prompts', {
    title: '100% cotton',
    content: 'alpha_beta',
    category: 'literal',
  });

  const pct = await json<{ title: string }[]>('GET', '/api/prompts?q=100%25');
  expect(pct.data.map((p) => p.title)).toContain('100% cotton');

  const exact = await json<{ content: string }[]>('GET', '/api/prompts?q=alpha_beta');
  expect(exact.data).toHaveLength(1);

  // `_` must not act as "any single character".
  const anyChar = await json<{ title: string; content: string; description?: string }[]>(
    'GET',
    '/api/prompts?q=_',
  );
  expect(
    anyChar.data.every((p) =>
      `${p.title}${p.content}${p.description ?? ''}`.includes('_'),
    ),
  ).toBe(true);
});

test('hasVideo 只筛含 video 资产的条目', async () => {
  // category=vid 隔离,不受其他用例的数据影响。
  const a = await json<{ id: string }>('POST', '/api/prompts', {
    title: 'HasVideo', content: 'with clip', category: 'vid',
  });
  const b = await json<{ id: string }>('POST', '/api/prompts', {
    title: 'ImageOnly', content: 'image only', category: 'vid',
  });
  const c = await json<{ id: string }>('POST', '/api/prompts', {
    title: 'TextOnly', content: 'text only', category: 'vid',
  });
  expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);

  // 直接写库造 video 资产:上传路线的 kindFromMime 把 mp4 归 file,
  // 库里 kind='video' 只来自 i2v 生成线,过滤器以它为准。
  const raw = db as unknown as {
    prepare: (sql: string) => { run: (...args: unknown[]) => void };
  };
  const now = new Date().toISOString();
  const insertAsset = raw.prepare(
    `INSERT INTO assets (id, promptId, kind, fileName, storagePath, metadata, createdAt)
     VALUES (?, ?, ?, ?, ?, '{}', ?)`,
  );
  insertAsset.run('vid-asset-1', a.data.id, 'video', 'clip.mp4', 'x/clip.mp4', now);
  insertAsset.run('img-asset-1', b.data.id, 'image', 'img.png', 'x/img.png', now);

  const only = await json<{ id: string }[]>(
    'GET',
    '/api/prompts?category=vid&hasVideo=true',
  );
  expect(only.data.map((p) => p.id)).toEqual([a.data.id]);

  const all = await json<{ id: string }[]>('GET', '/api/prompts?category=vid');
  expect(all.data.length).toBe(3);
});

test('坏 JSON 返回 400,不泄露内部错误', async () => {
  const res = await fetch(`${base}/api/prompts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  expect(res.status).toBe(400);
  const data = (await res.json()) as { error: string };
  expect(data.error.toLowerCase()).not.toContain('sqlite');
});
