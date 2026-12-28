/// <reference types="node" />
import { pathToFileURL } from 'node:url';
import { Buffer } from 'node:buffer';
import { stdout } from 'node:process';

/** Node 没有 WebView 的 asset 协议。 */
export function convertFileSrc(path: string) { return pathToFileURL(path).href; }

let sequence = 0;
const calls = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void }>();
type Listener = (event: { payload: unknown }) => void;
const listeners = new Set<Listener>();

/** 只在 UTF-8 字符边界截断，保证 Rust 逐行解码后能无损拼回原始 JSON。 */
export function send(packet: object): void {
  const bytes = Buffer.from(JSON.stringify(packet));
  if (bytes.length <= 48 * 1024) {
    stdout.write(bytes);
    stdout.write('\n');
    return;
  }
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + 8000, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    stdout.write(JSON.stringify({ part: bytes.toString('utf8', start, end), last: end === bytes.length }) + '\n');
    start = end;
  }
}

/** 同一进程中的并行工具和子代理共享 RPC 序号。 */
export function invoke(cmd: string, args: object = {}): Promise<unknown> {
  const rpc = ++sequence;
  return new Promise((resolve, reject) => {
    calls.set(rpc, { resolve, reject });
    send({ rpc, cmd, args });
  });
}

/** 模型请求自行按 requestId 过滤流事件。 */
export async function listen(event: string, listener: Listener) {
  if (event !== 'model-stream') throw new Error(`不支持的事件：${event}`);
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 分派宿主事件及乱序到达的命令回复。 */
export function dispatch(packet: { event: 'model-stream'; payload: unknown } | { rpc: number; value?: unknown; error?: string }) {
  if ('event' in packet) {
    if (packet.event === 'model-stream') for (const listener of listeners) listener(packet);
    return;
  }
  const call = calls.get(packet.rpc);
  if (!call) return;
  calls.delete(packet.rpc);
  if (packet.error !== undefined) call.reject(new Error(packet.error));
  else call.resolve(packet.value);
}
