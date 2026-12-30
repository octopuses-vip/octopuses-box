import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { DOCUMENT_TEXT_LIMIT } from "./documentFormats";

/** 按需加载，原件上传不解析 PDF。 */
export const MAX_PDF_PAGES = 200;

/** 浏览器与后台共用校验、停止和资源释放；仅智能转换请求像素解码资源。 */
export async function withPdf<T>(data: Uint8Array<ArrayBuffer>, signal: AbortSignal | undefined,
  visit: (pdf: PDFDocumentProxy, ops: typeof import("pdfjs-dist").OPS) => Promise<T>, render = false): Promise<T> {
  signal?.throwIfAborted();
  // PDF readers allow a short preamble before the signature; don't check only byte zero.
  if (!new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")) {
    throw new Error("文件不是有效的 PDF，可能下载不完整或与扩展名不符。请重新下载或从原文档导出 PDF 后再添加");
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // Vite 返回本地资源 URL；Node/esbuild 直接执行模块，注册内嵌的 WorkerMessageHandler，
  // 避免在单文件桌面执行器旁寻找不存在的 pdf.worker.mjs。
  const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs?url");
  if (typeof document !== "undefined") pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  signal?.throwIfAborted();
  const task = pdfjs.getDocument({
    data,
    useWorkerFetch: false,
    stopAtErrors: true,
    disableFontFace: !render || typeof document === "undefined",
    ...(render ? { maxImageSize: 32_000_000, canvasMaxAreaInBytes: 32 * 1024 * 1024 } : {}),
    ...(render && typeof document !== "undefined" ? {
      cMapUrl: "/pdf-assets/cmaps/", standardFontDataUrl: "/pdf-assets/standard_fonts/",
      wasmUrl: "/pdf-assets/wasm/",
    } : {}),
  });
  const abort = () => { void task.destroy().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const document = await task.promise;
    signal?.throwIfAborted();
    if (document.numPages > MAX_PDF_PAGES) {
      throw new Error(`超过 ${MAX_PDF_PAGES} 页，请拆分后添加`);
    }
    return await visit(document, pdfjs.OPS);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof pdfjs.PasswordException) {
      throw new Error("PDF 受密码保护，请解锁后重新添加");
    }
    if (error instanceof pdfjs.InvalidPDFException || (error instanceof Error && error.name === "UnknownErrorException")) {
      throw new Error("无法解析 PDF 结构，文件可能损坏或下载不完整。请重新下载或用原软件重新导出 PDF 后再添加");
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!signal?.aborted) await task.destroy();
  }
}

export async function pageText(page: PDFPageProxy) {
  const content = await page.getTextContent();
  return content.items.map(item => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("").trim();
}

/** 普通上下文与知识库仍只提取文字，不隐式开启视觉输入或 OCR。 */
export async function readPdfText(file: File, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return withPdf(new Uint8Array(await file.arrayBuffer()), signal, async pdf => {
    const pages: string[] = [];
    let length = 0;
    for (let index = 1; index <= pdf.numPages; index++) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(index);
      try {
        const text = await pageText(page);
        if (!text) continue;
        const section = `第 ${index} 页\n${text}`;
        length += section.length + (pages.length ? 2 : 0);
        if (length > DOCUMENT_TEXT_LIMIT) throw new Error("文字内容过长，请拆分 PDF 后添加");
        pages.push(section);
      } finally { page.cleanup(); }
    }
    signal?.throwIfAborted();
    if (!pages.length) throw new Error("没有可提取的文字，扫描版 PDF 请先进行 OCR 或改发图片");
    return pages.join("\n\n");
  });
}
