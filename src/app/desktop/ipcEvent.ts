interface Fragment {
  ipcPart: string;
  count: number;
  index: number;
  chunk: string;
}

/** 按监听器独立还原事件。UTF-8 字符可能跨字节片，必须在拼合后解码。 */
export async function listenFramed<T>(name: string, handler: (event: { payload: T }) => void) {
  const { listen } = await import('@tauri-apps/api/event');
  const pending = new Map<string, { chunks: string[]; timer: ReturnType<typeof setTimeout> }>();
  const stop = await listen<T | Fragment>(name, ({ payload }) => {
    if (!payload || typeof payload !== 'object' || !('ipcPart' in payload)) {
      handler({ payload: payload as T });
      return;
    }
    const { ipcPart, index, count, chunk } = payload as Fragment;
    if (index === 0 && !pending.has(ipcPart)) {
      pending.set(ipcPart, { chunks: [], timer: setTimeout(() => pending.delete(ipcPart), 120_000) });
    }
    const entry = pending.get(ipcPart);
    if (!entry || entry.chunks.length !== index) return;
    entry.chunks.push(chunk);
    if (entry.chunks.length !== count) return;
    pending.delete(ipcPart);
    clearTimeout(entry.timer);
    // 非末片均为 42 KiB（3 的倍数），无 base64 填充。
    const bytes = Uint8Array.from(atob(entry.chunks.join('')), char => char.charCodeAt(0));
    handler({ payload: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) });
  });
  return () => {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    return stop();
  };
}
