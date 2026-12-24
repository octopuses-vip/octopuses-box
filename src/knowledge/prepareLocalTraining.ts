import type { Candidate, TrainingKind } from "../app/desktop/localTraining";
import type { ReviewConnection } from "./exportReview";
import { localPairs } from "./localPairs";
import { readLocalSources } from "./localSources";
import { localTexts } from "./localTexts";
import { readTrainingFiles } from "./localTrainingFiles";
import { MAX_CANDIDATES, type TrainingAtoms } from "./trainingAtoms";
import type { SourceSummary } from "./types";

interface Selection {
  kind: TrainingKind;
  scope: string;
  sources: SourceSummary[];
  selected: ReadonlySet<string>;
  files: string[];
  authorized: boolean;
  review: boolean;
  service?: ReviewConnection;
  reviewService?: ReviewConnection;
  signal: AbortSignal;
  onProgress: (message: string) => void;
  onNotice: (message: string) => void;
}

/** 文件全部过滤或不足两组时，也应显示具体排除原因。 */
function exclusions(files: TrainingAtoms["stats"], library?: TrainingAtoms["stats"]) {
  const total = (key: keyof TrainingAtoms["stats"]) => files[key] + (library?.[key] ?? 0);
  return `提取时排除：不完整 ${total("incomplete")}，疑似依赖上下文或噪声 ${total("lowQuality")}，`
    + `过短 ${total("tooShort")}，超长 ${total("tooLong")}；另把 ${total("merged")} 条多行问答合并为单行。`;
}

/** 会话标题常常是整段提问，只回显可辨认的前缀，避免原因提示被标题淹没。 */
function brief(titles: string[]) {
  const list = titles.slice(0, 5).map((title) => title.replace(/\s+/g, " ").slice(0, 24));
  return `${list.join("、")}${titles.length > list.length ? ` 等 ${titles.length} 份` : ""}`;
}

/** 先在本机核对文件和目录快照，服务只能看到勾选的知识库内容。合并后交给原生端统一去重、检查冲突和切分。 */
export async function prepareLocalTraining(base: Pick<Candidate, "root" | "model" | "replay">, selection: Selection): Promise<Candidate> {
  const { kind, files, scope, sources, selected, authorized, signal, onProgress, onNotice } = selection;
  const { atoms, summaries } = await readTrainingFiles(files, kind, authorized, signal, onProgress);
  const fileGroups = new Set([...atoms.pairs, ...atoms.texts].map((row) => row.group));
  const report = summaries.length ? `本地候选 ${atoms.size} 条，${fileGroups.size} 组（${summaries.join("；")}）。` : "";
  if (report) onNotice(report + exclusions(atoms.stats));
  if (files.length && !atoms.size) throw new Error("本地文件没有可用样本，请检查格式、问答完整性和长度，或移除文件后重试。");
  const input = await readLocalSources(scope, sources, selected, authorized, signal, fileGroups.size);
  signal.throwIfAborted();
  const services = { review: selection.review, service: selection.service, reviewService: selection.reviewService };
  const batch = kind === "pretrain"
    ? { kind, data: await localTexts(input, signal, onProgress, services) } as const
    : { kind, data: await localPairs(input, { signal, onProgress, ...services }) } as const;
  const data = batch.data;
  onNotice(`${report}知识库候选 ${data.rows.length} 条。${exclusions(atoms.stats, data)}`
    + (data.skipped.length ? `未提取出样本：${brief(data.skipped)}。` : ""));
  if (data.rows.length + atoms.size > MAX_CANDIDATES) throw new Error("合并后候选样本超过 5000 条，请分批选择资料。");
  if (!data.rows.length && !atoms.size) throw new Error("未提取出可用样本，请补选有独立正文或完整短问答的资料。");
  return batch.kind === "pretrain"
    ? { ...base, kind: batch.kind, rows: [...batch.data.rows, ...atoms.texts] }
    : { ...base, kind: batch.kind, rows: [...batch.data.rows, ...atoms.pairs] };
}
