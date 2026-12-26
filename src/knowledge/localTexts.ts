import { localAtoms, type TrainingServices } from "./localPairs";
import type { KnowledgeSource } from "./types";

/** 未选服务时只提取本地正文；开启生成后将同源问答作为补充文本。 */
export async function localTexts(sources: KnowledgeSource[], signal: AbortSignal, onProgress: (message: string) => void,
  services: TrainingServices = { review: false }) {
  const { atoms, skipped } = await localAtoms(sources, { ...services, signal, onProgress }, "pretrain");
  return { rows: atoms.texts, skipped, ...atoms.stats };
}
