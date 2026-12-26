import assert from 'node:assert/strict';
import test from 'node:test';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { pendingRequests, readJournal } from '../src/tasks/journal';

Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
test.afterEach(() => clearMocks());

test('journal_read keeps small responses inline and reconstructs large UTF-8 snapshots serially', async () => {
  const record = { id: 'a', threadId: 'b', status: 'queued', prompt: '汉字𠮷'.repeat(100_000), attachments: [], checkpoint: { z: 1, a: 2 } };
  const data = Buffer.from(JSON.stringify([record]));
  let offset = 0;
  let busy = false;
  mockIPC(async (cmd, raw) => {
    const args = raw as Record<string, unknown>;
    if (cmd === 'journal_read') {
      if (!args.pendingOnly) return '[]';
      assert.equal(args.threadId, 'b');
      return JSON.stringify({ readId: 'snapshot', bytes: data.length });
    }
    assert.equal(cmd, 'journal_read_chunk');
    assert.equal(args.readId, 'snapshot');
    assert.equal(args.offset, offset);
    assert.equal(busy, false);
    busy = true;
    await Promise.resolve();
    let end = Math.min(offset + 60 * 1024, data.length);
    while ((data[end] & 0xc0) === 0x80) end--;
    const chunk = data.toString('utf8', offset, end);
    offset = end;
    busy = false;
    return chunk;
  });
  assert.deepEqual(await readJournal('/scope'), []);
  assert.deepEqual(await pendingRequests('/scope', 'b'), [record]);
  assert.equal(offset, data.length);
});

test('journal_read releases failed snapshots without exposing partial content', async () => {
  for (const failure of ['invoke', 'short', 'oversize']) {
    let released = false;
    mockIPC(async (cmd, raw) => {
      if (cmd === 'journal_read') return JSON.stringify({ readId: 'snapshot', bytes: failure === 'oversize' ? 129 * 1024 * 1024 : 200_000 });
      if (cmd === 'journal_read_drop') {
        assert.deepEqual(raw, { readId: 'snapshot' });
        released = true;
        return;
      }
      assert.notEqual(failure, 'oversize');
      if (failure === 'invoke') throw new Error('interrupted');
      return 'private text';
    });
    await assert.rejects(readJournal('/scope'), /interrupted|任务日志快照无效/);
    assert.ok(released);
  }
});
