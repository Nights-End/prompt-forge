// Wan2.2 I2V 负向提示词:与 2026-10-12 手动提交的 15 号工作流逐字一致,勿改。
export const DEFAULT_NEGATIVE_PROMPT =
  '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走';

export const POLL_INTERVAL_MS = 5_000;
export const STALE_PENDING_MS = 60 * 60 * 1000; // 1h:重启对账时,missing 且超龄的 pending → failed
export const MAX_ACTIVE_JOBS = 3; // 同一 ComfyUI 上并行的 forge 视频任务上限(每个 ~13 分钟)

type ComfyNode = { class_type: string; inputs: Record<string, unknown> };
export type ComfyPromptGraph = Record<string, ComfyNode>;

// 2026-12-07 重写。参数取自用户手跑且画质正常的那套 —— 从其 mp4 内嵌的
// workflow/prompt 元数据里抠出来的(F:\AI\ComfyUI\output\视频\WAN2.2\无限时长\2026-08-10\)。
// 四处画质关键差异,勿改回去:
//  1. scheduler 必须 simple。wan2.2 这套 4 步蒸馏的 sigma 是按 simple 配的,
//     normal 在 4 步下切得不均,出来就是细节糊成一锅 + 整体发灰。
//  2. 高噪段(0-2 步)走 High 专家,低噪段(2-4 步)走 Low。之前接反,前两步等于白跑。
//  3. SageAttention 用 XB 官方节点「内置模式 C」,不用 PathchSageAttentionKJ 的 int8 triton patch。
//  4. VAE 时间分块 1024 / overlap 0(整段一次解),切成小段会在帧间留糊和闪。
// 分辨率 480x832 才是标准 9:16;之前的 480x848 是写歪的。
// 占位符:{{image}} {{prompt}} {{negative}} {{seed}} {{prefix}}
// 注意:ComfyUI API 图的节点引用必须是 [nodeId, slot](裸字符串会被当值传进节点,
// 报 'str' object has no attribute 'cpu')。20.latent_image 特例取 27 的 2 号槽(latent)。
const TEMPLATE_FAST: ComfyPromptGraph = {
  '30': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'Wan2.2\\I2V\\Wan2.2_I2V_Dasiwa-V10_Q4_High.gguf' } },
  '31': { class_type: 'UnetLoaderGGUF', inputs: { unet_name: 'Wan2.2\\I2V\\Wan2.2_I2V_Dasiwa-V10_Q4_Low.gguf' } },
  '32': { class_type: 'CLIPLoaderGGUF', inputs: { clip_name: 'Wan2.2\\umt5-xxl-encoder-Q4_K_M.gguf', type: 'wan' } },
  '9': { class_type: 'VAELoader', inputs: { vae_name: 'Wan2.2\\wan_2.1_vae.safetensors' } },
  '23': { class_type: 'LoadImage', inputs: { image: '{{image}}' } },
  '44': { class_type: 'PrimitiveStringMultiline', inputs: { value: '{{prompt}}' } },
  '18': { class_type: 'CLIPTextEncode', inputs: { clip: ['32', 0], text: '{{negative}}' } },
  '29': { class_type: 'CLIPTextEncode', inputs: { clip: ['32', 0], text: '{{prompt}}' } },
  '16': { class_type: 'XB_SageAttentionAccelerator', inputs: { model: ['30', 0], preset: '内置模式 C (128x16x16)' } },
  '17': { class_type: 'XB_SageAttentionAccelerator', inputs: { model: ['31', 0], preset: '内置模式 C (128x16x16)' } },
  '4': { class_type: 'ModelSamplingSD3', inputs: { model: ['16', 0], shift: 5.0 } },
  '15': { class_type: 'ModelSamplingSD3', inputs: { model: ['17', 0], shift: 5.0 } },
  '26': { class_type: 'XB_UNetBlockSwap', inputs: { unet_model: ['15', 0], blocks_to_swap: 10 } },
  '25': { class_type: 'XB_UNetBlockSwap', inputs: { unet_model: ['4', 0], blocks_to_swap: 10 } },
  '27': { class_type: 'XB_WanImageToVideo', inputs: { positive: ['29', 0], negative: ['18', 0], vae: ['9', 0], start_image: ['23', 0], width: 480, height: 832, length: 49, batch_size: 1, vae_tile_size: 320, scale_method: 'lanczos', crop_mode: 'center' } },
  // 25 = High 链(30→16→4→25),26 = Low 链(31→17→15→26)。
  '20': { class_type: 'KSamplerAdvanced', inputs: { model: ['25', 0], positive: ['27', 0], negative: ['27', 0], latent_image: ['27', 2], add_noise: 'enable', noise_seed: '{{seed}}', steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple', start_at_step: 0, end_at_step: 2, return_with_leftover_noise: 'enable' } },
  '24': { class_type: 'KSamplerAdvanced', inputs: { model: ['26', 0], positive: ['27', 0], negative: ['27', 0], latent_image: ['20', 0], add_noise: 'disable', noise_seed: 0, steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple', start_at_step: 2, end_at_step: 4, return_with_leftover_noise: 'disable' } },
  '21': { class_type: 'VAEDecodeTiled', inputs: { samples: ['24', 0], vae: ['9', 0], tile_size: 320, overlap: 32, temporal_size: 1024, temporal_overlap: 4 } },
  '22': { class_type: 'VHS_VideoCombine', inputs: { images: ['21', 0], frame_rate: 16, loop_count: 0, filename_prefix: '{{prefix}}', format: 'video/h264-mp4', pingpong: false, save_output: true, pix_fmt: 'yuv420p', crf: 19, save_metadata: false, trim_to_audio: false } },
};

export function buildI2vGraph(
  opts: {
    image: string;
    prompt: string;
    seed: number;
    prefix: string;
    negative?: string;
  },
): ComfyPromptGraph {
  const graph = JSON.parse(JSON.stringify(TEMPLATE_FAST)) as ComfyPromptGraph;
  const fill = (v: unknown) => {
    if (typeof v !== 'string') return v;
    return v
      .replaceAll('{{image}}', opts.image)
      .replaceAll('{{prompt}}', opts.prompt)
      .replaceAll('{{negative}}', opts.negative ?? DEFAULT_NEGATIVE_PROMPT)
      .replaceAll('{{seed}}', String(opts.seed))
      .replaceAll('{{prefix}}', opts.prefix);
  };
  for (const node of Object.values(graph)) {
    for (const [k, v] of Object.entries(node.inputs)) {
      node.inputs[k] = fill(v);
    }
  }
  return graph;
}
