// Tauri invoke_system 初始化脚本，先于应用模块和插件执行。
;(function () {
  const key = __INVOKE_KEY__;
  const part = 42 * 1024;
  const encoder = new TextEncoder();
  const api = window.__TAURI_INTERNALS__;

  /** 保留 Tauri Channel、Map 和嵌套二进制的序列化约定。 */
  function serialize(_, value) {
    if (value instanceof Map) return Object.fromEntries(value);
    if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
    if (value instanceof Uint8Array) return Array.from(value);
    if (typeof value?.__TAURI_TO_IPC_KEY__ === 'function') return value.__TAURI_TO_IPC_KEY__();
    return value;
  }

  /** 只经 Wry postMessage 发帧，计入完整信封；传输失败不重放有副作用的命令。 */
  function frame(token, offset, size, bytes) {
    const chunk = bytes ? btoa(String.fromCharCode(...bytes)) : null;
    return new Promise((resolve, reject) => {
      const callback = api.transformCallback(value => { api.unregisterCallback(error); resolve(value); }, true);
      const error = api.transformCallback(reason => { api.unregisterCallback(callback); reject(reason); }, true);
      try {
        const message = JSON.stringify({
          cmd: 'ipc_frame', callback, error, payload: { token, offset, size, chunk },
          options: { customProtocolIpcBlocked: true }, __TAURI_INVOKE_KEY__: key,
        });
        if (encoder.encode(message).length > 60 * 1024) throw new Error('IPC 帧超过 60 KiB');
        window.ipc.postMessage(message);
      } catch (cause) {
        api.runCallback(error, cause);
      }
    });
  }

  /** 整体按 UTF-8 编码再切字节，不切开代理对或对 JSON 片段重复转义。 */
  async function send({ cmd, payload, options }) {
    const headers = Object.fromEntries(new Headers(options?.headers));
    const raw = Array.isArray(payload) || ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer;
    if (ArrayBuffer.isView(payload)) payload = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
    const data = encoder.encode(JSON.stringify({ cmd, payload, headers, raw }, serialize));
    let reply = '';
    for (let offset = 0; offset < data.length; offset += part) {
      reply = await frame(reply, offset, data.length, data.subarray(offset, offset + part));
    }
    const [kind, length, token, first] = reply.split(':');
    const size = Number(length);
    if (!['b', 'e', 'j'].includes(kind) || !Number.isSafeInteger(size) || size < 0) throw new Error('IPC 响应无效');
    const result = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += part) {
      const bytes = atob(offset ? await frame(token, offset, size) : first);
      if (bytes.length !== Math.min(part, size - offset)) throw new Error('IPC 分片长度错误');
      for (let i = 0; i < bytes.length; i++) result[offset + i] = bytes.charCodeAt(i);
    }
    if (kind === 'b') return result.buffer;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result));
    if (kind === 'e') throw value;
    return value;
  }

  Object.defineProperty(api, 'postMessage', {
    value(message) {
      send(message).then(value => api.runCallback(message.callback, value), cause => api.runCallback(message.error, cause));
    },
  });
})();
