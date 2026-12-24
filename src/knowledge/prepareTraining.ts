import { expandReviewedSource, reviewExportSource, reviewTrainingTurns, trainingReviewer, type ReviewConnection } from "./exportReview";
import type { KnowledgeSource } from "./types";

/** 仅对本次训练快照执行来源清洗和问答终审，未授权评审时不额外请求模型。 */
export async function prepareTrainingSource(source: KnowledgeSource, options: {
  questionConnection?: ReviewConnection;
  reviewConnection?: ReviewConnection;
  expand: boolean;
  compact?: boolean;
  includeDocument?: boolean;
  signal: AbortSignal;
  onProgress: (message: string) => void;
}): Promise<{ sources: KnowledgeSource[]; reason: string; kept: boolean }> {
  const { signal, onProgress, reviewConnection } = options;
  signal.throwIfAborted();
  let material = source;
  const reasons: string[] = [];
  const reviewer = reviewConnection && trainingReviewer(reviewConnection, signal, onProgress, options.compact);
  if (reviewConnection) {
    const reviewed = await reviewExportSource(source, reviewConnection, signal,
      (done, total) => onProgress(`正在评审：${source.title} · ${done}/${total}`), true);
    if (!reviewed.source) return { sources: [], reason: reviewed.reason, kept: false };
    material = reviewed.source;
    reasons.push(reviewed.reason);
  }
  const sources: KnowledgeSource[] = [];
  if (source.kind === "document") {
    if (options.includeDocument) {
      sources.push(material);
      if (!options.questionConnection) return { sources, reason: reasons.join("；"), kept: true };
    }
    if (!options.questionConnection?.url) throw new Error("请选择已配置服务地址的提问模型");
    const generated = await expandReviewedSource(material, options.questionConnection, signal,
      (done, total) => onProgress(`正在生成文档问答：${source.title} · ${done}/${total}`), reviewer);
    sources.push(...generated);
    reasons.push(`生成 ${generated.length} 条文档问答`);
  } else if (reviewer && reviewConnection) {
    sources.push(...await reviewTrainingTurns(material, reviewer));
    if (options.expand) {
      onProgress(`正在扩展：${source.title}`);
      const generated = await expandReviewedSource(material, reviewConnection, signal, undefined, reviewer);
      sources.push(...generated);
      reasons.push(`生成 ${generated.length} 条补充问答`);
    }
  } else {
    sources.push(material);
    reasons.push("保留原始会话");
  }
  if (reviewer) {
    const { checked, changed, rejected } = reviewer.stats;
    reasons.push(`复核 ${checked} 条，修订 ${changed} 条，剔除 ${rejected} 条`);
  }
  return { sources, reason: reasons.join("；"), kept: sources.length > 0 };
}
