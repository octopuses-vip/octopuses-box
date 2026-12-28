// 业务信封预留 4 KiB 给 Tauri 回调、请求头和平台封装。
const ENVELOPE_BYTES = 56 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;
const encoder = new TextEncoder();

/** 计入命令和全部参数，不能只按正文长度决定是否内联。 */
function fits(cmd: string, payload: Record<string, unknown>) {
  return encoder.encode(JSON.stringify({ cmd, payload })).length <= ENVELOPE_BYTES;
}

/** 小包原样发送；大字段按 UTF-8 分片，二次转义超限时缩片。 */
export async function invokeWithUpload<T>(
  command: string,
  args: Record<string, unknown>,
  field: string,
  value: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  signal?.throwIfAborted();
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('IPC 参数无法序列化');
  const bytes = new Blob([json]).size;
  if (bytes <= ENVELOPE_BYTES && fits(command, { ...args, [field]: value })) {
    return invoke<T>(command, { ...args, [field]: value });
  }
  if (bytes > MAX_BYTES) throw new Error('IPC 上传超过 64 MiB 限额');
  if (!fits(command, { ...args, uploadId: '0'.repeat(32) })) throw new Error('IPC 附加参数过大');
  const uploadId = await invoke<string>('ipc_upload_begin', { command, bytes });
  try {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
    const buffer = new Uint8Array(ENVELOPE_BYTES - 256);
    let index = 0;
    for (let offset = 0; offset < json.length;) {
      signal?.throwIfAborted();
      const slice = json.slice(offset, offset + buffer.length + 1);
      let capacity = buffer.length;
      for (;;) {
        const { read, written } = encoder.encodeInto(slice, buffer.subarray(0, capacity));
        const chunk = decoder.decode(buffer.subarray(0, written));
        const args = { uploadId, index, chunk };
        if (fits('ipc_upload_append', args)) {
          await invoke('ipc_upload_append', args);
          offset += read;
          index++;
          break;
        }
        capacity = Math.floor(capacity / 2);
      }
    }
    signal?.throwIfAborted();
    return await invoke<T>(command, { ...args, uploadId });
  } catch (error) {
    await invoke('ipc_upload_drop', { uploadId }).catch(() => {});
    throw error;
  }
}
