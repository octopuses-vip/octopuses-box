/** 桌面端 llm 运行通道，不使用模型服务 URL。 */
import { abortModelStream, newModelRequestId } from "./models";
import { requireDesktopWorkspace } from "./workspace";

export interface LocalExport {
  path: string;
  modifiedMs: number;
  stamp: string;
  architecture?: string | null;
}

export interface TrainingEnvironment {
  platform: string;
  supported: boolean;
  managed: string | null;
  versions: string | null;
  devices: ("cpu" | "mps")[];
}

/** 仅 status 静默查路径；检查与安装由桌面端确认，忽略命令结束后迟到的进度。 */
export async function trainingEnvironment(action: "status" | "check" | "install" | "devices", python: string, report: (text: string) => void) {
  requireDesktopWorkspace();
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  let finished = false;
  const onProgress = new Channel<string>((text) => { if (!finished && text) report(text); });
  try {
    return await invoke<TrainingEnvironment>("training_environment", { action, python, onProgress });
  } finally { finished = true; }
}

/** 仅保存用户固定的版本，不按目录修改时间自动切换。 */
export interface LocalBinding {
  root: string;
  python: string;
  model: LocalExport;
  maxNewTokens: number;
}

export interface LocalInventory {
  root: string;
  python: string | null;
  models: LocalExport[];
  parents: Record<string, LocalExport>;
  /** 当前印记下已知的抽检结论；不包含题目、参考答案或生成文本。 */
  assessments: Record<string, boolean>;
  truncated: boolean;
}

export interface LocalTrial {
  root: string;
  python: string;
  models: LocalExport[];
  mode: "question" | "prompt";
  text: string;
  maxNewTokens: number;
}

/** 与 Rust 的 Mode::max_input 一致：字符级词表，预留 BOS、问答前缀和生成预算。 */
export function localInputLimit(mode: LocalTrial["mode"], tokens: number): number {
  if (!Number.isInteger(tokens) || tokens < 1 || tokens > 128) return 0;
  return 256 - (mode === "question" ? 8 : 1) - tokens;
}

export interface LocalAnswer {
  path: string;
  text: string;
  unknown: number | null;
  eos: boolean | null;
  tokens: number | null;
  elapsedMs: number;
}

/** 用户指定工作区后发现训练结果；手选时只检查指定目录，均不启动解释器。脚本随应用同步到该目录。 */
export async function localExports(projectPath: string, directory?: string): Promise<LocalInventory> {
  requireDesktopWorkspace();
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<LocalInventory>("local_llm_exports", { projectPath, directory: directory ?? null });
}

/** 注册完成后重放过早的取消；首个结果先到先展示，最终数组不被迟到的事件覆盖。 */
export async function runLocalTrial(request: LocalTrial, signal: AbortSignal, onFirst: (answer: LocalAnswer) => void): Promise<LocalAnswer[]> {
  requireDesktopWorkspace();
  const { invoke, Channel } = await import("@tauri-apps/api/core");
  signal.throwIfAborted();
  const requestId = `llm-${newModelRequestId()}`;
  let finished = false;
  /** 沿用模型请求取消通道，无需另开子进程管理接口。 */
  const stop = () => { void abortModelStream(requestId).catch(() => {}); };
  const progress = new Channel<LocalAnswer | null>((answer) => {
    if (finished) return;
    if (signal.aborted) stop();
    else if (answer) onFirst(answer);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    const answers = await invoke<LocalAnswer[]>("local_llm_run", { requestId, request, progress });
    signal.throwIfAborted();
    return answers;
  } finally {
    finished = true;
    signal.removeEventListener("abort", stop);
  }
}
