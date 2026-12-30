/** Prefer known document MIME types to generic types supplied by the OS. */
export const DOCUMENT_MIME = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  rtf: "application/rtf",
} as const;

export type DocumentFormat = keyof typeof DOCUMENT_MIME;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_TEXT_LIMIT = 200_000;

const formatsByMime = new Map<string, DocumentFormat>([
  ...Object.entries(DOCUMENT_MIME).map(([format, mime]): [string, DocumentFormat] => [mime, format as DocumentFormat]),
  ["application/x-pdf", "pdf"], ["text/rtf", "rtf"], ["application/x-rtf", "rtf"],
]);

export function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index + 1).toLowerCase();
}

export function documentFormat(name: string, mime = ""): DocumentFormat | undefined {
  const ext = extensionOf(name);
  return Object.hasOwn(DOCUMENT_MIME, ext) ? ext as DocumentFormat : formatsByMime.get(mime.split(";", 1)[0].trim().toLowerCase());
}
