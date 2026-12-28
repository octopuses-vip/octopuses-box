import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { emit } from '@tauri-apps/api/event';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { listenFramed } from '../src/app/desktop/ipcEvent';

const part = 42 * 1024;
const text = '\u0000\r\n"\\𠮷'.repeat(30000);

test('invoke_system：大参数、插件头、Channel、JSON、错误、二进制均按完整信封限长', async () => {
  const source = readFileSync('src-tauri/src/ipc_frame.js', 'utf8');
  for (const kind of ['j', 'e', 'b']) {
    let seq = 10;
    const callbacks = new Map<number, (value: unknown) => void>();
    const received = new Promise<unknown>(resolve => callbacks.set(kind === 'e' ? 2 : 1, resolve));
    const api = {
      transformCallback(fn: (v: unknown) => void) { callbacks.set(++seq, fn); return seq; },
      unregisterCallback(id: number) { callbacks.delete(id); },
      runCallback(id: number, value: unknown) { const fn = callbacks.get(id); assert.ok(fn); callbacks.delete(id); fn(value); },
      postMessage(_message: unknown) {},
    };
    const request: Buffer[] = [];
    const output = kind === 'b' ? Buffer.alloc(part * 2 + 1, 255) : Buffer.from(JSON.stringify({ text }));
    function postMessage(wire: string) {
      assert.ok(Buffer.byteLength(wire) <= 60 * 1024);
      const { cmd, payload: { offset, chunk, size }, callback } = JSON.parse(wire);
      assert.equal(cmd, 'ipc_frame');
      if (chunk !== null) {
        request.push(Buffer.from(chunk, 'base64'));
        if (offset + part < size) return api.runCallback(callback, 'upload');
        return api.runCallback(callback, `${kind}:${output.length}:read:${output.subarray(0, part).toString('base64')}`);
      }
      api.runCallback(callback, output.subarray(offset, offset + part).toString('base64'));
    }
    new Function('window', '__INVOKE_KEY__', source)({ __TAURI_INTERNALS__: api, ipc: { postMessage } }, 'key');
    api.postMessage({ cmd: 'agent_start', payload: { text, channel: { __TAURI_TO_IPC_KEY__: () => 'channel' } }, options: { headers: { id: '123' } }, callback: 1, error: 2 });
    const value = await received;
    assert.deepEqual(JSON.parse(Buffer.concat(request).toString()), { cmd: 'agent_start', payload: { text, channel: 'channel' }, raw: false, headers: { id: '123' } });
    assert.deepEqual(kind === 'b' ? Buffer.from(value as ArrayBuffer) : value, kind === 'b' ? output : { text });
    assert.equal(callbacks.size, 0);
  }
});

test('分片事件还原跨字节字符并保留普通事件', async () => {
  const original = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as typeof window;
  try {
    mockIPC(() => {}, { shouldMockEvents: true });
    const result: unknown[] = [];
    const stop = await listenFramed('pty-event', ({ payload }) => result.push(payload));
    const bytes = Buffer.from(JSON.stringify({ text }));
    const count = Math.ceil(bytes.length / part);
    for (let index = 0; index < count; index++) {
      await emit('pty-event', { ipcPart: '1', count, index, chunk: bytes.subarray(index * part, (index + 1) * part).toString('base64') });
    }
    await emit('pty-event', { done: true });
    assert.deepEqual(result, [{ text }, { done: true }]);
    await stop();
  } finally { clearMocks(); globalThis.window = original; }
});
