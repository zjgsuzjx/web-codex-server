import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConversationCache,
  Drafts,
  olderPrefix,
} from '../src/features/chat/lib/workspace-memory.ts';
import { applyDeltas } from '../src/features/chat/lib/deltas.ts';

const snapshot = (...ids) => ({
  turns: ids.map((id) => ({ id, status: 'completed', items: [] })),
  visibleFrom: ids[0],
  top: 350,
});

test('workspace drafts isolate project, thread and account and unsubscribe on unmount', () => {
  const drafts = new Drafts();
  let count = 0;
  const detach = drafts.subscribe(() => count++);
  drafts.set('new:p', 'one');
  drafts.set('a', 'two');
  drafts.set('a', 'two');
  assert.equal(new Drafts().get('a'), '');
  assert.equal(drafts.get('new:p'), 'one');
  assert.equal(drafts.get('a'), 'two');
  detach();
  drafts.set('a', '');
  assert.equal(count, 2);
  assert.equal(drafts.get('a'), '');
});

test('conversation cache evicts oldest and rejects oversized or empty replacements', () => {
  const cache = new ConversationCache();
  for (let i = 0; i < 6; i++) cache.remember(String(i), snapshot('a'));
  cache.remember('0', snapshot('b'));
  cache.remember('6', snapshot('c'));
  assert.equal(cache.size, 6);
  assert.equal(cache.has('1'), false);
  assert.equal(cache.get('0').top, 350);
  cache.remember('0', snapshot('x'.repeat(1100000)));
  cache.remember('6', snapshot());
  assert.equal(cache.size, 4);
});

test('only retain older turns with an overlapping server page, never a stale tail', () => {
  const cached = snapshot('old', 'anchor', 'reverted');
  assert.deepEqual(olderPrefix(cached, snapshot('anchor', 'new').turns), cached.turns.slice(0, 1));
  assert.deepEqual(olderPrefix(cached, snapshot('new').turns), []);
  assert.deepEqual(olderPrefix(cached, []), []);
});

test('streaming skips untouched history, including turns without items', () => {
  const prior = { id: 'past', status: 'completed' };
  const updated = applyDeltas(
    [prior],
    [
      {
        method: 'item/agentMessage/delta',
        params: { turnId: 'live', itemId: 'answer', delta: 'hello' },
      },
    ],
  );
  assert.equal(updated[0], prior);
  assert.equal(updated[1].items[0].text, 'hello');
});
