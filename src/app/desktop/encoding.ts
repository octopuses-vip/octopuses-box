/** 桌面适配层：encoding。运行环境差异在此处理，界面只调用公开函数。 */

/** base64 文本解成字节，供 Blob 预览使用 */
export function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** 字节编码成 base64 文本（浏览器环境把下载的图片字节转成与后端一致的 base64 落盘） */
export function encodeBase64(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  // 分块拼接，避免一次性展开大数组撑爆调用栈
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

/** base64 文本对应的原始字节数（用于浏览器演示环境统计产物大小） */
export function base64ByteLength(encoded: string): number {
  const trimmed = encoded.replace(/=+$/, "").length;
  return Math.floor((trimmed * 3) / 4);
}
