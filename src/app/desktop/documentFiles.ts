import { base64ByteLength, encodeBase64 } from "./encoding";
import { invokeWithUpload } from "./ipcUpload";
import { readSnapshot } from "./ipcRead";
import { isDesktopRuntime } from "./runtime";

const memory = new Map<string, Blob>();

/** Browser conversations use IndexedDB for bytes, not the session metadata's localStorage quota. */
async function browserFile(id: string, file?: Blob): Promise<Blob | undefined> {
  if (typeof indexedDB === "undefined") {
    if (typeof window !== "undefined") throw new Error("当前浏览器无法保存文档原件，请使用桌面客户端。");
    if (file) memory.set(id, file);
    return memory.get(id);
  }
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("octopuses-attachments", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("documents");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<Blob | undefined>((resolve, reject) => {
      const transaction = db.transaction("documents", file ? "readwrite" : "readonly");
      const store = transaction.objectStore("documents");
      let result: Blob | undefined;
      if (file) store.add(file, id);
      else {
        const read = store.get(id);
        read.onsuccess = () => { result = read.result instanceof Blob ? read.result : undefined; };
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error ?? new Error("附件读写已中断"));
    });
  } finally { db.close(); }
}

/** Save an unchanged copy so queueing, resuming and later turns never depend on the source path. */
export async function saveDocumentFile(scope: string | null | undefined, id: string, file: File): Promise<void> {
  if (isDesktopRuntime()) {
    if (!scope) throw new Error("请先配置缓存目录以保存文档附件。");
    const data = encodeBase64(new Uint8Array(await file.arrayBuffer()));
    await invokeWithUpload<void>("document_attachment_save", { cacheDir: scope, id }, "data", data);
  } else await browserFile(JSON.stringify([scope ?? null, id]), file);
}

/** Resolve only our own saved attachment ID, never a path from conversation history. */
export async function readDocumentFile(scope: string | null | undefined, id: string, size: number, signal?: AbortSignal): Promise<string> {
  if (isDesktopRuntime()) {
    if (!scope) throw new Error("附件缓存目录不可用");
    const data = await readSnapshot<string>("document_attachment_read", { cacheDir: scope, id, size }, "原文件附件", signal);
    if (typeof data === "string" && base64ByteLength(data) === size) return data;
  } else {
    const file = await browserFile(JSON.stringify([scope ?? null, id]));
    if (file?.size === size) return encodeBase64(new Uint8Array(await file.arrayBuffer()));
  }
  throw new Error("原文件不存在或大小已变化");
}
