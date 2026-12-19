import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { fixture } from '../../helpers/worker-fixture';
import { WorkerInbox } from '../../../src/worker/inbox';
import { ToolBindingStore } from '../../../src/tools/bindings';
import { ToolRegistry } from '../../../src/tools/types';
import { PendingQueue } from '../../../src/bot/pending-queue';
import { createMessageQueue, retireQueueCards } from '../../../src/bot/message-queue';
import { queueFooter, queuePreview } from '../../../src/card/queue-footer';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import type { Controls } from '../../../src/commands';
async function setup(steer?: import('../../../src/agent/types').AgentRun['steer']) {
  const h = await fixture(steer ? 'pi' : 'claude', undefined, steer);
  const toolId = steer ? 'pi' : 'claude';
  const inboxPath = join(h.dir, 'inbox.json'), inbox = new WorkerInbox(inboxPath); await inbox.load();
  const bindings = new ToolBindingStore(join(h.dir, 'bindings.json')); await bindings.load();
  bindings.set('oc_group', { toolId, sourceId: h.client.sourceId, nativeId: 'native' });
  bindings.set('oc_other', { toolId, sourceId: h.client.sourceId, nativeId: 'other-native' });
  const tools = new ToolRegistry(); tools.register({ id: toolId, sourceId: h.client.sourceId, label: toolId, agent: h.adapter, listSessions: async () => [] });
  const controls = { profileConfig: createDefaultProfileConfig({ agentKind: toolId, accounts: { app: { id: 'cli_test', secret: 'test', tenant: 'feishu' } } }),
    ownerRefreshState: 'ok', botOwnerId: 'owner', toolBindings: bindings, toolRegistry: tools, workerRuntimes: new Map([[toolId, { inbox }]]) } as unknown as Controls;
  const pending = new PendingQueue(60_000, () => {}); pending.block('oc_group');
  const queue = createMessageQueue(controls, pending);
  const push = async (id: string, scope = 'oc_group') => {
    const message = { messageId: id, chatId: scope, senderId: 'sender', senderName: 'Nick', content: id + '😀'.repeat(100), createTime: Date.now() } as NormalizedMessage;
    await inbox.receive(scope, message); inbox.markQueued(scope, message); pending.push(scope, message); return message;
  };
  return { ...h, inbox, inboxPath, bindings, controls, pending, queue, push };
}
it('adds the card action only to a compatible queued job and restricts it to its sender or owner', async () => {
  const steer = vi.fn(async () => true);
  const h = await setup(steer);
  const submit = (key: string) => h.client.submit({ requestKey: key, enqueue: true, options: {
    ...h.options, sessionId: 'native', initialSessionId: undefined,
    delivery: { ...h.options.delivery!, messageIds: [key], operatorOpenId: 'sender' },
  } });
  try {
    const active = await submit('active');
    const pending = await h.push('waiting');
    await submit('selected');
    await vi.waitFor(async () => expect((await h.client.snapshot(active.id)).job.queue?.activeTurnId).toBe('current-turn'));
    const runtime = h.controls.workerRuntimes!.get('pi')!;
    runtime.jobs = await h.client.list();
    expect(JSON.stringify(queueFooter(h.queue.list('oc_group')))).not.toContain('queue.steer');
    runtime.canSteerQueue = true;
    const [incoming, selected] = h.queue.list('oc_group');
    expect(incoming?.messageId).toBe(pending.messageId);
    expect(incoming).toMatchObject({ submitting: true });
    const incomingCard = JSON.stringify(queueFooter([incoming!]));
    expect(incomingCard).toContain('"content":"立即执行"');
    expect(incomingCard).toContain('queue.remove');
    expect(incomingCard).toContain('queue.steer');
    const token = selected!.steerId!;
    expect(JSON.stringify(queueFooter([selected!]))).toContain('"cmd":"queue.steer","arg":"' + token + '"');
    await expect(h.queue.steer!('oc_group', token, 'stranger')).rejects.toThrow('只能立即执行');
    expect(await h.queue.steer!('oc_other', token, 'owner')).toBe(false);
    expect(await h.queue.steer!('oc_group', token, 'owner')).toBe(true);
    expect(h.queue.list('oc_group')).toEqual([incoming]);
    expect(await h.queue.steer!('oc_group', token, 'owner')).toBe(false);
    expect(steer).toHaveBeenCalledOnce();
  } finally { h.finish(); h.pending.cancelAll(); await h.bindings.flush(); }
});
it.each([
  ['steer', false], ['remove', false], ['steer', true], ['remove', true],
] as const)('handles an early %s click without affecting other messages (merged=%s)', async (action, merged) => {
  const steer = vi.fn(async () => true), h = await setup(steer);
  const submit = (key: string, messageIds = [key]) => h.client.submit({ requestKey: key, enqueue: true, options: {
    ...h.options, sessionId: 'native', initialSessionId: undefined,
    delivery: { ...h.options.delivery!, messageIds, operatorOpenId: 'sender' },
  } });
  try {
    const active = await submit('active');
    await vi.waitFor(async () => expect((await h.client.snapshot(active.id)).job.queue?.activeTurnId).toBe('current-turn'));
    const runtime = h.controls.workerRuntimes!.get('pi')!;
    runtime.canSteerQueue = true;
    runtime.jobs = await h.client.list();
    await h.push('waiting');
    const [before] = h.queue.list('oc_group');
    expect(before).toMatchObject({ submitting: true, steerId: expect.any(String) });
    h.pending.cancel('oc_group'); // The bridge handed off the batch and awaits its acknowledgement.
    expect(h.queue.list('oc_group')).toEqual([before]);
    const handoff = JSON.stringify(queueFooter([before!]));
    expect(handoff).toContain('queue.remove');
    expect(handoff).toContain('queue.steer');
    const click = action === 'remove' ? h.queue.remove('oc_group', before!.id, 'sender')
      : h.queue.steer!('oc_group', before!.steerId!, 'sender');
    const result = click.catch(error => error.message);
    const queued = await submit('waiting', merged ? ['waiting', 'another'] : ['waiting']);
    runtime.jobs = await h.client.list();
    expect(h.queue.list('oc_group')).toHaveLength(1);
    if (merged) {
      expect(await result).toContain('已与其他消息合并');
      expect((await h.client.snapshot(queued.id)).job.status).toBe('accepted');
    } else {
      expect(await result).toBe(true);
      expect(h.queue.list('oc_group')).toEqual([]);
      expect((await h.client.snapshot(queued.id)).job.status).toBe(action === 'steer' ? 'completed' : 'interrupted');
    }
    expect(steer).toHaveBeenCalledTimes(action === 'steer' && !merged ? 1 : 0);
    expect(h.stop).not.toHaveBeenCalled();
  } finally { h.finish(); h.pending.cancelAll(); await h.bindings.flush(); }
});
it('cancels exactly one waiting message durably, enforces sender/owner access and isolates groups', async () => {
  const h = await setup();
  try {
    await h.push('one'); await h.push('two'); await h.push('other', 'oc_other');
    const id = h.queue.list('oc_group')[0]!.id;
    await expect(h.queue.remove('oc_group', id, 'stranger')).rejects.toThrow('只能删除');
    expect(await h.queue.remove('oc_other', id, 'owner')).toBe(false);
    expect(await h.queue.remove('oc_group', id, 'sender')).toBe(true);
    expect(h.queue.list('oc_group').map(e => e.text.slice(0, 3))).toEqual(['two']);
    expect(h.pending.snapshot().find(e => e.scope === 'oc_group')!.messages.map(m => m.messageId)).toEqual(['two']);
    const restored = new WorkerInbox(h.inboxPath); await restored.load();
    expect(restored.receipts('oc_group')[0]!.status).toBe('cancelled');
    expect(restored.markQueued('oc_group', restored.receipts('oc_group')[0]!.message)).toBe(false);
    expect(restored.available().some(e => e.message.messageId === 'one')).toBe(false);
    expect(await h.queue.remove('oc_group', id, 'owner')).toBe(false);
  } finally { h.pending.cancelAll(); await h.bindings.flush(); }
});
it('never cancels a handed-off message or a worker-accepted message whose receipt is still pending', async () => {
  const h = await setup();
  try {
    const first = await h.push('handed-off'), id = h.queue.list('oc_group')[0]!.id;
    h.pending.cancel('oc_group'); // Simulate synchronous debounce handoff.
    expect(h.queue.list('oc_group')).toEqual([]); expect(await h.queue.remove('oc_group', id, 'owner')).toBe(false);
    h.inbox.releaseQueued('oc_group', [first]);
    await h.client.submit({ requestKey: 'already-submitted', options: { ...h.options, delivery: { ...h.options.delivery!, messageIds: [first.messageId] } } });
    expect(await h.queue.remove('oc_group', id, 'owner')).toBe(false);
    expect(h.inbox.receipts('oc_group')[0]!.status).toBe('accepted'); expect(h.stop).not.toHaveBeenCalled();
    await h.push('racing'); const next = h.queue.list('oc_group')[0]!.id;
    const list = h.adapter.client.list.bind(h.adapter.client);
    vi.spyOn(h.adapter.client, 'list').mockImplementation(async () => { h.pending.cancel('oc_group'); return list(); });
    expect(await h.queue.remove('oc_group', next, 'owner')).toBe(false);
    expect(h.inbox.receipts('oc_group').find(e => e.message.messageId === 'racing')!.status).toBe('pending');
  } finally { h.pending.cancelAll(); await h.bindings.flush(); }
});
it('assigns the queue only to the newest updating reply and moves ownership when it ends', async () => {
  const h = await setup(); await h.push('one');
  try {
    h.queue.observeReply!('oc_group', 'worker:old', 1, true);
    h.queue.observeReply!('oc_group', 'native:new', 2, true);
    expect(h.queue.forReply!('oc_group', 'worker:old')).toEqual([]);
    expect(h.queue.forReply!('oc_group', 'native:new')).toHaveLength(1);
    h.queue.observeReply!('oc_group', 'native:new', 2, false);
    expect(h.queue.forReply!('oc_group', 'worker:old')).toHaveLength(1);
    h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, nativeId: 'another-session' });
    expect(h.queue.forReply!('oc_group', 'worker:old')).toEqual([]);
  } finally { h.pending.cancelAll(); await h.bindings.flush(); }
});
it('retires old standalone queue cards once without creating or sending new messages', async () => {
  const h = await setup(); const { writeFile } = await import('node:fs/promises');
  const path = join(h.dir, 'queue-cards.json');
  await writeFile(path, JSON.stringify({ version: 1, deliveries: { [JSON.stringify(['cli_test', 'oc_group', 'claude', h.client.sourceId])]: {
    cardId: 'old-card', messageId: 'old-message', sequence: 4,
  } } }));
  const channel = { updateCardById: vi.fn(async () => {}), createCard: vi.fn(), send: vi.fn() } as unknown as LarkChannel;
  try {
    await retireQueueCards({ controls: h.controls, channel, path }); await retireQueueCards({ controls: h.controls, channel, path });
    expect(channel.updateCardById).toHaveBeenCalledOnce();
    expect(vi.mocked(channel.updateCardById).mock.calls[0]![2]).toBe(5);
    expect(channel.createCard).not.toHaveBeenCalled(); expect(channel.send).not.toHaveBeenCalled();
    expect(Array.from(queuePreview('a\n😀'.repeat(100)))).toHaveLength(81);
  } finally { h.pending.cancelAll(); await h.bindings.flush(); }
});
