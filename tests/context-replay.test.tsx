import assert from 'node:assert/strict';
import test from 'node:test';
import type { ToolCall } from '../src/model/client';
import { journalUpdate, readJournal } from '../src/tasks/journal';
import { createCheckpoint, verifyCheckpoint, type RunCheckpoint } from '../src/tasks/runCheckpoint';
import { buildHistory } from '../src/hooks/useAgentRunShared';
import type { Message } from '../src/app/types';

const checkpoint = (): RunCheckpoint => ({ version: 1, userId: 'u', messageId: 'm', projectId: 'p', agentId: null, workspace: null, calls: [] });
const call = (id: string, command = 'node --check src/a.js', name = 'test_runner'): ToolCall => ({
  id, type: 'function', function: { name, arguments: JSON.stringify({ command }) },
});
const snapshot = () => ({ workspace: null });
const signal = new AbortController().signal;

test('并行工具同批合并写入，执行前均有意图断点，完成后保留每项结果', async () => {
  const scope = 'parallel-checkpoint';
  await journalUpdate(scope, 'j', { threadId: 't', status: 'queued', prompt: 'test', attachments: [], createdAt: 1 });
  const guard = createCheckpoint(scope, 'j', checkpoint());
  await Promise.all(['1', '2', '3'].map(id => guard.dispatch([call(id)], async () => {
    const [before] = await readJournal(scope);
    assert.deepEqual(before.checkpoint?.calls.map(c => c.status), ['running', 'running', 'running']);
    return { role: 'tool', content: id };
  }, signal, snapshot)));
  const [after] = await readJournal(scope);
  assert.equal(after.revision, 3);
  assert.deepEqual(after.checkpoint?.calls.map(c => c.result), ['1', '2', '3']);
});

test('压缩后只读语法检查重新走审批执行链，不复用旧结果', async () => {
  const cp = checkpoint();
  const guard = createCheckpoint(null, 'j', cp);
  await guard.dispatch([call('1')], async () => ({ role: 'tool', content: 'old' }), signal, snapshot);
  guard.protectCompleted();
  const [result] = await guard.dispatch([call('2')], async () => ({ role: 'tool', content: '审批拒绝' }), signal, snapshot);
  assert.equal(result.content, '审批拒绝');
});

test('脚本、重定向、组合命令要求复核；远端、写入、结果未知均不重放', async () => {
  const cp = checkpoint();
  const calls = [call('1', 'npm test'), call('2', 'node --check a.js > out'), call('3', 'node --check a.js; echo ok'),
    call('4', 'node --check src/a.js', 'ssh_exec'), call('5', '', 'write_file'), call('6')];
  cp.calls = calls.map(c => ({ call: c, status: c.id === '6' ? 'unknown' : 'returned', result: 'old' }));
  const results = await createCheckpoint(null, 'j', cp).dispatch(calls, async () => assert.fail('unexpected replay'), signal, snapshot);
  for (const result of results.slice(0, 4)) {
    assert.match(String(result.content), /复核/);
    assert.doesNotMatch(String(result.content), /old/);
  }
  assert.match(String(results[5].content), /未知/);
});

for (const cutoff of [1, 2, 3, 4]) test(`第 ${cutoff} 次期限检查超时，落盘仅未发出的工具为 skipped`, async () => {
  const scope = `deadline-${cutoff}`;
  await journalUpdate(scope, 'j', { threadId: 't', status: 'queued', prompt: 'test', attachments: [], createdAt: 1 });
  const cp = checkpoint();
  let checks = 0, executions = 0;
  await assert.rejects(createCheckpoint(scope, 'j', cp).dispatch([call('1'), call('2')], async () => {
    executions++;
    return { role: 'tool', content: 'ok' };
  }, signal, snapshot, () => { if (++checks === cutoff) throw new Error('deadline'); }), /deadline/);
  assert.equal(executions, cutoff > 2 ? 1 : 0);
  const [record] = await readJournal(scope);
  assert.deepEqual(record.checkpoint?.calls.map(c => c.status), [cutoff > 2 ? 'returned' : 'skipped', 'skipped']);
});

test('同一助手消息内正文分隔的工具调用按 execution segment 重建', () => {
  const messages: Message[] = [{
    id: 'assistant-1',
    role: 'assistant',
    createdAt: 1,
    items: [
      { id: 'text-1', type: 'text', text: '先读取。', streaming: false },
      { id: 'tool-1', type: 'tool_call', kind: 'read_file', title: '读取', command: null, status: 'success', output: 'A', durationMs: 1, callId: 'call-1', name: 'read_file', arguments: '{"path":"a.ts"}', result: 'A' },
      { id: 'text-2', type: 'text', text: '再修改。', streaming: false },
      { id: 'tool-2', type: 'tool_call', kind: 'apply_patch', title: '修改', command: null, status: 'success', output: 'B', durationMs: 1, callId: 'call-2', name: 'apply_patch', arguments: '{"patch":"x"}', result: 'B' },
    ],
  }];
  const { history } = buildHistory(messages, '继续', []);
  const assistants = history.filter((message) => message.role === 'assistant');
  assert.equal(assistants.length, 2);
  assert.deepEqual(assistants.map((message) => message.tool_calls?.map((call) => call.id)), [['call-1'], ['call-2']]);
  assert.equal(history.filter((message) => message.role === 'tool').length, 2);
});

test('旧会话中连续工具卡片逐条生成完整可裁剪配对', () => {
  const tools: Message['items'] = Array.from({ length: 344 }, (_, index) => ({
    id: `tool-${index}`,
    type: 'tool_call' as const,
    kind: 'read_file' as const,
    title: '读取文件',
    command: null,
    status: 'success' as const,
    output: `结果 ${index}`,
    durationMs: 1,
    callId: `call-${index}`,
    name: 'read_file',
    arguments: JSON.stringify({ path: `src/${index}.ts` }),
    result: `结果 ${index}`,
  }));
  const { history } = buildHistory([{ id: 'assistant-old', role: 'assistant', createdAt: 1, items: tools }], '继续', []);
  assert.equal(history.filter((message) => message.role === 'assistant' && message.tool_calls?.length).length, 344);
  assert.equal(history.filter((message) => message.role === 'tool').length, 344);
  assert.ok(history.every((message, index) => message.role !== 'assistant' || !message.tool_calls?.length ||
    history[index + 1]?.role === 'tool'));
});

test('预算兼容旧断点，totalAttempts 必须是非负安全整数', () => {
  const cp = checkpoint();
  cp.budget = { version: 1, round: 0, tokens: 0, startedAt: 1, attempted: 0, rescues: 0, reminder: false, connection: '', permission: '' };
  const verify = () => verifyCheckpoint(cp, [{ id: 'u', role: 'user', items: [] }, { id: 'm', role: 'assistant', items: [] }], 'p', null, null);
  verify();
  cp.budget.totalAttempts = 0;
  verify();
  for (const n of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    cp.budget.totalAttempts = n;
    assert.throws(verify, /预算/);
  }
});
