import { requireDesktopWorkspace } from "./workspace";
import { abortModelStream, newModelRequestId } from "./models";
import type { LocalExport, LocalAnswer } from "./localLlm";

export interface LocalPair { group: string; query: string; response: string }
export interface LocalText { group: string; text: string }
export type TrainingKind = "sft" | "pretrain";
type Settings = { root: string; model: LocalExport; replay: boolean; autoExpand?: boolean };
export type Candidate = Settings & (
  | { kind: "sft"; rows: LocalPair[] }
  | { kind: "pretrain"; rows: LocalText[] }
);
export interface TrainingPlan {
  kind: TrainingKind; trainTokens: number; addedChars: number; addedPreview: string;
  train: (LocalPair | LocalText)[]; val: (LocalPair | LocalText)[]; test: (LocalPair | LocalText)[];
  duplicate: number; unknown: number; missing: string; tooLong: number; multiline: number; replay: number; digest: string;
}
export type ExportPrecision = "base" | "bf16" | "fp16" | "fp32";
/** 本次训练的可选覆盖值；省略字段时沿用训练脚本的默认策略。 */
export interface TrainingParameters {
  learningRate?: number;
  batchSize?: number;
  gradAccumSteps?: number;
  evalEvery?: number;
  seed?: number;
  weightDecay?: number;
  gradClip?: number;
  warmupRatio?: number;
  minLrRatio?: number;
}
export type LocalJob = { parameters?: TrainingParameters; exportPrecision?: ExportPrecision; python: string; maxNewTokens: number; digest: string; device: "cpu" | "mps" } & (
  | { candidate: Extract<Candidate, {kind: "sft"}>; steps: number }
  | { candidate: Extract<Candidate, {kind: "pretrain"}>; targetTokens: number }
);
export interface Trained {
  model: LocalExport;
  passed: boolean;
  checks: { prompt: string; expected: string; before: LocalAnswer; after: LocalAnswer; regression: boolean }[];
}

/** 预览只核实权重、分组与词表，既不启动 Python 也不落盘。 */
export async function previewLocalTraining(candidate: Candidate): Promise<TrainingPlan> {
  requireDesktopWorkspace();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<TrainingPlan>("local_llm_plan", { candidate });
}

/** IPC 只传固定参数。检查分支、父子关系和抽检，结果仅供评估，不更改聊天绑定。 */
export async function trainLocalModel(job: LocalJob, signal: AbortSignal, report: (text: string) => void): Promise<Trained> {
  requireDesktopWorkspace();
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  signal.throwIfAborted();
  const requestId = `llm-train-${newModelRequestId()}`;
  let done = false;
  const stop = () => { void abortModelStream(requestId).catch(() => {}); };
  const progress = new Channel<string>((text) => {
    if (done) return;
    if (signal.aborted) stop();
    else report(text);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const result = await invoke<Trained>("local_llm_train", { requestId, job, progress });
    signal.throwIfAborted();
    const version = /^output\/box-(sft|pretrain)-[a-zA-Z0-9_-]+\/best$/.exec(result.model?.path ?? "");
    if (!result.model?.stamp || version?.[1] !== job.candidate.kind
      || result.model.path === job.candidate.model.path || !result.checks.length
      || result.checks.some((c) => c.after.path !== result.model.path || c.before.path !== job.candidate.model.path)) {
      throw new Error("新版本与训练类型或回归检查记录不匹配，未启用。");
    }
    const passed = result.checks.every((c) => !c.regression && !!c.after.text.trim()
      && (c.before.text.trim() !== c.expected.trim() || c.after.text.trim() === c.expected.trim()));
    return { ...result, passed: result.passed === true && passed };
  } finally {
    done = true;
    signal.removeEventListener("abort", stop);
  }
}
