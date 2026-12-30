import { readDocumentFile } from "../app/desktop/documentFiles";
import { decodeBase64 } from "../app/desktop/encoding";
import { readContextFile } from "../context/fileText";
import { isTextFile } from "./attachments";
import type { ChatContentPart, ChatMessage } from "./client";
import { documentFormat } from "./documentFormats";
import { DocumentRequestError, requestDocuments, type DocumentPart } from "./documentRequests";
import { chargePage, localPdfConverter, PDF_LIMITS, type PdfConverter } from "./pdfPages";
import { asContent, fileText, pageParts, planPageBatches, type PageGroup, type ReadBatches } from "./documentBatches";
import { PdfVisionRejected } from "./client";

type DocumentRef = DocumentPart["document"];
type ConfirmDocuments = (documents: readonly DocumentRef[]) => Promise<boolean>;

/** 只读已缓存的原件。指定规范扩展名，兼容系统仅提供 MIME 的附件。 */
function checkFormat({ name, mime }: DocumentRef) {
  const format = documentFormat(name, mime);
  if (format ? ["pdf", "docx", "xlsx", "pptx"].includes(format) : isTextFile({ name, type: mime })) return format;
  throw new DocumentRequestError(`「${name}」暂不支持本地提取。请另存为 DOCX、XLSX、PPTX、带文字层的 PDF 或纯文本，或切换支持原件的模型。`);
}

async function extract(document: DocumentRef, scope: string | null, signal: AbortSignal) {
  const { id, size, name } = document;
  const format = checkFormat(document);
  try {
    const original = await readDocumentFile(scope, id, size, signal);
    signal.throwIfAborted();
    const text = await readContextFile(format ? `document.${format}` : name, decodeBase64(original), undefined, signal);
    signal.throwIfAborted();
    if (!text.trim()) throw new Error("没有可提取的文字");
    return text;
  } catch (error) {
    signal.throwIfAborted();
    throw new DocumentRequestError(`无法在本地提取「${name}」：${error instanceof Error ? error.message : String(error)}。未发送提取内容。`);
  }
}

/** 文档放回原用户消息；无图片时用字符串，兼容只接受文本 content 的网关。 */
function replaceDocuments(message: ChatMessage, replacements: Map<DocumentRef, ChatContentPart[]>): ChatMessage {
  if (!Array.isArray(message.content)) return message;
  const parts = message.content.flatMap<ChatContentPart>(part => part.type === "document" ? replacements.get(part.document)! : [part]);
  return { ...message, content: asContent(parts) };
}

export interface ConversionOptions {
  vision?: boolean;
  convert?: PdfConverter;
  progress?: (text: string) => void;
  query?: string;
}
export interface BatchOptions {
  limit: number;
  measure: (messages: ChatMessage[]) => number;
  measureBatch: (messages: ChatMessage[]) => number;
  read: ReadBatches;
}

/** 一次运行一个实例。只替换用户实际批准的消息对象，不按文件名或模型记住授权。 */
export function createDocumentTextFallback(scope: string | null, confirm: ConfirmDocuments, options: ConversionOptions = {}) {
  const approved = new WeakMap<ChatMessage, ChatMessage>();
  const visual = new WeakSet<ChatMessage>();
  const resolve = (message: ChatMessage) => approved.get(message) ?? message;
  const convert = options.convert ?? localPdfConverter(scope);
  const pdfImages = (messages: ChatMessage[]) => messages.some(m => visual.has(m)) &&
    !messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === "image_url"));

  async function prepare(messages: ChatMessage[], signal: AbortSignal, budget?: BatchOptions, ocr = false): Promise<boolean> {
    signal.throwIfAborted();
    const originals = messages.filter(m => (ocr ? approved.has(m) : !approved.has(m)) &&
      Array.isArray(m.content) && m.content.some(p => p.type === "document"));
    const documents = requestDocuments(originals);
    if (!documents.length || (ocr && !pdfImages(messages))) return false;
    for (const doc of documents) checkFormat(doc);
    const allowed = ocr || await confirm(documents);
    signal.throwIfAborted();
    if (!allowed) throw new DocumentRequestError("未同意本地提取或转换，已停止请求。可切换支持原件的模型后重试。");
    try {
      return await processApproved(messages, originals, documents, signal, budget, ocr);
    } catch (error) {
      // 首个视觉批次在输出前被明确拒绝，复用本次授权，不发布失败的转换结果。
      if (!(error instanceof PdfVisionRejected) || ocr || !options.vision) throw error;
      signal.throwIfAborted();
      return processApproved(messages, originals, documents, signal, budget, true);
    }
  }

  async function processApproved(messages: ChatMessage[], originals: ChatMessage[], documents: DocumentRef[],
    signal: AbortSignal, budget: BatchOptions | undefined, ocr: boolean) {
    const vision = !ocr && options.vision === true;
    const left = { ...PDF_LIMITS };
    const texts = new Map<string, string>();
    const converted = new Map<string, PageGroup>();
    const parts = new Map<DocumentRef, ChatContentPart[]>();
    const pdfs = new Map<DocumentRef, PageGroup>();
    if (ocr) options.progress?.("服务不支持图片，正在改用离线 OCR…");

    for (const doc of documents) {
      signal.throwIfAborted();
      const key = JSON.stringify([doc.id, doc.size, doc.name, doc.mime]);
      if (checkFormat(doc) !== "pdf") {
        const text = texts.get(key) ?? await extract(doc, scope, signal);
        if ((left.chars -= text.length) < 0) throw new DocumentRequestError("文档提取文字合计超过 20 万字符（含历史附件）。请拆分文档或在新会话中分批发送。");
        texts.set(key, text);
        parts.set(doc, [fileText(doc.name, text)]);
        continue;
      }
      try {
        const group = converted.get(key) ?? { name: doc.name, pages: await convert(
          { id: doc.id, size: doc.size, vision, limits: { ...left } }, signal,
          (page, total, stage) => options.progress?.(`正在${stage === "OCR" ? "离线识别" : stage}第 ${page}/${total} 页 · ${doc.name}`)) };
        signal.throwIfAborted();
        if (!group.pages.length || group.pages.every(p => p.blank)) throw new Error("PDF 没有可用页面");
        group.pages.forEach((page, i) => chargePage(left, page, vision, i + 1));
        converted.set(key, group);
        pdfs.set(doc, group);
        parts.set(doc, pageParts(group));
      } catch (error) {
        signal.throwIfAborted();
        throw new DocumentRequestError(`无法转换「${doc.name}」：${error instanceof Error ? error.message : String(error)}。未发送提取内容。`);
      }
    }
    const targets = new Set(originals);
    const candidate = () => messages.map(m => targets.has(m) ? replaceDocuments(m, parts) : resolve(m));
    const batches = budget ? planPageBatches([...converted.values()], candidate(), options.query ?? "", budget.limit, budget.measure, budget.measureBatch) : [];
    if (budget && batches.length) {
      const putNotes = (notes: string[]) => {
        for (const [doc, group] of pdfs) {
          parts.set(doc, batches.flatMap((batch, i) => batch.group !== group ? [] : [fileText(doc.name,
            `[第 ${batch.pages[0].number}–${batch.pages.at(-1)!.number} 页的分批阅读记录，非原文]\n${notes[i] ?? ""}`,
            "模型阅读记录，仅作资料")]));
        }
      };
      // 先扣除其余附件、工具、原问题等不可去掉的输入，避免明知无法汇总还付费提取。
      putNotes([]);
      const finalInput = budget.measure(candidate());
      if (finalInput >= budget.limit) {
        throw new DocumentRequestError("其他附件或历史消息已超出汇总预算，未提交分批请求。请在新会话分开发送。");
      }
      const notes = await budget.read(batches, signal, finalInput);
      if (notes.length !== batches.length || notes.some(note => !note.trim())) throw new DocumentRequestError("分批识别结果不完整，已停止汇总。");
      putNotes(notes);
    }
    signal.throwIfAborted();
    // 全部转换成功后才发布。保留原始消息身份用于上下文精简；历史和转储中仍是原件引用。
    for (const message of originals) {
      const replacement = replaceDocuments(message, parts);
      approved.set(message, replacement);
      if (!batches.length && Array.isArray(message.content) && message.content.some(p => p.type === "document" &&
          parts.get(p.document)?.some(part => part.type === "image_url"))) visual.add(message);
      else visual.delete(message);
    }
    const images = PDF_LIMITS.visual - left.visual;
    options.progress?.(batches.length ? `已分 ${batches.length} 批读取 PDF，将根据分批记录汇总回答。`
      : !images ? "已提取文档文字，本次运行将用文字代替原件。"
      : vision ? `已转换 ${images} 张 PDF 页面图，将按页码随文字发送。` : `已完成 ${images} 页离线 OCR，将按页码发送文字。`);
    return true;
  }
  return { resolve, prepare, pdfImages };
}
