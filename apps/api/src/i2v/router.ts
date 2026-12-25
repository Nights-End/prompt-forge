import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { PromptRepository } from '../db/prompts.js';
import type { AssetRepository } from '../db/assets.js';
import type { GenJobRepository, GenJob } from '../db/genJobs.js';
import { ComfyClient } from './comfyClient.js';
import { buildT2iGraph, splitSampler, type T2iParams } from '../t2i/template.js';
import {
  buildI2vGraph,
  POLL_INTERVAL_MS,
  STALE_PENDING_MS,
  MAX_ACTIVE_JOBS,
} from './template.js';
import { storagePathToFs } from '../uploads.js';
import { loadComfyConfig, resolveComfyOutputDir } from '../comfy/config.js';
import {
  cleanComfyOutput,
  getComfyOutputStats,
  removeComfyOutputFiles,
} from '../comfy/output.js';

export interface GenJobView {
  id: string;
  promptId: string;
  sourceAssetId: string;
  status: GenJob['status'];
  error: string | null;
  outputAssetId: string | null;
  kind: GenJob['kind'];
  /** t2i:本次提交的正文与采样参数 */
  params?: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  /** 队列信息(有 ComfyUI 时) */
  queue?: { running: number; pending: number };
}

function toView(job: GenJob, queue?: { running: number; pending: number }): GenJobView {
  return {
    id: job.id,
    promptId: job.promptId,
    sourceAssetId: job.sourceAssetId,
    status: job.status,
    error: job.error,
    outputAssetId: job.outputAssetId,
    kind: job.kind,
    params: job.params,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    queue,
  };
}

export function createGenRouter(
  repo: PromptRepository,
  assetRepo: AssetRepository,
  jobRepo: GenJobRepository,
  uploadsDir: string,
): Router {
  const router = Router();
  const comfy = new ComfyClient(process.env.COMFY_URL ?? 'http://127.0.0.1:8188');

  // ---- poll loop -------------------------------------------------------
  // One interval for the whole process. Each tick advances every active job.
  let pollStarted = false;
  function ensurePolling() {
    if (pollStarted) return;
    pollStarted = true;
    const timer = setInterval(() => void tick(), POLL_INTERVAL_MS);
    timer.unref?.();
  }

  // A tick can take longer than POLL_INTERVAL_MS (a submit is an upload plus a
  // /prompt call; a poll is history + queue). Without these guards the next
  // interval fires mid-tick and the same job is advanced twice: both reads see
  // `comfyPromptId === null` and both submit, spending GPU twice and writing two
  // output assets for one job. `ticking` serialises ticks; `inFlight` also
  // covers the direct advance() call made by the create routes.
  let ticking = false;
  const inFlight = new Set<string>();

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const job of jobRepo.listActive()) {
        if (inFlight.has(job.id)) continue;
        await advanceSafely(job);
      }
    } finally {
      ticking = false;
    }
  }

  async function advanceSafely(job: GenJob) {
    if (inFlight.has(job.id)) return;
    inFlight.add(job.id);
    try {
      await advance(job);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[gen] advance error:', msg);
      // A cancel that landed while this tick was in flight must win over the
      // error bookkeeping below.
      if (jobRepo.getById(job.id)?.status === 'cancelled') return;
      // 4xx 是永久性拒绝(校验失败/文件不存在),重试永远同错 → 直接 failed。
      // 网络异常/5xx 才当 ComfyUI 暂时不可达,保持 pending 等 5s 重试。
      const status = (e as { status?: number }).status;
      const permanent = typeof status === 'number' && status >= 400 && status < 500;
      if (permanent) {
        jobRepo.update(job.id, { status: 'failed', error: msg });
      } else {
        // Don't touch updatedAt here: it is the stale clock, and refreshing it
        // on every retry would keep a permanently unreachable job alive forever.
        jobRepo.setError(job.id, msg);
      }
    } finally {
      inFlight.delete(job.id);
    }
  }

  async function advance(job: GenJob) {
    // A cancel can land while this tick is already in flight. Re-read before
    // any state write so cancelled never flips back to success/failed.
    if (jobRepo.getById(job.id)?.status === 'cancelled') return;
    if (!job.comfyPromptId) {
      // Jobs that can never be submitted used to retry forever and hold a
      // MAX_ACTIVE_JOBS slot. Give them the same grace period, measured from
      // creation because they never got a successful updatedAt.
      if (Date.now() - Date.parse(job.createdAt) > STALE_PENDING_MS) {
        jobRepo.update(job.id, {
          status: 'failed',
          error: 'could not submit to ComfyUI (timed out)',
        });
        return;
      }
      // Not yet submitted — submit now (covers both fresh jobs and jobs that
      // survived a restart without ever reaching ComfyUI).
      await submitJob(job);
      return;
    }
    const entry = await comfy.history(job.comfyPromptId);
    if (!entry) {
      // history 只含执行完的任务;排队/执行中的要查 /queue。
      // 在队列里 ≠ ComfyUI 重启丢了,不能判 stale。
      const q = await comfy.queue().catch(() => undefined);
      if (q?.ids.includes(job.comfyPromptId)) return;
      maybeStale(job);
      return;
    }
    const statusStr = entry.status?.status_str ?? '';
    if (statusStr === 'error') {
      jobRepo.update(job.id, { status: 'failed', error: 'ComfyUI execution error' });
      return;
    }
    if (!entry.status?.completed) return; // still queued/running
    if (job.kind === 't2i') {
      // t2i: collect the png from the first node with an image output.
      for (const output of Object.values(entry.outputs ?? {})) {
        const img = output.images?.[0];
        if (!img) continue;
        const { bytes, mime } = await comfy.fetchOutput(img.subfolder, img.filename);
        if (jobRepo.getById(job.id)?.status === 'cancelled') return;
        const asset = await persistImage(job, img.filename, bytes, mime);
        cleanComfyOriginals(job, img.subfolder);
        jobRepo.update(job.id, { status: 'success', outputAssetId: asset.id, error: null });
        return;
      }
      jobRepo.update(job.id, { status: 'failed', error: 'no image output' });
      return;
    }
    // i2v: collect the mp4 from the first node with a gif/video output.
    for (const output of Object.values(entry.outputs ?? {})) {
      const gif = output.gifs?.[0];
      if (!gif) continue;
      const { bytes, mime } = await comfy.fetchOutput(gif.subfolder, gif.filename);
      if (jobRepo.getById(job.id)?.status === 'cancelled') return;
      const asset = await persistVideo(job, gif.filename, bytes, mime);
      cleanComfyOriginals(job, gif.subfolder);
      jobRepo.update(job.id, { status: 'success', outputAssetId: asset.id, error: null });
      return;
    }
    // Completed but no video output — treat as failure with a clear reason.
    jobRepo.update(job.id, { status: 'failed', error: 'no video output' });
  }

  function maybeStale(job: GenJob) {
    // 年龄从 updatedAt 算(≈最后一次提交成功/状态写入的时刻),不是 createdAt:
    // 任务创建和提交之间可能隔很久(重试死循环/排队),用 createdAt 会把
    // 还活着的任务误判枪毙(2026-12-06 实案:01:03 创建 01:10 提交,02:09 被杀,
    // 而 ComfyUI 侧任务 success 出图了没收)。
    const age = Date.now() - Date.parse(job.updatedAt);
    if (age > STALE_PENDING_MS) {
      jobRepo.update(job.id, {
        status: 'failed',
        error: 'ComfyUI has no record of this job (restarted?)',
      });
    }
  }

  async function submitJob(job: GenJob) {
    if (job.kind === 't2i') {
      // t2i params carry everything (content may differ from prompt.content).
      const p = job.params as T2iParams | null;
      if (!p || typeof p.content !== 'string' || !p.content.trim()) {
        jobRepo.update(job.id, { status: 'failed', error: 'job params missing content' });
        return;
      }
      // 旧 job 的 params 可能存着 'er_sde/beta' 拼接值,提交前拆开
      const fixed = splitSampler(p.samplerName);
      const graph = buildT2iGraph(
        { ...p, samplerName: fixed.sampler, scheduler: p.scheduler ?? fixed.scheduler },
        `forge-t2i/${job.id.slice(0, 8)}`,
      );
      const submitted = await comfy.submit(graph);
      jobRepo.update(job.id, { comfyPromptId: submitted.promptId, status: 'running' });
      return;
    }
    const prompt = repo.getById(job.promptId);
    const asset = assetRepo.getById(job.sourceAssetId);
    if (!prompt || !asset || asset.promptId !== prompt.id) {
      jobRepo.update(job.id, { status: 'failed', error: 'source prompt or asset missing' });
      return;
    }
    const src = storagePathToFs(uploadsDir, asset.storagePath);
    if (!fs.existsSync(src)) {
      jobRepo.update(job.id, { status: 'failed', error: 'source image file missing' });
      return;
    }
    // Upload the first frame under a stable, collision-free name.
    const ext = normalizeExt(path.extname(asset.fileName));
    const comfyName = `forge-${asset.id}${ext}`;
    const uploaded = await comfy.uploadImage(
      comfyName,
      new Uint8Array(fs.readFileSync(src)),
      (asset.metadata?.mimeType as string | undefined) ?? guessMime(ext),
    );
    const storedSeed = (job.params as { seed?: unknown } | null)?.seed;
    const seed =
      typeof storedSeed === 'number' && Number.isSafeInteger(storedSeed) && storedSeed >= 0
        ? storedSeed
        : makeSeed();
    const graph = buildI2vGraph({
      image: uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name,
      prompt: prompt.content,
      seed,
      prefix: `forge-i2v/${job.id.slice(0, 8)}`,
    });
    const submitted = await comfy.submit(graph);
    jobRepo.update(job.id, { comfyPromptId: submitted.promptId, status: 'running' });
  }

  async function persistVideo(
    job: GenJob,
    fileName: string,
    bytes: Uint8Array,
    mime: string,
  ) {
    const assetId = randomUUID();
    const storagePath = `${job.promptId}/${assetId}.mp4`;
    const dest = storagePathToFs(uploadsDir, storagePath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Write through a Buffer copy and verify on disk: an undici-backed
    // Uint8Array view can lie about its length if the ArrayBuffer detaches.
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    fs.writeFileSync(dest, payload);
    const stat = fs.statSync(dest);
    if (stat.size !== bytes.byteLength) {
      throw new Error(`short write: ${stat.size} of ${bytes.byteLength} bytes`);
    }
    return assetRepo.create({
      promptId: job.promptId,
      kind: 'video',
      fileName: fileName.replace(/\.[^.]*$/, '') + '.mp4',
      storagePath,
      metadata: {
        size: stat.size,
        mimeType: mime.startsWith('video/') ? mime : 'video/mp4',
        i2vOf: job.sourceAssetId,
      },
    });
  }

  async function persistImage(
    job: GenJob,
    fileName: string,
    bytes: Uint8Array,
    mime: string,
  ) {
    const assetId = randomUUID();
    const isJpg = mime.includes('jpeg');
    const ext = isJpg ? 'jpg' : 'png';
    const storagePath = `${job.promptId}/${assetId}.${ext}`;
    const dest = storagePathToFs(uploadsDir, storagePath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Write through a Buffer copy and verify on disk (see persistVideo).
    const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    fs.writeFileSync(dest, payload);
    const stat = fs.statSync(dest);
    if (stat.size !== bytes.byteLength) {
      throw new Error(`short write: ${stat.size} of ${bytes.byteLength} bytes`);
    }
    // 展示口径:滤掉 content(任务还原用,不是生成参数),键名对齐酒馆线
    // (unetName→model, samplerName→sampler),数字转字符串。
    const display: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(job.params ?? {})) {
      if (v === null || v === undefined) continue;
      const key =
        k === 'unetName' ? 'model' : k === 'samplerName' ? 'sampler' : k === 'content' ? '' : k;
      if (key === '') continue;
      display[key] = typeof v === 'number' ? String(v) : v;
    }
    return assetRepo.create({
      promptId: job.promptId,
      kind: 'image',
      fileName: fileName.replace(/\.[^.]*$/, '') + '.' + ext,
      storagePath,
      metadata: {
        size: stat.size,
        mimeType: isJpg ? 'image/jpeg' : 'image/png',
        genParams: display,
      },
    });
  }

  /** 生成结果已经落到 uploads 后,清掉 ComfyUI 那份重复文件(含视频首帧 png)。 */
  function cleanComfyOriginals(job: GenJob, subfolder: string) {
    if (!loadComfyConfig().deleteAfterCopy) return;
    const outputDir = resolveComfyOutputDir();
    if (!outputDir) return;
    try {
      removeComfyOutputFiles(outputDir, subfolder, job.id.slice(0, 8));
    } catch (e) {
      console.error('[gen] failed to clean ComfyUI output:', e);
    }
  }

  // Startup reconciliation: a job that references a ComfyUI run that no longer
  // exists (ComfyUI restarted and its history is gone) is failed after a grace
  // period; a job that was never submitted is picked up by the poll loop.
  function reconcile() {
    for (const job of jobRepo.listActive()) {
      if (job.comfyPromptId) maybeStale(job);
    }
  }
  reconcile();
  // reconcile() only marks dead jobs failed; live ones still need the loop to
  // resume after a restart. Without this a job left pending/running would never
  // advance again and would keep holding a MAX_ACTIVE_JOBS slot forever.
  if (jobRepo.listActive().length > 0) ensurePolling();

  // ---- routes ----------------------------------------------------------

  router.get('/status', async (_req, res) => {
    const reachable = await comfy.ping();
    const queue = reachable ? await comfy.queue().catch(() => undefined) : undefined;
    res.json({ comfyReachable: reachable, activeJobs: jobRepo.listActive().length, queue });
  });

  // ComfyUI output 里本项目生成的废文件(仅 forge-t2i / forge-i2v)
  router.get('/output', (_req, res) => {
    res.json(getComfyOutputStats(resolveComfyOutputDir()));
  });

  router.delete('/output', (_req, res) => {
    res.json(cleanComfyOutput(resolveComfyOutputDir()));
  });

  router.get('/jobs', (req, res) => {
    if (typeof req.query.assetId === 'string' && req.query.assetId) {
      res.json(jobRepo.listByAsset(req.query.assetId).map((j) => toView(j)));
      return;
    }
    res.json(jobRepo.listRecent().map((j) => toView(j)));
  });

  router.get('/jobs/:id', async (req, res) => {
    const job = jobRepo.getById(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    let queue: { running: number; pending: number } | undefined;
    if (job.status === 'pending' || job.status === 'running') {
      queue = await comfy.queue().catch(() => undefined);
    }
    res.json(toView(job, queue));
  });

  router.post('/assets/:assetId/i2v', async (req, res) => {
    const asset = assetRepo.getById(req.params.assetId);
    if (!asset) {
      res.status(404).json({ error: 'asset not found' });
      return;
    }
    const prompt = repo.getById(asset.promptId);
    if (!prompt) {
      res.status(404).json({ error: 'prompt not found' });
      return;
    }

    // Dedupe: an active job already exists for this image → return it (200).
    const active = jobRepo.getActiveByAsset(asset.id);
    if (active) {
      ensurePolling();
      res.status(200).json(toView(active));
      return;
    }
    // Redundant re-render guard unless ?force=1: latest success returned
    // without spending another ~13 minutes of GPU.
    if (req.query.force !== '1') {
      const done = jobRepo.getLatestSuccessByAsset(asset.id);
      if (done) {
        res.status(200).json({ ...toView(done), reused: true });
        return;
      }
    }
    // Backstop for jobs created while ComfyUI was down.
    if (jobRepo.listActive().length >= MAX_ACTIVE_JOBS) {
      res.status(503).json({ error: `too many active video jobs (max ${MAX_ACTIVE_JOBS})` });
      return;
    }
    if (!(await comfy.ping())) {
      res.status(503).json({ error: 'ComfyUI 不可达(未运行?)' });
      return;
    }

    // Persist the seed up front: a retry after a ComfyUI restart must reproduce
    // the same frame/seed instead of silently generating a different video.
    const job = jobRepo.create({
      promptId: prompt.id,
      sourceAssetId: asset.id,
      params: { seed: makeSeed() },
    });
    ensurePolling();
    // Kick the first poll immediately so submission errors surface fast.
    const fresh = jobRepo.getById(job.id);
    if (fresh) void advanceSafely(fresh);
    res.status(201).json(toView(job));
  });

  // t2i: list local ComfyUI UNETLoader models for the regenerate form.
  router.get('/models', async (_req, res) => {
    const reachable = await comfy.ping();
    if (!reachable) {
      res.json({ comfyReachable: false, models: [] });
      return;
    }
    try {
      const models = await comfy.listUnetModels();
      res.json({ comfyReachable: true, models });
    } catch {
      res.json({ comfyReachable: false, models: [] });
    }
  });

  // t2i: regenerate an image from (possibly edited) content + params.
  // 归属(用户拍板):正文未改 → 新图挂回原条目;正文已改 → 新建条目,
  // parameters 记 remixOf 指回原条目,原条目不动。
  router.post('/prompts/:id/regenerate', async (req, res) => {
    const prompt = repo.getById(req.params.id);
    if (!prompt) {
      res.status(404).json({ error: 'prompt not found' });
      return;
    }
    const body = (req.body ?? {}) as { content?: unknown; params?: unknown };
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      res.status(400).json({ error: 'content required' });
      return;
    }
    const raw = (typeof body.params === 'object' && body.params !== null ? body.params : {}) as Record<string, unknown>;
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined;
    // Bound every numeric input: these go straight into the ComfyUI graph, and
    // width=1000000 or steps=1e9 would stall the GPU for everyone.
    const intIn = (v: number | undefined, min: number, max: number, step = 1) => {
      if (v === undefined) return undefined;
      const clamped = Math.min(max, Math.max(min, v));
      return Math.round(clamped / step) * step;
    };
    const floatIn = (v: number | undefined, min: number, max: number) =>
      v === undefined ? undefined : Math.min(max, Math.max(min, v));
    const p: Record<string, unknown> = {};
    const seedIn = intIn(num(raw.seed), 0, Number.MAX_SAFE_INTEGER);
    if (seedIn !== undefined) p.seed = seedIn;
    if (str(raw.model) !== undefined) p.model = str(raw.model);
    if (str(raw.unetName) !== undefined) p.unetName = str(raw.unetName);
    const stepsIn = intIn(num(raw.steps), 1, 150);
    if (stepsIn !== undefined) p.steps = stepsIn;
    const cfgIn = floatIn(num(raw.cfg), 0, 30);
    if (cfgIn !== undefined) p.cfg = cfgIn;
    const samplerRaw = str(raw.sampler);
    if (samplerRaw !== undefined) {
      // 'er_sde/beta' 这类拼接字段:拆开,scheduler 缺省时补上后半
      const sm = samplerRaw.match(/^([^/]+)\/(.+)$/);
      p.sampler = sm ? sm[1] : samplerRaw;
      if (sm && str(raw.scheduler) === undefined) p.scheduler = sm[2];
    }
    if (str(raw.scheduler) !== undefined) p.scheduler = str(raw.scheduler);
    const widthIn = intIn(num(raw.width), 64, 4096, 8);
    if (widthIn !== undefined) p.width = widthIn;
    const heightIn = intIn(num(raw.height), 64, 4096, 8);
    if (heightIn !== undefined) p.height = heightIn;

    const same = content === prompt.content.trim();

    // Dedupe only applies when the target prompt already exists. Do it before
    // creating a new row: a later 503 would otherwise leave a stray
    // "(重生成)" prompt behind on every retry.
    if (same) {
      const active = jobRepo
        .listActive()
        .find((j) => j.kind === 't2i' && j.promptId === prompt.id);
      if (active) {
        ensurePolling();
        res.status(200).json(toView(active));
        return;
      }
    }
    if (jobRepo.listActive().length >= MAX_ACTIVE_JOBS) {
      res.status(503).json({ error: `too many active jobs (max ${MAX_ACTIVE_JOBS})` });
      return;
    }
    if (!(await comfy.ping())) {
      res.status(503).json({ error: 'ComfyUI 不可达(未运行?)' });
      return;
    }

    let targetId = prompt.id;
    let remixOf: string | undefined;
    if (!same) {
      try {
        const created = repo.create({
          title: `${prompt.title}（重生成）`,
          content,
          category: prompt.category,
          tags: prompt.tags,
        });
        targetId = created.id;
        // remixOf 落到生成图的 genParams(随 job.params 带下去),不再写
        // 条目级——条目级 parameters 已废弃,参数宿主是图。
        remixOf = prompt.id;
      } catch {
        res.status(500).json({ error: 'failed to create the regenerated prompt' });
        return;
      }
    }

    const jobParams: T2iParams = {
      content,
      seed:
        (p.seed as number | undefined) ??
        Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
      unetName: (p.unetName as string | undefined) ?? (p.model as string | undefined),
      steps: p.steps as number | undefined,
      cfg: p.cfg as number | undefined,
      samplerName: p.sampler as string | undefined,
      scheduler: p.scheduler as string | undefined,
      width: p.width as number | undefined,
      height: p.height as number | undefined,
      // 溯源标记:完成时随 display 一起写进图级 genParams;ComfyUI 提交
      // 只取已知键,未知键被忽略,不污染 workflow。
      ...(remixOf ? { remixOf } : {}),
    } as T2iParams;
    const job = jobRepo.create({
      promptId: targetId,
      sourceAssetId: '',
      kind: 't2i',
      params: jobParams as unknown as Record<string, unknown>,
    });
    ensurePolling();
    const fresh = jobRepo.getById(job.id);
    if (fresh) void advanceSafely(fresh);
    res.status(201).json(toView(job));
  });

  // 失败/取消的任务一键复活:
  // - ComfyUI 侧 history 有记录 → 保留 comfyPromptId,轮询直接收图(不重跑 GPU)
  // - 没记录(真重启丢了) → 清 comfyPromptId,按 job 存的 params 重提交
  router.post('/jobs/:id/retry', async (req, res) => {
    const job = jobRepo.getById(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    if (job.status === 'pending' || job.status === 'running') {
      res.json(toView(job));
      return;
    }
    if (jobRepo.listActive().length >= MAX_ACTIVE_JOBS) {
      res.status(503).json({ error: `too many active jobs (max ${MAX_ACTIVE_JOBS})` });
      return;
    }
    let updated: GenJob | null = job;
    if (job.comfyPromptId) {
      const entry = await comfy.history(job.comfyPromptId).catch(() => null);
      updated = entry
        ? jobRepo.update(job.id, { status: 'pending', error: null })
        : jobRepo.update(job.id, { comfyPromptId: null, status: 'pending', error: null });
    } else {
      updated = jobRepo.update(job.id, { status: 'pending', error: null });
    }
    if (!updated) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    ensurePolling();
    const fresh = jobRepo.getById(job.id);
    if (fresh) void advanceSafely(fresh);
    res.json(toView(updated));
  });

  router.delete('/jobs/:id', async (req, res) => {
    const job = jobRepo.getById(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    if (job.status === 'success' || job.status === 'failed' || job.status === 'cancelled') {
      res.json(toView(job));
      return;
    }
    if (job.comfyPromptId) await comfy.cancel(job.comfyPromptId);
    const updated = jobRepo.update(job.id, { status: 'cancelled' });
    if (!updated) {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.json(toView(updated));
  });

  return router;
}

/** Random seed that survives JSON round-trips (bounded by MAX_SAFE_INTEGER). */
function makeSeed(): number {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}

function normalizeExt(ext: string): string {
  const e = ext.toLowerCase();
  if (e === '.jpg' || e === '.jpeg') return '.jpg';
  if (e === '.webp') return '.webp';
  return '.png';
}

function guessMime(ext: string): string {
  if (ext === '.jpg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}
