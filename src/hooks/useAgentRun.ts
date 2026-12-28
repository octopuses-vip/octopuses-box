import { sessionWrites, useSessionPersistence } from "../cache/sessionPersistence";
import { generateMemories } from "../memories/generate";
import { messagePlainText } from "../conversation/transcript";
import { journalUpdate, pendingRequests, type DurableRequest } from "../tasks/journal";
import { needsReview } from "../tasks/runCheckpoint";
import { changeGoal, taskKey, taskState } from "../tasks/store";
import { useCallback } from "react";

import { nextId } from "../app/ids";
import { useAppStore } from "../app/state";
import { LOCAL_CHAT } from "../app/state/models";
import type {
  MessageAttachment,
  RunStopReason,
} from "../app/types";

/**
 * 一次运行里最多保留几张截图回灌给模型：截图体积大，无限累积会撑爆上下文
 */
import { AgentRequest, AgentRunOptions, AgentRunOutcome, persistRunSnapshot, runSlot, enqueueRequest, stopThreadRun } from "./useAgentRunShared";
import { createAgentExecutor } from "./useAgentExecutor";
import { isDesktopRuntime } from '../app/desktop/runtime';
import { desktopExecute } from './desktopAgent';
import { useMemo } from "react";
export * from "./useAgentRunShared";
/** Agent 运行 Hook：暴露排队、执行与中断入口（开发者 Jan）。 */
export function useAgentRun() {
  const persistFinish = useCallback(
    (threadId: string, prompt: string, status: "done" | "aborted", reason: RunStopReason) => {
      persistRunSnapshot(threadId, prompt, status, runSlot(threadId).startedAt, reason);
    },
    [],
  );

  /**
   * 停止某个会话的运行；不指定会话时停止当前打开的会话。
   *
   * 入参只认字符串会话 id（开发者 Jan）：本函数常被直接挂成按钮回调，React 会把点击事件
   * 当作第一个参数传进来；若不拦住，事件对象会被当成会话 id 去查（并新建）一个空运行槽，
   * 那个槽上的 abort 恒为 null，停止就成了空操作。
   */
  const stop = useCallback((threadId?: string) => {
    const target = typeof threadId === "string" ? threadId : useAppStore.getState().activeThreadId;
    const goalKey = taskKey(useAppStore.getState().cachePath, target);
    if (taskState(goalKey).goal?.status === "active") changeGoal(goalKey, "paused");
    stopThreadRun(target);
  }, []);

  const execute = useMemo(() => {
    const foreground = createAgentExecutor(persistFinish);
    // 本机单轮问答只支持前台，不启动具备远程模型和工具能力的进程。
    return (...args: Parameters<typeof foreground>) => typeof document !== 'undefined' && isDesktopRuntime() && !runSlot(args[0]).active?.localBinding
      ? desktopExecute(...args) : foreground(...args);
  }, [persistFinish]);
  const run = useCallback(
    (
      threadId: string,
      prompt: string,
      attachments: MessageAttachment[],
      options: AgentRunOptions = {},
      recovery?: DurableRequest,
      reload?: AgentRequest["reload"],
      onFailure?: (detail: string) => void,
    ): Promise<AgentRunOutcome> => new Promise((resolve) => {
      const state = useAppStore.getState();
      const scope = state.cachePath;
      // 排队期间切换到服务模型，也不能把原本提交给本机的问题发到网关。
      const localBinding = state.model === LOCAL_CHAT ? state.localBinding : null;
      if (state.model === LOCAL_CHAT && !localBinding) { state.showNotice("请重新绑定本机模型。"); resolve("failed"); return; }
      const requestId = recovery?.id ?? nextId("request");
      const request: AgentRequest = {
        reload,
        implementPlan: options.implementPlan,
        durable: !!scope && !options.regenerateFrom, recovery,
        localBinding,
        id: requestId,
        threadId,
        prompt,
        attachments,
        source: options.source ?? "user",
        automationRunId: options.automationRunId ?? null,
        regenerateFrom: options.regenerateFrom,
        resolve: (outcome, reason, detail) => {
          if (outcome === 'failed' && detail) onFailure?.(detail);
          const current = useAppStore.getState(); const model = localBinding ? null : current.modelConfig;
          if (outcome === "success" && model && taskState(taskKey(scope, threadId)).mode !== "plan" && (!taskState(taskKey(scope, threadId)).goal || taskState(taskKey(scope, threadId)).goal?.status === "complete") && !current.messages[threadId]?.at(-1)?.items.some((i) => i.type === "question")) void generateMemories(scope, threadId, current.threads.find((t) => t.id === threadId)?.projectId ?? "", (current.messages[threadId] ?? []).filter((m) => m.role === "user" || m.role === "assistant").map((m) => `${m.role}: ${messagePlainText(m)}`).join("\n"), model).catch((error) => current.showNotice(`记忆提炼失败：${String(error)}`));
          const stopReason = reason ?? (outcome === "aborted" ? "userInterrupted" : outcome === "success" ? "completed" : "error");
          void journalUpdate(scope, requestId, {
            status: request.interrupted && outcome === "aborted" ? "queued" : recovery && outcome === "success" ? "recovered" : outcome,
            stopReason: request.interrupted && outcome === "aborted" ? "clientInterrupted" : stopReason,
          }, undefined, scope && outcome === "success" ? () => sessionWrites(scope).flush() : undefined).then(() => resolve(outcome), (error) => {
            useAppStore.getState().showNotice(`任务日志保存失败，请先核对执行结果：${String(error)}`);
            resolve(outcome === "aborted" ? "aborted" : "failed");
          });
        },
      };
      // 默认模式按「目标会话」是否在运行判定：别的会话在跑不影响本会话直接开跑
      const mode = options.mode ?? (runSlot(threadId).active ? "queue" : "run");
      const save = recovery ? journalUpdate(scope, request.id, {
        status: "running", stopReason: recovery.status === "running" ? "clientInterrupted" : undefined,
      }, recovery.revision ?? 0) : journalUpdate(scope, request.id, {
        threadId, prompt, attachments, offline: !!localBinding, source: request.source, status: "queued", createdAt: Date.now(),
      });
      void save.then(() => {
        const current = useAppStore.getState();
        if (useSessionPersistence.getState().exitRequested) { resolve("aborted"); return; }
        if (recovery && (current.cachePath !== scope || runSlot(threadId).active || runSlot(threadId).queue.length ||
          !current.sessionsRestored || current.sessionsRestoreError || !current.threads.some((t) => t.id === threadId) ||
          !!recovery.offline !== (current.model === LOCAL_CHAT))) { resolve("failed"); return; }
        if (current.cachePath !== scope) { request.resolve("aborted"); return; }
        enqueueRequest(request, mode, execute);
      }).catch((error) => { useAppStore.getState().showNotice(`任务未启动，无法保存恢复日志：${String(error)}`); resolve("failed"); });
    }),
    [execute],
  );

  const resume = useCallback(async (scope: string, threadId: string, id: string, revision: number, reviewed = false, reload?: AgentRequest["reload"], onFailure?: (detail: string) => void) => {
    const [record] = await pendingRequests(scope, threadId, id);
    const state = useAppStore.getState();
    const slot = runSlot(threadId);
    if (state.cachePath !== scope || !record || (record.revision ?? 0) !== revision || slot.active || slot.queue.length) {
      throw new Error("任务已变化或正在执行，请刷新后再试。");
    }
    if (!!record.offline !== (state.model === LOCAL_CHAT) || (record.offline && record.checkpoint)) {
      throw new Error("请先切回任务原来的本机或服务模型模式。");
    }
    if (needsReview(record) && !reviewed) throw new Error("请先核对已发出的操作是否生效。");
    if (!record.offline && /^\/video(?:\s|$)/.test(record.prompt.trim())) throw new Error("请先在视频任务中核对进度，不能重复提交。");
    const prompt = record.checkpoint || record.offline ? record.prompt : `旧任务缺少断点。先只读检查进度，不重复已生效或不确定的操作。原任务：\n${record.prompt}`;
    return run(threadId, prompt, record.attachments, { source: record.source ?? "user" }, record, reload, onFailure);
  }, [run]);

  return { run, stop, resume };
}

