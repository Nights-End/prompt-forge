import fs from 'node:fs';
import path from 'node:path';
import type { CleanComfyOutputResult, ComfyOutputStats } from '@prompt-forge/shared';

// 本项目提交给 ComfyUI 的 filename_prefix:只有这两个目录下的文件是应用生成的。
// 清理时刻意不碰 output 根目录或别人的目录。
export const APP_OUTPUT_PREFIXES = ['forge-t2i', 'forge-i2v'] as const;

function isAppSubfolder(subfolder: string): boolean {
  const norm = subfolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return (APP_OUTPUT_PREFIXES as readonly string[]).includes(norm);
}

/** 列出目录下所有文件(递归);目录不存在时返回空。 */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function getComfyOutputStats(outputDir: string): ComfyOutputStats {
  if (!outputDir) return { dir: '', files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const prefix of APP_OUTPUT_PREFIXES) {
    for (const full of walkFiles(path.join(outputDir, prefix))) {
      try {
        files += 1;
        bytes += fs.statSync(full).size;
      } catch {
        /* 并发删除:忽略 */
      }
    }
  }
  return { dir: outputDir, files, bytes };
}

/** 清空本项目在 ComfyUI output 里生成的文件(保留目录本身)。 */
export function cleanComfyOutput(outputDir: string): CleanComfyOutputResult {
  if (!outputDir) {
    return { removedFiles: 0, removedBytes: 0, remaining: { dir: '', files: 0, bytes: 0 } };
  }
  let removedFiles = 0;
  let removedBytes = 0;
  for (const prefix of APP_OUTPUT_PREFIXES) {
    for (const full of walkFiles(path.join(outputDir, prefix))) {
      try {
        const size = fs.statSync(full).size;
        fs.rmSync(full, { force: true });
        if (fs.existsSync(full)) continue;
        removedFiles += 1;
        removedBytes += size;
      } catch {
        /* 被占用/权限不足:留着,下次再清 */
      }
    }
  }
  return { removedFiles, removedBytes, remaining: getComfyOutputStats(outputDir) };
}

/**
 * 删除某次任务在 ComfyUI 里留下的全部产物(视频任务会同时留 mp4 和 png 首帧)。
 * 只接受应用自己的 subfolder,且只删以 `<jobId前8位>_` 开头的文件。
 */
export function removeComfyOutputFiles(
  outputDir: string,
  subfolder: string,
  jobPrefix: string,
): number {
  if (!outputDir || !isAppSubfolder(subfolder) || !jobPrefix) return 0;
  const dir = path.join(outputDir, subfolder);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(`${jobPrefix}_`)) continue;
    const full = path.join(dir, entry.name);
    try {
      fs.rmSync(full, { force: true });
      if (!fs.existsSync(full)) removed += 1;
    } catch {
      /* best effort */
    }
  }
  return removed;
}
