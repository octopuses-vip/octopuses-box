import assert from 'node:assert/strict';
import test from 'node:test';
import { runtime } from '../src/app/desktop/agentRuntime';
import { useAppStore } from '../src/app/state';
import { parseThread } from '../src/app/state/sessions';
import { attachAgents } from '../src/hooks/desktopAgent';
import { resolveCommandApproval, runSlot, threadRuns } from '../src/hooks/useAgentRunShared';
import { agentMirrors } from '../src/cache/sessionPersistence';
import { taskKey, taskState } from '../src/tasks/store';
import { flushJournal } from '../src/tasks/journal';

/** Jan：两次挂载只观察同一任务，审批仅发一次，终态确认前不释放会话。 */
test('桌面重连不重放，审批和终态按运行编号回传', async t => {
  const scope = '/test/runtime';
  const threadId = 'thread-runtime';
  const id = 'run-existing';
  const before = useAppStore.getState();
  const thread = parseThread({ id: threadId, projectId: '', title: 'original', updatedAtLabel: '' })!;
  useAppStore.setState({ cachePath: scope, sessionsRestored: true, threads: [thread], messages: {} });
  t.after(() => { threadRuns.delete(threadId); useAppStore.setState(before); });
  const start = t.mock.method(runtime, 'start', async () => assert.fail('不应再次启动'));
  t.mock.method(runtime, 'list', async () => [{ id, threadId, startedAt: 123 }]);
  const signals: unknown[] = [];
  t.mock.method(runtime, 'signal', async (run: string, data: object) => { assert.equal(run, id); signals.push(data); });
  const ack = t.mock.method(runtime, 'ack', async (run: string) => assert.equal(run, id));
  const state = JSON.stringify({ thread, task: taskState(taskKey(scope, threadId)), messages: [], pending: ['approval'] });
  t.mock.method(runtime, 'poll', async (run: string, after: number) => {
    assert.equal(run, id);
    if (!after) return { seq: 1, state };
    assert.equal(after, 1);
    assert.equal(resolveCommandApproval('approval', false), true);
    assert.equal(resolveCommandApproval('approval', true), false);
    return { seq: 2, result: JSON.stringify({ outcome: 'success', reason: 'completed', message: '' }) };
  });
  await Promise.all([attachAgents(scope), attachAgents(scope)]);
  await runSlot(threadId).done;
  await flushJournal();
  assert.equal(start.mock.callCount(), 0);
  assert.equal(ack.mock.callCount(), 1);
  assert.deepEqual(signals.at(-1), { itemId: 'approval', approved: false });
  assert.ok(agentMirrors.has(useAppStore.getState().messages[threadId]));
  assert.equal(runSlot(threadId).active, null);
});
