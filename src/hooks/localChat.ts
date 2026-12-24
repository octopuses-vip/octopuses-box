import { localInputLimit, runLocalTrial, type LocalBinding } from "../app/desktop/localLlm";
import { nextId } from "../app/ids";
import { useAppStore } from "../app/state";
import type { ExecutionDetails, MessageAttachment, RunStopReason, Thread } from "../app/types";
import { toStoredConversation } from "../cache/sessionDb";
import { saveStoredConversation } from "../cache/sessionRepository";
import { finishExecution } from "../conversation/executionDetails";
import { persistRunSnapshot, pushItemInto, runSlot, type AgentExecutionResult } from "./useAgentRunShared";

/** 保留普通聊天的消息、版本和保存闸门；不构造 HTTP 对话或 Agent 指令。 */
export async function executeLocalChat({ thread, prompt, attachments, regenerateFrom, binding, signal, automation, persistFinish }: {
  thread: Thread; prompt: string; attachments: MessageAttachment[]; regenerateFrom?: string;
  binding: LocalBinding | null; signal: AbortSignal; automation: boolean;
  persistFinish: (id: string, prompt: string, status: "done" | "aborted", reason: RunStopReason) => void;
}): Promise<AgentExecutionResult> {
  const store = useAppStore.getState();
  const id = thread.id;
  const scope = store.cachePath;
  const valid = () => useAppStore.getState().cachePath === scope && useAppStore.getState().threads.some((t) => t.id === id);
  const interrupted = { outcome: "aborted", reason: "userInterrupted", message: "" } as const;
  if (signal.aborted || !valid()) return interrupted;
  if (automation || thread.parentThreadId) return { outcome: "failed", reason: "error", message: "本机 llm 只支持前台对话，请切换到服务模型运行自动化。" };
  persistRunSnapshot(id, prompt, "running", runSlot(id).startedAt || Date.now());
  const message = store.startAssistantReply(id, prompt, attachments, regenerateFrom);
  const item = nextId("item");
  const name = `本机 llm · ${binding?.model.path ?? "未绑定"}`;
  const details: ExecutionDetails = { runId: nextId("run"), agentId: "default", agentName: "本机单轮问答",
    selectedAgentId: thread.agentId, requestedModel: name, actualModel: name, fallbackReason: null,
    projectId: thread.projectId, outcome: "running", tools: [] };
  pushItemInto(id, message, { id: item, type: "execution_details", details });
  let result: AgentExecutionResult = interrupted;
  try {
    const latest = useAppStore.getState();
    const updated = latest.threads.find((t) => t.id === id);
    if (!updated || !valid()) return interrupted;
    await saveStoredConversation(scope, toStoredConversation(updated, latest.messages[id] ?? []))
      .catch((e) => { throw new Error(`消息尚未保存，未启动本机推理：${String(e)}`); });
    if (signal.aborted || !valid()) return interrupted;
    if (!binding) throw new Error("请在设置中重新绑定本机模型。");
    if (attachments.length || thread.contextEntries?.length) throw new Error("本机 llm 只支持本轮纯文本，请移除附件和附加上下文。");
    const { root, python, model, maxNewTokens } = binding;
    const limit = localInputLimit("question", maxNewTokens);
    if (!prompt.trim() || Array.from(prompt).length > limit) throw new Error(`请输入 1–${limit} 个字符的短问题，或降低生成上限后重新绑定。`);
    const [answer] = await runLocalTrial({ root, python, models: [model], mode: "question", text: prompt, maxNewTokens }, signal, () => {});
    if (!valid() || signal.aborted) return interrupted;
    if (answer?.path !== model.path) throw new Error("返回的模型版本不匹配，请重新选择。");
    if (!answer.text.trim()) throw new Error(answer.eos ? "模型直接输出了结束标记（EOS），没有可见回答。" : "模型未生成可见文字。");
    pushItemInto(id, message, { id: nextId("item"), type: "text", text: answer.text, streaming: false });
    if (answer.unknown) pushItemInto(id, message, { id: nextId("item"), type: "notice", tone: "warn", text: `输入中有 ${answer.unknown} 个词表外字符。` });
    result = { outcome: "success", reason: "completed", message: "" };
  } catch (error) {
    if (signal.aborted || !valid()) return interrupted;
    const detail = error instanceof Error ? error.message : String(error);
    pushItemInto(id, message, { id: nextId("item"), type: "notice", tone: "warn", text: `本机 llm：${detail}` });
    result = { outcome: "failed", reason: "error", message: detail };
  } finally {
    if (valid()) {
      store.patchItem(id, message, item, (i) => i.type === "execution_details" ? { ...i, details: finishExecution(details, result.reason) } : i);
      persistFinish(id, prompt, result.outcome === "aborted" ? "aborted" : "done", result.reason);
    }
  }
  return result;
}
