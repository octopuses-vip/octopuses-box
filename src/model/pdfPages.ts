import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { readDocumentFile } from "../app/desktop/documentFiles";
import { openPageOcr } from "../cv/client";
import { base64ByteLength, decodeBase64 } from "../app/desktop/encoding";
import { DOCUMENT_TEXT_LIMIT, MAX_DOCUMENT_BYTES } from "./documentFormats";
import { MAX_PDF_PAGES, pageText, withPdf } from "./pdfAttachment";

export interface PdfPage {
  number: number;
  text: string;
  jpeg?: string;
  ocr?: true;
  blank?: true;
}
export interface PdfLimits { pages: number; visual: number; bytes: number; chars: number }
export const PDF_LIMITS: Readonly<PdfLimits> = { pages: MAX_PDF_PAGES, visual: 48, bytes: 24 * 1024 * 1024, chars: DOCUMENT_TEXT_LIMIT };
export const MAX_JPEG_BYTES = 4 * 1024 * 1024;
export interface PdfInput { id: string; size: number; vision: boolean; limits: PdfLimits }
export type PdfProgress = (page: number, total: number, stage: "分析" | "渲染" | "OCR") => void;
export type PdfConverter = (input: PdfInput, signal: AbortSignal, progress: PdfProgress) => Promise<PdfPage[]>;
export type OcrSession = { read: (image: string) => Promise<string>; close: () => Promise<void> };

/** 同时用于本地转换和桌面回传的校验。限制计入跨文档累计值，不能静默截页。 */
export function chargePage(left: PdfLimits, page: PdfPage, vision: boolean, number: number) {
  if (!page || page.number !== number || typeof page.text !== "string" ||
      (page.ocr !== undefined && page.ocr !== true) || (page.blank !== undefined && page.blank !== true) ||
      (page.blank && (page.text || page.jpeg || page.ocr)) || (!page.blank && !page.jpeg && !page.text.trim()) ||
      (page.ocr && vision)) throw new Error("PDF 页面数据不完整或顺序错误");
  if (--left.pages < 0) throw new Error(`PDF 合计超过 ${PDF_LIMITS.pages} 页，请拆分后发送`);
  if ((page.jpeg || page.ocr) && --left.visual < 0) throw new Error(`需渲染的页面超过 ${PDF_LIMITS.visual} 页，请拆分后发送`);
  if ((left.chars -= page.text.length) < 0) throw new Error("文档提取文字合计超过 20 万字符，请拆分后发送");
  if (page.jpeg !== undefined) {
    const prefix = "data:image/jpeg;base64,";
    if (!vision || typeof page.jpeg !== "string" || !page.jpeg.startsWith(prefix + "/9j/") ||
        page.jpeg.length > prefix.length + Math.ceil(MAX_JPEG_BYTES / 3) * 4) throw new Error("页面 JPEG 无效或超过 4 MB");
    const data = page.jpeg.slice(prefix.length);
    if (data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("页面图片编码无效");
    const bytes = base64ByteLength(data);
    if (bytes > MAX_JPEG_BYTES || (left.bytes -= bytes) < 0) throw new Error("页面图片超过大小限制，请拆分 PDF 后发送");
  }
}

/** 检测绘图指令，而非只看字数。带页眉、页码或隐藏文字层的扫描件仍然需要看图。 */
async function classify(page: PDFPageProxy, text: string, ops: typeof import("pdfjs-dist").OPS) {
  const { fnArray } = await page.getOperatorList();
  const raster = new Set([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject,
    ops.paintImageXObjectRepeat, ops.paintImageMaskXObjectRepeat, ops.paintImageMaskXObjectGroup,
    ops.paintInlineImageXObjectGroup, ops.paintSolidColorImageMask, ops.shadingFill]);
  let paths = 0;
  for (const op of fnArray) {
    if (raster.has(op)) return "visual";
    if (op === ops.constructPath || op === ops.rawFillPath) paths++;
  }
  if (paths >= 8 || (paths && !text) || text.includes("\ufffd")) return "visual";
  if (text) return "text";
  // 只有明确空白的页面才可标为空白，字体解码失败或轮廓字仍交给栅格化。
  return fnArray.some(op => op === ops.showText || op === ops.showSpacedText || op === ops.beginAnnotation) ? "visual" : "blank";
}

/** 每次只分配一页画布，按旋转后的长边缩放并填充白底。 */
async function renderJpeg(pdf: PDFDocumentProxy, page: PDFPageProxy, signal: AbortSignal) {
  const base = page.getViewport({ scale: 1 });
  const long = Math.max(base.width, base.height);
  if (!Number.isFinite(long) || long <= 0 || Math.min(base.width, base.height) <= 0) throw new Error("PDF 页面尺寸无效");
  const viewport = page.getViewport({ scale: 2048 / long });
  const width = Math.min(2048, Math.ceil(viewport.width)), height = Math.min(2048, Math.ceil(viewport.height));
  if (!(width > 0 && height > 0)) throw new Error("PDF 页面尺寸无效");
  type Surface = { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D };
  const factory = pdf.canvasFactory as { create(w: number, h: number): Surface; destroy(surface: Surface): void };
  const surface = factory.create(width, height);
  try {
    if (!surface.context) throw new Error("画布不可用");
    const drawing = page.render({ canvas: surface.canvas, canvasContext: surface.context, viewport, background: "white" });
    const cancel = () => drawing.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try { await drawing.promise; } finally { signal.removeEventListener("abort", cancel); }
    signal.throwIfAborted();
    const url = surface.canvas.toDataURL("image/jpeg", 0.9);
    if (!url.startsWith("data:image/jpeg;base64,/9j/") || url.length > Math.ceil(MAX_JPEG_BYTES / 3) * 4 + 23) {
      throw new Error("页面 JPEG 编码失败或超过 4 MB，请缩小页面后重试");
    }
    return url;
  } finally { factory.destroy(surface); }
}

/** 浏览器或桌面 WebView 内调用。后台进程没有 DOM，通过临时任务请求此转换。 */
export async function convertPdfPages(data: Uint8Array<ArrayBuffer>, input: PdfInput, signal: AbortSignal,
  progress: PdfProgress, openOcr: (signal: AbortSignal) => Promise<OcrSession> = openPageOcr): Promise<PdfPage[]> {
  const left = { ...input.limits };
  if (!data.length || data.length !== input.size || data.length > MAX_DOCUMENT_BYTES) throw new Error("PDF 原件大小无效");
  let reader: OcrSession | undefined;
  try {
    return await withPdf(data, signal, async (pdf, ops) => {
      if (pdf.numPages > left.pages) throw new Error(`PDF 合计超过 ${MAX_PDF_PAGES} 页，请拆分后发送`);
      const pages: PdfPage[] = [];
      for (let number = 1; number <= pdf.numPages; number++) {
        signal.throwIfAborted();
        progress(number, pdf.numPages, "分析");
        signal.throwIfAborted();
        let page: PDFPageProxy | undefined;
        try {
          page = await pdf.getPage(number);
          const native = await pageText(page);
          if (native.length > left.chars) throw new Error("文档提取文字合计超过 20 万字符，请拆分后发送");
          signal.throwIfAborted();
          const kind = await classify(page, native, ops);
          signal.throwIfAborted();
          const result: PdfPage = { number, text: native };
          if (kind === "blank") result.blank = true;
          if (kind === "visual") {
            if (left.visual <= 0) throw new Error(`需渲染的页面超过 ${PDF_LIMITS.visual} 页，请拆分后发送`);
            progress(number, pdf.numPages, "渲染");
            signal.throwIfAborted();
            const jpeg = await renderJpeg(pdf, page, signal);
            signal.throwIfAborted();
            if (input.vision) result.jpeg = jpeg;
            else {
              progress(number, pdf.numPages, "OCR");
              signal.throwIfAborted();
              reader ??= await openOcr(signal);
              signal.throwIfAborted();
              const recognized = (await reader.read(jpeg)).trim();
              if (!recognized) throw new Error("扫描版 PDF 离线 OCR 未识别出文字，请改用支持图片的模型或更清晰的原件");
              result.ocr = true;
              result.text = native && !recognized.includes(native) ? `${native}\n[整页 OCR，可能与文字层重复]\n${recognized}` : recognized;
            }
          }
          signal.throwIfAborted();
          chargePage(left, result, input.vision, number);
          pages.push(result);
        } catch (error) {
          signal.throwIfAborted();
          throw new Error(`第 ${number} 页：${error instanceof Error ? error.message : String(error)}`);
        } finally { page?.cleanup(); }
      }
      if (!pages.some(p => !p.blank)) throw new Error("PDF 只有空白页");
      return pages;
    }, true);
  } finally { await reader?.close(); }
}

export function localPdfConverter(scope: string | null): PdfConverter {
  return async (input, signal, progress) => {
    const encoded = await readDocumentFile(scope, input.id, input.size, signal);
    signal.throwIfAborted();
    return convertPdfPages(decodeBase64(encoded), input, signal, progress);
  };
}
