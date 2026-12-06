import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../db/index.js';

// ComfyUI 把生成结果写在它自己的 output 目录,应用只是再下载一份到 uploads。
// 不配这个目录的话,ComfyUI 那边会无限堆积重复文件。
export interface ComfyConfig {
  /** ComfyUI 的 output 目录(API 进程可见的路径)。 */
  outputDir: string;
  /** 生成成功并落库后,删除 ComfyUI 里的原文件。 */
  deleteAfterCopy: boolean;
}

const DEFAULTS: ComfyConfig = { outputDir: '', deleteAfterCopy: true };

export function resolveComfyConfigPath(): string {
  const env = process.env.COMFY_CONFIG_PATH;
  if (env) return path.resolve(env);
  return path.join(resolveDataDir(), 'comfy.json');
}

export function loadComfyConfig(): ComfyConfig {
  let raw: Partial<ComfyConfig> = {};
  try {
    raw = JSON.parse(fs.readFileSync(resolveComfyConfigPath(), 'utf8')) as Partial<ComfyConfig>;
  } catch {
    // missing or corrupt -> defaults
  }
  return {
    outputDir: typeof raw.outputDir === 'string' ? raw.outputDir.trim() : DEFAULTS.outputDir,
    deleteAfterCopy:
      typeof raw.deleteAfterCopy === 'boolean' ? raw.deleteAfterCopy : DEFAULTS.deleteAfterCopy,
  };
}

export function saveComfyConfig(config: ComfyConfig): void {
  const filePath = resolveComfyConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2), { mode: 0o600 });
}

/** 环境变量优先(便于 Docker 挂载),否则读配置文件。 */
export function resolveComfyOutputDir(): string {
  const env = process.env.COMFY_OUTPUT_DIR;
  const raw = env && env.trim() ? env.trim() : loadComfyConfig().outputDir;
  return raw ? path.resolve(raw) : '';
}
