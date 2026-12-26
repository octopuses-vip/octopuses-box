import { readContextPath } from "../app/desktop/files";
import type { Candidate, TrainingKind } from "../app/desktop/localTraining";
import { contentHash } from "./content";
import { MAX_CANDIDATES, TrainingAtoms } from "./trainingAtoms";
import type { KnowledgeMessage } from "./types";

export const trainingExtensions = ["jsonl", "json", "txt", "md"];
const fileLimitMb = 8;

type RecordData = Record<string, unknown>;

/** 文件使用 Qwen 单轮 messages 或 text；只保留来源分组，不导出 IPC 配置。 */
export function candidateJsonl(candidate: Candidate) {
  return candidate.rows.map((row) => JSON.stringify("text" in row
    ? { group: row.group, text: row.text }
    : { group: row.group, messages: [
      { role: "user", content: row.query },
      { role: "assistant", content: row.response },
    ] })).join("\n") + "\n";
}

/** 只显示定位信息，解析异常不能把本地原文或隐私带进报错。 */
function recordObject(value: unknown): RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要 JSON 对象");
  return value as RecordData;
}

/** 不把缺失字段、数组或数字隐式转换成问答文本。 */
function field(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\ud800-\udfff]/u.test(value)) throw new Error("文本字段必须是非空的 Unicode 字符串");
  return value;
}

/** 仅提取可见正文。严格检查角色，不删除未知角色后跨消息配对。 */
function messagesOf(data: RecordData): Pick<KnowledgeMessage, "role" | "content">[] {
  const share = "conversations" in data;
  const list = share ? data.conversations : data.messages;
  if (!Array.isArray(list) || !list.length) throw new Error("对话应为非空数组");
  return list.map((item) => {
    const message = recordObject(item);
    const role = share ? message.from : message.role;
    const content = field(share ? message.value : message.content);
    if (role === (share ? "human" : "user")) return { role: "user", content };
    if (role === (share ? "gpt" : "assistant")) return { role: "assistant", content };
    throw new Error("仅接受 user/assistant 或 human/gpt 对话角色");
  });
}

/** 同一条记录展开的所有轮次或句子分组一致；显式 group 还可关联跨文件的记录。 */
async function appendRecord(atoms: TrainingAtoms, value: unknown) {
  const data = recordObject(value);
  const formats = ["text", "query", "question", "instruction", "messages", "conversations"].filter((key) => key in data);
  if (formats.length !== 1) throw new Error("请每条只使用一种支持的数据格式");
  const label = "group" in data ? field(data.group).trim() : "";
  const group = label ? (/^[a-f\d]{64}$/i.test(label) ? label.toLowerCase() : await contentHash(`local-group:${label}`))
    : await contentHash(`local-record:${JSON.stringify(data)}`);
  switch (formats[0]) {
    case "text":
      if (atoms.kind !== "pretrain") throw new Error("text 正文只能用于增量预训练，微调请提供问答");
      atoms.document(group, field(data.text));
      break;
    case "messages": case "conversations":
      atoms.conversation(group, messagesOf(data));
      break;
    case "instruction":
      if (data.input !== undefined && (typeof data.input !== "string" || data.input.trim())) {
        throw new Error("Alpaca 的 input 含额外上下文，请先整理为独立的 instruction/output");
      }
      atoms.pair(group, field(data.instruction), field(data.output));
      break;
    case "query": atoms.pair(group, field(data.query), field(data.response)); break;
    case "question": atoms.pair(group, field(data.question), field(data.answer)); break;
  }
}

/** 格式错误中止整批，避免错误文件被悄悄忽略；质量过滤则逐项计数，交用户核对。 */
async function appendJson(atoms: TrainingAtoms, jsonl: boolean, raw: string, signal: AbortSignal) {
  let records: unknown[];
  if (jsonl) records = raw.split(/\r\n?|\n/);
  else {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error("JSON 语法错误"); }
    records = Array.isArray(value) ? value : [value];
  }
  let count = 0;
  for (const [index, item] of records.entries()) {
    signal.throwIfAborted();
    if (jsonl && typeof item === "string" && !item.trim()) continue;
    if (++count > MAX_CANDIDATES) throw new Error("单个文件最多 5000 条记录，请分批追加");
    try {
      await appendRecord(atoms, jsonl ? JSON.parse(String(item)) : item);
    } catch (error) {
      const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "JSON 语法错误";
      throw new Error(`第 ${index + 1} ${jsonl ? "行" : "条"}：${reason}`);
    }
  }
  if (!count) throw new Error("没有 JSON 记录");
}

/** 对话框只保存路径，预览授权后才读文件。返回样本快照而非路径，不进知识库、不调用模型服务。 */
export async function readTrainingFiles(paths: string[], kind: TrainingKind, authorized: boolean, signal: AbortSignal, report: (message: string) => void) {
  if (!authorized) throw new Error("请先授权读取本地训练文件。");
  const atoms = new TrainingAtoms(kind);
  const summaries: string[] = [];
  let bytes = 0;
  const unique = [...new Set(paths)];
  for (const [index, path] of unique.entries()) {
    signal.throwIfAborted();
    const name = path.split(/[\\/]/).at(-1) || "未命名";
    const extension = name.match(/\.([^.]+)$/)?.[1].toLowerCase() ?? "";
    if (!trainingExtensions.includes(extension)) throw new Error(`${name}：不支持的文件类型`);
    report(`校验本地训练文件 ${index + 1}/${unique.length}`);
    const file = await readContextPath(path, null, fileLimitMb).catch((error) => {
      signal.throwIfAborted();
      throw new Error(`${name}：${error instanceof Error ? error.message : String(error)}`);
    });
    signal.throwIfAborted();
    if (file.kind !== "file") throw new Error(`${name}：请选择文件`);
    bytes += file.bytes.length;
    if (bytes > 16 * 1024 * 1024) throw new Error(`${name}：本地训练文件合计不能超过 16 MB，请分批追加。`);
    let raw: string;
    try { raw = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes); }
    catch { throw new Error(`${name}：请使用 UTF-8 编码`); }
    if (!raw.trim() || raw.includes("\0")) throw new Error(`${name}：文件为空或不是纯文本`);
    const before = atoms.size;
    try {
      if (extension === "json" || extension === "jsonl") await appendJson(atoms, extension === "jsonl", raw, signal);
      else atoms.document(await contentHash(`local-document:${raw}`), raw);
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`${name}：${error instanceof Error ? error.message : "无法解析"}`);
    }
    summaries.push(`${name}：${atoms.size - before} 条`);
  }
  signal.throwIfAborted();
  return { atoms, summaries };
}
