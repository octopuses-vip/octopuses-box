import type { ReviewConnection } from "./exportReview";
import { contentHash } from "./content";
import { prepareTrainingSource } from "./prepareTraining";
import { maskTrainingText, TrainingAtoms } from "./trainingAtoms";
import type { KnowledgeSource } from "./types";

/** 仅把授权的知识库来源交给可选服务。生成、评审和纯本地三条路径最终执行同一套原子检查。 */
export interface TrainingServices {
  review: boolean;
  service?: ReviewConnection;
  reviewService?: ReviewConnection;
}

export async function localPairs(sources: KnowledgeSource[], options: TrainingServices & {
  signal: AbortSignal; onProgress: (message: string) => void;
}) {
  const { atoms, skipped } = await localAtoms(sources, options, "sft");
  return { rows: atoms.pairs, skipped, ...atoms.stats };
}

/** 预训练与微调共享脱敏、模型处理和来源分组，只有预训练保留清洗后的正文。 */
export async function localAtoms(sources: KnowledgeSource[], options: TrainingServices & {
  signal: AbortSignal; onProgress: (message: string) => void;
}, kind: "sft" | "pretrain") {
  const atoms = new TrainingAtoms(kind);
  const skipped: string[] = [];
  const { signal, onProgress, service, review } = options;
  const reviewService = options.reviewService;
  if (review && !reviewService) throw new Error("请先选择评审模型（评审服务）。");
  for (const [index, original] of sources.entries()) {
    signal.throwIfAborted();
    onProgress(`准备资料 ${index + 1}/${sources.length}`);
    const title = maskTrainingText(original.title);
    const group = await contentHash(original.id);
    const previous = atoms.size;
    if (original.kind === "document" && !service && !(kind === "pretrain" && review)) {
      atoms.document(group, original.body);
    } else if (original.kind === "conversation" && !review) {
      atoms.conversation(group, original.messages);
    } else {
      const source: KnowledgeSource = { ...original, title, body: original.kind === "document" ? maskTrainingText(original.body) : "",
        messages: original.kind === "document" ? [] : original.messages.map(({ id, role, content }) => ({ id, role, content: maskTrainingText(content) })) };
      const result = await prepareTrainingSource(source, { questionConnection: service, reviewConnection: review ? reviewService : undefined,
        expand: false, compact: true, includeDocument: kind === "pretrain", signal, onProgress });
      for (const material of result.sources) {
        if (material.kind === "document") atoms.document(group, material.body);
        else atoms.conversation(group, material.messages);
      }
    }
    if (atoms.size === previous) skipped.push(title);
  }
  signal.throwIfAborted();
  return { atoms, skipped };
}
