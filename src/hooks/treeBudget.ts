import { RoundFailure } from "./requestRound";
import { REVIEW_REQUEST_LIMIT } from '../tools/subagent';

export const TREE_MAX_REQUESTS = 250;

/**
 * @description 主代理与子代理共享用户指定的累计预算，null 表示不限。
 * @author Jan
 * @date 2026-12-28
 * @param isChild 是否为子代理
 * @param readOnly 是否为只读子代理
 * @param tokenLimit 用户设置的累计 token 上限
 * @return 本次运行的共享预算账本
 */
export function createTreeBudget(isChild = false, readOnly = false, tokenLimit: number | null = null): TreeBudget {
  const tree = { requests: 0, tokens: 0 };
  const maxTokens = tokenLimit ?? Infinity;

  function node(isChild: boolean, readOnly: boolean) {
    let requests = 0;
    const maxRequests = readOnly ? REVIEW_REQUEST_LIMIT : isChild ? 80 : 200;
    return {
      isChild, readOnly, maxRequests,
      get remainingRequests() { return Math.min(maxRequests - requests, TREE_MAX_REQUESTS - tree.requests); },
      get requestLimitMessage() {
        return tree.requests >= TREE_MAX_REQUESTS
          ? `主代理及子代理合计已达到 ${TREE_MAX_REQUESTS} 次模型请求上限。`
          : `${readOnly ? '只读子代理' : isChild ? '子代理' : '主代理'}已达到 ${maxRequests} 次模型请求上限（含重试）。`;
      },
      get remainingTokens() { return Math.max(0, maxTokens - tree.tokens); },
      child(review = false): TreeBudget {
        if (isChild) throw new RoundFailure("maxRounds", "子代理不能继续委派任务。");
        return node(true, review);
      },
      /** 发送前同步预占，避免并行请求重复使用同一笔余额；失败不退请求次数。 */
      reserve(inputTokens: number, outputReserve = 0) {
        if (!this.remainingRequests) throw new RoundFailure('maxRounds', this.requestLimitMessage);
        const input = Math.ceil(inputTokens);
        const outputLimit = Math.min(outputReserve || 8192, maxTokens - tree.tokens - input);
        if (outputLimit < 1) {
          throw new RoundFailure("tokenBudget", `主代理及子代理共享的 ${maxTokens} token 预算不足。`);
        }
        requests++;
        tree.requests++;
        tree.tokens += input + outputLimit;
        let settled = false;
        return {
          outputLimit,
          settle(tokens = input) {
            if (settled) return;
            settled = true;
            tree.tokens += Math.ceil(tokens) - input - outputLimit;
          },
        };
      },
    };
  }
  return node(isChild, readOnly);
}

export interface TreeBudget {
  readonly isChild: boolean;
  readonly readOnly: boolean;
  readonly maxRequests: number;
  readonly remainingRequests: number;
  readonly requestLimitMessage: string;
  readonly remainingTokens: number;
  child(readOnly?: boolean): TreeBudget;
  reserve(inputTokens: number, outputReserve?: number): { outputLimit: number; settle(tokens?: number): void };
}
