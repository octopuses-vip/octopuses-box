import { readDocumentFile } from "../app/desktop/documentFiles";
import type { ChatMessage } from "./client";
import { MAX_DOCUMENT_BYTES } from "./documentFormats";

export interface DocumentPart {
  type: "document";
  document: { id: string; name: string; mime: string; size: number };
}

interface UploadPart {
  type: "file";
  file: { filename: string; file_data: string };
}

export class DocumentRequestError extends Error {}

const MAX_REQUEST_DOCUMENT_BYTES = 30 * 1024 * 1024;

export function hasDocumentInput(messages: ChatMessage[]): boolean {
  return messages.some(({ content }) => Array.isArray(content) && content.some((p) => p.type === "document"));
}

/** 两种发送方式都按实际请求校验，包括历史消息和重复出现的附件。 */
export function requestDocuments(messages: ChatMessage[]) {
  const documents: DocumentPart["document"][] = [];
  let total = 0;
  for (const { content } of messages) {
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type !== "document") continue;
      const { name, size } = part.document;
      if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_DOCUMENT_BYTES) {
        throw new DocumentRequestError(`文档附件「${name}」的大小无效，请重新添加。`);
      }
      total += size;
      if (total > MAX_REQUEST_DOCUMENT_BYTES) {
        throw new DocumentRequestError("当前请求（含历史消息）的文档附件合计超过 30 MB。请减少附件，或在新会话中分批发送。");
      }
      documents.push(part.document);
    }
  }
  return documents;
}

/** Replace local references only at transport time. History and checkpoints never carry Base64. */
export async function materializeDocuments(messages: ChatMessage[], scope?: string | null, signal?: AbortSignal) {
  requestDocuments(messages);
  const loaded = new Map<string, string>();
  const result = [];
  for (const message of messages) {
    if (!Array.isArray(message.content) || !message.content.some((part) => part.type === "document")) {
      result.push(message);
      continue;
    }
    const content: (Exclude<(typeof message.content)[number], DocumentPart> | UploadPart)[] = [];
    for (const part of message.content) {
      if (part.type !== "document") { content.push(part); continue; }
      const { id, name, mime, size } = part.document;
      signal?.throwIfAborted();
      const key = `${id}:${size}`;
      let data = loaded.get(key);
      if (data === undefined) {
        try { data = await readDocumentFile(scope, id, size, signal); }
        catch (error) {
          signal?.throwIfAborted();
          const detail = error instanceof Error ? error.message : String(error);
          throw new DocumentRequestError(`无法读取「${name}」的原文件：${detail}。请重新添加；若是历史附件，可在新会话中重新发送。`);
        }
        loaded.set(key, data);
      }
      signal?.throwIfAborted();
      content.push({ type: "file", file: { filename: name, file_data: `data:${mime};base64,${data}` } });
    }
    result.push({ ...message, content });
  }
  return result;
}

export interface DocumentRejection { hint: string; unsupported?: true }

/** 不把同一段错误中分散出现的“unsupported”和“file”当成文件能力拒绝。 */
function rejectsDocumentInput(detail: string) {
  const text = detail.replace(/['"`‘’“”]/g, "").replace(/[:：\s]+/g, " ").trim();
  // 拒绝文件名、链接或编码等单个参数，不说明模型没有文档输入能力。
  if (/\bfile (?:names?|ids?|urls?|paths?|purposes?|encodings?)\b|文件名|文件编码|文件地址/.test(text)) return false;
  // 兼容 OpenAI 枚举校验和只返回错误码的网关（例如 unsupported_file_type）。
  if (/\b(?:invalid (?:value|enum|type)|unknown (?:content type|type|field)|unsupported (?:value|type|field)) (?:input )?file(?: data)?(?:[., ]|$)/.test(text)
      || /\b(?:unknown|unrecognized|unsupported) (?:parameter|field) messages\[\d+\]\.content\[\d+\]\.file(?:[., ]|$)/.test(text)
      || /\bfile is not (?:one of|a valid (?:type|value))\b/.test(text)
      || /\b(?:expected|allowed|supported) (?:one of|types|values)\b.{0,120}\b(?:got|received) (?:input )?file\b/.test(text)) return true;
  // 必须明确指向文档；单独的 HTTP 415 或 unsupported content-type 也可能是 JSON 信封问题。
  if (/\b(?:unsupported|(?:does not|doesnt|cannot|not) (?:accept|support)|not allowed) (?:the |this )?(?:input |content (?:part )?type |mime type |media type |type )?(?:files?|documents?|pdf|docx|xlsx|pptx|application\/pdf)\b/.test(text)
      || /\b(?:files?|documents?|pdf|docx|xlsx|pptx)(?: (?:type|format|uploads?|inputs?|parts?|data))? (?:is |are )?(?:unsupported|not (?:supported|allowed|accepted))\b/.test(text)) return true;
  return /(?:不支持|不接受|无法接收)(?:此|该|当前|上传|输入|原始|原|类型的|格式的|的| ){0,6}(?:文件|文档|pdf|docx|xlsx|pptx)/.test(text)
    || /(?:文件|文档|pdf)(?:格式|类型|输入|上传)?(?:暂时|暂|目前)?不支持/.test(text);
}

/** 只检查错误通道中的 code/type/message，不根据 HTTP 状态或请求回显推断可回退。 */
export function documentRejection(status: number | undefined, detail: string): DocumentRejection | undefined {
  if (status === 413) return { hint: "模型服务拒绝了过大的请求。请拆分文档、减少附件，或在新会话中分批发送。" };
  if (status !== undefined && ![400, 415, 422].includes(status)) return;
  const text = detail.toLowerCase().replace(/[_-]/g, " ").replace(/\s+/g, " ");
  if (/authentication|unauthori[sz]ed|forbidden|permission|api key|access denied|rate limit|quota|content ?filter|content ?policy|safety|鉴权|权限|限流|余额|内容过滤|网络错误|timeout|timed out|超时/.test(text)) return;
  if (/password|encrypted|密码保护|加密/.test(text)) {
    return { hint: "模型服务无法读取受密码保护的文件，请先解锁，再添加原文件。" };
  }
  if (/corrupt|malformed|invalid (?:pdf|file data|base64)|failed to (?:read|parse|decode)|损坏|解析失败|解码失败/.test(text)) {
    return { hint: "模型服务无法解析原文件，文件可能损坏。请重新下载或从源文档重新导出后再发送。" };
  }
  if (/file size|too (?:large|many|big)|limit exceeded|exceed|maximum size|文件大小|超过|过大|超限|上限|过多/.test(text)) {
    return { hint: "模型服务报告文档大小超限。请拆分文件或换用支持更大文件的模型服务。" };
  }
  if (rejectsDocumentInput(text)) {
    return {
      unsupported: true,
      hint: "当前模型服务不支持此原文件格式或文件输入。原件模式不会改用本地提取。可在「设置 → 模型与连接」选择智能兼容模式，或切换模型。",
    };
  }
  if (status) return { hint: "请求包含文档原件，请确认文件可打开，且当前模型服务支持该格式的文件输入。" };
}
