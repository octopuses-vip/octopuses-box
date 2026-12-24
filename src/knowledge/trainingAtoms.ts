import type { LocalPair, LocalText, TrainingKind } from "../app/desktop/localTraining";
import type { KnowledgeMessage } from "./types";

/** 整份正文先脱敏再断句，避免将跨行的敏感内容拆散后漏检。 */
export function maskTrainingText(text: string): string {
  return text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b\ufeff]/g, "")
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?-----END [^\n]*PRIVATE KEY-----/gi, "[已脱敏]")
    .replace(/(?:bearer\s+|sk-|ghp_|github_pat_)[\w.+=\/-]{8,}/gi, "[已脱敏]")
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret|token|密码|密钥|口令)["']?\s*[:=：]\s*)["']?[^\s,;"'，；]+["']?/gi, "$1[已脱敏]")
    // 仅从地址边界尝试匹配，避免在长串英文或编码数据的每个位置反复扫描整行。
    .replace(/(^|[^\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "$1[已脱敏]")
    .replace(/\b1[3-9]\d{9}\b/g, "[已脱敏]");
}

const questionLabel = /^(?:问(?:题)?|Q|用户|user)\s*[:：]\s*/i;
const answerLabel = /^(?:答(?:案)?|回答|A|助手|assistant)\s*[:：]\s*/i;
const transcriptLabel = /^(?:用户|助手|user|assistant)[ \t]*[:：]/i;
const followUp = /^(?:请|能否|能不能|可以|帮我)?(?:接着说|继续(?:优化|改|补充)|展开(?:说说|讲讲)|换一个|再来一个|还有吗|那.{0,12}呢|根据(?:上述|以上)|按(?:之前|上面)|上一个|上一条|这个问题|上述内容|见上文|参考附件|结合附件|基于此)/;
const noise = /^(?:好[的吧]?|行|嗯+|收到|明白了?|知道了|没问题|可以|谢谢你?|不客气|你好|您好|继续|请继续|再来|然后呢|还有呢|为什么|怎么做|展开说说|已完成|已停止|已取消|重试|同上|略|暂无|ok(?:ay)?|thanks?|continue|n\/a)[\s。！？!?，,.…~～]*$/i;
const dependent = /^(?:请)?(?:根据上文|接着上|上面(?:的|提到)|上述|如上|见上|如前所述|如图|见附件|这个(?:呢|怎么|是|要)|那个呢|它(?:是|的|有|能|怎么)|那(?:么)?再|再详细|继续(?:上|说|讲|写|刚)|按刚才|在此基础上|这是什么意思|what about (?:it|that)\b|as (?:above|mentioned))/i;
const internal = /(?:\[附件[:：]|<\/?(?:think|thinking|reasoning|tool_call|tool_result)\b|-----BEGIN .*PRIVATE KEY-----|```|^(?:工具调用|工具结果|思考过程|请求失败|生成失败|调用失败|网络错误|已停止|任务已取消|正在(?:读取|处理|执行)|traceback\b|error[:：]|system\s*:|tool\s*:))/i;

/** 只拦截高置信度的噪声；不按字数淘汰“蓝”“42”这样的短答案。 */
function unsuitable(value: string): boolean {
  return !/[\p{L}\p{N}]/u.test(value.replaceAll("[已脱敏]", "")) || noise.test(value) || dependent.test(value) || followUp.test(value)
    || internal.test(value) || /(?:…|\.\.\.|[，、])$/.test(value)
    || /(?:^|[\s。？！?!；;])(?:用户|助手|问题|答案|问|答|Q|A|user|assistant)\s*[:：]/i.test(value);
}

/** 仅在自然句界断开，不把英文缩写、版本号或小数点当作硬切点。 */
function* sentences(line: string) {
  let start = 0;
  for (const match of line.matchAll(/(?:[。！？!?]+|\.(?=\s|$))[”’」』）"']*/gu)) {
    const end = match.index! + match[0].length;
    if (match[0] === "." && /\b(?:Mr|Mrs|Ms|Dr|Prof|e\.g|i\.e|(?:[A-Z]\.){2,6})\.?$/.test(line.slice(Math.max(start, end - 16), end))) continue;
    yield line.slice(start, end).trim();
    start = end;
  }
  if (line.slice(start).trim()) yield line.slice(start).trim();
}

export const MAX_CANDIDATES = 5000;

/** 不把训练专用的限制施加到知识库原文、检索分块或通用导出。两种训练共用一套问答边界。 */
export class TrainingAtoms {
  readonly pairs: LocalPair[] = [];
  readonly texts: LocalText[] = [];
  readonly stats = { incomplete: 0, lowQuality: 0, tooShort: 0, tooLong: 0, multiline: 0, merged: 0 };

  constructor(readonly kind: TrainingKind) {}

  get size() { return this.pairs.length + this.texts.length; }

  /** 控制展开多轮 JSON 记录和长文档时的内存占用。 */
  private checkLimit() {
    if (this.size >= MAX_CANDIDATES) throw new Error("候选样本超过 5000 条，请分批选择资料。");
  }

  /** 训练模板要求问答各占一行；多行答案折成单行而不丢弃，保留全部内容与原有顺序。 */
  private flatten(query: string, response: string) {
    const line = (text: string) => text.replace(/\s+/gu, " ").trim();
    return { query: line(query), response: line(response) };
  }

  /** 问答超限时整轮丢弃；预训练的角色模板与 SFT 一样占 7 个字符，起止边界另占 2 个。 */
  pair(group: string, question: string, answer: string) {
    const rawQuery = maskTrainingText(question).trim(), rawResponse = maskTrainingText(answer).trim();
    if (!rawQuery || !rawResponse) { this.stats.incomplete++; return; }
    const { query, response } = this.flatten(rawQuery, rawResponse);
    if (query.length + response.length > 494 || Array.from(query + response).length > 247) { this.stats.tooLong++; return; }
    if (unsuitable(query) || unsuitable(response) || query === response || /[?？]\s*[^?？\s].*[?？]/.test(query)) {
      this.stats.lowQuality++; return;
    }
    this.checkLimit();
    // 只统计真正入选的多行问答，避免排除数量与合并数量互相重叠。
    if (query !== rawQuery || response !== rawResponse) this.stats.merged++;
    if (this.kind === "sft") this.pairs.push({ group, query, response });
    else this.texts.push({ group, text: `用户：${query}\n助手：${response}` });
  }

  /** 只在原始相邻位置配对。空消息也保留边界，绝不跳过缺失的回答去匹配后面的回复。 */
  conversation(group: string, messages: Pick<KnowledgeMessage, "role" | "content">[]) {
    for (let i = 0; i < messages.length; i++) {
      const current = messages[i], next = messages[i + 1];
      if (current.role !== "user" || next?.role !== "assistant") { this.stats.incomplete++; continue; }
      if (messages[i + 2]?.role === "assistant") this.stats.incomplete++;
      else this.pair(group, current.content, next.content);
      i++;
    }
  }

  /** 明确标注的问答即使出现在正文中也整轮处理；普通正文不猜问题、不截断长句。 */
  document(group: string, body: string) {
    // 先隔离完整内部块，不能只过滤标签所在的两行而留下中间的推理或工具输出。
    const clean = maskTrainingText(body).trim().replace(/<(think|thinking|reasoning|tool_call|tool_result)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "<tool_result>");
    // 原文导出的带角色会话按消息而不是空行恢复边界，正文中的空行、附件都归入原消息。
    if (transcriptLabel.test(clean)) {
      const messages = clean.split(/\n(?=[ \t]*(?:用户|助手|user|assistant)[ \t]*[:：])/i).map((part) => {
        const line = part.trim();
        const user = questionLabel.test(line);
        return { role: user ? "user" as const : "assistant" as const, content: line.replace(user ? questionLabel : answerLabel, "") };
      });
      this.conversation(group, messages);
      return;
    }
    const lines = clean.split("\n");
    let fence = "", continuation = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (fence) { if (line.startsWith(fence)) fence = ""; continue; }
      if (!line) { continuation = false; continue; }
      const marker = line.match(/^(?:`{3,}|~{3,})/)?.[0];
      if (marker) { fence = marker; this.stats.lowQuality++; continue; }
      if (continuation && !questionLabel.test(line)) continue;
      continuation = false;
      if (questionLabel.test(line)) {
        while (i + 1 < lines.length && !lines[i + 1].trim()) i++;
        const next = lines[i + 1]?.trim();
        if (!next || !answerLabel.test(next)) { this.stats.incomplete++; continuation = true; continue; }
        i++;
        const afterAnswer = lines[i + 1]?.trim();
        if (afterAnswer && !questionLabel.test(afterAnswer)) {
          this.stats.multiline++;
          continuation = true;
          continue;
        }
        this.pair(group, line.replace(questionLabel, ""), next.replace(answerLabel, ""));
        continue;
      }
      if (answerLabel.test(line)) { this.stats.incomplete++; continuation = true; continue; }
      if (this.kind === "sft") continue;
      if (internal.test(line) || /^(?:#{1,6}\s|\[已脱敏\]$)/.test(line)) { this.stats.lowQuality++; continue; }
      for (const text of sentences(line)) {
        if (text.length > 508 || Array.from(text).length > 254) { this.stats.tooLong++; continue; }
        if (Array.from(text).length < 2) { this.stats.tooShort++; continue; }
        if (unsuitable(text) || /[?？:：]$/.test(text)) { this.stats.lowQuality++; continue; }
        this.checkLimit();
        this.texts.push({ group, text });
      }
    }
  }
}
