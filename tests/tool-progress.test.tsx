import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolProgress, dispatchOrdered } from '../src/hooks/toolProgress';
import type { ToolCall } from '../src/model/client';

const call = (name: string, args: object, id = 'a'): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const read = call('read_file', { path: 'db.sql' });
const patch = call('apply_patch', { patch: '--- a/db.sql\n+++ b/db.sql\n@@ -1 +1 @@\n--- old\n+new' });

test('错误字样不是失败；不同命令的失败不累加，保留验证结果', () => {
  const p = new ToolProgress();
  for (let i = 0; i < 4; i++) p.record(read, true, '[工具执行失败] command not found');
  p.record(call('test_runner', { command: 'npm test' }), true, '21 passed');
  for (const command of ['vue-tsc', 'git diff --no-index', 'dynamic']) p.record(call('test_runner', { command }), false, 'code 1');
  assert.equal(p.reason, '');
  assert.match(p.summary(), /npm test/);
});

test('读取不清除补丁失败；同文件成功写入重置计数', () => {
  const p = new ToolProgress();
  for (let i = 0; i < 4; i++) p.record(patch, false, String(i));
  p.record(call('write_file', { path: 'db.sql' }), true, 'saved');
  for (let i = 0; i < 5; i++) {
    assert.equal(p.reason, '');
    p.record(patch, false, String(i));
    p.record(read, true, String(i));
  }
  assert.match(p.reason, /db.sql.*5/);
  const same = new ToolProgress();
  for (let i = 0; i < 3; i++) {
    same.record(patch, false, 'bad header');
    same.record(read, true, 'ok');
  }
  assert.match(same.reason, /3/);
});

test('新读取有进展，重复读取 15 次无进展才停止', () => {
  const p = new ToolProgress();
  for (let i = 0; i < 20; i++) p.record(read, true, String(i));
  for (let i = 0; i < 14; i++) p.record(read, true, '19');
  assert.equal(p.reason, '');
  p.record(read, true, '19');
  assert.match(p.reason, /15/);
});

test('只读并发上限三，写入是屏障，回填按调用顺序', async () => {
  const reviews = ['1','2','3','4'].map(id => call('run_subagent', { readOnly: true, prompt: id }, id));
  let running = 0, max = 0;
  const result = await dispatchOrdered([...reviews, patch], async c => {
    if (c === patch) assert.equal(running, 0);
    max = Math.max(max, ++running);
    await new Promise(resolve => setTimeout(resolve, c.id === '1' ? 10 : 1));
    running--;
    return c.id;
  });
  assert.equal(max, 3);
  assert.deepEqual(result, ['1','2','3','4','a']);
});
