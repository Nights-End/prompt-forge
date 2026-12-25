import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { extractComfyGenParams } from './pngparams.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); // 测试不校验 crc,置零
  return Buffer.concat([head, data, crc]);
}

function makePng(texts: Record<string, string>): Buffer {
  const parts = [PNG_SIG];
  const ihdr = Buffer.alloc(13); // 1x1 8bit RGBA 占位
  parts.push(chunk('IHDR', ihdr));
  for (const [kw, text] of Object.entries(texts)) {
    parts.push(chunk('tEXt', Buffer.concat([Buffer.from(kw, 'latin1'), Buffer.alloc(1), Buffer.from(text, 'latin1')])));
  }
  parts.push(chunk('IDAT', Buffer.alloc(1)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

const WORKFLOW = JSON.stringify({
  '1': { class_type: 'UNETLoader', inputs: { unet_name: 'Krea2\\mix_v70.safetensors', weight_dtype: 'default' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3b.safetensors' } },
  '3': { class_type: 'VAELoader', inputs: { vae_name: 'qvae.safetensors' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 720, height: 1280, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lantern', clip: ['2', 0] } },
  '8': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['6', 0], seed: 424242, steps: 8, cfg: 1, sampler_name: 'euler_ancestral', scheduler: 'beta', denoise: 1 } },
  '10': { class_type: 'ImageScaleBy', inputs: { upscale_method: 'bilinear', scale_by: 2 } },
});

test('ComfyUI PNG:抽齐 model/steps/cfg/sampler/seed/resolution', () => {
  const png = makePng({ prompt: WORKFLOW, workflow: '{}' });
  const gp = extractComfyGenParams(png);
  expect(gp).toEqual({
    model: 'Krea2\\mix_v70.safetensors',
    steps: '8',
    cfg: '1',
    seed: '424242',
    sampler: 'euler_ancestral/beta',
    resolution: '720x1280',
  });
});

test('无 prompt chunk / 坏 JSON / 非图:一律 null,绝不抛', () => {
  expect(extractComfyGenParams(makePng({ workflow: '{}' }))).toBeNull();
  expect(extractComfyGenParams(makePng({ prompt: '{bad json' }))).toBeNull();
  expect(extractComfyGenParams(makePng({ prompt: '"just a string"' }))).toBeNull();
  expect(extractComfyGenParams(Buffer.from('not a png at all'))).toBeNull();
  expect(extractComfyGenParams(PNG_SIG)).toBeNull();
});

test('checkpoint 工作流退化:模型名取 checkpoint_name', () => {
  const wf = JSON.stringify({
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { checkpoint_name: 'sdxl_base.safetensors' } },
    '8': { class_type: 'KSampler', inputs: { seed: 7, steps: 20, cfg: 4.5, sampler_name: 'dpmpp_2m', scheduler: 'karras' } },
  });
  const gp = extractComfyGenParams(makePng({ prompt: wf }));
  expect(gp).toMatchObject({ model: 'sdxl_base.safetensors', steps: '20', sampler: 'dpmpp_2m/karras' });
});

test('真 ComfyUI 图(酒馆 vault 样本):能解出参数', () => {
  const p = '/opt/data/cache/scratch/comfy-sample.png';
  if (!fs.existsSync(p)) return; // 样本不在时跳过(不进 git)
  const gp = extractComfyGenParams(fs.readFileSync(p));
  console.log('real png params:', JSON.stringify(gp));
  expect(gp).not.toBeNull();
  expect(gp && Object.keys(gp).length).toBeGreaterThanOrEqual(4);
});
