import { test, beforeEach, afterAll, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanComfyOutput,
  getComfyOutputStats,
  removeComfyOutputFiles,
} from './output.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-forge-comfy-'));

function write(rel: string, bytes = 5): string {
  const full = path.join(tmpDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.alloc(bytes, 1));
  return full;
}

beforeEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  write('forge-t2i/a_00001_.png', 5);
  write('forge-t2i/sub/b_00001_.png', 7);
  write('forge-i2v/c_00001_.mp4', 11);
  write('forge-i2v/c_00001_.png', 13);
  write('other/keep.png', 17);
  write('root-keep.png', 19);
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('统计只算 forge-t2i / forge-i2v,不碰其他目录', () => {
  expect(getComfyOutputStats(tmpDir)).toEqual({
    dir: tmpDir,
    files: 4,
    bytes: 36,
  });
  expect(getComfyOutputStats('')).toEqual({ dir: '', files: 0, bytes: 0 });
});

test('按任务前缀删单个产物:拒绝非本应用目录,只删匹配前缀', () => {
  const unrelated = write('other/abc_00001_.png', 3);
  expect(removeComfyOutputFiles(tmpDir, 'other', 'abc')).toBe(0);
  expect(fs.existsSync(unrelated)).toBe(true);

  // 视频任务会同时留下 mp4 + png 首帧,两个都要删
  expect(removeComfyOutputFiles(tmpDir, 'forge-i2v', 'c')).toBe(2);
  expect(fs.existsSync(path.join(tmpDir, 'forge-i2v', 'c_00001_.mp4'))).toBe(false);
  expect(fs.existsSync(path.join(tmpDir, 'forge-i2v', 'c_00001_.png'))).toBe(false);
  expect(fs.existsSync(path.join(tmpDir, 'forge-t2i', 'a_00001_.png'))).toBe(true);
});

test('清理全部生成文件,保留其他目录与 output 根文件', () => {
  const result = cleanComfyOutput(tmpDir);
  expect(result.removedFiles).toBe(4);
  expect(result.removedBytes).toBe(36);
  expect(result.remaining).toEqual({ dir: tmpDir, files: 0, bytes: 0 });

  expect(fs.existsSync(path.join(tmpDir, 'other', 'keep.png'))).toBe(true);
  expect(fs.existsSync(path.join(tmpDir, 'root-keep.png'))).toBe(true);
  expect(fs.existsSync(path.join(tmpDir, 'forge-t2i', 'a_00001_.png'))).toBe(false);
  expect(fs.existsSync(path.join(tmpDir, 'forge-t2i', 'sub', 'b_00001_.png'))).toBe(false);
  expect(fs.existsSync(path.join(tmpDir, 'forge-i2v', 'c_00001_.mp4'))).toBe(false);
  expect(fs.existsSync(path.join(tmpDir, 'forge-i2v', 'c_00001_.png'))).toBe(false);
});

test('未配置目录时清理是空操作', () => {
  expect(cleanComfyOutput('')).toEqual({
    removedFiles: 0,
    removedBytes: 0,
    remaining: { dir: '', files: 0, bytes: 0 },
  });
});
