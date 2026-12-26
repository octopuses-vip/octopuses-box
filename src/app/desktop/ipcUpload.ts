/** 大字段按 JSON 的 UTF-8 字节计量。即使全是转义字符，单次 append 仍小于 256 KiB。 */
const INLINE_BYTES = 256 * 1024;
const CHUNK_BYTES = 96 * 1024;
const MAX_BYTES = 64 * 1024 * 1024;

/** 小包保留原参数；大包串行发送，只有原命令能消费已完成的上传。 */
export async function invokeWithUpload<T>(
  command: string,
  args: Record<string, unknown>,
  field: string,
  value: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  signal?.throwIfAborted();
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("IPC 参数无法序列化");
  const bytes = new Blob([json]).size;
  if (bytes <= INLINE_BYTES) return invoke<T>(command, { ...args, [field]: value });
  if (bytes > MAX_BYTES) throw new Error("IPC 上传超过 64 MiB 限额");

  const uploadId = await invoke<string>("ipc_upload_begin", { command, bytes });
  try {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
    const buffer = new Uint8Array(CHUNK_BYTES);
    let index = 0;
    for (let offset = 0; offset < json.length;) {
      signal?.throwIfAborted();
      // encodeInto 不拆开代理对；限制输入切片以免每轮重扫剩余全文。
      const { read, written } = encoder.encodeInto(json.slice(offset, offset + CHUNK_BYTES + 1), buffer);
      const chunk = decoder.decode(buffer.subarray(0, written));
      await invoke("ipc_upload_append", { uploadId, index, chunk });
      offset += read;
      index++;
    }
    signal?.throwIfAborted();
    return await invoke<T>(command, { ...args, uploadId });
  } catch (error) {
    await invoke("ipc_upload_drop", { uploadId }).catch(() => {});
    throw error;
  }
}
