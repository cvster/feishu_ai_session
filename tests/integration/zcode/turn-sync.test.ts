import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { LarkChannel } from '@larksuite/channel';
import type { Controls } from '../../../src/commands';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { ToolBindingStore } from '../../../src/tools/bindings';
import { SessionCatalog } from '../../../src/session/catalog';
import { startNativeTurnSync } from '../../../src/bot/native-turn-sync';
import { installFeishuCardTransport } from '../../../src/card/transport';
import { projectZcodeConversation } from '../../../src/agent/zcode/conversation';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const longAnswer = '详细回复。'.repeat(201);
function messages(id: string, at: number, origin = 'desktop', finished = false, answer = 'hello'): any[] {
  return [{ info: { messageId: id, sessionId: 'sess_native', role: 'user', time: { created: at },
    metadata: { inputIntent: { inputOrigin: origin, sourceCommandId: origin === 'bridge' ? 'bridge-worker' : `command-${id}` } } }, parts: [{ type: 'text', text: 'hi222' }] },
  { info: { messageId: `a-${id}`, sessionId: 'sess_native', role: 'assistant', parentMessageId: id, time: { created: at + 1 }, ...(finished ? { finish: 'stop' } : {}) }, parts: [{ type: 'text', text: answer }] }];
}
async function fixture(stoppable = false) {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-turn-sync-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const bindings = new ToolBindingStore(join(dir, 'bindings.json')); await bindings.load();
  const catalog = new SessionCatalog(join(dir, 'catalog.json')); await catalog.load();
  cleanup.push(async () => { await bindings.flush(); await catalog.flush(); });
  const add = (scope: string, auxiliary = false, nativeId = 'sess_native') => {
    bindings.set(scope, { toolId: 'zcode', sourceId: 'local-zcode', nativeId,
      ...(auxiliary ? { linkedSource: { toolId: 'zcode' as const, sourceId: 'local-zcode', nativeId } } : {}) });
    catalog.upsertActive({ scopeId: scope, agentId: 'zcode', cwdRealpath: dir, policyFingerprint: scope, sessionId: nativeId, sourceId: 'local-zcode', botAppId: 'cli_test', now: 1000 });
  };
  add('oc_personal');
  const profile = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: 'codex', inheritCodexHome: true }, accounts: { app: { id: 'cli_test', secret: 'test', tenant: 'feishu' } } });
  const controls = { profileConfig: profile, toolBindings: bindings, cfg: { preferences: { messageReply: 'card' } } } as unknown as Controls;
  const snapshot = { session: { sessionId: 'sess_native', sessionKind: 'interactive', title: 'AA-pc飞书桥接开放（ZCode）', workspace: { workspacePath: dir } }, messages: messages('old', 500, 'desktop', true) };
  const stopNative = vi.fn(async () => true);
  const reader = { ...(stoppable ? { stopTurn: stopNative } : {}), read: vi.fn(async (_id: string) => projectZcodeConversation(structuredClone(snapshot))), close: vi.fn(async () => {}) };
  const create = vi.fn(async (..._args: any[]) => ({ code: 0, data: { message_id: `om_${create.mock.calls.length}` } }));
  const channel = { createCard: vi.fn(async () => ({ cardId: 'card_one' })), updateCardById: vi.fn(async () => {}), rawClient: { im: { v1: { message: { create } } } } } as unknown as LarkChannel;
  const statePath = join(dir, 'sync.json');
  let clock = 1000;
  const start = async (initialSync?: 'background') => {
    const sync = await startNativeTurnSync({ toolId: 'zcode', displayName: 'ZCode', channel, controls, catalog, sourceId: 'local-zcode', reader,
      statePath, initialSync, intervalMs: 60_000, now: () => clock });
    cleanup.push(() => sync.stop()); return sync;
  };
  return { add, bindings, catalog, controls, snapshot, reader, stopNative, create, channel, statePath, start, advance: (at: number) => { clock = at; } };
}

it('returns its monitor before the initial scan finishes when requested by bridge startup', async () => {
  const h = await fixture();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  h.reader.read.mockImplementationOnce(async () => { await blocked; return projectZcodeConversation(h.snapshot); });
  const attached = vi.fn();
  const startup = h.start('background').then(sync => { attached(); return sync; });
  try {
    await vi.waitFor(() => expect(h.reader.read).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(attached).toHaveBeenCalledOnce(), { timeout: 250 });
  } finally {
    release();
    await startup;
  }
});

it.each([false, true])('folds the previous desktop reply only when long after the newest mirrored reply finishes (long=%s)', async long => {
  const h = await fixture();
  h.controls.botOwnerId = 'ou_owner';
  let count = 0;
  vi.mocked(h.channel.createCard).mockImplementation(async () => ({ cardId: 'card-' + ++count }));
  const sync = await h.start();
  h.snapshot.messages.push(...messages('first', 1200, 'desktop', true, long ? longAnswer : '简短回复。'));
  h.advance(2000); await sync.runNow();
  // A native turn can arrive late with an older start time.
  h.snapshot.messages.push(...messages('second', 1100));
  h.advance(3000);
  await sync.runNow();
  const updates = vi.mocked(h.channel.updateCardById);
  const card = (id: string) => JSON.stringify(updates.mock.calls.filter(([cardId]) => cardId === id).at(-1)?.[1]);
  expect(card('card-1')).not.toContain('collapsible_panel');
  let deliveryBeforeMention: unknown;
  const originalCreate = h.create.getMockImplementation()!;
  h.create.mockImplementation(async (...args) => {
    if (args[0].data.content.includes('"tag":"at"')) {
      const ledger = JSON.parse(await readFile(h.statePath, 'utf8'));
      deliveryBeforeMention = ledger.bindings['["oc_personal","local-zcode","sess_native"]'].turns.second;
    }
    return originalCreate(...args);
  });
  h.snapshot.messages.at(-1)!.info.finish = 'stop';
  await sync.runNow(); await sync.runNow();
  expect(deliveryBeforeMention).toMatchObject({ terminalCard: true, foldPredecessor: 'om_2' });
  expect(card('card-1').includes('collapsible_panel')).toBe(long);
  expect(card('card-2')).not.toContain('collapsible_panel');
  h.snapshot.messages.find(message => message.info.messageId === 'a-first')!.parts[0].text = '**修正后的结论。**';
  await sync.stop();
  const restarted = await h.start();
  expect(await restarted.refreshMessage('oc_personal', 'om_2')).toBe(true);
  expect(card('card-1').includes('collapsible_panel')).toBe(long);
  expect(card('card-1')).toContain('**修正后的结论。**');
  expect(h.channel.createCard).toHaveBeenCalledTimes(2);
});

it('waits for successful delivery of a newer reply in the same group before folding', async () => {
  const h = await fixture();
  h.add('oc_other', false, 'sess_other');
  h.reader.read.mockImplementation(async id => {
    const snapshot = structuredClone(h.snapshot);
    snapshot.session.sessionId = id;
    for (const row of snapshot.messages) row.info.sessionId = id;
    return projectZcodeConversation(snapshot);
  });
  let count = 0;
  vi.mocked(h.channel.createCard).mockImplementation(async () => ({ cardId: 'card-' + ++count }));
  const updates = vi.mocked(h.channel.updateCardById);
  const card = (id: string) => JSON.stringify(updates.mock.calls.filter(([cardId]) => cardId === id).at(-1)?.[1]);
  const sync = await h.start();
  h.snapshot.messages.push(...messages('first', 1100, 'desktop', true, longAnswer), ...messages('second', 1200));
  await sync.runNow();
  expect(card('card-1')).not.toContain('collapsible_panel');
  expect(card('card-3')).not.toContain('collapsible_panel');

  updates.mockImplementation(async id => { if (id === 'card-4') throw new Error('update failed'); });
  h.snapshot.messages.at(-1)!.info.finish = 'stop';
  await sync.runNow(); await sync.runNow();
  expect(card('card-1')).toContain('collapsible_panel');
  expect(card('card-3')).not.toContain('collapsible_panel');

  updates.mockImplementation(async () => {});
  await sync.runNow(); await sync.runNow();
  expect(card('card-3')).toContain('collapsible_panel');
  expect(card('card-4')).not.toContain('collapsible_panel');
  expect(h.channel.createCard).toHaveBeenCalledTimes(4);
});

it('delivers new desktop replies while an older card fold waits to retry', async () => {
  const h = await fixture();
  let count = 0;
  vi.mocked(h.channel.createCard).mockImplementation(async () => ({ cardId: 'card-' + ++count }));
  const sync = await h.start();
  h.snapshot.messages.push(...messages('first', 1100, 'desktop', true, longAnswer), ...messages('second', 1200, 'desktop', true));
  await sync.runNow();

  const updates = vi.mocked(h.channel.updateCardById);
  updates.mockImplementation(async id => { if (id === 'card-1') throw new Error('fold failed'); });
  h.snapshot.messages.push(...messages('third', 1300, 'desktop', true));
  await sync.runNow();
  expect(h.channel.createCard).toHaveBeenCalledTimes(3);

  updates.mockImplementation(async () => {});
  await sync.stop();
  await h.start();
  const folded = updates.mock.calls.filter(([id]) => id === 'card-1').at(-1)?.[1];
  expect(JSON.stringify(folded)).toContain('collapsible_panel');
  expect(h.channel.createCard).toHaveBeenCalledTimes(3);
});

it('folds the existing parts of a long desktop reply without sending another continuation', async () => {
  const h = await fixture();
  let count = 0;
  vi.mocked(h.channel.createCard).mockImplementation(async () => ({ cardId: 'card-' + ++count }));
  const sync = await h.start();
  const first = messages('long-first', 1100, 'desktop', true);
  first[1].parts[0].text = '长回复内容😀\n'.repeat(3500);
  h.snapshot.messages.push(...first);
  await sync.runNow();
  const existingCards = count;
  expect(existingCards).toBeGreaterThan(1);
  const sends = h.create.mock.calls.length;

  h.snapshot.messages.push(...messages('second', 1200, 'desktop', true));
  await sync.runNow(); await sync.runNow();
  expect(count).toBe(existingCards + 1);
  expect(h.create).toHaveBeenCalledTimes(sends + 2);
  const updates = vi.mocked(h.channel.updateCardById).mock.calls;
  for (let index = 1; index <= existingCards; index++) {
    const folded = updates.filter(([id]) => id === `card-${index}`).at(-1)?.[1];
    expect(JSON.stringify(folded)).toContain('collapsible_panel');
  }
});

it.each([
  ['older history', (index: number) => 500 + index],
  ['history tied at the binding baseline', () => 1000],
] as const)('leaves a full mirror ledger untouched on repeat polls and restart with %s', async (_label, timestamp) => {
  const h = await fixture();
  h.snapshot.messages = Array.from({ length: 301 }, (_, index) => messages(`history-${index}`, timestamp(index), 'desktop', true)).flat();
  const first = await h.start();
  // An open descriptor keeps the original inode from being reused by an atomic replacement.
  const ledger = await open(h.statePath, 'r');
  try {
    const stored = JSON.parse(await ledger.readFile('utf8'));
    expect(Object.keys(stored.bindings['["oc_personal","local-zcode","sess_native"]'].turns)).toHaveLength(300);
    const originalInode = (await ledger.stat()).ino;
    await first.runNow();
    await first.runNow();
    expect((await stat(h.statePath)).ino).toBe(originalInode);
    await first.stop();
    await h.start();
    expect((await stat(h.statePath)).ino).toBe(originalInode);
    expect(h.create).not.toHaveBeenCalled();
  } finally {
    await ledger.close();
  }
});

it('resumes a pending historical replay before pruning a full mirror ledger', async () => {
  const h = await fixture();
  h.catalog.upsertActive({ ...h.catalog.entries()[0]!, preserveBinding: true, recentTurnReplayCount: 1 });
  h.snapshot.messages = Array.from({ length: 300 }, (_, index) => messages(`history-${index}`, 500 + index, 'desktop', true)).flat();
  const replay = messages('historical-replay', 400, 'desktop', true);
  replay[0].parts[0].text = 'historical replay question';
  h.snapshot.messages.push(...replay, ...messages('live-tail', 900));
  h.create.mockRejectedValueOnce(new Error('lost receipt'));
  const first = await h.start();
  expect(h.create).toHaveBeenCalledOnce();
  expect(h.catalog.entries()[0]!.recentTurnReplayCount).toBeUndefined();
  await first.stop();

  const second = await h.start();
  expect(h.create).toHaveBeenCalledTimes(5);
  const [failed, retried] = h.create.mock.calls.map(([request]) => request.data);
  expect(retried.content).toContain('historical replay question');
  expect(retried.uuid).toBe(failed.uuid);
  expect(await second.refreshMessage('oc_personal', 'om_5')).toBe(true);
  await second.runNow();
  expect(h.create).toHaveBeenCalledTimes(5);
});

it('baselines old hi222, forwards new native input and incremental answer once, and resumes the same card after restart', async () => {
  const h = await fixture(), first = await h.start(); expect(h.create).not.toHaveBeenCalled();
  h.advance(3000); h.snapshot.messages.push(...messages('new-hi222', 2000)); await first.runNow();
  expect(h.create).toHaveBeenCalledTimes(2);
  expect(h.create.mock.calls.map(([r]) => r.data.receive_id)).toEqual(['oc_personal', 'oc_personal']);
  expect(JSON.stringify(h.create.mock.calls[0])).toContain('来自 ZCode 界面');
  expect(JSON.stringify(h.create.mock.calls[0])).toContain('hi222');
  await first.runNow(); expect(h.create).toHaveBeenCalledTimes(2); expect(h.channel.createCard).toHaveBeenCalledOnce();
  await first.stop(); const second = await h.start();
  h.snapshot.messages.at(-1).parts[0].text = 'hello completed'; h.snapshot.messages.at(-1).info.finish = 'stop';
  await second.runNow(); expect(h.create).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls.at(-1))).toContain('hello completed');
  expect(await second.refreshMessage('oc_personal', 'om_2')).toBe(true);
  expect(await second.stopScope('oc_personal')).toBe(false); // No unrelated desktop stop through a detached reader.
});
it('continues native message delivery past an expired historical card', async () => {
  const h = await fixture();
  const update = vi.fn(async (_request: { path: { card_id: string }; data: { card: { data: string } } }) =>
    ({ code: 0, msg: 'ok' }));
  Object.assign(h.channel.rawClient, { cardkit: { v1: { card: { update } } } });
  vi.mocked(h.channel.createCard)
    .mockResolvedValueOnce({ cardId: 'card_expired' })
    .mockResolvedValueOnce({ cardId: 'card_recent' });
  installFeishuCardTransport(h.channel);
  const sync = await h.start();

  h.snapshot.messages.push(...messages('previous', 2000, 'desktop', true));
  h.advance(3000);
  await sync.runNow();
  expect(h.create).toHaveBeenCalledTimes(2);

  update.mockImplementation(async request => request.path.card_id === 'card_expired'
    ? { code: 200750, msg: 'ErrMsg: queried result is expired;' }
    : { code: 0, msg: 'ok' });
  update.mockClear();
  h.snapshot.messages.at(-1).parts[0].text = 'updated historical answer';
  const recent = messages('recent', 4000, 'desktop', true);
  recent[0].parts[0].text = 'recent desktop question';
  recent[1].parts[0].text = 'recent desktop answer';
  h.snapshot.messages.push(...recent);
  h.advance(5000);

  await sync.runNow();
  expect(h.create.mock.calls.map(([request]) => request.data.content)).toEqual([
    expect.any(String), expect.stringContaining('card_expired'),
    expect.stringContaining('recent desktop question'), expect.stringContaining('card_recent'),
  ]);
  expect(update.mock.calls.map(([request]) => request.data.card.data)).toContainEqual(expect.stringContaining('recent desktop answer'));
  await sync.stop();
  const restarted = await h.start();
  await restarted.runNow();
  expect(update.mock.calls.filter(([request]) => request.path.card_id === 'card_expired')).toHaveLength(1);
  expect(h.create).toHaveBeenCalledTimes(4);
});

it('does not repeat worker-origin or unknown-origin inputs/answers even with identical text', async () => {
  const h = await fixture(), sync = await h.start(); h.advance(3000);
  const bridged = messages('bridge', 2000, 'bridge', true); bridged[0].info.metadata.inputIntent.inputOrigin = 'desktop';
  const unknown = messages('unknown', 2000, 'desktop', true); delete unknown[0].info.metadata;
  h.snapshot.messages.push(...bridged, ...unknown); await sync.runNow(); expect(h.create).not.toHaveBeenCalled();
  h.snapshot.messages.push(...messages('native', 2500, 'desktop', true)); await sync.runNow(); expect(h.create).toHaveBeenCalledTimes(2);
});
it('attaches an already running native tail during creation replay and delivers its completion once across restart', async () => {
  const h = await fixture(); h.controls.botOwnerId = 'ou_owner';
  vi.mocked(h.channel.createCard).mockResolvedValueOnce({ cardId: 'card-replay' }).mockResolvedValueOnce({ cardId: 'card-live' });
  h.catalog.upsertActive({ ...h.catalog.entries()[0]!, preserveBinding: true, recentTurnReplayCount: 3 });
  h.snapshot.messages.at(-1)!.parts[0].text = longAnswer;
  h.snapshot.messages.push(...messages('live-before-group', 900));
  const first = await h.start();
  expect(h.create).toHaveBeenCalledTimes(4); // Historical input/card plus current input/card.
  expect(h.create.mock.calls.some(([r]) => r.data.content.includes('"tag":"at"'))).toBe(false);
  await first.stop();
  h.snapshot.messages.at(-1).parts[0].text = 'live task completed';
  h.snapshot.messages.at(-1).info.finish = 'stop';
  const second = await h.start(); await second.runNow();
  const updates = vi.mocked(h.channel.updateCardById).mock.calls;
  expect(JSON.stringify(updates.filter(([cardId]) => cardId === 'card-live').at(-1)?.[1])).toContain('live task completed');
  expect(JSON.stringify(updates.filter(([cardId]) => cardId === 'card-replay').at(-1)?.[1])).toContain('collapsible_panel');
  expect(h.create.mock.calls.filter(([r]) => r.data.content.includes('"tag":"at"'))).toHaveLength(1);
  expect(h.create.mock.calls.filter(([r]) => r.data.msg_type === 'interactive')).toHaveLength(2);
  expect(h.catalog.entries()[0]!.recentTurnReplayCount).toBeUndefined();
});
it('delivers a native turn completed between binding and the first read, without replaying older history', async () => {
  const h = await fixture(); h.advance(3000);
  h.snapshot.messages.push(...messages('polling-gap', 2000, 'desktop', true));
  const sync = await h.start(); await sync.runNow();
  expect(h.create).toHaveBeenCalledTimes(2);
  expect(h.channel.createCard).toHaveBeenCalledOnce();
});
it.each(['bridge', 'unknown', 'desktop'] as const)('keeps the %s baseline tail skipped without a native creation replay', async origin => {
  const h = await fixture();
  const tail = messages('tail-before-group', 900, origin);
  if (origin === 'unknown') delete tail[0].info.metadata;
  if (origin !== 'desktop') h.catalog.upsertActive({ ...h.catalog.entries()[0]!, preserveBinding: true, recentTurnReplayCount: 3 });
  // Isolate the running tail from completed history.
  h.snapshot.messages = tail;
  const sync = await h.start();
  tail.at(-1).info.finish = 'stop'; await sync.runNow();
  expect(h.create).not.toHaveBeenCalled();
});
it('splits long native output and mentions only the owner once after completion across restart and refresh', async () => {
  const h = await fixture(); h.controls.botOwnerId = 'ou_owner';
  const first = await h.start(); h.advance(3000);
  h.snapshot.messages.push(...messages('long-native', 2000));
  const full = '中文😀完整回复\n'.repeat(5000);
  h.snapshot.messages.at(-1).parts[0].text = full;
  await first.runNow();
  const creates = h.create.mock.calls.length;
  expect(creates).toBeGreaterThan(3);
  expect(h.create.mock.calls.some(([request]) => request.data.content.includes('"tag":"at"'))).toBe(false);
  await first.stop();
  h.snapshot.messages.at(-1).info.finish = 'stop';
  const second = await h.start(); await second.runNow();
  const notifications = () => h.create.mock.calls.filter(([request]) => request.data.content.includes('"tag":"at"'));
  expect(notifications()).toHaveLength(1);
  expect(JSON.parse(notifications()[0]![0].data.content).zh_cn.content[0][0]).toEqual({ tag: 'at', user_id: 'ou_owner' });
  const lastCardId = h.create.mock.calls.at(-2)![0].data.content;
  expect(lastCardId).toContain('card_id');
  const messageId = `om_${creates}`;
  expect(second.ownsMessage('oc_personal', messageId)).toBe(true);
  expect(await second.refreshMessage('oc_personal', messageId)).toBe(true);
  expect(notifications()).toHaveLength(1);
  const cards = vi.mocked(h.channel.updateCardById).mock.calls.map(call => call[1]);
  expect(cards.every(card => Buffer.byteLength(JSON.stringify({ data: JSON.stringify(card) })) <= 26_000)).toBe(true);
});
it('ignores worker polling clocks, keeps running heartbeats, and updates only changed content or status after restart', async () => {
  const h = await fixture();
  let clock = 1000;
  const advance = (at: number) => { clock = at; h.advance(at); };
  h.reader.read.mockImplementation(async () => {
    const snapshot = projectZcodeConversation(structuredClone(h.snapshot));
    for (const turn of snapshot.turns) turn.state.runtime = {
      startedAtMs: turn.createdAtMs, lastActivityAtMs: clock, checkedAtMs: clock, processRunning: turn.state.terminal === 'running',
    };
    return snapshot;
  });
  const first = await h.start();
  advance(3000); h.snapshot.messages.push(...messages('worker-native', 2000)); await first.runNow();
  const update = vi.mocked(h.channel.updateCardById);
  expect(update).toHaveBeenCalledOnce(); expect(h.create).toHaveBeenCalledTimes(2);
  advance(5000); await first.runNow(); expect(update).toHaveBeenCalledOnce();
  advance(20000); await first.runNow(); expect(update).toHaveBeenCalledTimes(2); // Periodic running heartbeat.
  advance(21000); h.snapshot.messages.at(-1).info.finish = 'stop'; await first.runNow();
  expect(update).toHaveBeenCalledTimes(3);
  advance(24000); await first.runNow(); expect(update).toHaveBeenCalledTimes(3);
  await first.stop(); advance(26000); const second = await h.start();
  expect(update).toHaveBeenCalledTimes(3); expect(h.create).toHaveBeenCalledTimes(2);
  h.snapshot.messages.at(-1).parts[0].text = 'final answer changed'; await second.runNow();
  expect(update).toHaveBeenCalledTimes(4); expect(h.create).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(update.mock.calls.at(-1))).toContain('final answer changed');
});
it('does not broadcast to open groups, private groups, FF owner groups or topics sharing the same native session', async () => {
  const h = await fixture();
  for (const scope of ['oc_open', 'oc_private', 'oc_ffowner', 'oc_topic:thread']) h.add(scope, true);
  h.bindings.set('oc_ffowner', { ...h.bindings.get('oc_ffowner')!, auxiliaryWorkgroup: true });
  h.controls.auxiliary = { isAuxiliary: (scope: string) => ['oc_open', 'oc_private'].includes(scope) } as any;
  const sync = await h.start(); h.advance(3000); h.snapshot.messages.push(...messages('new', 2000, 'desktop', true)); await sync.runNow();
  expect(h.create.mock.calls.map(([r]) => r.data.receive_id)).toEqual(['oc_personal', 'oc_personal']);
});
it.each(['archive', 'source', 'binding', 'cwd', 'app'] as const)('stops mirroring when %s changes', async kind => {
  const h = await fixture(), sync = await h.start(); h.advance(3000); h.snapshot.messages.push(...messages('new', 2000, 'desktop', true));
  if (kind === 'archive') h.catalog.archiveScope('oc_personal', 'sess_native');
  if (kind === 'source') h.catalog.upsertActive({ ...h.catalog.entries().find(row => row.scopeId === 'oc_personal')!, sourceId: 'other' });
  if (kind === 'binding') h.bindings.set('oc_personal', { ...h.bindings.get('oc_personal')!, nativeId: 'sess_other' });
  if (kind === 'cwd') h.snapshot.session.workspace.workspacePath = '/other';
  if (kind === 'app') h.controls.profileConfig.accounts.app.id = 'cli_other';
  await sync.runNow(); expect(h.create).not.toHaveBeenCalled();
});
it('rechecks scope ownership after async read before sending anything', async () => {
  const h = await fixture(), sync = await h.start(); h.advance(3000); h.snapshot.messages.push(...messages('new', 2000, 'desktop', true));
  h.reader.read.mockImplementationOnce(async () => { h.catalog.archiveScope('oc_personal', 'sess_native'); return projectZcodeConversation(h.snapshot); });
  await sync.runNow(); expect(h.create).not.toHaveBeenCalled();
});

it('renders a working stop control on native cards and binds clicks to the exact message', async () => {
  const h = await fixture(true), sync = await h.start(); h.advance(3000);
  h.snapshot.messages.push(...messages('desktop-one', 2000)); await sync.runNow();
  expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls.at(-1))).toContain('stop');
  expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls.at(-1))).toContain('nativeMirror');
  expect(sync.ownsMessage('oc_personal', 'om_2')).toBe(true);
  expect(sync.ownsMessage('oc_other', 'om_2')).toBe(false);
  expect(await sync.stopScope('oc_personal', 'om_unrelated')).toBe(false); expect(h.stopNative).not.toHaveBeenCalled();
  expect(await sync.stopScope('oc_personal', 'om_2')).toBe(true);
  expect(h.stopNative).toHaveBeenCalledWith('sess_native', 'desktop-one');
  h.stopNative.mockClear(); h.advance(5000); h.snapshot.messages.push(...messages('desktop-new', 4000)); await sync.runNow();
  expect(await sync.stopScope('oc_personal', 'om_2')).toBe(false); expect(h.stopNative).not.toHaveBeenCalled();
  h.bindings.set('oc_personal', { ...h.bindings.get('oc_personal')!, nativeId: 'sess_rebound' });
  expect(sync.ownsMessage('oc_personal', 'om_2')).toBe(true);
  expect(await sync.stopScope('oc_personal', 'om_2')).toBe(false);
});
