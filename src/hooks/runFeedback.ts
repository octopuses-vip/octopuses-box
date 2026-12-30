import { nextId } from "../app/ids";
import { useAppStore } from "../app/state";
import type { ApprovalHost } from "../approval/gate";
import type { ChatDelta, UsageInfo } from "../model/client";
import { createApprovalMirror, runSlot, subagentApprovalMirrors, waitForAutomationApproval, waitForCommandApproval } from "./useAgentRunShared";

/** 模型重发仍属于同一次运行：共享确认卡、用量和消息落点，不重建助手回复。 */
export function createRunFeedback(options: {
  threadId: string; messageId: string; cachePath: string | null; runId: string;
  projectId: string; model: string; startedAt: number; signal: AbortSignal;
  push: ApprovalHost["push"]; patch: ApprovalHost["patch"];
}) {
  const { threadId, messageId, cachePath, runId, projectId, model, startedAt, signal, push, patch } = options;
  // 停止后也要关闭进行中的块、使未决确认失效，但不能更新已切换的缓存目录。
  const settle: ApprovalHost["patch"] = (itemId, update) => {
    const live = useAppStore.getState();
    if (live.cachePath === cachePath && live.threads.some(t => t.id === threadId)) {
      live.patchItem(threadId, messageId, itemId, update);
    }
  };
  const root = subagentApprovalMirrors.get(threadId);
  const approvalHost: ApprovalHost = {
    threadId, push, patch: settle,
    // 子代理没有直接可见的会话入口，同一张卡同时显示在根会话。
    ...(root ? { mirror: createApprovalMirror(threadId, root) } : {}),
    wait: itemId => runSlot(threadId).active?.source === "automation"
      ? waitForAutomationApproval(itemId, signal) : waitForCommandApproval(itemId, signal),
  };

  // 主请求与摘要只累计服务端回报；估算仅用于控制运行预算。
  const usage: UsageInfo = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  let rounds = 0;
  function addUsage(value: UsageInfo) {
    rounds++;
    usage.promptTokens += value.promptTokens;
    usage.completionTokens += value.completionTokens;
    usage.reasoningTokens += value.reasoningTokens;
    usage.totalTokens += value.totalTokens;
  }
  async function flushUsage() {
    if (!rounds) return;
    push({ id: nextId("item"), type: "usage", model, usage: { ...usage }, rounds });
    await useAppStore.getState().recordRunUsage({
      id: runId, conversationId: threadId, projectId, model, createdAt: Math.floor(startedAt / 1000), ...usage,
    });
  }

  let close = () => {};
  function startRound() {
    const reasoningId = nextId("item"), answerId = nextId("item");
    let reasoningOpen = false, answerOpen = false, text = "";
    const finishReasoning = (update: ApprovalHost["patch"]) => {
      if (reasoningOpen) update(reasoningId, item => item.type === "reasoning" ? { ...item, done: true } : item);
    };
    close = () => {
      finishReasoning(settle);
      if (answerOpen) settle(answerId, item => item.type === "text" ? { ...item, streaming: false } : item);
    };
    function onDelta({ reasoning, content }: ChatDelta) {
      if (reasoning) {
        if (!reasoningOpen) {
          reasoningOpen = true;
          push({ id: reasoningId, type: "reasoning", text: "", done: false });
        }
        patch(reasoningId, item => item.type === "reasoning" ? { ...item, text: item.text + reasoning } : item);
      }
      if (content) {
        if (!answerOpen) {
          answerOpen = true;
          finishReasoning(patch);
          push({ id: answerId, type: "text", text: "", streaming: true });
        }
        text += content;
        patch(answerId, item => item.type === "text" ? { ...item, text: item.text + content } : item);
      }
    }
    // 清空半截输出而不是重新插入消息，避免重试 / 精简重发时文本重影。
    function clear() {
      if (reasoningOpen) patch(reasoningId, item => item.type === "reasoning" ? { ...item, text: "", done: false } : item);
      if (answerOpen) patch(answerId, item => item.type === "text" ? { ...item, text: "", streaming: true } : item);
      text = "";
    }
    return { answerId, reasoningId, onDelta, clear, text: () => text };
  }
  return { approvalHost, addUsage, flushUsage, startRound, closeBlocks: () => close() };
}
