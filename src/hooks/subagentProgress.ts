import { useAppStore } from "../app/state";
import type { Message, StreamItem, SubagentProgress, ThreadRunState } from "../app/types";
import { activityExcerpt, recentSubagentActivity } from "./subagentActivity";

type ToolItem = Extract<StreamItem, { type: "tool_call" }>;

/** 从真实事件生成父卡片状态及限长的可见内容；不复制思考正文或协议数据。 */
export function summarizeSubagentProgress(
  threadId: string,
  messages: Message[] | undefined,
  status: ThreadRunState["status"] | undefined,
  startedAt: number,
  lastActivityAt: number,
): SubagentProgress {
  const items = messages?.filter((message) => message.role === "assistant").at(-1)?.items ?? [];
  const tools = new Map<string, { status: string }>();
  for (const item of items) {
    if (item.type === "execution_details") {
      for (const tool of item.details.tools) tools.set(tool.callId, tool);
    }
    if (item.type === "tool_call") tools.set(item.callId ?? item.id, item);
  }
  const progress: SubagentProgress = {
    threadId, startedAt, lastActivityAt,
    phase: "thinking", detail: "等待模型响应",
    completedTools: [...tools.values()].filter((tool) => tool.status !== "running").length,
    totalTools: tools.size,
    activity: recentSubagentActivity(items),
  };
  const newest = [...items].reverse();
  const approval = newest.find((item) => item.type === "approval" && item.status === "pending");
  const running = items.filter((item): item is ToolItem => item.type === "tool_call" && item.status === "running");
  const latest = newest.find((item) => item.type === "text" || item.type === "reasoning" || item.type === "notice");
  if (status === "queued") return { ...progress, phase: "queued", detail: "排队等待执行" };
  if (approval) return { ...progress, phase: "approval", detail: "等待人工审批，请处理会话中的审批卡片" };
  if (running.length > 0) {
    return { ...progress, phase: "tool", detail: running.map((tool) => tool.subagent
      ? `${activityExcerpt(tool.title, 100)}：${tool.subagent.detail}` : activityExcerpt(tool.title, 100)).join("；").slice(0, 240) };
  }
  if (status === "idle") return { ...progress, phase: "settling", detail: "子会话已结束，正在回传结果" };
  if (items.length === 0) return { ...progress, phase: "preparing", detail: "正在准备子会话与上下文" };
  if (latest?.type === "reasoning" && !latest.done) return { ...progress, detail: "模型正在思考" };
  if (latest?.type === "text" && latest.streaming) return { ...progress, phase: "responding", detail: "模型正在输出" };
  if (latest?.type === "notice") return { ...progress, detail: activityExcerpt(latest.text, 240) };
  return progress;
}

/**
 * 只订阅目标子会话；流式分片合并后最多每 500ms 刷一次父卡片。
 * 没有新事件时不刷新 lastActivityAt，避免用假心跳掩盖无响应。
 */
export function observeSubagentProgress(
  threadId: string,
  startedAt: number,
  publish: (progress: SubagentProgress) => void,
): () => void {
  let messages = useAppStore.getState().messages[threadId];
  let status = useAppStore.getState().threadRunStates[threadId]?.status;
  let lastActivityAt = startedAt;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let settled = false;
  const flush = () => {
    timer = undefined;
    if (!closed) publish(summarizeSubagentProgress(threadId, messages, status, startedAt, lastActivityAt));
  };
  const unsubscribe = useAppStore.subscribe((state) => {
    // 本次委派结束后只冲刷最后一帧；不能把用户随后在子会话中新发的消息转到父卡片。
    if (settled) return;
    const nextMessages = state.messages[threadId];
    const nextStatus = state.threadRunStates[threadId]?.status;
    if (messages === nextMessages && status === nextStatus) return;
    settled = (status === "running" && (nextStatus === "idle" || nextStatus === "queued"))
      || (status === "queued" && nextStatus === "idle");
    messages = nextMessages;
    status = settled ? "idle" : nextStatus;
    lastActivityAt = Date.now();
    if (timer === undefined) timer = setTimeout(flush, 500);
  });
  flush();
  return () => {
    if (closed) return;
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
    flush();
    closed = true;
  };
}
