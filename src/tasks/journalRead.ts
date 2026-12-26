import { invoke } from '@tauri-apps/api/core';

const invalid = '任务日志快照无效或已过期';

/** 不传播 JSON.parse 中可能包含任务正文的错误片段。 */
function parse(body: string): unknown {
  try { return JSON.parse(body); }
  catch { throw new Error('任务日志已损坏，请保留文件并检查'); }
}

/** 按 UTF-8 偏移串行领取同一次查询的快照，拼齐之前不向业务层返回记录。 */
export async function readDesktopJournal(query: { path: string; id?: string; pendingOnly: boolean; threadId?: string }): Promise<unknown> {
  const result = parse(await invoke<string>('journal_read', query));
  if (Array.isArray(result)) return result;
  if (!result || typeof result !== 'object' || !('readId' in result) || typeof result.readId !== 'string') {
    throw new Error(invalid);
  }
  const { readId } = result;
  try {
    const bytes = 'bytes' in result ? result.bytes : undefined;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 128 * 1024 || bytes > 128 * 1024 * 1024) {
      throw new Error(invalid);
    }
    const encoder = new TextEncoder();
    const parts: string[] = [];
    let offset = 0;
    while (offset < bytes) {
      const chunk = await invoke<string>('journal_read_chunk', { readId, offset });
      if (typeof chunk !== 'string' || !chunk) throw new Error(invalid);
      const length = encoder.encode(chunk).length;
      if (length > 60 * 1024 || offset + length > bytes || (offset + length < bytes && length < 60 * 1024 - 3)) {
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
