import { invoke } from '@tauri-apps/api/core';

const CHUNK_BYTES = 26 * 1024;

/** 内联返回 JSON 值，只有带 readId 的对象是快照描述。 */
export async function readSnapshot<T>(command: string, query: Record<string, unknown>, label: string, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const invalid = `${label}快照无效或已过期`;
  const parse = (body: string) => {
    try { return JSON.parse(body); }
    catch { throw new Error(`${label}已损坏，请保留文件并检查`); }
  };
  const result = parse(await invoke<string>(command, query));
  if (!result || typeof result !== 'object' || !('readId' in result)) return result as T;
  if (typeof result?.readId !== 'string') throw new Error(invalid);
  const { readId, bytes } = result;
  try {
    if (!Number.isSafeInteger(bytes) || bytes <= CHUNK_BYTES || bytes > 128 * 1024 * 1024) throw new Error(invalid);
    const encoder = new TextEncoder();
    const parts: string[] = [];
    let offset = 0;
    while (offset < bytes) {
      signal?.throwIfAborted();
      const chunk = await invoke<string>('journal_read_chunk', { readId, offset });
      if (typeof chunk !== 'string' || !chunk) throw new Error(invalid);
      const length = encoder.encode(chunk).length;
      if (length > CHUNK_BYTES || offset + length > bytes || (offset + length < bytes && length < CHUNK_BYTES - 3)) {
        throw new Error(invalid);
      }
      parts.push(chunk);
      offset += length;
    }
    return parse(parts.join(''));
  } catch (error) {
    await invoke('journal_read_drop', { readId }).catch(() => {});
    throw error;
  }
}
