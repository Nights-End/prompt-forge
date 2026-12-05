import type { ComfyPromptGraph } from '../i2v/template.js';

// Krea2 文生图模板:2026-12-05 从 homepc ComfyUI /history 抓取的真实工作流
// (智绘姬 st-chatu8 的生图任务,38 个任务全为此结构)参数化而来。
// 节点 id 与原工作流一致;引用保持 [nodeId, slot] 数组(裸字符串会被当值传进节点)。
// CLIP/VAE/BlockSwap/ImageScaleBy 固定;UNETLoader/KSampler/EmptyLatentImage/正文/前缀参数化。
export const T2I_DEFAULTS = {
  unet: 'Krea2\\Muse By Stable Yogi Krea2 V4.0 Extended CIV fp8-scaled C86.safetensors',
  steps: 8,
  cfg: 1.0,
  sampler: 'er_sde',
  scheduler: 'beta',
  width: 720,
  height: 1280,
} as const;

// 与智绘姬逐字一致的组装口径:前缀 nsfw, 后接质量尾巴。
// forge 库里的 content 存的是聊天 image### 原文,不含这两段——生成时在这里组装,
// 与原条目图片的生成口径保持一致。
export const T2I_PREFIX = 'nsfw , ';
export const T2I_QUALITY_TAIL = ', best quality, amazing quality, very aesthetic, absurdres';

export interface T2iParams {
  /** 提示词正文(库口径原文,组装在 buildT2iGraph 里做) */
  content: string;
  seed: number;
  unetName?: string;
  steps?: number;
  cfg?: number;
  samplerName?: string;
  scheduler?: string;
  width?: number;
  height?: number;
}

/** 'er_sde/beta' 这类拼接字段(部分入库口径)拆成 sampler + scheduler。 */
export function splitSampler(v?: string): { sampler?: string; scheduler?: string } {
  if (!v) return {};
  const m = v.match(/^([^/]+)\/(.+)$/);
  return m ? { sampler: m[1], scheduler: m[2] } : { sampler: v };
}

const TEMPLATE: ComfyPromptGraph = {
  '1': { class_type: 'UNETLoader', inputs: { unet_name: '{{unet}}', weight_dtype: 'default' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'Krea-2\\Huihui-Qwen3-VL-4B-Instruct-abliterated-fp8_scaled.safetensors', type: 'krea2', device: 'default' } },
  '3': { class_type: 'VAELoader', inputs: { vae_name: 'Qwen-Image\\qwen_image_vae.safetensors' } },
  '4': { class_type: 'XB_UNetBlockSwap', inputs: { blocks_to_swap: 10, unet_model: ['1', 0] } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 720, height: 1280, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['2', 0] } },
  '7': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['6', 0] } },
  '8': { class_type: 'KSampler', inputs: { seed: 0, steps: 8, cfg: 1.0, sampler_name: 'er_sde', scheduler: 'beta', denoise: 1.0, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
  '10': { class_type: 'ImageScaleBy', inputs: { upscale_method: 'bilinear', scale_by: 2.0, image: ['9', 0] } },
  '11': { class_type: 'SaveImage', inputs: { filename_prefix: 'forge-t2i', images: ['10', 0] } },
};

export function buildT2iGraph(opts: T2iParams, prefix: string): ComfyPromptGraph {
  const g = JSON.parse(JSON.stringify(TEMPLATE)) as ComfyPromptGraph;
  g['1'].inputs.unet_name = opts.unetName ?? T2I_DEFAULTS.unet;
  g['5'].inputs.width = opts.width ?? T2I_DEFAULTS.width;
  g['5'].inputs.height = opts.height ?? T2I_DEFAULTS.height;
  g['8'].inputs.seed = opts.seed;
  g['8'].inputs.steps = opts.steps ?? T2I_DEFAULTS.steps;
  g['8'].inputs.cfg = opts.cfg ?? T2I_DEFAULTS.cfg;
  g['8'].inputs.sampler_name = opts.samplerName ?? T2I_DEFAULTS.sampler;
  g['8'].inputs.scheduler = opts.scheduler ?? T2I_DEFAULTS.scheduler;
  // 条目正文可能已带 nsfw 前缀(部分入库口径),别叠成双前缀。
  const body = opts.content.trim();
  const text = body.toLowerCase().startsWith('nsfw') ? body : `${T2I_PREFIX}${body}`;
  g['6'].inputs.text = `${text}${T2I_QUALITY_TAIL}`;
  g['11'].inputs.filename_prefix = prefix;
  return g;
}
