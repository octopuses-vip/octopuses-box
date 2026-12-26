import type { StreamItem, SubagentActivity } from "../app/types";

export const SUBAGENT_ACTIVITY_LIMIT = 6;
export const SUBAGENT_EXCERPT_LIMIT = 320;

/** 预览保持纯文本；含明显凭据或内嵌资源的行不转存到父卡片。 */
export function activityExcerpt(value: string, limit = SUBAGENT_EXCERPT_LIMIT, latest = false): string {
  if (/-----BEGIN [^-\r\n]*PRIVATE KEY-----/i.test(value)) return "[已省略私钥内容]";
  const text = value.replace(/^.*(?:\bBearer\s+\S|(?:api[_-]?key|password|passwd|token|secret|authorization|cookie)["']?\s*[:=]|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w-]{8,}|data:[^;,\s]+;base64,).*$/gim, "[已省略敏感或内嵌内容]").trim();
  if (text.length <= limit) return text;
  // 正文持续追加，保留最新片段；工具输出既保留标题行，也保留末尾结果。
  if (latest) return `…${text.slice(1 - limit)}`;
  const head = Math.floor(limit / 2);
  return `${text.slice(0, head)}…${text.slice(head + 1 - limit)}`;
}

/** 每个可见内容块只占一条记录；流式正文和工具终态按原 id 原地替换。 */
export function recentSubagentActivity(items: StreamItem[]): SubagentActivity[] {
  const entries: SubagentActivity[] = [];
  for (let i = items.length - 1; i >= 0 && entries.length < SUBAGENT_ACTIVITY_LIMIT; i--) {
    const item = items[i];
    if (item.type === "text" || item.type === "notice") {
      const excerpt = activityExcerpt(item.text, SUBAGENT_EXCERPT_LIMIT, item.type === "text");
      if (excerpt) entries.push({ id: item.id, kind: item.type, excerpt });
    } else if (item.type === "tool_call") {
      // 只取用户可见的工具结果，不取 arguments、command 或协议层的完整 result。
      const excerpt = item.status === "running" ? "" : activityExcerpt(item.output);
      entries.push({ id: item.id, kind: "tool", status: item.status, title: activityExcerpt(item.title, 100), excerpt });
    }
  }
  return entries;
}
