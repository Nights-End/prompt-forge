import { test, beforeAll, afterAll, expect } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../app.js';

// ---- fake ComfyUI(文生图形态)-------------------------------------------
// 与 i2v 测试同套路:进程内 HTTP 替身,外加 /object_info/UNETLoader 与 png /view。

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const comfy = {
  submitted: [] as { prompt_id: string; graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> }[],
  history: new Map<string, unknown>(),
  reachable: true,
  rejectPrompt: false,
  models: ['Krea2\\Muse By Stable Yogi Krea2 V4.0 Extended CIV fp8-scaled C86.safetensors', 'Krea2\\Other.safetensors'],
};

function startFakeComfy(): Promise<{ url: string; close: () => void }> {
  const http = require('node:http') as typeof import('node:http');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (!comfy.reachable) {
      res.statusCode = 503;
      res.end('down');
      return;
    }
    if (url.pathname === '/system_stats') {
      res.end('{}');
      return;
    }
    if (url.pathname === '/object_info/UNETLoader') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ UNETLoader: { input: { required: { unet_name: [comfy.models, { tooltip: '' }] } } } }));
      return;
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (comfy.rejectPrompt) {
          res.statusCode = 400;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { type: 'prompt_validation', message: 'sampler not found' } }));
          return;
        }
        const parsed = JSON.parse(body) as {
          prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
        };
        const prompt_id = `fake-${comfy.submitted.length + 1}`;
        comfy.submitted.push({ prompt_id, graph: parsed.prompt });
        comfy.history.set(prompt_id, {}); // queued
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ prompt_id, number: comfy.submitted.length }));
      });
      return;
    }
    const histMatch = url.pathname.match(/^\/history\/(.+)$/);
    if (histMatch && req.method === 'GET') {
      const id = histMatch[1];
      const entry = comfy.history.get(id);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(entry ? { [id]: entry } : {}));
      return;
    }
    if (url.pathname === '/queue' && req.method === 'GET') {
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (url.pathname === '/view') {
      const fname = url.searchParams.get('filename') ?? '';
      const isPng = fname.endsWith('.png');
      res.setHeader('content-type', isPng ? 'image/png' : 'video/mp4');
      res.end(isPng ? pngBytes : Buffer.from('x'));
      return;
    }
    if (url.pathname === '/queue' && req.method === 'POST') {
      res.end('{}');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => server.close() });
    });
  });
}

let forge: Server;
let forgeBase: string;
let tmpDir: string;
let dbHandle: { close: () => void };
let comfySrv: { url: string; close: () => void };

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-t2i-'));
  process.env.DB_PATH = path.join(tmpDir, 'test.db');
  process.env.ASSET_DIR = path.join(tmpDir, 'uploads');
  process.env.PROVIDER_CONFIG_PATH = path.join(tmpDir, 'provider.json');
  process.env.WORKSHOP_CONFIG_PATH = path.join(tmpDir, 'workshop.json');
  process.env.PROMPTS_CONFIG_PATH = path.join(tmpDir, 'prompts.json');

  comfySrv = await startFakeComfy();
  process.env.COMFY_URL = comfySrv.url;

  const app = createApp();
  dbHandle = (app as { locals: { db: { close: () => void } } }).locals.db;
  forge = app.listen(0);
  await new Promise((resolve) => forge.once('listening', resolve));
  forgeBase = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
});

afterAll(async () => {
  forge.close();
  dbHandle.close();
  comfySrv.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function json<T>(
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${forgeBase}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? (JSON.parse(text) as T) : (null as T) };
}

async function seedPrompt(content = 'A young woman standing in front of a mirror, soft light.'): Promise<string> {
  const created = await json<{ id: string }>('POST', '/api/prompts', {
    title: 't2i test',
    content,
    category: 't2i',
    parameters: { model: 'Krea2\\Other.safetensors', steps: '8', cfg: '1.0' },
  });
  return created.data.id;
}

interface JobView {
  id: string;
  status: string;
  error: string | null;
  outputAssetId: string | null;
  promptId: string;
  kind: string;
  params?: Record<string, unknown> | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => Promise<JobView | null>, timeoutMs = 15_000): Promise<JobView | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await sleep(250);
  }
  return null;
}

test('t2i 全链路:提交 → 轮询 → png 回收入库为 image 资产,挂回原条目', async () => {
  const promptId = await seedPrompt();
  const start = await json<JobView>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'A young woman standing in front of a mirror, soft light.',
    params: { seed: 12345, steps: 6, model: 'Krea2\\Other.safetensors' },
  });
  expect(start.status).toBe(201);
  expect(start.data.kind).toBe('t2i');
  expect(start.data.promptId).toBe(promptId); // 正文未改 → 挂回原条目
  expect(start.data.params?.content).toBe('A young woman standing in front of a mirror, soft light.');

  // 轮询首拍提交
  const submitted = await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return comfy.submitted.length > 0 ? job.data : null;
  });
  expect(submitted).not.toBeNull();

  // 图必须是 11 节点 Krea2 模板,组装口径含 nsfw 前缀与质量尾巴
  const graph = comfy.submitted[0].graph;
  expect(Object.keys(graph).length).toBe(11);
  expect(graph['6']?.inputs.text).toBe(
    'nsfw , A young woman standing in front of a mirror, soft light., best quality, amazing quality, very aesthetic, absurdres',
  );
  expect(graph['1']?.inputs.unet_name).toBe('Krea2\\Other.safetensors');
  expect(graph['8']?.inputs.steps).toBe(6);
  expect(graph['8']?.inputs.seed).toBe(12345);
  // 节点引用必须是 [id, slot] 数组
  expect(graph['8']?.inputs.model).toEqual(['4', 0]);

  // fake comfy 完成出图
  comfy.history.set(comfy.submitted[0].prompt_id, {
    status: { status_str: 'success', completed: true },
    outputs: { '11': { images: [{ filename: 'out.png', subfolder: 'forge-t2i' }] } },
  });

  const done = await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return job.data.status === 'success' ? job.data : null;
  });
  expect(done).not.toBeNull();
  expect(done?.outputAssetId).toBeTruthy();

  // image 资产挂原条目,metadata.genParams 是展示口径(无 content,键名对齐酒馆线)
  const assets = await json<{ id: string; kind: string; metadata?: Record<string, unknown> }[]>(
    'GET',
    `/api/prompts/${promptId}/assets`,
  );
  const img = assets.data.find((a) => a.id === done?.outputAssetId);
  expect(img?.kind).toBe('image');
  const gp = (img?.metadata?.genParams ?? {}) as Record<string, unknown>;
  expect(gp).toMatchObject({ seed: '12345', steps: '6', model: 'Krea2\\Other.safetensors' });
  expect('content' in gp).toBe(false);
  expect('unetName' in gp).toBe(false);
  expect('samplerName' in gp).toBe(false);
  // 文件真实落盘(1x1 png)
  const fileRes = await fetch(`${forgeBase}/api/assets/${done?.outputAssetId}/file`);
  expect(fileRes.status).toBe(200);
  expect((await fileRes.arrayBuffer()).byteLength).toBe(pngBytes.length);
}, 20_000);

test('改正文 → 新建条目,图级 genParams 记 remixOf,原条目不动', async () => {
  const original = await seedPrompt('Original body for remix test.');
  const start = await json<JobView>('POST', `/api/gen/prompts/${original}/regenerate`, {
    content: 'Edited body for remix test.',
    params: { seed: 42 },
  });
  expect(start.status).toBe(201);
  const newId = start.data.promptId;
  expect(newId).not.toBe(original);

  const newPrompt = await json<{ content: string; title: string }>(
    'GET',
    `/api/prompts/${newId}`,
  );
  expect(newPrompt.data.content).toBe('Edited body for remix test.');
  expect(newPrompt.data.title).toContain('重生成');

  const oldPrompt = await json<{ content: string }>('GET', `/api/prompts/${original}`);
  expect(oldPrompt.data.content).toBe('Original body for remix test.');

  // 完成后图挂新条目
  await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return comfy.submitted.length > 1 ? job.data : null;
  });
  comfy.history.set(comfy.submitted[comfy.submitted.length - 1].prompt_id, {
    status: { status_str: 'success', completed: true },
    outputs: { '11': { images: [{ filename: 'remix.png', subfolder: '' }] } },
  });
  const done = await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return job.data.status === 'success' ? job.data : null;
  });
  expect(done).not.toBeNull();
  const assets = await json<{ id: string; promptId: string; metadata?: Record<string, unknown> }[]>(
    'GET',
    `/api/prompts/${newId}/assets`,
  );
  expect(assets.data.some((a) => a.id === done?.outputAssetId)).toBe(true);
  // remixOf 随 job.params 落到生成图的 genParams(条目级 parameters 已废弃)
  const remixImg = assets.data.find((a) => a.id === done?.outputAssetId);
  expect((remixImg?.metadata?.genParams as Record<string, unknown> | undefined)?.remixOf).toBe(original);
}, 20_000);

test('模型列表:/models 返回 object_info 枚举', async () => {
  const res = await json<{ comfyReachable: boolean; models: string[] }>('GET', '/api/gen/models');
  expect(res.status).toBe(200);
  expect(res.data.comfyReachable).toBe(true);
  expect(res.data.models).toContain('Krea2\\Other.safetensors');
});

test('content 缺失 → 400', async () => {
  const promptId = await seedPrompt();
  const res = await json<{ error: string }>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    params: { seed: 1 },
  });
  expect(res.status).toBe(400);
});

test('ComfyUI 不可达 → 503 不建僵尸任务', async () => {
  const promptId = await seedPrompt();
  comfy.reachable = false;
  const res = await json<{ error: string }>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'unreachable test',
  });
  expect(res.status).toBe(503);
  comfy.reachable = true;
});

test('同条目 active 任务去重 → 200 复用', async () => {
  const promptId = await seedPrompt('dedupe test body.');
  const first = await json<JobView>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'dedupe test body.',
  });
  expect(first.status).toBe(201);
  const second = await json<JobView>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'dedupe test body.',
  });
  expect(second.status).toBe(200);
  expect(second.data.id).toBe(first.data.id);
});

test('实修坑:sampler 拼接字段(er_sde/beta)拆开 + content 已带 nsfw 前缀不双叠', async () => {
  const promptId = await seedPrompt('nsfw , Prefixed body test.');
  const start = await json<JobView>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'nsfw , Prefixed body test.',
    params: { sampler: 'er_sde/beta', seed: 7 },
  });
  expect(start.status).toBe(201);
  const submittedCount = comfy.submitted.length;
  const submitted = await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return comfy.submitted.length > submittedCount ? job.data : null;
  });
  expect(submitted).not.toBeNull();
  const graph = comfy.submitted[comfy.submitted.length - 1].graph;
  expect(graph['8']?.inputs.sampler_name).toBe('er_sde');
  expect(graph['8']?.inputs.scheduler).toBe('beta');
  expect(graph['6']?.inputs.text).toBe(
    'nsfw , Prefixed body test., best quality, amazing quality, very aesthetic, absurdres',
  );
  // 完成 fake 任务避免影响后续用例
  comfy.history.set(comfy.submitted[comfy.submitted.length - 1].prompt_id, {
    status: { status_str: 'success', completed: true },
    outputs: { '11': { images: [{ filename: 'fixed.png', subfolder: '' }] } },
  });
  await waitFor(async () => {
    const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
    return job.data.status === 'success' ? job.data : null;
  });
}, 20_000);

test('实修坑:提交被 ComfyUI 4xx 拒 → job 直接 failed,不死循环 pending', async () => {
  const promptId = await seedPrompt('reject test body.');
  comfy.rejectPrompt = true;
  const start = await json<JobView>('POST', `/api/gen/prompts/${promptId}/regenerate`, {
    content: 'reject test body.',
  });
  expect(start.status).toBe(201);
  // 等 >2 个轮询周期(5s/拍):4xx 必须落 failed,而不是每次重试都 400
  await sleep(11_000);
  const job = await json<JobView>('GET', `/api/gen/jobs/${start.data.id}`);
  expect(job.data.status).toBe('failed');
  expect(job.data.error).toContain('400');
  comfy.rejectPrompt = false;
}, 25_000);
