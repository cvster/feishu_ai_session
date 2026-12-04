import { expect, it } from 'vitest';
import { ReplyFolding, replyFoldKey } from '../../../src/card/reply-folding';

it('restores each exact predecessor when multiple completions happen before a fold can be retried', () => {
  const key = replyFoldKey('oc_group', 'codex', 'source', 'native');
  const other = replyFoldKey('oc_group', 'codex', 'source', 'rebound-native');
  const a = { messageId: 'first-card', createdAt: 10 };
  const b = { messageId: 'second-card', createdAt: 20, triggersFold: true };
  const c = { messageId: 'third-card', createdAt: 30, triggersFold: true };
  const folding = new ReplyFolding();
  folding.observe(key, a);
  expect(folding.shouldFold(key, a.messageId)).toBe(false);
  const predecessorOfB = folding.observe(key, b, true);
  const predecessorOfC = folding.observe(key, c, true);
  expect(predecessorOfB).toBe(a.messageId);
  expect(predecessorOfC).toBe(b.messageId);

  const restored = new ReplyFolding();
  restored.observe(key, { ...c, predecessor: predecessorOfC });
  restored.observe(key, a);
  expect(restored.shouldFold(key, a.messageId)).toBe(false);
  restored.observe(key, { ...b, predecessor: predecessorOfB });
  expect(restored.shouldFold(key, a.messageId)).toBe(true);
  expect(restored.shouldFold(key, b.messageId)).toBe(true);
  expect(restored.shouldFold(key, c.messageId)).toBe(false);
  expect(restored.shouldFold(other, a.messageId)).toBe(false);
  restored.observe(key, { ...a, folded: true });
  expect(restored.shouldFold(key, a.messageId)).toBe(false);
});
