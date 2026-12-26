import { RoundFailure } from "./requestRound";
import { REVIEW_REQUEST_LIMIT } from '../tools/subagent';

export const TREE_MAX_REQUESTS = 250;
/** 按每次平均 2 万 token 设置整树兜底，不替代用户更严格的单次运行限制。 */
export const TREE_MAX_TOKENS = 5_000_000;

/** 一次用户请求持有独立账本；委派只新建节点计数，共享整树额度。 */
export function createTreeBudget(isChild = false, readOnly = false): TreeBudget {
  const tree = { requests: 0, tokens: 0 };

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
      get remainingTokens() { return Math.max(0, TREE_MAX_TOKENS - tree.tokens); },
      child(review = false): TreeBudget {
        if (isChild) throw new RoundFailure("maxRounds", "子代理不能继续委派任务。");
        return node(true, review);
      },
      /** 发送前同步预占，避免并行请求重复使用同一笔余额；失败不退请求次数。 */
      reserve(inputTokens: number, outputReserve = 0) {
        if (!this.remainingRequests) throw new RoundFailure('maxRounds', this.requestLimitMessage);
        const input = Math.ceil(inputTokens);
        const outputLimit = Math.min(outputReserve || 8192, TREE_MAX_TOKENS - tree.tokens - input);
        if (outputLimit < 1) {
          throw new RoundFailure("tokenBudget", `主代理及子代理共享的 ${TREE_MAX_TOKENS} token 预算不足。`);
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
