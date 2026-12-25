/**
 * 从 PNG 的文本 chunk(tEXt / iTXt)里解析 ComfyUI 嵌入的工作流 JSON,
 * 回出生成参数。手动拖进 forge 的 ComfyUI 图与节点/插件投递的图是同一
 * 份元数据契约(`prompt` 关键字 = API 格式的节点图 JSON)。
 *
 * 只读字节,不依赖图像库;解析失败一律返回 null,绝不让上传失败。
 * 落库口径与酒馆线/forge-outbox 节点一致:数字一律转字符串,
 * sampler 与 scheduler 拼成 "er_sde/beta" 形态,resolution 取 latent
 * 尺寸(EmptyLatentImage),模型取 UNETLoader(退化 CheckpointLoader)。
 */
import type { PromptParameters } from '@prompt-forge/shared';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 返回 {keyword: text}。iTXt 只支持未压缩段;zTXt 忽略(ComfyUI 不写)。 */
function readTextChunks(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  if (buf.length < 8 + 12 || !buf.subarray(0, 8).equals(PNG_SIG)) return out;
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (off + 12 + len > buf.length) break;
    if (type === 'tEXt') {
      const nul = data.indexOf(0);
      if (nul > 0) {
        out.set(data.toString('latin1', 0, nul), data.toString('latin1', nul + 1));
      }
    } else if (type === 'iTXt') {
      const kwEnd = data.indexOf(0);
      if (kwEnd > 0 && data.length > kwEnd + 2 && data[kwEnd + 1] === 0) {
        // keyword\0 flag(0=未压缩) method lang\0 translated\0 text
        let p = kwEnd + 3;
        const langEnd = data.indexOf(0, p);
        if (langEnd === -1) continue;
        p = langEnd + 1;
        const transEnd = data.indexOf(0, p);
        if (transEnd === -1) continue;
        out.set(
          data.toString('latin1', 0, kwEnd),
          data.toString('utf8', transEnd + 1),
        );
      }
    }
    off += 12 + len;
    if (type === 'IEND') break;
  }
  return out;
}

interface ComfyNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
}

export function extractComfyGenParams(buf: Buffer): PromptParameters | null {
  const text = readTextChunks(buf).get('prompt');
  if (!text) return null;
  let workflow: Record<string, ComfyNode>;
  try {
    workflow = JSON.parse(text) as Record<string, ComfyNode>;
  } catch {
    return null;
  }
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) {
    return null;
  }
  const nodes = Object.values(workflow).filter(
    (n) => n && typeof n === 'object',
  );
  const first = (cls: string, ...alts: string[]): ComfyNode | undefined =>
    nodes.find(
      (n) => n.class_type === cls || alts.includes(n.class_type ?? ''),
    );

  const sampler = first('KSampler', 'KSamplerAdvanced');
  const unet = first('UNETLoader');
  const ckpt = first('CheckpointLoaderSimple');
  const latent = first('EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyHunyuanLatentVideo');

  const si = sampler?.inputs ?? {};
  const li = latent?.inputs ?? {};
  const str = (v: unknown): string | undefined =>
    v === undefined || v === null ? undefined : String(v);

  const out: PromptParameters = {};
  const model =
    str(unet?.inputs?.unet_name) ?? str(ckpt?.inputs?.checkpoint_name);
  if (model) out.model = model;
  const steps = str(si.steps);
  if (steps) out.steps = steps;
  const cfg = str(si.cfg);
  if (cfg) out.cfg = cfg;
  const seed = str(si.seed ?? si.noise_seed);
  if (seed) out.seed = seed;
  const samplerName = str(si.sampler_name);
  if (samplerName) {
    const scheduler = str(si.scheduler);
    out.sampler = scheduler ? `${samplerName}/${scheduler}` : samplerName;
  } else if (si.sampler_name !== undefined && si.scheduler !== undefined) {
    // sampler_name 存在但为空串等边缘:仍记录 scheduler
    const scheduler = str(si.scheduler);
    if (scheduler) out.sampler = scheduler;
  }
  const w = str(li.width);
  const h = str(li.height);
  if (w && h) out.resolution = `${w}x${h}`;

  return Object.keys(out).length > 0 ? out : null;
}
