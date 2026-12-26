/** 任务定位（Jan）：只用用户原文定位目标，用执行记录确认可折叠的旧轮。 */
import type { Message } from "../app/types";
import type { ChatMessage } from "../model/client";

/** 附件正文及截图占位不是用户任务，不能据此推断续接目标。 */
function promptOf({ content }: ChatMessage): string {
  const text = Array.isArray(content) ? content.map(p => p.type === "text" ? p.text : "").join("\n") : content ?? "";
  return text.split(/^(?:<file name=|\[图片附件：|\[音视频原文件附件，)/m, 1)[0].trim();
}

/** 续接、确认和追加限制都不能独立替代原任务。 */
function followUp(text: string): boolean {
  return !text || /^(?:请(?:你)?|麻烦(?:你)?)?\s*(?:继续|接着|接续|延续|接上|恢复上次|按(?:照)?(?:刚才|之前|上次|原|上述|这个|那个)|上次|刚才|把剩下|完成剩余|补充|另外|还有|注意|要求[：:]|限制|约束|计划[：:]|不要|不得|不能|禁止|别|仅限|只改|只允许|保持|必须|再把|再改|上面|在此基础上|基于上述|continue\b|resume\b)/i.test(text) ||
    /^(?:好的?|可以|行|是的?|确认|同意|开始吧|开始执行|执行吧|照做|下一步|ok|yes)[。.!！\s]*$/i.test(text);
}

/** 从本轮向前找最近一条独立用户需求，找不到时禁止恢复器猜测。 */
export function findTaskAnchor(history: ChatMessage[], goal: ChatMessage): ChatMessage | undefined {
  if (goal.role !== "user") return;
  for (let i = history.lastIndexOf(goal); i >= 0; i--) {
    const message = history[i];
    if (message.role === "user" && !followUp(promptOf(message))) return message;
  }
}

/** 将原始消息边界映射到模型副本；只允许完整、成功、无附件且已切换任务的连续前缀。 */
export function taskContext(history: ChatMessage[], boundaries: number[], source: Message[], covered: number) {
  const goal = history.at(-1)!;
  const anchor = findTaskAnchor(history, goal);
  const completed = new Set<ChatMessage>();
  let foldLimit = 0;
  const limit = anchor ? history.indexOf(anchor) : 0;
  const target = anchor ? promptOf(anchor).toLowerCase() : "";
  for (let i = 0; i + 2 < boundaries.length && boundaries[i + 2] <= limit; i += 2) {
    const user = source[covered + i];
    const answer = source[covered + i + 1];
    const start = boundaries[i];
    const end = boundaries[i + 2];
    if (user?.role !== "user" || answer?.role !== "assistant" || user.attachments?.length ||
        boundaries[i + 1] !== start + 1 || end <= start + 1 || history[end]?.role !== "user" ||
        followUp(promptOf(history[start])) || followUp(promptOf(history[end])) ||
        promptOf(history[start]).toLowerCase() === target ||
        promptOf(history[start]).toLowerCase().match(/[a-z0-9_./-]{3,}/g)?.some(id => target.includes(id)) ||
        !answer.items.some(item => item.type === "execution_details" && item.details.outcome === "success" &&
          item.details.stopReason === "completed" && item.details.tools.every(tool => tool.status === "success")) ||
        answer.items.some(item => (item.type === "text" && item.streaming) ||
          (item.type === "tool_call" && (item.status !== "success" || item.plan?.some(step => step.status !== "completed"))))) break;
    for (let j = start; j < end; j++) completed.add(history[j]);
    foldLimit = i + 2;
  }
  return { anchor, completed, foldLimit, continuation: anchor !== goal };
}
