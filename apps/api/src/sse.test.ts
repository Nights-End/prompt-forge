import { test, expect } from 'vitest';
import { parseSseStream } from '@prompt-forge/shared';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(chunks: string[], maxBufferChars?: number): Promise<string[]> {
  const out: string[] = [];
  for await (const event of parseSseStream(streamOf(chunks), maxBufferChars)) {
    out.push(event);
  }
  return out;
}

test('SSE: CRLF 与跨 chunk 的 data 行', async () => {
  expect(await collect(['data: {"a":1}\r\n\r\n', 'data: {"b"', ':2}\n\n'])).toEqual([
    '{"a":1}',
    '{"b":2}',
  ]);
});

test('SSE: 一个事件里的多行 data 按规范拼接', async () => {
  expect(await collect(['data: {"a":\ndata: 1}\n\n'])).toEqual(['{"a":\n1}']);
});

test('SSE: EOF 没有尾换行也 flush', async () => {
  expect(await collect(['data: [DONE]'])).toEqual(['[DONE]']);
});

test('SSE: 单帧超过 maxBufferChars 抛错', async () => {
  await expect(collect(['data: 1234567890\n\n'], 5)).rejects.toThrow(
    'stream frame too large',
  );
});
