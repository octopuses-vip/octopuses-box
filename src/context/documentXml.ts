import { DOMParser as NodeXmlParser } from "@xmldom/xmldom";
import { unzipSync } from "fflate";
import { DOCUMENT_TEXT_LIMIT } from "../model/documentFormats";

const MAX_XML_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_XML_BYTES = 32 * 1024 * 1024;
const MAX_PARTS = 500;

/** Only unzip selected XML parts. Embedded files, media and macros are not read. */
export function unpackDocument(bytes: Uint8Array, select: (name: string) => boolean): Record<string, Uint8Array> {
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) {
    throw new Error("文件可能受密码保护或实际为旧版 Office 格式，请解锁或另存为对应的新格式后再添加");
  }
  let total = 0;
  const selectedSizes = new Map<string, number>();
  try {
    const files = unzipSync(bytes, { filter: ({ name, originalSize, size, compression }) => {
      if (!select(name)) return false;
      if (selectedSizes.has(name) || (!compression && size !== originalSize)) throw new Error("文档压缩包结构无效");
      total += originalSize;
      if (originalSize > MAX_XML_BYTES || total > MAX_TOTAL_XML_BYTES || selectedSizes.size >= MAX_PARTS) {
        throw new Error("文档解压后过大或内容过多，请拆分后添加");
      }
      selectedSizes.set(name, originalSize);
      return true;
    } });
    for (const [name, size] of selectedSizes) {
      if (files[name]?.length !== size) throw new Error("文档压缩包结构无效");
    }
    return files;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("文档")) throw error;
    throw new Error("无法读取文档压缩包，文件可能损坏或格式与扩展名不符，请重新下载或另存后添加");
  }
}

export function elements(root: Document | Element, localName: string, namespace = "*"): Element[] {
  return Array.from(root.getElementsByTagNameNS(namespace, localName));
}

export function xml(bytes: Uint8Array | undefined): Document {
  if (!bytes) throw new Error("文档缺少必要内容，文件可能损坏或格式与扩展名不符");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("文档 XML 编码无效，请用原软件重新导出"); }
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("文档包含不支持的 XML 实体声明");
  // 桌面后台执行器没有浏览器 DOM。解析失败时不返回被自动修复的残缺文档。
  let document: Document;
  try {
    const parser = typeof DOMParser === "undefined"
      ? new NodeXmlParser({ onError: () => { throw new Error("XML 无效"); } }) : new DOMParser();
    document = parser.parseFromString(text, "application/xml") as Document;
  } catch { throw new Error("文档 XML 损坏，无法读取"); }
  if (elements(document, "parsererror").length > 0) throw new Error("文档 XML 损坏，无法读取");
  return document;
}

export function checkDocumentTextLength(length: number): void {
  if (length > DOCUMENT_TEXT_LIMIT) throw new Error("文档文字过长，请拆分后添加");
}
