/**
 * 输入附件处理：文档保存原始字节，仅在请求模型时读取附件原件。
 */

import { saveDocumentFile } from "../app/desktop/documentFiles";
import { nextId } from "../app/ids";
import type { MessageAttachment } from "../app/types";
import type { ChatContentPart } from "./client";
import { isAudioFile, isNativeAudioFile, type AudioFile } from "../audio/files";
import { DOCUMENT_MIME, MAX_DOCUMENT_BYTES, documentFormat, extensionOf } from "./documentFormats";

/** 单张图片的大小上限 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** 常见文本格式也作为原文件；系统缺少 MIME 时按扩展名识别。 */
const TEXT_EXTENSIONS = [
  "txt", "md", "markdown", "json", "jsonc", "csv", "tsv", "log", "yml", "yaml",
  "xml", "html", "htm", "css", "scss", "js", "jsx", "ts", "tsx", "vue",
  "java", "kt", "py", "rs", "go", "rb", "php", "sql", "sh", "zsh",
  "toml", "ini", "conf", "env", "gradle", "properties",
  "c", "h", "cc", "cpp", "hpp", "cs", "swift", "dart", "r", "svelte", "bat", "ps1",
];

/**
 * 扩展名 → MIME 对照（开发者 Jan）：只覆盖本应用真正会处理的类型。
 *
 * 这张表的存在理由：桌面端原生拖放只给本机绝对路径，还原成 `File` 时若不显式带类型，
 * `file.type` 就是空串；按扩展名补齐后再区分图片、文档与其他附件。
 * 浏览器端由系统给 File 带好 MIME，两条通道必须归一到同一份判定依据上。
 */
const EXTENSION_MIME: Record<string, string> = {
  // 图片：与 createAttachment 的 `image/` 分支对应
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  // 文本：与 TEXT_EXTENSIONS 白名单保持一致，避免同一种文件在两条判定里落到不同分支
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  jsonc: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  log: "text/plain",
  yml: "text/yaml",
  yaml: "text/yaml",
  xml: "text/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  scss: "text/x-scss",
  js: "text/javascript",
  jsx: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  vue: "text/plain",
  java: "text/plain",
  kt: "text/plain",
  py: "text/x-python",
  rs: "text/plain",
  go: "text/plain",
  rb: "text/x-ruby",
  php: "text/x-php",
  sql: "text/plain",
  sh: "text/x-sh",
  zsh: "text/x-sh",
  toml: "text/plain",
  ini: "text/plain",
  conf: "text/plain",
  env: "text/plain",
  gradle: "text/plain",
  properties: "text/plain",
  ...DOCUMENT_MIME,
};

/**
 * 按扩展名推断 MIME（开发者 Jan）；认不出时返回空串。
 *
 * 空串不代表拒绝：`isTextFile` 仍按扩展名白名单兜底，未知类型交由 `createAttachment`
 * 给出可读的拒绝原因。路径还原成 `File` 时要用它补齐类型。
 */
export function mimeFromName(name: string): string {
  const ext = extensionOf(name);
  return Object.hasOwn(EXTENSION_MIME, ext) ? EXTENSION_MIME[ext] : "";
}

/** 识别普通文本文件；Office 和 RTF 等按结构化文档确定 MIME。 */
export function isTextFile(file: Pick<File, "name" | "type">): boolean {
  return !documentFormat(file.name, file.type) &&
    (file.type.startsWith("text/") || TEXT_EXTENSIONS.includes(extensionOf(file.name)) ||
      /^(?:\.(?:env(?:\..+)?|gitignore|gitattributes|editorconfig|npmrc)|Dockerfile|Makefile|LICENSE)$/i.test(file.name));
}

/** 文件管理器未提供具体 MIME 时按扩展名兜底。 */
export function attachmentMime(file: File): string {
  const format = documentFormat(file.name, file.type);
  const declared = file.type.split(";", 1)[0].trim();
  return format ? DOCUMENT_MIME[format] : declared && declared !== "application/octet-stream" ? declared : mimeFromName(file.name);
}

export type AttachmentResult =
  | { ok: true; attachment: MessageAttachment }
  | { ok: false; reason: string };

/** 把字节数格式化成人读的大小，用于附件条与消息气泡 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 把文件读成 data URL（开发者 Jan）：图片走这条路径，随消息以 image_url 发送 */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    reader.readAsDataURL(file);
  });
}

/** 剪贴板里的图片常常没有文件名，按 MIME 补一个 */
function fallbackName(file: File): string {
  if (file.name.length > 0) return file.name;
  const subtype = file.type.split("/")[1];
  return subtype ? `粘贴的图片.${subtype}` : "粘贴的图片";
}

async function originalDocument(file: File, name: string, mime: string, cachePath?: string | null): Promise<AttachmentResult> {
  if (file.size > MAX_DOCUMENT_BYTES) {
    return { ok: false, reason: `${name} 超过 ${formatBytes(MAX_DOCUMENT_BYTES)}，未添加` };
  }
  if (!file.size) return { ok: false, reason: `${name} 是空文件，请重新选择` };
  try {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    await saveDocumentFile(cachePath, id, file);
    return { ok: true, attachment: { id, kind: "document", name, mime, size: file.size, dataUrl: null, text: null } };
  } catch (error) {
    return { ok: false, reason: `${name}：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 添加时不解析文件、不上传；图片和音视频保持原有处理方式。 */
export async function createAttachment(file: AudioFile, cachePath?: string | null): Promise<AttachmentResult> {
  const native = isNativeAudioFile(file);
  const format = native ? undefined : documentFormat(file.name, file.type);
  if (!native && format) return originalDocument(file, file.name || `附件.${format}`, DOCUMENT_MIME[format], cachePath);
  if (isAudioFile(file)) {
    const { createAudioAttachment } = await import("../audio/attachments");
    return { ok: true, attachment: await createAudioAttachment(file, cachePath) };
  }
  if (native) return { ok: false, reason: "此本地文件不是支持的音视频格式" };
  const name = fallbackName(file);
  const mime = attachmentMime(file);

  if (mime.startsWith("image/")) {
    if (file.size > MAX_IMAGE_BYTES) {
      return { ok: false, reason: `${name} 超过 ${formatBytes(MAX_IMAGE_BYTES)}，未添加` };
    }
    return {
      ok: true,
      attachment: {
        id: nextId("att"),
        name,
        mime,
        size: file.size,
        kind: "image",
        dataUrl: await readAsDataUrl(file.type === mime ? file : new File([file], name, { type: mime })),
        text: null,
      },
    };
  }

  if (isTextFile(file)) {
    return originalDocument(file, file.name || "附件.txt", mime || "text/plain", cachePath);
  }

  return { ok: false, reason: `${name}（${mime || "未知类型"}）暂不支持。可添加 PDF、Office、OpenDocument、RTF、文本、图片或音视频文件` };
}

/**
 * 把后端回传的 base64 拼成 data URL。
 *
 * 截图 / 网页截图走的是与用户粘贴图片完全相同的 `image_url` 通路，
 * 这样「看 → 点 → 再看」的视觉闭环不需要另开一条多模态通道。
 */
export function bytesToDataUrl(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

/** 新文档用原件引用；旧会话保留已有文字；音视频仍只提供本地附件标识。 */
export function toUserContent(
  text: string,
  attachments: MessageAttachment[],
  includeImages = true,
): string | ChatContentPart[] {
  if (attachments.length === 0) return text;

  const images = attachments.filter((item) => item.kind === "image" && item.dataUrl !== null);
  const documents = attachments.filter((item) => item.kind === "document");
  const files = attachments.filter((item) => item.kind === "file" && item.text !== null);

  let body = text;
  for (const file of files) {
    body += `${body.trim().length > 0 ? "\n\n" : ""}<file name="${file.name}">\n${file.text ?? ""}\n</file>`;
  }
  for (const audio of attachments.filter((item) => item.kind === "audio")) {
    body += `${body.trim().length > 0 ? "\n\n" : ""}[音视频原文件附件，尚未转写：${JSON.stringify({ attachmentId: audio.id, name: audio.name, mime: audio.mime, size: audio.size })}。需要识别内容时使用 transcribe_audio；仅附加文件不代表要求转写。]`;
  }

  if (!includeImages) {
    body = [body, ...images.map((image) => `[图片附件：${image.name}；ID ${image.id}]`)].filter(Boolean).join("\n");
    if (!documents.length) return body;
  }
  const parts: ChatContentPart[] = [];
  if (body.trim().length > 0) parts.push({ type: "text", text: body });
  for (const { id, name, mime, size } of documents) {
    parts.push({ type: "document", document: { id, name, mime, size } });
  }
  for (const image of includeImages ? images : []) {
    parts.push({ type: "image_url", image_url: { url: image.dataUrl as string } });
  }
  return parts;
}
