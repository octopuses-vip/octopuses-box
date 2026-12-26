import type { RunStopReason } from "../app/types";

/** Shared labels for the saved execution details and the recovery panel. */
export const stopReasonLabels: Record<RunStopReason, string> = {
  completed: "正常完成", maxRounds: "轮数上限", timeBudget: "时长上限", tokenBudget: "token 上限",
  userInterrupted: "用户中断", error: "运行出错", incompleteStream: "模型断流，缺少结束标记",
  outputLimit: "模型输出被截断", streamError: "模型流内错误", emptyResponse: "本轮没有有效回复",
  invalidResponse: "模型响应格式错误", contentFilter: "模型内容过滤", streamTimeout: "等待模型响应超时",
  httpError: "模型服务请求失败", authError: "模型认证或授权失败", transportError: "模型连接异常",
  contextLimit: "上下文超过窗口", unfinishedPlan: "计划尚未完成", checkpointError: "断点校验或保存失败",
  toolUncertain: "工具结果未知，需核对", clientInterrupted: "客户端未正常结束任务", toolError: "工具执行出错",
  stalled: "工具连续失败或执行无有效进展",
};
