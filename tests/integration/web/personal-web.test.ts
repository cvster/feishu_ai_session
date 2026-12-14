import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { fixture, cleanups } from '../../helpers/worker-fixture';
import { ToolBindingStore } from '../../../src/tools/bindings';
import { AgentDefaultStore } from '../../../src/agent/defaults';
import { ToolRegistry } from '../../../src/tools/types';
import { WorkerInbox } from '../../../src/worker/inbox';
import { SessionCatalog } from '../../../src/session/catalog';
import { SessionStore } from '../../../src/session/store';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import type { Controls } from '../../../src/commands';
import { PersonalSessionService, type WebConversation, type WebSession } from '../../../src/web/service';
import { cleanDissolvedChat } from '../../../src/bot/group-cleanup';
import { BridgeConsoleService } from '../../../src/web/console';
import { AuxiliaryGroups } from '../../../src/bot/auxiliary-groups';
import { startBridgeWeb } from '../../../src/web/server';
import { configureWeb, webPasswordHash } from '../../../src/web/config';
import { WebSessionControls, type WebControlElement, type WebControlResult } from '../../../src/web/controls';
import { WorkspaceStore } from '../../../src/workspace/store';
import { createRootConfig, saveRootConfig, runtimeProfileConfig } from '../../../src/config/profile-store';
import { ActiveRuns } from '../../../src/bot/active-runs';
import { PendingQueue } from '../../../src/bot/pending-queue';
import { createMessageQueue } from '../../../src/bot/message-queue';
import { enqueuePersonalInput } from '../../../src/bot/intake-queue';
import { initialState, reduce } from '../../../src/card/run-state';
import { startWorkerReplies } from '../../../src/worker/replies';
import { startNativeTurnSync } from '../../../src/bot/native-turn-sync';
import { configureGroupNotifications } from '../../../src/bot/group-notifications';
import { startWorkerNameSync } from '../../../src/bot/tool-name-sync';
import { recordRunSessionEvent } from '../../../src/bot/run-flow';
import { capabilityForTool } from '../../../src/agent/capability';
import type { RunPolicyAllow } from '../../../src/policy/run-policy';
import { RUN_BUTTON_IMAGES, COMPLETED_STOP_IMAGE } from '../../../src/card/run-button-images';
import { WorkerApiError } from '../../../src/worker/tool-api';
import type { WebConfig } from '../../../src/web/config';
import { WebMarkdown } from '../../../src/web/markdown';
import {WebRoutes} from '../../../src/web/routes';
import { chatIsDissolved } from '../../../src/bot/group-cleanup';
import { loadA2AConfig, mintKey, saveA2AConfig } from '../../../src/a2a/config';
import { a2aSessionBindings } from '../../../src/a2a/sessions';

async function harness(tool: 'codex' | 'zcode' | 'kilo' | 'claude' | 'dsh' | 'pi' = 'kilo', host = '127.0.0.1', access: Pick<WebConfig, 'additionalHosts' | 'trustedNetworks'> = {}, authoritative = false, archiveEffect?: 'delete') {
  const native = { nativeId: 'native', name: 'AA-web', cwd: '/project', createdAtMs: 1, updatedAtMs: 2, archived: false };
  const conversation = { id: 'native', name: native.name, cwd: native.cwd, archived: false, turns: [{ id: 'desktop-1', input: '来自桌面', bridge: false,
    createdAtMs: 10, state: reduce(reduce(initialState, { type: 'text', delta: '原生回答' }), { type: 'done', terminationReason: 'normal' }) }] };
  const copies: typeof native[] = [];
  const provider = { archiveEffect, listAuthoritative: authoritative, list: vi.fn(async () => archiveEffect === 'delete' && native.archived ? copies : [native, ...copies]), nativeNames: true, conversation: vi.fn(async () => conversation),
    setModel: vi.fn(async (_id: string, _model: string) => {}),
    history: async () => undefined, rename: vi.fn(async (id: string, name: string) => { const session = [native, ...copies].find(row => row.nativeId === id); if (!session) throw Error('missing session'); session.name = name; }), archive: vi.fn(async () => { native.archived = true; }),
    fork: vi.fn(async () => { const copy = { ...native, nativeId: 'native-fork', name: 'AA-web（分叉）' }; copies.push(copy); return copy; }) };
  const h = await fixture(tool, provider);
  h.options.cwd = native.cwd;
  if (tool === 'codex') { h.options.threadId = 'native'; h.options.sessionId = undefined; }
  const inbox = new WorkerInbox(join(h.dir, 'inbox.json')); await inbox.load();
  const bindings = new ToolBindingStore(join(h.dir, 'bindings.json')); await bindings.load();
  const catalog = new SessionCatalog(join(h.dir, 'catalog.json')); await catalog.load();
  const profile = createDefaultProfileConfig({ agentKind: 'codex', codex: { binaryPath: 'codex', inheritCodexHome: true }, accounts: { app: { id: 'cli_test', secret: 'test', tenant: 'feishu' } } });
  const controls = { profile: 'test', profileConfig: profile, toolBindings: bindings, ownerRefreshState: 'ok', botOwnerId: 'ou_owner',
    workerInbox: inbox, workerRuntimes: new Map([[tool, { inbox }]]), cfg: { preferences: { messageReply: 'card', messageReplyMigrated: true } } } as unknown as Controls;
  bindings.enforcePersonalUniqueness(catalog, 'cli_test', () => h.client.sourceId);
  bindings.set('oc_group', { toolId: tool, sourceId: h.client.sourceId, nativeId: 'native', name: 'AA-web' });
  catalog.upsertActive({ scopeId: 'oc_group', agentId: tool, cwdRealpath: native.cwd, sourceId: h.client.sourceId, botAppId: 'cli_test', policyFingerprint: 'fp', sessionId: tool === 'codex' ? undefined : 'native', threadId: tool === 'codex' ? 'native' : undefined });
  const registry = new ToolRegistry(); registry.register({ id: tool, sourceId: h.client.sourceId, label: 'Tool from manifest', agent: h.adapter,
    listSessions: () => h.client.listSessions(), sessions: { archiveEffect, historyPointer: async () => undefined, rename: (id, name) => h.client.renameSession(id, name), nativeArchive: true, archive: id => h.client.archiveSession(id), fork: id => h.client.forkSession(id) } });
  controls.toolRegistry = registry;
  const agentDefaults = new AgentDefaultStore(join(h.dir, 'agent-defaults.json')); await agentDefaults.load();
  controls.agentDefaults = agentDefaults;
  controls.configPath = join(h.dir, 'config.json');
  controls.refreshOwner = async () => {};
  const rootConfig = createRootConfig('test', profile); await saveRootConfig(rootConfig, controls.configPath);
  controls.cfg = runtimeProfileConfig(rootConfig, 'test');
  const sessions = new SessionStore(join(h.dir, 'sessions.json')); await sessions.load();
  const workspaces = new WorkspaceStore(join(h.dir, 'workspaces.json')); await workspaces.load();
  let group = 'AA-web';
  const create = vi.fn(async (_request: unknown) => ({ code: 0, data: { message_id: 'om_web' } }));
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } }));
  const send = vi.fn(async () => ({ messageId: 'om_command' }));
  const channel = { send, listChats: async () => [{ id: 'oc_group', name: group }], getChatMode: vi.fn(async () => 'group'), getChatInfo: vi.fn(async () => ({ name: group })), createCard: vi.fn(async () => ({ cardId: 'card' })), updateCardById: vi.fn(async () => {}),
    rawClient: { im: { v1: { message: { create, reply, patch: vi.fn(async () => ({ code: 0 })) }, chat: { get: vi.fn(async () => ({ code: 0, data: { name: group, chat_mode: 'group' } })), delete: vi.fn(async () => ({ code: 0 })), update: vi.fn(async ({ data }: { data: { name: string } }) => { group = data.name; return { code: 0 }; }) } } } } } as unknown as LarkChannel;
  const activeRuns = new ActiveRuns();
  let queued!: Promise<void>;
  const pending = new PendingQueue(5, (scope, batch) => {
    queued = (async () => {
      const nativeId=controls.webRoutes?.get(scope)?.nativeId??'native';
      await h.client.submit({ requestKey: JSON.stringify([scope, batch.map(m => m.messageId)]), options: { ...h.options, sessionId: tool === 'codex' ? undefined : nativeId, threadId: tool === 'codex' ? nativeId : undefined, initialSessionId: undefined,
        prompt: batch.map(m => m.content).join('\n'), delivery: { ...h.options.delivery!,scope,chatId:scope,
          ...(batch.every(m => m.rawContentType === 'bridge_web') ? { origin: 'web' as const, replyTo: '' } : {}), messageIds: batch.map(m => m.messageId) } } });
      await inbox.reconcile(await h.client.list()); inbox.releaseQueued(scope, batch);
    })();
  }); cleanups.push(async () => { pending.cancelAll(); await queued; });
  const names = await startWorkerNameSync({ channel, controls, catalog, profileDir: h.dir, intervalMs: 60_000 }); await names.tick(); cleanups.push(async () => { await names.stop(); await catalog.flush(); await bindings.flush(); await inbox.flush(); });
  controls.messageQueue = createMessageQueue(controls, pending, catalog);
  const enqueue = vi.fn((msg: NormalizedMessage) => enqueuePersonalInput({ agent: h.adapter, controls, activeRuns, pending, scope: msg.chatId, msg }));
  const webControls = new WebSessionControls(async (scope, owner) => ({ channel, scope, chatMode: 'group', sessions, sessionCatalog: catalog,
    workspaces, activeRuns, pending, agent: h.adapter, controls,
    msg: { messageId: 'web-control', chatId: scope, chatType: 'group', senderId: owner, content: '', resources: [], mentions: [],
      mentionedBot: true, mentionAll: false, rawContentType: 'interactive', createTime: Date.now() } }));
  const servicePath = join(h.dir, 'web-receipts.json');
  const makeService = () => new PersonalSessionService({ controls, catalog, channel, path: servicePath, enqueue,
    control: (id, scope, owner, action, values) => webControls.execute(id, scope, owner, action, values),
    create: (owner, toolId, cwd, name) => webControls.create(owner, toolId, cwd, name), cwdFor: scope => workspaces.cwdFor(scope) });
  const service = makeService(); await service.load();
  const socket = createServer(); await new Promise<void>(r => socket.listen(0, '127.0.0.1', r)); const port = (socket.address() as { port: number }).port; await new Promise<void>(r => socket.close(() => r()));
  const configPath = join(h.dir, 'web.json'), { secret } = await configureWeb(configPath, '127.0.0.1', port);
  if (host !== '127.0.0.1' || Object.keys(access).length) await writeFile(configPath, JSON.stringify({ ...JSON.parse(await readFile(configPath, 'utf8')), host, ...access }));
  const makeConsole = () => new BridgeConsoleService({ controls, catalog, channel, personal: service, statePath: join(h.dir, 'management-state.json'), syncNames: async () => { await names.tick(); }, cleanDissolvedGroup: chatId => cleanDissolvedChat({ channel, controls, catalog, sessions, workspaces, cancelPending: scope => inbox.rejectChat(scope).then(() => {}) }, chatId) });
  const consoleService = makeConsole();
  const web = (await startBridgeWeb({ configPath, service, consoleService, pollMs: 30 }))!; cleanups.push(() => web.close());
  let cookie = '';
  const request = (path: string, value?: unknown, headers = {}) => fetch(web.url + path, { method: value === undefined ? 'GET' : 'POST', headers: {
    Cookie: cookie, Origin: web.url, 'Content-Type': 'application/json', ...headers }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  const login = async () => { const response = await request('/api/login', { secret }); expect(response.status).toBe(200); cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''; };
  const replies = await startWorkerReplies({ adapter: h.adapter, channel, controls, catalog, sessions, activeRuns, statePath: join(h.dir, 'replies.json'), intervalMs: 60_000 }); cleanups.push(() => replies.stop());
  controls.workerRuntimes!.get(tool)!.replies = replies;
  return { ...h, bindings, agentDefaults, catalog, controls, sessions, pending, inbox, service, consoleService, makeService, makeConsole, request, login, web, secret, configPath, webControls, workspaces, send, channel, create, enqueue, names, native, conversation, provider, replies, activeRuns, group: (name: string) => { group = name; } };
}

async function webA2a(h: Awaited<ReturnType<typeof harness>>) {
  h.workspaces.setCwd('oc_group', h.native.cwd);
  const auxiliary = new AuxiliaryGroups({ path: join(h.dir, 'aux-a2a.json'), appId: 'cli_test', channel: h.channel,
    tools: h.controls.toolRegistry!, bindings: h.bindings, sessions: h.sessions, catalog: h.catalog, workspaces: h.workspaces,
    webRoutes: () => h.controls.webRoutes, ownerId: () => h.controls.botOwnerId, refreshOwner: async () => {}, cancelPending: async () => {} });
  await auxiliary.load(); h.controls.auxiliary = auxiliary;
  cleanups.push(() => auxiliary.flush());
  return auxiliary;
}

it('creates and queries A2A config behind Web auth, preserving unrelated endpoints and returning plaintext only once', async () => {
  const h = await harness('codex', '127.0.0.2'); await h.replies.stop(); await webA2a(h);
  const row = (await h.service.list())[0]!, path = `/api/sessions/${row.id}/a2a`, configPath = join(h.dir, 'a2a.json');
  expect((await h.request(path)).status).toBe(401); await h.login();
  expect(await (await h.request(path)).json()).toMatchObject({ configured: false, enabled: false });
  expect((await h.request(path, { name: 'caller' })).status).toBe(409);
  const original = { enabled: true, alias: 'other', keys: [mintKey('someone', 'ou_owner').key] };
  await saveA2AConfig(configPath, { version: 1, enabled: true, host: '10.88.1.2', port: 36999, namespace: 'Test', endpoints: { aux_other: original } });
  expect((await h.request(path, { name: 'caller', role: 'owner' })).status).toBe(400);
  expect((await h.request(path, { name: 'caller', alias: 'other' })).status).toBe(400);
  expect((await h.request(path, { name: 'caller' }, { Origin: 'http://evil.test' })).status).toBe(403);
  const before = h.bindings.entries();
  const response = await h.request(path, { name: 'caller', alias: 'web-test' }); expect(response.status).toBe(201);
  const created = await response.json() as Awaited<ReturnType<PersonalSessionService['createA2a']>>;
  expect(created).toMatchObject({ enabled: true, alias: 'web-test', credential: { role: 'member' }, keys: [{ name: 'caller', active: true }] });
  expect(created.credential.token).toMatch(/^a2a_/);
  for (const [scope, binding] of before) expect(h.bindings.get(scope)).toEqual(binding);
  expect(h.bindings.entries().filter(([, b]) => b.linkedSource && !b.sharedScope)).toHaveLength(1);
  const queried = await (await h.request(path)).json() as Awaited<ReturnType<PersonalSessionService['a2aConfig']>>;
  expect(queried).not.toHaveProperty('credential');
  expect(JSON.stringify(queried)).not.toContain(created.credential.token);
  expect(JSON.stringify(queried)).not.toContain('ou_owner');
  expect(queried.keys[0]).not.toHaveProperty('hash');
  expect(await readFile(configPath, 'utf8')).not.toContain(created.credential.token);
  expect((await stat(configPath)).mode & 0o777).toBe(0o600);
  expect((await h.request(path, { name: 'caller', alias: 'web-test' })).status).toBe(409);
  const parallel = await Promise.all(['caller-2', 'caller-3'].map(name => h.request(path, { name })));
  expect(parallel.map(r => r.status)).toEqual([201, 201]);
  const config = await loadA2AConfig(configPath);
  expect(config!.endpoints.aux_other).toEqual(original);
  expect(Object.values(config!.endpoints).find(e => e.alias === 'web-test')!.keys).toHaveLength(3);
  h.controls.ownerRefreshState = 'failed'; h.controls.ownerRefreshError = 'Request failed with status code 429';
  expect((await h.request(path, { name: 'offline' })).status).toBe(503);
  h.controls.ownerRefreshState = 'ok';
  h.bindings.archive('codex', h.client.sourceId, 'native');
  expect((await h.request(path, { name: 'archived' })).status).toBe(404);
});

it('automatically shares a newly created Web A2A endpoint and applies the enabled FF naming policy', async () => {
  const h = await harness('kilo'); await h.replies.stop(); const auxiliary = await webA2a(h);
  await auxiliary.setPrefixSettings(true, 'ou_owner');
  const row = (await h.service.list())[0]!;
  await saveA2AConfig(join(h.dir, 'a2a.json'), { version: 1, enabled: true, host: '10.88.1.2', port: 36999, namespace: 'Test', endpoints: {} });
  const response = await h.request(`/api/sessions/${row.id}/a2a`, { name: 'new-agent', alias: 'auto-shared' });
  expect(response.status).toBe(201);
  const created = await response.json() as Awaited<ReturnType<PersonalSessionService['createA2a']>>;
  expect(created.credential.token).toMatch(/^a2a_/);
  await vi.waitFor(() => expect(h.native.name).toBe('FF-web'));
  expect(h.bindings.get('oc_group')).toMatchObject({ nativeId: 'native', name: 'FF-web' });
  expect(h.bindings.entries().filter(([, b]) => b.linkedSource && !b.sharedScope)).toHaveLength(1);
  expect(auxiliary.groups()).toEqual([]);
  expect((await h.service.list()).some(s => s.id === row.id)).toBe(true);
});

it('opens A2A for a grouped native Web conversation and retires it on native archival', async () => {
  const h = await harness('codex'); await h.replies.stop();
  const routes = new WebRoutes(join(h.dir, 'web-session-routes.json'), 'test', 'cli_test'); await routes.load(); h.controls.webRoutes = routes;
  const unbound = { ...h.native, nativeId: 'unbound-a2a', name: 'AA-unbound' };
  h.provider.list.mockResolvedValue([h.native, unbound]);
  h.provider.rename.mockImplementation(async (id, name) => { if (id === unbound.nativeId) unbound.name = name; else h.native.name = name; });
  h.bindings.set('oc_a2a', { toolId: 'codex', sourceId: h.client.sourceId, nativeId: unbound.nativeId, nativeCreated: true, name: unbound.name });
  const auxiliary = await webA2a(h), rows = await h.service.list(), row = rows.find(r => r.name === unbound.name)!;
  await auxiliary.setPrefixSettings(true, 'ou_owner');
  await saveA2AConfig(join(h.dir, 'a2a.json'), { version: 1, enabled: true, host: '10.88.1.2', port: 36999, namespace: 'Test', endpoints: {} });
  const before = h.bindings.entries(), response = await h.request(`/api/sessions/${row.id}/a2a`, { name: 'native-caller' });
  expect(response.status).toBe(201);
  for (const [scope, binding] of before) expect(h.bindings.get(scope)).toEqual(binding);
  await vi.waitFor(() => expect(unbound.name).toBe('FF-unbound'));
  expect(routes.get(row.scope)?.name).toBe('FF-unbound');
  const scope = a2aSessionBindings(h.bindings.entries(), routes.entries()).find(([, b]) => b.nativeId === unbound.nativeId)![0];
  const task = await auxiliary.acceptApi(scope, 'test-request', 'test-caller');
  expect(h.bindings.get(task)).toMatchObject({ nativeId: unbound.nativeId, sharedScope: scope });
  expect(auxiliary.apiSession(scope)?.cwd).toBe(unbound.cwd);
  routes.set(row.scope, { ...routes.get(row.scope)!, archived: true });
  expect(auxiliary.apiSession(scope)).toBeUndefined(); expect(auxiliary.isActive(task)).toBe(false);
  expect(h.send).not.toHaveBeenCalled(); expect(h.create).not.toHaveBeenCalled();
});

it('lists unbound AA Web sessions with a stable identity, keeps other unbound sessions hidden, and respects archives', async () => {
  const h = await harness('codex'); await h.replies.stop();
  const routes = new WebRoutes(join(h.dir, 'web-routes.json'), 'test', 'cli_test'); await routes.load(); h.controls.webRoutes = routes;
  const unbound = { ...h.native, nativeId: 'unbound-native', name: 'AA-cffex-行情' };
  h.provider.list.mockResolvedValue([h.native, unbound, { ...unbound, nativeId: 'ordinary', name: '普通会话' },
    { ...unbound, nativeId: 'archived-aa', name: 'AA-已归档', archived: true }]);
  h.controls.ownerRefreshState = 'failed'; h.controls.ownerRefreshError = 'Request failed with status code 429';
  const get = vi.mocked(h.channel.rawClient.im.v1.chat.get); get.mockClear();
  const rows = await h.service.list();
  expect(rows.map(r => r.name)).toEqual(['AA-web', 'AA-cffex-行情']); expect(rows[0]!.feishuChatId).toBe('oc_group');
  const scope = routes.scope({ toolId: 'codex', sourceId: h.client.sourceId, nativeId: unbound.nativeId });
  expect(routes.get(scope)?.nativeId).toBe(unbound.nativeId); expect(get).not.toHaveBeenCalled();
  const original = rows.find(r => r.scope === scope)!;
  expect(original.canSend).toBe(true); expect(original.feishuChatId).toBeUndefined();
  // Binding a group adds a link without changing the Web identity.
  h.bindings.set('oc_second', { toolId: 'codex', sourceId: h.client.sourceId, nativeId: unbound.nativeId, nativeCreated: true });
  const linked = (await h.service.list()).find(r => r.scope === scope)!;
  expect(linked).toMatchObject({ id: original.id, feishuChatId: 'oc_second' });
  h.catalog.markChatDissolved('oc_second', []);
  expect((await h.service.list()).find(r => r.id === original.id)?.feishuChatId).toBeUndefined();
  h.bindings.archive('codex', h.client.sourceId, unbound.nativeId);
  expect((await h.service.list()).some(r => r.id === linked.id)).toBe(false);
  await expect(h.service.read(linked.id)).rejects.toMatchObject({ status: 404 });
  await expect(h.service.send(linked.id, 'hidden-request-id-123', 'hidden')).rejects.toMatchObject({ status: 404 });
  expect(h.create).not.toHaveBeenCalled(); expect(h.provider.archive).not.toHaveBeenCalled();
});

it('shares group detail evidence across console polls and cleanup, and bypasses it for an explicit fresh check', async () => {
  const h = await harness(); await h.replies.stop(); await h.names.stop();
  h.controls.webRoutes = new WebRoutes(join(h.dir, 'routes.json'), 'test', 'cli_test');
  const get = vi.mocked(h.channel.rawClient.im.v1.chat.get); get.mockClear();
  const first = (await h.consoleService.snapshot()).bindings[0]!;
  const reads = get.mock.calls.length; expect(reads).toBe(1);
  const time = Date.now(), clock = vi.spyOn(Date, 'now');
  try {
    for (let i = 1; i <= 6; i++) {
      clock.mockReturnValue(time + i * 10_001);
      expect((await h.consoleService.snapshot()).bindings[0]!.groupInspection.checkedAt).toBe(first.groupInspection.checkedAt);
      expect(await chatIsDissolved(h.channel, 'oc_group', false)).toBe(false);
    }
    expect(get).toHaveBeenCalledTimes(reads);
    get.mockResolvedValue({ code: 232009 } as any);
    const checked = (await h.consoleService.snapshot(true)).bindings[0]!;
    expect(checked).toMatchObject({ groupState: 'dissolved', canArchive: true });
    expect(get).toHaveBeenCalledTimes(reads + 1);
  } finally { clock.mockRestore(); }
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('omits unnamed %s native sessions from Web lists and recovers matching group titles without changing native data', async tool => {
  const h = await harness(tool); await h.replies.stop(); await h.names.stop();
  const routes = new WebRoutes(join(h.dir, 'web-routes.json'), 'test', 'cli_test');
  await routes.load(); h.controls.webRoutes = routes;
  const unnamed = ['', '01234567-89ab-4cde-8fab-0123456789ab', '01234567', 'abcdef0123456789abcdef0123456789', '   ']
    .map((name, i) => ({ ...h.native, nativeId: `01234567-89ab-4cde-8fab-0123456789a${i}`, name }));
  const named = { ...h.native, nativeId: 'unbound-named', name: 'deadbeef 行情分析' };
  h.bindings.set('oc_other', { ...h.bindings.get('oc_group')!, nativeId: unnamed[1]!.nativeId, sourceId: 'another-source', name: '别处的群名' });
  h.native.name = '';
  h.provider.list.mockResolvedValue([h.native, ...unnamed, named]);
  const rows = await h.service.list();
  expect(rows.map(row => row.name)).toEqual(['AA-web']);
  expect(rows.find(row => row.name === 'AA-web')?.feishuChatId).toBe('oc_group');
  expect(routes.entries()).toHaveLength(unnamed.length + 2);
  expect(h.provider.archive).not.toHaveBeenCalled(); expect(h.provider.rename).not.toHaveBeenCalled();
  // Naming and binding a hidden session reveals its existing native identity.
  const scope = routes.scope({ toolId: tool, sourceId: h.client.sourceId, nativeId: unnamed[0]!.nativeId });
  unnamed[0]!.name = '新增的会话名';
  h.bindings.set('oc_named', { toolId: tool, sourceId: h.client.sourceId, nativeId: unnamed[0]!.nativeId, nativeCreated: true });
  const refreshed = h.makeService(); await refreshed.load();
  expect((await refreshed.list()).find(row => row.scope === scope)?.name).toBe('新增的会话名');
});

it('preserves a known Web title when native metadata temporarily falls back to an ID, including after restart', async () => {
  const h = await harness('claude'); await h.replies.stop(); await h.names.stop();
  const path = join(h.dir, 'web-routes.json'), routes = new WebRoutes(path, 'test', 'cli_test');
  await routes.load(); h.controls.webRoutes = routes;
  const native = { ...h.native, nativeId: '01234567-89ab-4cde-8fab-0123456789ab', name: '研究报告' };
  h.provider.list.mockResolvedValue([native]);
  h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, nativeId: native.nativeId });
  const original = (await h.service.list())[0]!;
  native.name = native.nativeId;
  const refreshed = h.makeService(); await refreshed.load();
  expect((await refreshed.list())[0]).toMatchObject({ id: original.id, name: '研究报告' });
  const restored = new WebRoutes(path, 'test', 'cli_test'); await restored.load(); h.controls.webRoutes = restored;
  const restarted = h.makeService(); await restarted.load();
  expect((await restarted.list())[0]).toMatchObject({ id: original.id, name: '研究报告' });
  native.name = '新的报告名';
  const renamed = h.makeService(); await renamed.load();
  expect((await renamed.list())[0]).toMatchObject({ id: original.id, name: '新的报告名' });
});

it('keeps old group URLs as aliases and forks/archives native Web sessions without group mutations',async()=>{
  const h=await harness('codex');await h.replies.stop();
  const old=(await h.service.list())[0]!;
  const routes=new WebRoutes(join(h.dir,'web-routes.json'),'test','cli_test');await routes.load();h.controls.webRoutes=routes;
  routes.ensure(h.controls.toolRegistry!.get('codex'),h.native);
  const native=(await h.service.list())[0]!;expect(native.aliasIds).toContain(old.id);
  expect((await h.service.read(old.id)).session.id).toBe(native.id);
  await h.service.favorite(old.id,true);expect((await h.service.list())[0]!.favorite).toBe(true);
  await h.service.favorite(native.id,false);expect((await h.service.list())[0]!.favorite).toBe(false);
  const fork=await h.service.control(native.id,'fork');const forkButton=fork.elements.find(e=>e.kind==='button')!;
  if(forkButton.kind!=='button')throw Error('Missing fork confirmation');
  await h.service.control(native.id,forkButton.action);await h.service.control(native.id,forkButton.action);expect(h.provider.fork).toHaveBeenCalledOnce();
  expect((await h.service.list()).some(r=>r.name==='AA-web（分叉）')).toBe(true);expect(h.create).not.toHaveBeenCalled();
  const archive=await h.service.control(native.id,'finish');const archiveButton=archive.elements.find(e=>e.kind==='button')!;
  if(archiveButton.kind!=='button')throw Error('Missing archive confirmation');
  await h.service.control(native.id,archiveButton.action);expect(h.provider.archive).toHaveBeenCalledOnce();
  expect(h.channel.rawClient.im.v1.chat.delete).not.toHaveBeenCalled();
  await expect(h.service.read(native.id)).rejects.toMatchObject({status:404});
});

it('lists and reads local sessions after restart during Feishu quota exhaustion without new Feishu calls', async () => {
  const h = await harness('codex'); await h.replies.stop();
  const original = await h.service.list(); expect(original.length).toBeGreaterThan(0);
  h.controls.ownerRefreshState = 'failed'; h.controls.ownerRefreshError = 'Request failed with status code 429';
  delete h.controls.botOwnerId;
  const chat = vi.mocked(h.channel.rawClient.im.v1.chat.get); chat.mockClear();
  const restarted = h.makeService(); await restarted.load();
  expect(restarted.ownerIdentity()).toBe('ou_owner');
  const rows = await restarted.list(); expect(rows.map(r=>r.id)).toEqual(original.map(r=>r.id));
  expect(rows[0]!.canSend).toBe(true);
  expect((await restarted.read(rows[0]!.id)).turns.length).toBeGreaterThan(0);
  expect(chat).not.toHaveBeenCalled();
  await restarted.send(rows[0]!.id,'offline-request-id-123','local Web input');
  await vi.waitFor(()=>expect(h.calls).toHaveLength(1));
  expect(h.calls[0]!.prompt).toBe('local Web input');
  expect(h.create).not.toHaveBeenCalled();
  h.controls.ownerRefreshError = 'permission denied'; expect(()=>restarted.ownerIdentity()).toThrow();
});

it('migrates verified old Web receipts, but not when the application identity changes', async () => {
  const h = await harness(); await h.replies.stop();
  const [row] = await h.service.list();
  const path = join(h.dir,'web-receipts.json');
  const legacy = {version:1, favorites:{}, receipts:{one:{owner:'ou_owner',sessionId:row!.id,enqueued:true,createdAt:Date.now()-1000}}};
  await writeFile(path,JSON.stringify(legacy));
  h.controls.ownerRefreshState='failed';h.controls.ownerRefreshError='Request failed with status code 429';delete h.controls.botOwnerId;
  const migrated=h.makeService();await migrated.load();expect(migrated.ownerIdentity()).toBe('ou_owner');
  expect(JSON.parse(await readFile(path,'utf8')).webOwner.appId).toBe('cli_test');
  h.controls.profileConfig.accounts.app.id='cli_changed';
  const other=h.makeService();await other.load();expect(()=>other.ownerIdentity()).toThrow();
});

async function sharedInput(h: Awaited<ReturnType<typeof harness>>, options: { name?: string; content?: string } = {}) {
  const toolId = h.bindings.get('oc_group')!.toolId;
  const source = { toolId, sourceId: h.client.sourceId, nativeId: 'native' };
  h.bindings.set('aux_shared', { ...source, linkedSource: source, nativeCreated: true });
  h.bindings.linkAuxiliary('oc_shared', 'aux_shared');
  const group = { chatId: 'oc_shared', name: '辅助群', ownerId: 'ou_owner', source: structuredClone(source) };
  const auxiliary = { isAuxiliary: (scope: string): boolean => scope === 'oc_shared', isActive: (scope: string): boolean => scope === 'oc_shared',
    get: (scope: string) => scope === 'oc_shared' ? group : undefined, trackRun: vi.fn(async () => {}) };
  h.controls.auxiliary = auxiliary as any;
  const get = vi.fn(async () => ({ code: 0, data: { items: [{ message_id: 'om_shared', sender: { id: 'ou_nick', sender_name: 'Nick Yang' } }] } }));
  (h.channel.rawClient.im.v1.message as any).get = get;
  const message: NormalizedMessage = { messageId: 'om_shared', chatId: 'oc_shared', chatType: 'group', senderId: 'ou_nick', senderName: options.name,
    content: options.content ?? '辅助群成员的问题', createTime: Date.now(), resources: [], mentions: [], mentionAll: false, mentionedBot: true, rawContentType: 'text' };
  await h.inbox.receive('oc_shared', message);
  const job = await h.client.submit({ requestKey: 'shared-message-one', options: { ...h.options, prompt: 'PRIVATE-POLICY\n' + message.content,
    delivery: { ...h.options.delivery!, scope: 'oc_shared', chatId: 'oc_shared', replyTo: message.messageId, messageIds: [message.messageId], operatorOpenId: message.senderId } } });
  await vi.waitFor(async () => expect((await h.client.snapshot(job.id)).events.length).toBeGreaterThan(1));
  await h.inbox.reconcile(await h.client.list());
  return { job, message, group, auxiliary, get };
}

async function managedShared(h: Awaited<ReturnType<typeof harness>>) {
  h.native.cwd = h.dir;
  (h.channel.rawClient.im.v1 as any).chatMembers = { delete: vi.fn(async () => ({ code: 0 })) };
  const groups = new AuxiliaryGroups({ path: join(h.dir, 'managed-groups.json'), appId: 'cli_test', channel: h.channel,
    tools: h.controls.toolRegistry!, bindings: h.bindings, catalog: h.catalog, sessions: h.sessions, workspaces: h.workspaces,
    ownerId: () => h.controls.botOwnerId, refreshOwner: async () => {}, cancelPending: async scope => { await h.inbox.rejectScope(scope); } });
  await groups.load(); h.controls.auxiliary = groups;
  cleanups.push(() => groups.flush());
  await groups.joined({ chatId: 'oc_shared', operator: { openId: 'ou_owner' } });
  return groups;
}

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('shows shared %s inputs and Feishu names in the personal group and Web even when native history omits them', async tool => {
  const h = await harness(tool), shared = await sharedInput(h);
  const id = (await h.service.list())[0]!.id;
  expect((await h.service.list())[0]!.updatedAtMs).toBe(shared.message.createTime);
  await h.replies.runNow();
  expect(h.create).toHaveBeenCalledOnce();
  expect(h.create.mock.calls[0]![0]).toMatchObject({ data: { receive_id: 'oc_group', msg_type: 'text' } });
  expect(JSON.parse((h.create.mock.calls[0]![0] as any).data.content).text).toBe('来自辅助群\nNick Yang：\n辅助群成员的问题');
  const reply = vi.mocked(h.channel.rawClient.im.v1.message.reply);
  expect(reply.mock.calls.filter(([r]) => r?.data.msg_type === 'interactive').map(([r]) => r?.path.message_id).sort()).toEqual(['om_shared', 'om_web']);
  const running = (await h.service.read(id)).turns.find(t => t.id === 'job:' + shared.job.id)!;
  expect(running).toMatchObject({ input: shared.message.content, inputMessages: [{ senderName: 'Nick Yang', text: shared.message.content }], answer: 'before restart\n', status: 'running' });
  expect(JSON.stringify(running)).not.toContain('PRIVATE-POLICY');
  expect(h.inbox.receipts('oc_shared')[0]!.message.senderName).toBe('Nick Yang');
  // A late, incomplete native projection must not duplicate or replace the journal answer.
  h.conversation.turns.push({ id: 'native-shared-turn', bridge: true, bridgeJobId: shared.job.id, input: '', createdAtMs: shared.job.createdAt,
    state: { ...initialState, blocks: [], terminal: 'running' } } as any);
  h.finish(); await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
  await h.replies.runNow(); await h.replies.runNow();
  expect(h.create.mock.calls.filter(([request]) => (request as any).data.msg_type === 'post')).toHaveLength(0);
  expect(reply.mock.calls.filter(([request]) => request?.data.msg_type === 'post')).toHaveLength(0);
  const completed = await h.service.read(id);
  expect(completed.turns.filter(t => t.id === 'job:' + shared.job.id || t.id === 'native:native-shared-turn')).toHaveLength(1);
  expect(completed.turns.find(t => t.id === 'job:' + shared.job.id)).toMatchObject({ answer: 'before restart\nafter restart', status: 'completed', inputMessages: running.inputMessages });
  const mirror = await startNativeTurnSync({ toolId: tool, displayName: 'Generic worker', channel: h.channel, controls: h.controls, catalog: h.catalog,
    sourceId: h.client.sourceId, statePath: join(h.dir, 'native-mirror.json'), intervalMs: 60_000, reader: { read: sid => h.client.conversation(sid), close: async () => {} } });
  await mirror.runNow(); await mirror.stop();
  await h.replies.stop();
  const count = reply.mock.calls.length;
  const restarted = await startWorkerReplies({ adapter: h.adapter, channel: h.channel, controls: h.controls, catalog: h.catalog, sessions: h.sessions,
    activeRuns: h.activeRuns, statePath: join(h.dir, 'replies.json'), intervalMs: 60_000 });
  try { await restarted.runNow(); expect(h.create).toHaveBeenCalledOnce(); expect(reply).toHaveBeenCalledTimes(count); }
  finally { await restarted.stop(); }
  expect(shared.get).toHaveBeenCalledOnce(); expect(h.calls).toHaveLength(1);
});

it('repairs recent completed shared deliveries independently of the already-finished source without historical mentions', async () => {
  const h = await harness('codex'); await h.replies.stop();
  const shared = await sharedInput(h); h.finish();
  await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
  const path = join(h.dir, 'replies.json'), ledger = JSON.parse(await readFile(path, 'utf8'));
  ledger.deliveries[shared.job.id] = { mode: 'card', finished: true, controlsVersion: 1, sequence: 1, lastEvent: 99, pushedAt: 1 };
  await writeFile(path, JSON.stringify(ledger));
  const replies = await startWorkerReplies({ adapter: h.adapter, channel: h.channel, controls: h.controls, catalog: h.catalog, sessions: h.sessions,
    activeRuns: h.activeRuns, statePath: path, intervalMs: 60_000 });
  try {
    await replies.runNow(); await replies.runNow(); expect(h.create).toHaveBeenCalledOnce();
    const reply = vi.mocked(h.channel.rawClient.im.v1.message.reply);
    expect(reply).toHaveBeenCalledOnce(); expect(reply.mock.calls[0]![0]?.data.msg_type).toBe('interactive');
    expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls)).toContain('after restart');
  } finally { await replies.stop(); }
});

it('uses the requesting member name rather than the bot-card sender and follows member pagination', async () => {
  const h = await harness('codex'), shared = await sharedInput(h);
  shared.get.mockResolvedValue({ code: 0, data: { items: [{ message_id: 'om_shared', sender: { id: 'cli_bot', sender_name: 'Bot' } }] } });
  const members = vi.fn(async (request: any) => ({ code: 0, data: request.params.page_token ?
    { items: [{ member_id: 'ou_nick', name: 'Nick Yang' }], has_more: false } : { items: [{ member_id: 'ou_owner', name: 'Owner' }], has_more: true, page_token: 'page2' } }));
  (h.channel.rawClient.im.v1 as any).chatMembers = { get: members };
  const turn = (await h.service.read((await h.service.list())[0]!.id)).turns.find(t => t.id === 'job:' + shared.job.id)!;
  expect(turn.inputMessages).toEqual([{ senderName: 'Nick Yang', text: shared.message.content }]);
  await h.replies.runNow(); expect(members).toHaveBeenCalledTimes(2); expect(shared.get).toHaveBeenCalledOnce();
  expect(JSON.stringify(h.create.mock.calls)).toContain('Nick Yang'); expect(JSON.stringify(h.create.mock.calls)).not.toContain('Bot');
});

it('keeps the original shared input visible during name lookup outages and preserves each batched sender', async () => {
  const h = await harness('kilo'), shared = await sharedInput(h);
  shared.get.mockRejectedValue(new Error('lookup unavailable'));
  h.finish(); await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
  const first = { ...shared.message, messageId: 'om_shared_batch_first' };
  const second = { ...shared.message, messageId: 'om_shared_second', senderId: 'ou_other', senderName: '另一位成员', content: '第二条消息' };
  await h.inbox.receive('oc_shared', first);
  await h.inbox.receive('oc_shared', second);
  const job = await h.client.submit({ requestKey: 'shared-batch', options: { ...h.options, prompt: 'PRIVATE-POLICY',
    delivery: { ...shared.job.options.delivery!, messageIds: [first.messageId, second.messageId] } } });
  await vi.waitFor(async () => expect((await h.client.snapshot(job.id)).events.length).toBeGreaterThan(1));
  const turn = (await h.service.read((await h.service.list())[0]!.id)).turns.find(t => t.id === 'job:' + job.id)!;
  expect(turn.inputMessages).toEqual([{ senderName: 'ou_nick', text: shared.message.content }, { senderName: '另一位成员', text: second.content }]);
  expect(turn.input).toBe(shared.message.content + '\n\n' + second.content);
  expect(JSON.stringify(turn)).not.toContain('PRIVATE-POLICY');
});

it('keeps the persisted repair cutoff after restart and avoids forwarding old completed shared history', async () => {
  const h = await harness('codex'); await h.replies.stop(); const shared = await sharedInput(h); h.finish();
  await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
  const path = join(h.dir, 'replies.json'), ledger = JSON.parse(await readFile(path, 'utf8'));
  ledger.sharedMirrorSince = shared.job.createdAt + 1; await writeFile(path, JSON.stringify(ledger));
  const replies = await startWorkerReplies({ adapter: h.adapter, channel: h.channel, controls: h.controls, catalog: h.catalog, sessions: h.sessions,
    activeRuns: h.activeRuns, statePath: path, intervalMs: 60_000 });
  try { await replies.runNow(); expect(h.create).not.toHaveBeenCalled(); expect(JSON.parse(await readFile(path, 'utf8')).sharedMirrorSince).toBe(ledger.sharedMirrorSince); }
  finally { await replies.stop(); }
  expect((await h.service.read((await h.service.list())[0]!.id)).turns.find(t => t.id === 'job:' + shared.job.id)?.inputMessages?.[0]?.senderName).toBe('Nick Yang');
});

it('retries a lost personal input acknowledgement with the same UUID and stops the shared worker from the personal group', async () => {
  const h = await harness('kilo'); await sharedInput(h);
  h.create.mockRejectedValueOnce(new Error('ack lost'));
  await h.replies.runNow(); expect(h.create).toHaveBeenCalledOnce();
  await h.replies.runNow(); expect(h.create).toHaveBeenCalledTimes(2);
  expect((h.create.mock.calls[0]![0] as any).data.uuid).toBe((h.create.mock.calls[1]![0] as any).data.uuid);
  expect(await h.replies.stopScope('oc_group')).toBe(true);
  await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('interrupted'));
  await h.replies.runNow(); expect(h.stop).toHaveBeenCalledOnce(); expect(h.create).toHaveBeenCalledTimes(2);
});

it.each(['private', 'inactive', 'owner', 'rebound', 'source', 'archived', 'legacy', 'receipt'] as const)('keeps unrelated/shared %s audiences out of personal history and forwarding', async change => {
  const h = await harness('codex'), shared = await sharedInput(h), id = (await h.service.list())[0]!.id;
  if (change === 'private') (shared.group as any).privateGroup = { actorId: 'ou_nick' };
  if (change === 'inactive') shared.auxiliary.isActive = () => false;
  if (change === 'owner') shared.group.ownerId = 'ou_another';
  if (change === 'rebound') h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, nativeId: 'different-native' });
  if (change === 'source') shared.group.source.sourceId = 'another-worker';
  if (change === 'archived') h.catalog.archiveScope('oc_shared', 'native');
  if (change === 'legacy') h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, auxiliaryWorkgroup: true });
  if (change === 'receipt') h.controls.workerRuntimes!.get('codex')!.inbox = new WorkerInbox(join(h.dir, 'empty-inbox.json'));
  await h.replies.runNow(); expect(h.create).not.toHaveBeenCalled();
  if (change === 'rebound' || change === 'legacy') await expect(h.service.read(id)).rejects.toMatchObject({ status: 404 });
  else expect((await h.service.read(id)).turns.some(t => t.input === shared.message.content)).toBe(false);
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('replays %s history once and keeps one reply writer when a task refreshes the binding', async tool => {
  const h = await harness(tool), original = h.catalog.entries()[0]!;
  h.catalog.upsertActive({ ...original, now: Date.now(), recentTurnReplayCount: 3 });
  const boundAt = h.catalog.entries()[0]!.boundAt;
  const startMirror = () => startNativeTurnSync({ toolId: tool, displayName: 'Generic worker', channel: h.channel, controls: h.controls,
    catalog: h.catalog, sourceId: h.client.sourceId, statePath: join(h.dir, 'native-mirror.json'), intervalMs: 60_000,
    reader: { read: sid => h.client.conversation(sid), close: async () => {} } });
  let mirror = await startMirror();
  try {
    expect(h.catalog.entries()[0]!.recentTurnReplayCount).toBeUndefined();
    const historicalSends = h.create.mock.calls.length;
    const historicalCard = JSON.stringify(vi.mocked(h.channel.createCard).mock.calls);
    expect(historicalCard).toContain('原生回答');
    const id = (await h.service.list())[0]!.id;
    await h.service.send(id, 'single-reply-request-01', '本轮只回复一次');
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    h.conversation.turns.push({ id: 'worker-current', input: '本轮只回复一次', bridge: true, createdAtMs: Date.now() + 1,
      state: { ...initialState, terminal: 'running', blocks: [{ kind: 'text', content: 'worker answer', streaming: true }] } });
    recordRunSessionEvent({ scopeId: 'oc_group', botAppId: 'cli_test', sessions: h.sessions, sessionCatalog: h.catalog,
      capability: capabilityForTool(tool, h.controls.profileConfig), policy: { cwdRealpath: h.native.cwd, policyFingerprint: 'fp' } as RunPolicyAllow,
      event: { type: 'system', ...(tool === 'codex' ? { threadId: 'native' } : { sessionId: 'native' }) } });
    await h.replies.runNow(); await mirror.runNow();
    expect(h.catalog.entries()[0]!.boundAt).toBe(boundAt);
    expect(h.catalog.entries()[0]!.recentTurnReplayCount).toBeUndefined();
    // Only the Web input adds a create; the answer belongs to worker reply().
    expect(h.create).toHaveBeenCalledTimes(historicalSends + 1);
    expect(vi.mocked(h.channel.rawClient.im.v1.message.reply).mock.calls.filter(([r]) => r?.data.msg_type === 'interactive')).toHaveLength(1);
    h.finish(); await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
    h.conversation.turns.at(-1)!.state.terminal = 'done';
    await h.replies.runNow(); await mirror.runNow();
    await mirror.stop(); mirror = await startMirror(); await mirror.runNow();
    expect(h.create).toHaveBeenCalledTimes(historicalSends + 1);
    expect(vi.mocked(h.channel.rawClient.im.v1.message.reply).mock.calls.filter(([r]) => r?.data.msg_type === 'interactive')).toHaveLength(1);
  } finally { await mirror.stop(); }
});

it.each(['codex', 'zcode', 'kilo'] as const)('syncs Web/group/native messages through the same durable %s worker, with retries and SSE reconnect', async tool => {
  const h = await harness(tool); await h.login();
  const rows: any = await (await h.request('/api/sessions')).json(); expect(rows).toHaveLength(1); const id = rows[0].id;
  expect(rows[0]).toMatchObject({ tool: 'Tool from manifest', project: 'project', canSend: true, canRename: true });
  const input = { requestId: 'web-unique-request-01', text: '/exit is plain user input here' };
  const [a, b] = await Promise.all([h.request('/api/sessions/' + id + '/send', input), h.request('/api/sessions/' + id + '/send', input)]);
  expect([a.status, b.status]).toEqual([202, 202]); expect(h.create).not.toHaveBeenCalled(); expect(h.enqueue).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(h.calls).toHaveLength(1)); expect(h.calls[0]?.prompt).toBe(input.text);
  await vi.waitFor(async () => {
    await h.replies.runNow();
    expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls)).toContain('before restart');
  });
  expect(h.create).toHaveBeenCalledOnce();
  expect(JSON.parse((h.create.mock.calls[0] as any)[0].data.content)).toEqual({ text: '来自网页\n' + input.text });
  const abort = new AbortController(); const response = await fetch(h.web.url + '/api/events?session=' + id, { signal: abort.signal });
  const reader = response.body!.getReader(); let streamed = '';
  await vi.waitFor(async () => { if (!streamed.includes('before restart')) streamed += new TextDecoder().decode((await reader.read()).value); expect(streamed).toContain('before restart'); });
  expect(streamed).toContain('来自桌面'); expect(streamed).toContain('原生回答'); abort.abort(); await reader.cancel().catch(() => {});
  expect(h.stop).not.toHaveBeenCalled(); h.finish();
  await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed')); await h.replies.runNow();
  expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls)).toContain('after restart');
  const read: any = await (await h.request('/api/sessions/' + id)).json(); expect(read.turns.find((t: any) => t.id.startsWith('job:'))).toMatchObject({ input: input.text, requestIds: [input.requestId], answer: 'before restart\nafter restart', status: 'completed' });
  const restarted = h.makeService(); await restarted.load(); await restarted.send(id, input.requestId, input.text); expect(h.create).toHaveBeenCalledOnce(); expect(h.calls).toHaveLength(1);
  expect((await h.request('/api/sessions/' + id + '/send', { ...input, text: 'changed' })).status).toBe(409);
  const groupMessage = { ...h.inbox.receipts('oc_group')[0]!.message, messageId: 'om_group', content: '群内输入' };
  await h.enqueue(groupMessage); await vi.waitFor(() => expect(h.calls).toHaveLength(2));
  const groupRead = await h.service.read(id); expect(groupRead.turns.some(t => t.input === '群内输入')).toBe(true);
  let clock = Date.now();
  const mirror = await startNativeTurnSync({ toolId: tool, displayName: 'Generic worker', channel: h.channel, controls: h.controls, catalog: h.catalog,
    sourceId: h.client.sourceId, statePath: join(h.dir, 'native-mirror.json'), intervalMs: 60_000, now: () => clock,
    reader: { read: sid => h.client.conversation(sid), close: async () => {} } });
  try {
    await mirror.runNow(); const count = h.create.mock.calls.length; clock += 100;
    h.conversation.turns.push({ id: 'desktop-new', input: '新的原生输入', bridge: false, createdAtMs: clock,
      state: reduce(reduce(initialState, { type: 'text', delta: '新的原生回答' }), { type: 'done', terminationReason: 'normal' }) });
    await mirror.runNow(); expect(h.create.mock.calls.length).toBeGreaterThan(count);
    expect(JSON.stringify(h.create.mock.calls.slice(count))).toContain('新的原生输入');
    expect(JSON.stringify(vi.mocked(h.channel.createCard).mock.calls)).toContain('新的原生回答');
    expect((await h.service.read(id)).turns.some(t => t.input === '新的原生输入' && t.answer === '新的原生回答')).toBe(true);
  } finally { await mirror.stop(); }

});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('uses live group names for %s sidebar even with stale bindings and unavailable native name sync', async tool => {
  const h = await harness(tool);
  const bindings = h.bindings;
  const original = bindings.get('oc_group')!;
  bindings.set('oc_group', { ...original, name: '旧绑定名' });
  h.group('AA-实际群名');
  await h.names.stop();
  const service = h.makeService(); await service.load();
  expect((await service.list())[0]).toMatchObject({ name: 'AA-实际群名', updatedAtMs: h.native.updatedAtMs });
  // A transient Feishu failure retains the title without blocking local input.
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockRejectedValueOnce(new Error('temporary lookup failure'));
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now+15_001);
  try { expect((await service.list())[0]).toMatchObject({ name: 'AA-实际群名', online: true, canSend:true, canRename:false }); } finally {clock.mockRestore();}
  await service.send((await service.list())[0]!.id, 'group-read-failure-01', 'test');
  expect(h.enqueue).toHaveBeenCalledOnce();
});

it('serves the exact group avatar PNGs for every tool and rejects unknown assets', async () => {
  const h = await harness();
  for (const tool of ['codex', 'claude', 'zcode', 'kilo', 'dsh']) {
    const response = await h.request('/assets/session-avatars/' + tool + '.png');
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(await readFile(new URL('../../../assets/session-avatars/' + tool + '.png', import.meta.url)));
  }
  expect((await h.request('/assets/session-avatars/unknown.png')).status).toBe(404);
  expect((await h.request('/assets/session-avatars/constructor.png')).status).toBe(404);
});

it('reports native update time and recent bridge input without catalog scan time reordering old sessions', async () => {
  const h = await harness(); await h.names.stop();
  expect((await h.service.list())[0]?.updatedAtMs).toBe(2);
  const original = h.catalog.entries()[0]!;
  h.catalog.upsertActive({ ...original, now: Date.now() + 1000 });
  expect((await h.service.list())[0]?.updatedAtMs).toBe(2);
  h.native.updatedAtMs = 42;
  const refreshed = h.makeService(); await refreshed.load();
  expect((await refreshed.list())[0]?.updatedAtMs).toBe(42);
  const inputTime = Date.now() + 2000;
  await h.inbox.receive('oc_group', { messageId: 'om_pending_recent', chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner', createTime: inputTime,
    content: 'pending', resources: [], mentions: [], mentionAll: false, mentionedBot: true, rawContentType: 'text' });
  expect((await refreshed.list())[0]?.updatedAtMs).toBe(inputTime);
  const restarted = h.makeService(); await restarted.load();
  expect((await restarted.list())[0]?.updatedAtMs).toBe(inputTime);
});

it('returns phase/count summaries for native and bridge turns without private details, including a late native snapshot', async () => {
  const h = await harness();
  const id = (await h.service.list())[0]!.id;
  let state = reduce(initialState, { type: 'thinking', delta: 'private-thought' });
  state = reduce(state, { type: 'text', delta: 'public progress' });
  state = reduce(state, { type: 'tool_use', id: 'private-tool-id', name: 'PrivateTool', input: { command: 'private-command' } });
  state = reduce(state, { type: 'text', delta: '**public answer**' });
  h.conversation.turns[0]!.state = state;
  const native = await h.service.read(id);
  expect(native.turns[0]?.progress).toEqual(['🧠 思考完成', '🧰 1 个工具调用（进行中）']);
  expect(native.turns[0]?.answerSections).toHaveLength(2);
  for (const detail of ['private-thought', 'PrivateTool', 'private-command', 'private-tool-id']) expect(JSON.stringify(native)).not.toContain(detail);
  await h.service.send(id, 'progress-summary-web-01', 'public input');
  await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  const job = (await h.client.list())[0]!;
  const bridgeTurn = { ...h.conversation.turns[0]!, id: 'bridge-native', bridge: true, bridgeJobId: job.id, createdAtMs: job.createdAt };
  h.conversation.turns.push(bridgeTurn);
  expect((await h.service.read(id)).turns.find(t => t.id === 'job:' + job.id)?.progress).toEqual(['🧠 思考完成', '🧰 1 个工具调用（进行中）']);
  h.finish(); await vi.waitFor(async () => expect((await h.client.list())[0]?.status).toBe('completed'));
  const finished = await h.service.read(id);
  expect(finished.turns.find(t => t.id === 'job:' + job.id)?.progress).toEqual(['🧠 思考完成', '🧰 1 个工具调用（已完成）']);
  expect(finished.turns.find(t => t.id === 'job:' + job.id)?.answerSections).toEqual(native.turns[0]?.answerSections);
  for (const detail of ['private-thought', 'PrivateTool', 'private-command', 'private-tool-id']) expect(JSON.stringify(finished)).not.toContain(detail);
});

it.each([{ code: 232017, data: { name: '错误返回名', chat_mode: 'group' } }, { code: 0, data: { name: '未确认群模式' } }])('keeps the confirmed title and permits local input on an invalid group response: %j', async response => {
  const h = await harness(); await h.names.stop();
  const id = (await h.service.list())[0]!.id;
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockResolvedValueOnce(response as any);
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now+15_001);
  try { expect((await h.service.list())[0]).toMatchObject({ name: 'AA-web', online:true,canSend:true,canRename:false }); } finally {clock.mockRestore();}
  await h.service.send(id, 'invalid-group-response-01', 'test');expect(h.enqueue).toHaveBeenCalledOnce();
});

it('refreshes a changed group title after 15 seconds and publishes it through SSE', async () => {
  const h = await harness(); await h.names.stop();
  expect((await h.service.list())[0]?.name).toBe('AA-web');
  h.group('AA-群中改名');
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + 15_001);
  try {
    expect((await h.service.list())[0]?.name).toBe('AA-群中改名');
    const response = await fetch(h.web.url + '/api/events', { signal: AbortSignal.timeout(5000) });
    const reader = response.body!.getReader(); let text = '';
    try { while (!text.includes('event: snapshot')) text += new TextDecoder().decode((await reader.read()).value);
      expect(text).toContain('AA-群中改名'); expect(text).not.toContain('"name":"AA-web"');
    } finally { await reader.cancel(); }
  } finally { clock.mockRestore(); }
});

it('coordinates Web/native/group names without old snapshots reverting an explicit rename', async () => {
  const h = await harness(); await h.login(); const id = (await h.service.list())[0]!.id;
  expect((await h.request('/api/sessions/' + id + '/rename', { name: 'AA-Web改名' })).status).toBe(200);
  expect(h.native.name).toBe('AA-Web改名');
  await h.names.tick(); await h.names.tick(); expect(h.native.name).toBe('AA-Web改名'); expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-Web改名' });
  h.group('AA-群改名'); await h.names.tick(); expect(h.native.name).toBe('AA-群改名');
  await h.names.tick(); h.native.name = 'AA-工具改名'; await h.names.tick(); expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-工具改名' });
  expect((await h.service.list())[0]?.name).toBe('AA-工具改名');
});

it('accepts a Web rename while the worker is executing and syncs the native title after completion', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  const nativeRename = vi.spyOn(h.provider, 'rename');
  const attempts = vi.spyOn(h.controls.toolRegistry!.get('kilo').sessions!, 'rename');
  const job = await h.client.submit({ requestKey: 'rename-while-running', options: { ...h.options, sessionId: 'native', initialSessionId: undefined } });
  await vi.waitFor(async () => expect((await h.client.list()).find(j => j.id === job.id)?.status).toBe('running'));
  const response = await h.request('/api/sessions/' + id + '/rename', { name: 'AA-Web忙时改名' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name: 'AA-Web忙时改名' });
  expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-Web忙时改名' });
  expect((await h.service.list())[0]?.name).toBe('AA-Web忙时改名');
  expect(h.native.name).toBe('AA-web');
  expect(nativeRename).not.toHaveBeenCalled();
  expect(attempts).toHaveBeenCalledOnce();
  expect(attempts).toHaveBeenCalledWith('native', 'AA-Web忙时改名');
  h.finish(); await vi.waitFor(async () => expect((await h.client.list()).find(j => j.id === job.id)?.status).toBe('completed'));
  await h.names.tick(); expect(h.native.name).toBe('AA-Web忙时改名');
  expect((await h.client.list())).toHaveLength(1);
});

it('renames the group even when its worker is offline', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  const nativeRename = vi.spyOn(h.provider, 'rename').mockRejectedValue(Error('native unavailable'));
  h.provider.list.mockClear();
  h.controls.toolRegistry!.remove('kilo');
  expect((await h.service.list())[0]).toMatchObject({ online: false, canRename: true });
  const response = await h.request('/api/sessions/' + id + '/rename', { name: 'AA-离线时群改名' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name: 'AA-离线时群改名' });
  expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-离线时群改名' });
  expect((await h.service.list())[0]?.name).toBe('AA-离线时群改名');
  expect(nativeRename).not.toHaveBeenCalled();
  expect(h.provider.list).not.toHaveBeenCalled();
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('ignores a failed Web %s native rename and leaves its normal sync poll to finish it', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  const nativeRename = h.provider.rename.mockRejectedValueOnce(Error('native unavailable'));
  const attempts = vi.spyOn(h.controls.toolRegistry!.get(tool).sessions!, 'rename');
  const response = await h.request('/api/sessions/' + id + '/rename', { name: 'AA-Web改名' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ name: 'AA-Web改名' });
  expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-Web改名' });
  expect(h.native.name).toBe('AA-web');
  expect(nativeRename).toHaveBeenCalledOnce();
  expect(attempts).toHaveBeenCalledOnce();
  await h.names.tick();
  expect(h.native.name).toBe('AA-Web改名');
  expect(attempts).toHaveBeenCalledTimes(2);
  expect(attempts).toHaveBeenNthCalledWith(1, 'native', 'AA-Web改名');
  expect(attempts).toHaveBeenNthCalledWith(2, 'native', 'AA-Web改名');
});

it('reports a rejected group rename without changing the native title or the synchronization baseline', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  const nativeRename = vi.spyOn(h.provider, 'rename');
  const ledger = await readFile(join(h.dir, 'kilo-name-sync.json'), 'utf8');
  vi.mocked(h.channel.rawClient.im.v1.chat.update).mockResolvedValueOnce({ code: 232017 });
  const response = await h.request('/api/sessions/' + id + '/rename', { name: 'AA-被拒绝的群名' });
  expect(response.status).toBe(503);
  expect(await h.channel.getChatInfo('oc_group')).toMatchObject({ name: 'AA-web' });
  expect(await readFile(join(h.dir, 'kilo-name-sync.json'), 'utf8')).toBe(ledger);
  expect(nativeRename).not.toHaveBeenCalled();
});

it('retains offline routes but excludes shared, archived and changed-account routes and fails closed on writes', async () => {
  const h = await harness(); const id = (await h.service.list())[0]!.id;
  h.bindings.set('oc_shared', { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'shared', linkedSource: { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'shared' } });
  expect(await h.service.list()).toHaveLength(1);
  h.controls.toolRegistry!.remove('kilo');
  await expect(h.service.send(id, 'offline-request-01', 'hello')).rejects.toMatchObject({ status: 503 });
  expect((await h.service.list())[0]).toMatchObject({ online: false, canSend: false }); expect(h.create).not.toHaveBeenCalled();
  h.catalog.archiveScope('oc_group', 'native'); expect(await h.service.list()).toHaveLength(0);
  await expect(h.service.read(id)).rejects.toMatchObject({ status: 404 });
});

it('continues Web input and output when Feishu mirroring fails and retries only the IM publication',async()=>{
  const h=await harness('codex');const row=(await h.service.list())[0]!;
  h.create.mockRejectedValue(new Error('Feishu quota exceeded'));
  await h.service.send(row.id,'web-im-failure-request-01','independent input');
  await vi.waitFor(()=>expect(h.calls).toHaveLength(1));
  await h.replies.runNow();expect((await h.service.read(row.id)).turns.some(t=>t.input==='independent input'&&t.answer.includes('before restart'))).toBe(true);
  const uuid=(h.create.mock.calls[0]![0] as any).data.uuid;
  h.create.mockResolvedValue({code:0,data:{message_id:'om_restored'}});await h.replies.runNow();
  expect((h.create.mock.calls.at(-1)![0] as any).data.uuid).toBe(uuid);expect(h.calls).toHaveLength(1);
});

it('submits Web input without waiting for Feishu chat lookup, even after the list cache expires',async()=>{
  const h=await harness();const row=(await h.service.list())[0]!;
  const get=vi.mocked(h.channel.rawClient.im.v1.chat.get);get.mockClear();get.mockImplementation(async()=>{throw Error('chat lookup must not run during local send');});
  const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now+60_000);
  try {await h.service.send(row.id,'web-no-chat-lookup-123','local input');expect(get).not.toHaveBeenCalled();}finally{clock.mockRestore();}
});

it('recovers a lost local enqueue acknowledgement with the same message id and rejects changed bindings', async () => {
  const h = await harness(); const id = (await h.service.list())[0]!.id;
  h.enqueue.mockImplementationOnce(async message => { await enqueuePersonalInput({agent:h.adapter,controls:h.controls,activeRuns:h.activeRuns,pending:h.pending,scope:message.chatId,msg:message}); throw new Error('ack lost'); });
  await expect(h.service.send(id, 'ambiguous-request-1', 'hello')).rejects.toThrow('ack lost');
  await h.service.send(id, 'ambiguous-request-1', 'hello');
  expect(h.enqueue.mock.calls[0]![0].messageId).toBe(h.enqueue.mock.calls[1]![0].messageId); expect(h.create).not.toHaveBeenCalled();
  await vi.waitFor(()=>expect(h.calls).toHaveLength(1));
  h.catalog.archiveScope('oc_group','native');
  await expect(h.service.send(id, 'rebound-request-02', 'another')).rejects.toMatchObject({ status: 404 }); expect(h.enqueue).toHaveBeenCalledTimes(2);
});

it('requires cookie auth and same origin, revokes on owner/config changes, and does not reveal tool secrets', async () => {
  const h = await harness('kilo', '127.0.0.2'); expect((await h.request('/api/sessions')).status).toBe(401);
  expect((await h.request('/api/login', { secret: h.secret }, { Origin: 'https://evil.test' })).status).toBe(403);
  expect((await h.request('/api/login', { secret: 'wrong' })).status).toBe(401);
  await h.login(); const text = await (await h.request('/api/sessions')).text(); expect(text).not.toContain('cli_test'); expect(text).not.toContain('token'); expect(text).not.toContain('local-kilo');
  h.controls.botOwnerId = 'ou_other'; expect((await h.request('/api/sessions')).status).toBe(401); h.controls.botOwnerId = 'ou_owner';
  await writeFile(h.configPath, JSON.stringify({ ...JSON.parse(await readFile(h.configPath, 'utf8')), secretHash: '0'.repeat(64) })); expect((await h.request('/api/sessions')).status).toBe(401);
});

it('serves local diagram images and source behind the same conversation authentication', async () => {
  const h = await harness('kilo', '127.0.0.2');
  const source = 'flowchart TD\n A[用户] --> B[服务]';
  const id = new WebMarkdown().parse('```mermaid\n' + source + '\n```')[0]!.diagramId!;
  const base = '/api/diagrams/' + id;
  expect((await h.request(base + '.svg')).status).toBe(401);
  await h.login();
  const svg = await h.request(base + '.svg');
  expect(svg.status).toBe(200); expect(svg.headers.get('content-type')).toContain('image/svg+xml');
  expect(svg.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(await svg.text()).toContain('用户');
  const png = await h.request(base + '.png?download=1');
  expect(png.headers.get('content-disposition')).toContain('attachment; filename="diagram-');
  expect(Buffer.from(await png.arrayBuffer()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect(await (await h.request(base + '.mmd')).text()).toBe(source);
  expect((await h.request('/api/diagrams/' + '0'.repeat(64) + '.svg')).status).toBe(404);
  h.controls.botOwnerId = 'ou_other'; expect((await h.request(base + '.png')).status).toBe(401);
});


it('opens loopback without login, retains same-origin/Host checks and disables HTTP and SSE immediately', async () => {
  const h = await harness();
  expect(await (await h.request('/api/access')).json()).toEqual({ loginRequired: false });
  expect((await h.request('/api/sessions')).status).toBe(200);
  const hostileHost = await new Promise<number>(resolve => httpRequest(h.web.url + '/api/sessions', { headers: { Host: 'evil.test' } }, r => { r.resume(); resolve(r.statusCode!); }).end());
  expect(hostileHost).toBe(403);
  expect((await h.request('/api/sessions', undefined, { Origin: 'https://evil.test' })).status).toBe(403);
  const id = (await h.service.list())[0]!.id;
  expect((await h.request('/api/sessions/' + id + '/control', { action: 'stop' }, { Origin: '' })).status).toBe(403);
  const abort = new AbortController(), response = await fetch(h.web.url + '/api/events', { signal: abort.signal });
  const reader = response.body!.getReader(); let text = '';
  try {
    await vi.waitFor(async () => { text += new TextDecoder().decode((await reader.read()).value); expect(text).toContain('event: snapshot'); });
    const cfg = JSON.parse(await readFile(h.configPath, 'utf8')); await writeFile(h.configPath, JSON.stringify({ ...cfg, enabled: false }));
    expect((await h.request('/api/sessions')).status).toBe(401);
    await vi.waitFor(async () => { text += new TextDecoder().decode((await reader.read()).value); expect(text).toContain('event: auth'); });
  } finally { abort.abort(); await reader.cancel().catch(() => {}); }
});

it('shares multiple listeners, trusts real source addresses rather than forwarding headers, and revokes HTTP/SSE on trust changes', async () => {
  const h = await harness('kilo', '127.0.0.2', { additionalHosts: ['127.0.0.3'], trustedNetworks: ['127.0.0.3/32'] });
  const other = h.web.urls[1]!;
  const direct = (url: string, source: string, headers: Record<string, string> = {}) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    httpRequest(url, { localAddress: source, headers }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text) }));
    }).on('error', reject).end();
  });
  for (const url of [h.web.url, other]) {
    expect(await direct(url + '/api/access', '127.0.0.3')).toEqual({ status: 200, json: { loginRequired: false } });
    expect((await direct(url + '/api/sessions', '127.0.0.3')).status).toBe(200);
    expect((await direct(url + '/api/sessions', '127.0.0.1', { 'X-Forwarded-For': '127.0.0.3', 'X-Real-IP': '127.0.0.3' })).status).toBe(401);
    expect((await direct(url + '/api/sessions', '127.0.0.3', { Host: 'evil.test' })).status).toBe(403);
    expect((await direct(url + '/api/sessions', '127.0.0.3', { Origin: 'http://evil.test' })).status).toBe(403);
  }
  await h.login(); expect((await h.request('/api/sessions')).status).toBe(200);
  const events: string[] = [];
  const stream = httpRequest(other + '/api/events', { localAddress: '127.0.0.3' }, res => res.on('data', chunk => events.push(String(chunk))));
  stream.end();
  try {
    await vi.waitFor(() => expect(events.join('')).toContain('event: snapshot'));
    const cfg = JSON.parse(await readFile(h.configPath, 'utf8')); await writeFile(h.configPath, JSON.stringify({ ...cfg, trustedNetworks: [] }));
    expect((await direct(other + '/api/sessions', '127.0.0.3')).status).toBe(401);
    await vi.waitFor(() => expect(events.join('')).toContain('event: auth'));
  } finally { stream.destroy(); }
});

it.each(['0.0.0.0', '::'])('serves all %s interfaces with fixed-password/token auth and revokes HTTP/SSE after credential changes', async host => {
  const h = await harness('kilo', host, { trustedNetworks: ['127.0.0.3/32'] });
  if (host === '::') expect(await (await fetch(h.web.urls.find(url => url.includes('[::1]'))! + '/api/access')).json()).toEqual({ loginRequired: false });
  const password = 'integration-fixed-password';
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.passwordHash = await webPasswordHash(password); await writeFile(h.configPath, JSON.stringify(cfg));
  const direct = (path: string, source: string, value?: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; cookie?: string; json: any }>((resolve, reject) => {
    const req = httpRequest(h.web.url + path, { localAddress: source, method: value === undefined ? 'GET' : 'POST',
      headers: { Origin: h.web.url, 'Content-Type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode!, cookie: res.headers['set-cookie']?.[0]?.split(';')[0], json: JSON.parse(text) }));
    }); req.on('error', reject); req.end(value === undefined ? undefined : JSON.stringify(value));
  });
  for (const source of ['127.0.0.1', '127.0.0.3']) {
    expect((await direct('/api/access', source)).json).toEqual({ loginRequired: false });
    expect((await direct('/api/sessions', source)).status).toBe(200);
  }
  expect((await direct('/api/access', '127.0.0.2')).json).toEqual({ loginRequired: true });
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { 'X-Forwarded-For': '127.0.0.3' })).status).toBe(401);
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { Host: 'evil.test' })).status).toBe(403);
  expect((await direct('/api/login', '127.0.0.2', { secret: 'wrong' })).status).toBe(401);
  const login = await direct('/api/login', '127.0.0.2', { secret: password }); expect(login.status).toBe(200);
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { Cookie: login.cookie! })).status).toBe(200);
  expect((await direct('/api/login', '127.0.0.2', { secret: h.secret })).status).toBe(200);
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { Authorization: `Bearer ${h.secret}` })).status).toBe(200);
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { Authorization: 'Bearer wrong' })).status).toBe(401);
  expect((await direct('/api/sessions', '127.0.0.2', undefined, { Authorization: `Bearer ${password}` })).status).toBe(401);
  const events: string[] = [];
  const stream = httpRequest(h.web.url + '/api/events', { localAddress: '127.0.0.2', headers: { Cookie: login.cookie! } }, res => res.on('data', chunk => events.push(String(chunk))));
  stream.end();
  try {
    await vi.waitFor(() => expect(events.join('')).toContain('event: snapshot'));
    cfg.passwordHash = await webPasswordHash('changed-password'); await writeFile(h.configPath, JSON.stringify(cfg));
    expect((await direct('/api/sessions', '127.0.0.2', undefined, { Cookie: login.cookie! })).status).toBe(401);
    await vi.waitFor(() => expect(events.join('')).toContain('event: auth'));
    expect((await direct('/api/login', '127.0.0.2', { secret: password })).status).toBe(401);
    expect((await direct('/api/login', '127.0.0.2', { secret: 'changed-password' })).status).toBe(200);
    cfg.secretHash = '0'.repeat(64); await writeFile(h.configPath, JSON.stringify(cfg));
    expect((await direct('/api/sessions', '127.0.0.2', undefined, { Authorization: `Bearer ${h.secret}` })).status).toBe(401);
    const attempts = await Promise.all(Array.from({ length: 10 }, () => direct('/api/login', '127.0.0.4', { secret: 'wrong' })));
    expect(attempts.filter(row => row.status === 401)).toHaveLength(8);
    expect(attempts.filter(row => row.status === 429)).toHaveLength(2);
  } finally { stream.destroy(); }
});

it('closes previously opened listeners when a later listener cannot bind', async () => {
  const h = await harness('kilo', '127.0.0.2');
  const cfg: WebConfig = { ...JSON.parse(await readFile(h.configPath, 'utf8')), host: '127.0.0.3', additionalHosts: ['127.0.0.2'] };
  await expect(startBridgeWeb({ configPath: h.configPath, service: h.service, config: cfg })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  const socket = createServer();
  try { await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(cfg.port, cfg.host, resolve); }); }
  finally { await new Promise<void>(resolve => socket.close(() => resolve())); }
});

function flatten(elements: WebControlElement[]): WebControlElement[] { return elements.flatMap(e => e.kind === 'section' ? flatten(e.elements) : [e]); }

it('uses saved effort when opening settings and reads the native effort only on explicit refresh', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  h.workspaces.setCwd('oc_group', '/project');
  Object.assign(h.conversation, { settings: { model: 'p/model', reasoningEffort: 'medium' } });
  const native = vi.spyOn(h.client, 'readReasoning');
  const open = flatten((await h.service.control(id, 'config')).elements);
  expect(open.find(e => e.kind === 'select' && e.name === 'reasoning_effort')).toMatchObject({ value: 'high' });
  expect(native).not.toHaveBeenCalled();
  const refresh = open.find(e => e.kind === 'button' && e.command === 'config.models.0')!;
  if (refresh.kind !== 'button') throw Error('refresh');
  const refreshed = flatten((await h.service.control(id, refresh.action)).elements);
  expect(refreshed.find(e => e.kind === 'select' && e.name === 'reasoning_effort')).toMatchObject({ value: 'medium' });
  expect(h.bindings.get('oc_group')?.reasoningEffort).toBe('medium');
  native.mockClear(); Object.assign(h.conversation, { settings: { model: 'p/model', reasoningEffort: 'max' } });
  const again = flatten((await h.service.control(id, 'config')).elements);
  expect(again.find(e => e.kind === 'select' && e.name === 'reasoning_effort')).toMatchObject({ value: 'medium' });
  expect(native).not.toHaveBeenCalled();
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('runs Web controls through existing %s handlers: stop, settings save/preview, refresh, copy menu and confirmed archive', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  const act = async (action: string, values?: Record<string, string>) => { const r = await h.request('/api/sessions/' + id + '/control', { action, values }); expect(r.status).toBe(200); return r.json() as Promise<{ elements: WebControlElement[]; conversation: { session: { id: string } } }>; };
  await h.service.send(id, 'control-stop-request-01', 'work'); await vi.waitFor(() => expect(h.calls).toHaveLength(1));
  await h.replies.runNow(); await act('stop'); await vi.waitFor(() => expect(h.stop).toHaveBeenCalledOnce());
  const refreshed = await act('refresh'); expect(refreshed.conversation.session.id).toBe(id);
  h.provider.conversation.mockRejectedValueOnce(new Error('temporary native read failure'));
  expect((await act('refresh')).conversation).toMatchObject({ turns: (refreshed.conversation as any).turns, notice: '会话读取失败，稍后自动重试' });
  const settings = flatten((await act('config')).elements);
  const form = Object.fromEntries(settings.flatMap(e => e.kind === 'select' || e.kind === 'input' ? [[e.name, e.value]] : []));
  expect(settings.some(e => e.kind === 'button' && e.text.includes('推理档位'))).toBe(false);
  const effort = settings.find(e => e.kind === 'select' && e.name === 'reasoning_effort');
  expect(effort).toMatchObject({value:'high',options:expect.arrayContaining(['low','medium','high','xhigh','max','ultra'].map(value=>expect.objectContaining({value})))});
  const save = settings.find(e => e.kind === 'button' && e.text === '保存')!; if (save.kind !== 'button') throw Error('save');
  const result = await act(save.action, { ...form, max_concurrent_runs: '7' });
  expect(JSON.stringify(result)).toContain('偏好已保存'); expect(h.bindings.get('oc_group')?.model).toBe(tool === 'codex' ? undefined : 'default');
  expect(JSON.parse(await readFile(h.controls.configPath, 'utf8')).profiles.test.preferences.maxConcurrentRuns).toBe(7);
  expect(await act(save.action, { ...form, max_concurrent_runs: '7' })).toEqual(result);
  expect((await h.request('/api/sessions/' + id + '/control', { action: save.action, values: { ...form, model: 'injected-model' } })).status).toBe(400);
  const copy = flatten((await act('fork')).elements); expect(copy.some(e => e.kind === 'button')).toBe(true);
  const expired = copy.find(e => e.kind === 'button')!;
  if (expired.kind !== 'button') throw Error('copy');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
  try { await expect(h.webControls.execute(id, 'oc_group', 'ou_owner', expired.action)).rejects.toMatchObject({ status: 409 }); } finally { clock.mockRestore(); }
  expect(h.provider.archive).not.toHaveBeenCalled();
  const confirmation = flatten((await act('finish')).elements); expect(h.provider.archive).not.toHaveBeenCalled();
  const archive = confirmation.find(e => e.kind === 'button' && e.text === '归档')!; if (archive.kind !== 'button') throw Error('archive');
  expect(archive).toMatchObject({ danger: true, primary: false });
  expect(confirmation.find(e => e.kind === 'button' && e.text === '归档并解散群')).toMatchObject({ danger: true, primary: false });
  expect((await h.request('/api/sessions/' + id + '/control', { action: 'finish.archive' })).status).toBe(409);
  expect((await h.request('/api/sessions/' + id + '/control', { action: 'finish.archive-dissolve' })).status).toBe(409);
  expect((await h.request('/api/sessions/' + id + '/control', { action: 'exit' })).status).toBe(409);
  expect((await h.request('/api/sessions/' + '0'.repeat(64) + '/control', { action: archive.action })).status).toBe(404);
  h.controls.botOwnerId = 'ou_other'; expect((await h.request('/api/sessions/' + id + '/control', { action: archive.action })).status).toBe(409); h.controls.botOwnerId = 'ou_owner';
  await act(archive.action); expect(h.provider.archive).toHaveBeenCalledOnce(); expect(await h.service.list()).toHaveLength(0);
  expect(h.send).not.toHaveBeenCalled();
});


it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('archives and dissolves a Web-confirmed %s group through the common worker interface', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  h.workspaces.setCwd('oc_group', h.dir);
  vi.mocked(h.channel.rawClient.im.v1.chat.delete).mockImplementation(async () => {
    expect(h.provider.archive).toHaveBeenCalledOnce(); expect(h.catalog.isScopeArchived('oc_group')).toBe(true);
    return { code: 0 };
  });
  const elements = flatten((await h.service.control(id, 'finish')).elements);
  const button = elements.find(e => e.kind === 'button' && e.text === '归档并解散群');
  if (button?.kind !== 'button') throw Error('missing dissolve choice');
  expect(button).toMatchObject({ danger: true, primary: false });
  const result = await h.service.control(id, button.action);
  expect(JSON.stringify(result)).toContain('会话已归档并解散群');
  expect(h.channel.rawClient.im.v1.chat.delete).toHaveBeenCalledOnce(); expect(h.bindings.get('oc_group')).toBeUndefined();
  expect(h.workspaces.cwdFor('oc_group')).toBeUndefined(); expect(h.catalog.isChatDissolved('oc_group')).toBe(true);
  expect(h.catalog.isAutoGroupSuppressed(tool, h.client.sourceId, 'native')).toBe(true);
  expect(await h.service.list()).toEqual([]); expect(h.send).not.toHaveBeenCalled();
  expect(await h.webControls.execute(id, 'oc_group', 'ou_owner', button.action)).toEqual(result);
  expect(h.channel.rawClient.im.v1.chat.delete).toHaveBeenCalledOnce();
});

it('offers the next unused copy name in Web, including unbound and archived native sessions', async () => {
  const h = await harness('kilo');
  h.native.name = 'AA-web-2'; h.group(h.native.name);
  h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, name: h.native.name });
  h.provider.list.mockResolvedValue([h.native,
    { ...h.native, nativeId: 'unbound-3', name: 'AA-web-3' },
    { ...h.native, nativeId: 'archived-4', name: 'AA-web-4', archived: true },
  ]);
  const id = (await h.service.list())[0]!.id;
  const response = await h.request('/api/sessions/' + id + '/control', { action: 'fork' });
  expect(response.status).toBe(200);
  const menu = flatten(((await response.json()) as WebControlResult).elements);
  expect(menu.find(e => e.kind === 'input')).toMatchObject({ name: 'new_session_name', value: 'AA-web-5' });
  expect(h.provider.fork).not.toHaveBeenCalled();
});

it.each(['codex', 'zcode', 'kilo', 'dsh', 'pi'] as const)('copies through the %s worker with the chosen name, binds one new group, and does not fork twice on retry', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  h.native.cwd = h.dir; h.workspaces.setCwd('oc_group', h.dir);
  const chatCreate = vi.fn(async () => ({ code: 0, data: { chat_id: 'oc_copy' } }));
  h.channel.rawClient.im.v1.chat.create = chatCreate as any;
  const notifications = vi.fn(async (args: string[]) => args[0] === 'auth' ? { appId: 'cli_test', identities: { user: { available: true, openId: 'ou_owner' } } } : { ok: true, identity: 'user', data: { invalid_ids: [] } });
  configureGroupNotifications(h.channel, { appId: 'cli_test', ownerId: () => 'ou_owner' }, notifications);
  const menu = flatten((await h.service.control(id, 'fork')).elements);
  expect(menu.find(e => e.kind === 'input')).toMatchObject({ name: 'new_session_name', label: '新会话名字', value: 'AA-web-2' });
  const fork = menu.find(e => e.kind === 'button')!; if (fork.kind !== 'button') throw Error('copy');
  const values = { new_session_name: 'AA-web自定义副本' };
  const result = await h.service.control(id, fork.action, values);
  expect(JSON.stringify(result)).toContain('已创建分叉工作群'); expect(h.provider.fork).toHaveBeenCalledOnce(); expect(chatCreate).toHaveBeenCalledOnce();
  expect(h.bindings.get('oc_copy')).toMatchObject({ nativeId: 'native-fork', toolId: tool, name: values.new_session_name });
  expect((await h.client.listSessions()).find(row => row.nativeId === 'native-fork')?.name).toBe(values.new_session_name);
  expect(chatCreate.mock.calls[0]).toMatchObject([{ data: { name: values.new_session_name } }]);
  expect(h.bindings.get('oc_group')).toMatchObject({ nativeId: 'native', name: 'AA-web' }); expect(h.native.name).toBe('AA-web');
  expect(notifications).toHaveBeenCalledTimes(2);
  expect(h.send).toHaveBeenCalledWith('oc_copy', { cardId: 'card' }, undefined);
  expect(await h.service.control(id, fork.action, values)).toEqual(result); expect(h.provider.fork).toHaveBeenCalledOnce(); expect(chatCreate).toHaveBeenCalledOnce();
});

it('persists favorites across restarts and scopes them to the owner and stable binding identity', async () => {
  const h = await harness(), row = (await h.service.list())[0]!;
  expect(row.favorite).toBe(false);
  const response = await h.request('/api/sessions/' + row.id + '/favorite', { favorite: true });
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ favorite: true });
  const restarted = h.makeService(); await restarted.load(); expect((await restarted.list())[0]!.favorite).toBe(true);
  h.controls.botOwnerId = 'ou_other'; expect((await restarted.list())[0]!.favorite).toBe(false);
  await restarted.favorite(row.id, true); await restarted.favorite(row.id, false);
  h.controls.botOwnerId = 'ou_owner'; expect((await restarted.list())[0]!.favorite).toBe(true);
  expect((await h.request('/api/sessions/' + row.id + '/favorite', { favorite: 'yes' })).status).toBe(400);
  expect((await h.request('/api/sessions/' + '0'.repeat(64) + '/favorite', { favorite: true })).status).toBe(404);
  h.bindings.set('oc_group', { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'replacement' });
  expect((await restarted.list())[0]!.favorite).toBe(false);
  await expect(restarted.favorite(row.id, true)).rejects.toMatchObject({ status: 404 });
  expect(h.create).not.toHaveBeenCalled(); expect(h.calls).toHaveLength(0);
});
it('allows favoriting an offline binding without submitting work', async () => {
  const h = await harness(); await h.service.list();
  vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  const offline = h.makeService(); await offline.load(); const row = (await offline.list())[0]!;
  expect(row.online).toBe(false); await offline.favorite(row.id, true);
  expect((await offline.list())[0]!.favorite).toBe(true); expect(h.create).not.toHaveBeenCalled();
});
it('hides bindings excluded by an authoritative worker roster and skips their native synchronization without archiving', async () => {
  const h = await harness('kilo', '127.0.0.1', {}, true); h.provider.list.mockResolvedValue([]);
  const service = h.makeService(); await service.load();
  expect(await service.list()).toEqual([]); expect(await h.client.sessionAvailable('native')).toBe(false);
  const read = vi.fn();
  const sync = await startNativeTurnSync({ toolId: 'kilo', displayName: 'Generic', channel: h.channel, controls: h.controls,
    catalog: h.catalog, sourceId: h.client.sourceId, statePath: join(h.dir, 'excluded-sync.json'), intervalMs: 60_000,
    available: id => h.client.sessionAvailable(id), reader: { read, close: async () => {} } });
  try { expect(read).not.toHaveBeenCalled(); expect(h.bindings.get('oc_group')).toBeDefined(); expect(h.catalog.isScopeArchived('oc_group')).toBe(false); } finally { await sync.stop(); }
  const failed = vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16_000);
  try { expect(await service.list()).toEqual([]); } finally { failed.mockRestore(); clock.mockRestore(); }
});

it('publishes favorite changes to other Web clients via SSE without submitting a message', async () => {
  const h = await harness(), id = (await h.service.list())[0]!.id;
  const response = await fetch(h.web.url + '/api/events', { signal: AbortSignal.timeout(5000) });
  const reader = response.body!.getReader(); let text = '';
  try {
    while (!text.includes('"favorite":false')) text += new TextDecoder().decode((await reader.read()).value);
    expect((await h.request('/api/sessions/' + id + '/favorite', { favorite: true })).status).toBe(200);
    while (!text.includes('"favorite":true')) text += new TextDecoder().decode((await reader.read()).value);
    expect(text).toContain('"favorite":true'); expect(h.enqueue).not.toHaveBeenCalled(); expect(h.create).not.toHaveBeenCalled();
  } finally { await reader.cancel(); }
});


it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('preserves visible %s answer boundaries and Markdown without exposing tool details', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  const state = { ...initialState, terminal: 'done' as const, footer: null, blocks: [
    { kind: 'text' as const, content: '先检查配置。', streaming: false },
    { kind: 'tool' as const, tool: { id: 'private-id', name: 'private-tool', input: 'private-command', output: 'private-output', status: 'done' as const } },
    { kind: 'text' as const, content: '## 完成\n\n| 项目 | 状态 |\n| -- | -- |\n| 渲染 | **正常** |\n\nhttps://example.com', streaming: false },
  ] };
  h.conversation.turns[0]!.state = state;
  const result = await (await h.request('/api/sessions/' + id)).json() as WebConversation;
  expect(result.turns[0]!.answer).toBe(state.blocks.filter(b => b.kind === 'text').map(b => b.content).join('\n\n'));
  expect(result.turns[0]!.answerSections!).toHaveLength(2);
  expect(result.turns[0]!.answerSections![0]!.nodes[0]!.tag).toBe('p');
  expect(result.turns[0]!.answerSections![1]!.nodes.map(n => n.tag)).toEqual(['h2', 'table', 'p']);
  for (const detail of ['private-id', 'private-tool', 'private-command', 'private-output']) expect(JSON.stringify(result)).not.toContain(detail);
});

it.each(['codex', 'zcode', 'kilo', 'claude', 'dsh'] as const)('console observes %s through common APIs without leaking worker prompts or credentials', async tool => {
  const h = await harness(tool); await h.replies.stop();
  const msg = { messageId: 'console-pending', chatId: 'oc_group', senderId: 'ou_nick', senderName: '<Nick>', content: '待发送的消息', createTime: Date.now(), resources: [] } as unknown as NormalizedMessage;
  await h.inbox.receive('oc_group', msg); h.inbox.defer('oc_group', [msg]);
  await h.inbox.recordDiagnostic('oc_group', [msg], 'archive-check-unavailable', '归档查询超时 Bearer private-console-token', true);
  const response = await h.request('/api/console?refresh=1'); expect(response.status).toBe(200);
  const snapshot = await response.json() as Awaited<ReturnType<BridgeConsoleService['snapshot']>>;
  expect(snapshot.workers[0]).toMatchObject({ id: tool, online: true, capabilities: { conversation: true } });
  expect(snapshot.summary.pending).toBe(1);
  expect(snapshot.bindings[0]).toMatchObject({ kind: '个人 AI 群', groupName: 'AA-web', sessionName: 'AA-web', issues: [] });
  expect(snapshot.items[0]).toMatchObject({ text: msg.content, status: 'pending', sender: '<Nick>', canRetry: true });
  expect(JSON.stringify(snapshot)).not.toContain('private-console-token');
  const page = await h.request('/console'); expect(await page.text()).toContain('AI会话群管理');
  h.controls.ownerRefreshState = 'failed'; expect((await h.request('/api/console')).status).toBe(503);
});

it('console keeps pending retry separate from accepted jobs and reconciles fresh worker receipts before scheduling', async () => {
  const h = await harness(); await h.replies.stop();
  const msg = { messageId: 'console-retry', chatId: 'oc_group', content: '消息', createTime: Date.now(), resources: [] } as unknown as NormalizedMessage;
  await h.inbox.receive('oc_group', msg); h.inbox.defer('oc_group', [msg]);
  const runNow = vi.fn(async () => {}); h.controls.workerRuntimes!.get('kilo')!.replies = { runNow, stopScope: async () => false };
  const before = await h.consoleService.snapshot(true), id = before.items[0]!.id;
  expect((await h.request('/api/console/action', { action: 'retry', id })).status).toBe(200);
  expect(runNow).toHaveBeenCalledOnce(); expect(h.inbox.available()).toHaveLength(1);
  const job = await h.client.submit({ requestKey: 'console-accepted', options: { ...h.options, prompt: 'PRIVATE-POLICY-DO-NOT-DISPLAY',
    delivery: { ...h.options.delivery!, messageIds: [msg.messageId] } } });
  const after = await h.consoleService.snapshot(true);
  expect(after.items.find(i => i.id === id)).toMatchObject({ jobId: job.id, canRetry: false });
  expect(JSON.stringify(after)).not.toContain('PRIVATE-POLICY');
  expect((await h.request('/api/console/action', { action: 'retry', id })).status).toBe(409);
  expect(runNow).toHaveBeenCalledOnce();
  const detail = await (await h.request('/api/console/items/' + id)).json() as Awaited<ReturnType<BridgeConsoleService['detail']>>;
  expect(detail.timeline.some((r: { title: string }) => r.title.includes('持久回执'))).toBe(true);
  expect(JSON.stringify(detail)).not.toContain('PRIVATE-POLICY');
});

it('console reports name mismatches, uses the existing sync path, and removes diagnostic log access', async () => {
  const h = await harness(); await h.replies.stop();
  h.group('网页群改名');
  expect((await h.consoleService.snapshot(true)).bindings[0]!.issues).toContain('群名与会话名不一致');
  expect((await h.request('/api/console/action', { action: 'sync-names' })).status).toBe(200);
  expect(h.native.name).toBe('网页群改名');
  expect((await h.request('/api/console/logs')).status).toBe(404);
  expect(await (await h.request('/console')).text()).not.toContain('诊断日志');
  expect((await h.request('/api/console/action', { action: 'stop' })).status).toBe(400);
});

it('console API shares login, token authentication and cross-site protection with conversations', async () => {
  const h = await harness('kilo', '127.0.0.2', { trustedNetworks: [] });
  expect((await h.request('/api/console')).status).toBe(401);
  expect((await h.request('/api/console/logs')).status).toBe(401);
  expect((await h.request('/api/console', undefined, { Authorization: 'Bearer ' + h.secret })).status).toBe(200);
  await h.login(); expect((await h.request('/api/console')).status).toBe(200);
  expect((await h.request('/api/console/action', { action: 'sync-names' }, { Origin: 'http://evil.test' })).status).toBe(403);
});

it('console marks unreadable native state and disables name sync without treating it as archived', async () => {
  const h = await harness(); await h.replies.stop();
  vi.spyOn(h.client, 'listSessions').mockRejectedValue(Error('native list unavailable'));
  const snapshot = await h.consoleService.snapshot(true), binding = snapshot.bindings[0]!;
  expect(snapshot.workers[0]).toMatchObject({ online: true, error: '会话读取失败：Error: native list unavailable' });
  expect(binding.issues).toContain('原生会话列表读取失败'); expect(binding.canSync).toBe(false);
  expect(h.catalog.isScopeArchived('oc_group')).toBe(false);
  expect((await h.request('/api/console/action', { action: 'sync-names', id: binding.id })).status).toBe(409);
});

it('console keeps pending messages visible but forbids retry when worker receipts cannot be read or worker is offline', async () => {
  const h = await harness(); await h.replies.stop();
  const msg = { messageId: 'pending-unconfirmed', chatId: 'oc_group', content: '待发送', createTime: Date.now(), resources: [] } as unknown as NormalizedMessage;
  await h.inbox.receive('oc_group', msg);
  vi.spyOn(h.client, 'list').mockRejectedValue(Error('journal unavailable'));
  let snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.workers[0]!.online).toBe(true);
  expect(snapshot.items[0]).toMatchObject({ status: 'pending', canRetry: false });
  expect((await h.request('/api/console/action', { action: 'retry', id: snapshot.items[0]!.id })).status).toBe(409);
  vi.spyOn(h.client, 'health').mockRejectedValue(Error('worker offline'));
  snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.bindings[0]!.issues).toContain('Worker 离线');
  expect(snapshot.items[0]).toMatchObject({ status: 'pending', canRetry: false });
  expect(h.calls).toHaveLength(0);
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('console manages pending and active %s shared groups through owner selection without creating a native session', async tool => {
  const h = await harness(tool); await h.replies.stop(); const groups = await managedShared(h);
  const before = await h.consoleService.snapshot(true), group = before.sharedGroups[0]!, target = before.sharedTargets[0]!;
  expect(group).toMatchObject({ status: 'pending', canBind: true, canLeave: false, sessionName: '尚未关联', associationId: undefined });
  expect(before.bindings.some(b => b.scope === 'oc_shared')).toBe(false);
  expect((await h.request('/api/console/action', { action: 'shared-bind', id: group.id, target: target.id })).status).toBe(200);
  expect(groups.isActive('oc_shared')).toBe(true); expect(h.bindings.get('oc_shared')?.nativeId).toBe('native');
  expect(h.bindings.get('oc_group')?.nativeId).toBe('native'); expect(h.native.archived).toBe(false); expect(h.calls).toHaveLength(0);
  const after = await h.consoleService.snapshot(true);
  expect(after.sharedGroups[0]).toMatchObject({ status: 'active', targetId: target.id, associationId: target.id, sessionName: 'AA-web', canBind: true });
  expect(after.sharedGroups[0]!.sessionId).toBe((await h.service.list())[0]!.id);
  expect(h.send.mock.calls.filter(([chat, content]: unknown[]) => chat === 'oc_shared' && JSON.stringify(content).includes('会话共享已启用'))).toHaveLength(1);
  const announcements = h.send.mock.calls.length;
  const other = { ...h.native, nativeId: 'another', name: 'AA-另一个会话' }; h.provider.list.mockResolvedValue([h.native, other]);
  h.bindings.set('oc_other_target', { toolId: h.controls.toolRegistry!.all()[0]!.id, sourceId: h.client.sourceId, nativeId: other.nativeId, nativeCreated: true });
  const choices = await h.consoleService.snapshot(true), next = choices.sharedTargets.find(t => t.name === other.name)!;
  expect((await h.request('/api/console/action', { action: 'shared-bind', id: after.sharedGroups[0]!.id, target: next.id })).status).toBe(200);
  expect(h.bindings.get('oc_shared')?.nativeId).toBe('another'); expect(h.bindings.get('oc_group')?.nativeId).toBe('native');
  expect(h.send).toHaveBeenCalledTimes(announcements);
  expect((await h.request('/api/console/action', { action: 'shared-leave', id: after.sharedGroups[0]!.id })).status).toBe(409);
  expect((await h.consoleService.snapshot(true)).sharedGroups[0]!.canLeave).toBe(false);
  other.archived = true;
  const current = (await h.consoleService.snapshot(true)).sharedGroups[0]!;
  expect(current).toMatchObject({ canLeave: true, sessionArchived: true });
  const stop = vi.fn(async () => false); h.controls.workerRuntimes!.get(tool)!.replies = { runNow: async () => {}, stopScope: stop };
  expect((await h.request('/api/console/action', { action: 'shared-leave', id: current.id })).status).toBe(200);
  expect(stop).toHaveBeenCalledWith('oc_shared'); expect(groups.get('oc_shared')).toBeUndefined();
  expect((await h.consoleService.snapshot(true)).sharedGroups).toEqual([]);
  expect(groups.get('oc_shared')).toBeUndefined();
  expect(vi.mocked(h.channel.rawClient.im.v1.chatMembers.delete)).toHaveBeenCalledWith({ path: { chat_id: 'oc_shared' }, params: { member_id_type: 'app_id' }, data: { id_list: ['cli_test'] } });
  expect(h.provider.archive).not.toHaveBeenCalled(); expect(h.bindings.get('oc_group')?.nativeId).toBe('native');
});

it('shows an auxiliary-only source once, excludes unbound FF history and keeps an active AA source after its group closes', async () => {
  const h = await harness('codex'); await h.replies.stop();
  h.controls.webRoutes = new WebRoutes(join(h.dir, 'group-routes.json'), 'test', 'cli_test');
  const groups = await managedShared(h), group = groups.get('oc_shared')!;
  await groups.bindSession(group.chatId, group.ownerId, group.generation,
    { toolId: 'codex', sourceId: h.client.sourceId, nativeId: h.native.nativeId }, async () => {});
  h.catalog.markChatDissolved('oc_group', []);
  const unbound = { ...h.native, nativeId: 'unbound-only', name: 'FF-unbound', updatedAtMs: 999999 };
  h.provider.list.mockResolvedValue([h.native, unbound]);
  h.bindings.set('aux_a2a_only', { toolId: 'codex', sourceId: h.client.sourceId, nativeId: unbound.nativeId,
    linkedSource: { toolId: 'codex', sourceId: h.client.sourceId, nativeId: unbound.nativeId } });
  expect((await h.service.list()).map(s => s.name)).toEqual(['AA-web']);
  expect((await h.consoleService.snapshot(true)).sharedTargets.map(s => s.name)).toEqual(['AA-web']);
  await groups.closeDissolvedChat('oc_shared');
  expect((await h.service.list()).map(s => [s.name, s.feishuChatId])).toEqual([['AA-web', undefined]]);
  expect((await h.consoleService.snapshot(true)).sharedTargets).toEqual([]);
  expect(h.provider.archive).not.toHaveBeenCalled();
});

it('puts FF sessions before AA and newer ordinary sessions in the Web association picker', async () => {
  const h = await harness('codex'); await h.replies.stop(); await managedShared(h);
  const ff = ['FF-old', '  FF-new'].map((name, index) => ({ ...h.native, nativeId: `ff-sort-${index}`, name, updatedAtMs: index }));
  for (const row of ff) h.bindings.set(`aux_${row.nativeId.trim()}`, { toolId: 'codex', sourceId: h.client.sourceId,
    nativeId: row.nativeId, nativeCreated: true, linkedSource: { toolId: 'codex', sourceId: h.client.sourceId, nativeId: row.nativeId } });
  h.provider.list.mockResolvedValue([h.native, { ...h.native, nativeId: 'aa-new', name: 'AA-new', updatedAtMs: 100 },
    { ...h.native, nativeId: 'ordinary', name: '普通会话', updatedAtMs: 1000 }, ...ff]);
  for (const row of [...ff, { nativeId: 'aa-new' }, { nativeId: 'ordinary' }]) h.bindings.set(`oc_${row.nativeId}`, { toolId: 'codex', sourceId: h.client.sourceId, nativeId: row.nativeId, nativeCreated: true });
  expect((await h.consoleService.snapshot(true)).sharedTargets.map(s => s.name)).toEqual(['FF-new', 'FF-old', 'AA-new', 'AA-web', '普通会话']);
});

it('offers named shared sessions, recovers binding titles and excludes unnamed or ID-only history', async () => {
  const h = await harness('codex'); await h.replies.stop(); await managedShared(h);
  const recovered = { ...h.native, nativeId: '12345678-1234-4234-8234-123456789abc', name: '12345678-1234-4234-8234-123456789abc' };
  const hidden = [
    { ...h.native, nativeId: 'empty', name: '' },
    { ...h.native, nativeId: 'abcdef12-1234-4234-8234-123456789abc', name: 'abcdef12-1234-4234-8234-123456789abc' },
    { ...h.native, nativeId: '1234567890abcdef1234567890abcdef', name: '1234567890abcdef1234567890abcdef' },
    { ...h.native, nativeId: 'deadbeef-1234-4234-8234-123456789abc', name: 'deadbeef' },
  ];
  h.provider.list.mockResolvedValue([{ ...h.native, name: '' }, recovered, ...hidden]);
  h.bindings.set('oc_recovered', { toolId: 'codex', sourceId: h.client.sourceId, nativeId: recovered.nativeId, name: '恢复的会话' });
  h.bindings.set('oc_other_source', { toolId: 'codex', sourceId: '/another/account', nativeId: hidden[1]!.nativeId, name: '其他账号的名称' });
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.sharedTargets.map(t => t.name).sort()).toEqual(['AA-web', '恢复的会话'].sort());
  expect(snapshot.sharedTargets.every(t => t.cwd === h.dir)).toBe(true);
  expect(h.provider.rename).not.toHaveBeenCalled(); expect(h.provider.archive).not.toHaveBeenCalled();
});

it('console refuses shared switches with pending messages, late worker acceptance, unknown targets or changed owner', async () => {
  const h = await harness(); await h.replies.stop(); const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  const other = { ...h.native, nativeId: 'another', name: '另一个会话' }; h.provider.list.mockResolvedValue([h.native, other]);
  h.bindings.set('oc_other_target', { toolId: h.controls.toolRegistry!.all()[0]!.id, sourceId: h.client.sourceId, nativeId: other.nativeId, nativeCreated: true });
  let snapshot = await h.consoleService.snapshot(true); const id = snapshot.sharedGroups[0]!.id, target = snapshot.sharedTargets.find(t => t.name === other.name)!.id;
  const message = { messageId: 'shared-pending-switch', chatId: 'oc_shared', content: '原消息', createTime: Date.now(), resources: [] } as unknown as NormalizedMessage;
  await h.inbox.receive('oc_shared', message);
  expect((await h.request('/api/console/action', { action: 'shared-bind', id, target })).status).toBe(409);
  expect(h.inbox.available()).toHaveLength(1); expect(h.bindings.get('oc_shared')?.nativeId).toBe('native');
  await h.inbox.rejectScope('oc_shared');
  const job = await h.client.submit({ requestKey: 'shared-late-acceptance', options: { ...h.options, delivery: { ...h.options.delivery!, scope: 'oc_shared', chatId: 'oc_shared', messageIds: ['late'] } } });
  const listed = await h.client.list(), active = listed.find(j => j.id === job.id)!;
  const list = vi.spyOn(h.client, 'list').mockResolvedValueOnce([]).mockResolvedValueOnce([active]);
  expect((await h.request('/api/console/action', { action: 'shared-bind', id, target })).status).toBe(409); list.mockRestore();
  expect(h.bindings.get('oc_shared')?.nativeId).toBe('native');
  expect((await h.request('/api/console/action', { action: 'shared-bind', id, target: '0'.repeat(64) })).status).toBe(409);
  h.controls.botOwnerId = 'ou_other'; snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.sharedGroups[0]).toMatchObject({ canBind: false, canLeave: false });
  expect((await h.request('/api/console/action', { action: 'shared-leave', id })).status).toBe(409);
});

it('console keeps shared leave failures recoverable and rejects cross-site or unauthenticated management', async () => {
  const h = await harness('kilo', '127.0.0.2'); await h.replies.stop(); const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  h.native.archived = true;
  const id = (await h.consoleService.snapshot(true)).sharedGroups[0]!.id;
  expect((await h.request('/api/console/action', { action: 'shared-leave', id })).status).toBe(401);
  await h.login(); expect((await h.request('/api/console/action', { action: 'shared-leave', id }, { Origin: 'http://evil.test' })).status).toBe(403);
  h.controls.workerRuntimes!.get('kilo')!.replies = { runNow: async () => {}, stopScope: async () => false };
  vi.mocked(h.channel.rawClient.im.v1.chatMembers.delete).mockResolvedValueOnce({ code: 999 } as any);
  expect((await h.request('/api/console/action', { action: 'shared-leave', id })).status).toBe(409);
  expect(groups.get('oc_shared')?.status).toBe('leaving');
  expect((await h.request('/api/console/action', { action: 'shared-leave', id })).status).toBe(200);
  expect(groups.get('oc_shared')).toBeUndefined(); expect(h.provider.archive).not.toHaveBeenCalled();
});

it('console preserves historical missing or unknown receipts without counting them as active work or replaying them during a switch', async () => {
  const h = await harness(); await h.replies.stop(); const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  const message = { messageId: 'historic-accepted', chatId: 'oc_shared', content: '历史消息', createTime: 1, resources: [] } as unknown as NormalizedMessage;
  await h.inbox.receive('oc_shared', message);
  const historic = { id: 'historic-job', version: 1, requestKey: 'historic', fingerprint: 'historic', status: 'completed', createdAt: 1, updatedAt: 2,
    options: { ...h.options, delivery: { ...h.options.delivery!, scope: 'oc_shared', messageIds: [message.messageId] } } } as import('../../../src/worker/protocol').WorkerJob;
  await h.inbox.reconcile([historic]);
  const other = { ...h.native, nativeId: 'another', name: 'AA-new' }; h.provider.list.mockResolvedValue([h.native, other]);
  h.bindings.set('oc_other_target', { toolId: h.controls.toolRegistry!.all()[0]!.id, sourceId: h.client.sourceId, nativeId: other.nativeId, nativeCreated: true });
  let snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.items.find(i => i.scope === 'oc_shared')?.status).toBe('accepted_unconfirmed');
  expect(snapshot.sharedGroups[0]).toMatchObject({ busy: false, canBind: true });
  vi.spyOn(h.client, 'list').mockResolvedValue([{ ...historic, status: 'unknown' }]);
  snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.items.find(i => i.scope === 'oc_shared')?.status).toBe('unknown');
  expect(snapshot.sharedGroups[0]).toMatchObject({ busy: false, canBind: true });
  expect((await h.request('/api/console/action', { action: 'shared-bind', id: snapshot.sharedGroups[0]!.id, target: snapshot.sharedTargets.find(t => t.name === 'AA-new')!.id })).status).toBe(200);
  expect(h.bindings.get('oc_shared')?.nativeId).toBe('another'); expect(h.inbox.receipts('oc_shared')[0]?.status).toBe('accepted'); expect(h.calls).toHaveLength(0);
});


it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('AI group management forgets archived and dissolved %s relationships permanently', async tool => {
  const h = await harness(tool); await h.replies.stop();
  let row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ groupState: 'active', sessionState: 'active', canDissolve: false, canArchive: false });
  expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id })).status).toBe(409);
  h.native.archived = true;
  row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ groupState: 'active', sessionState: 'archived', canDissolve: true, canArchive: false });
  const deletion = vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete');
  expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id })).status).toBe(200);
  expect(deletion).toHaveBeenCalledTimes(1); expect(h.bindings.get('oc_group')).toBeUndefined();
  h.catalog.gc({ now: Date.now() + 100 * 86400_000 }); await h.catalog.flush();
  const restored = new SessionCatalog(join(h.dir, 'catalog.json')); await restored.load();
  expect(restored.dissolvedPersonalGroups()).toHaveLength(0);
  expect(restored.entries().filter(r => r.scopeId === 'oc_group')).toEqual([]);
  expect(restored.isChatDissolved('oc_group')).toBe(true);
  expect(restored.isAutoGroupSuppressed(tool, h.client.sourceId, 'native')).toBe(true);
  row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toBeUndefined();
  h.native.archived = false;
  expect((await h.makeConsole().snapshot(true)).bindings).toHaveLength(0);
  expect(h.provider.archive).not.toHaveBeenCalled(); expect(h.calls).toHaveLength(0);
  expect(JSON.parse(await readFile(join(h.dir, 'management-state.json'), 'utf8')).records).toEqual({});
});

it('AI group management excludes shared, private and topic routes and shows one row for each last personal binding', async () => {
  const h = await harness(); await h.replies.stop(); await managedShared(h);
  h.bindings.set('oc_group:topic', { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'topic' });
  h.bindings.set('oc_private', { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'private', auxiliaryWorkgroup: true });
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.bindings.map(b => b.scope)).toEqual(['oc_group']);
  expect(snapshot.sharedGroups.map(g => g.chatId)).toContain('oc_shared');
});

it('purges historical and topic relationships of an externally closed AI group while preserving shared peers', async () => {
  const h = await harness(); await h.replies.stop();
  const original = h.catalog.entries().find(r => r.scopeId === 'oc_group')!;
  h.catalog.upsertActive({ ...original, sessionId: 'previous', policyFingerprint: 'previous' });
  h.catalog.upsertActive({ ...original, policyFingerprint: 'latest' });
  h.catalog.upsertActive({ ...original, scopeId: 'oc_group:topic' });
  const source = { toolId: 'kilo' as const, sourceId: h.client.sourceId, nativeId: 'native' };
  h.bindings.set('oc_peer', { ...source, linkedSource: source });
  h.catalog.upsertActive({ ...original, scopeId: 'oc_peer' });
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockImplementation(async ({ path }: any) =>
    path.chat_id === 'oc_group' ? { code: 232009 } : { code: 0, data: { chat_mode: 'group' } } as any);
  // A dissolved group with an active session still needs its last relationship.
  expect((await h.consoleService.snapshot(true)).bindings.find(r => r.scope === 'oc_group')?.sessionState).toBe('active');
  h.native.archived = true;
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.bindings).toEqual([]);
  expect(h.bindings.get('oc_group')).toBeUndefined();
  expect(h.catalog.entries().some(r => r.scopeId.split(':')[0] === 'oc_group')).toBe(false);
  expect(h.catalog.entries().find(r => r.scopeId === 'oc_peer')).toBeDefined();
  expect(h.bindings.get('oc_peer')?.nativeId).toBe('native');
  const restored = new SessionCatalog(join(h.dir, 'catalog.json')); await restored.load();
  expect(restored.dissolvedPersonalGroups()).toEqual([]);
  expect(restored.isChatDissolved('oc_group')).toBe(true);
  expect(h.provider.archive).not.toHaveBeenCalled();
});

it('retains closed AI group history until archival can be freshly verified', async () => {
  const h = await harness(); await h.replies.stop();
  h.native.archived = true;
  await h.consoleService.snapshot(true);
  await cleanDissolvedChat({ channel: h.channel, controls: h.controls, catalog: h.catalog, sessions: h.sessions,
    workspaces: h.workspaces, cancelPending: async () => {} }, 'oc_group');
  const health = vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  expect((await h.consoleService.snapshot(true)).bindings).toEqual([]);
  expect(h.catalog.dissolvedPersonalGroups()).toHaveLength(1);
  health.mockRestore();
  await h.consoleService.snapshot(true);
  expect(h.catalog.dissolvedPersonalGroups()).toEqual([]);
  expect(h.catalog.entries().filter(r => r.scopeId === 'oc_group')).toEqual([]);
});

it.each(['permission', 'network', 'missing-data', 'worker', 'identity'] as const)('AI group actions fail closed for %s state instead of treating uncertainty as dissolution', async failure => {
  const h = await harness(); await h.replies.stop();
  const get = vi.spyOn(h.channel.rawClient.im.v1.chat, 'get');
  if (failure === 'permission') get.mockResolvedValue({ code: 232011, msg: 'not a member' });
  if (failure === 'network') get.mockRejectedValue(Error('timeout'));
  if (failure === 'missing-data') get.mockResolvedValue({ code: 0 });
  if (failure === 'worker') vi.spyOn(h.client, 'listSessions').mockRejectedValue(Error('roster unavailable'));
  if (failure === 'identity') h.controls.toolRegistry!.find('kilo')!.sourceId = 'other-worker';
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row.canArchive).toBe(false); expect(row.canDissolve).toBe(false);
  expect((await h.request('/api/console/action', { action: 'personal-archive', id: row.id })).status).toBe(409);
  expect(vi.mocked(h.channel.rawClient.im.v1.chat.delete)).not.toHaveBeenCalled(); expect(h.provider.archive).not.toHaveBeenCalled();
});

it.each(['returned', 'thrown', 'status'] as const)('AI group management recognizes proven dissolution (%s) before the cleanup scan runs', async kind => {
  const h = await harness(); await h.replies.stop(); const get = vi.spyOn(h.channel.rawClient.im.v1.chat, 'get');
  if (kind === 'returned') get.mockResolvedValue({ code: 232009 });
  if (kind === 'thrown') get.mockRejectedValue({ response: { data: { code: 232009 } } });
  if (kind === 'status') get.mockResolvedValue({ code: 0, data: { chat_status: 'dissolved_save' } });
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ groupState: 'dissolved', sessionState: 'active', canArchive: true, canDissolve: false });
});

it('AI group deletion failures preserve the binding, and stale or unauthorized actions cannot target a replacement', async () => {
  const h = await harness('kilo', '127.0.0.2', { trustedNetworks: [] }); await h.replies.stop(); h.native.archived = true;
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id })).status).toBe(401);
  await h.login(); expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id }, { Origin: 'http://evil.test' })).status).toBe(403);
  const deletion = vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete').mockResolvedValue({ code: 232017 });
  const denied = await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id });
  expect(denied.status).toBe(409); expect(await denied.text()).toContain('机器人没有解散此群的权限');
  expect(h.bindings.get('oc_group')).toBeDefined(); expect(h.catalog.isChatDissolved('oc_group')).toBe(false);
  h.bindings.set('oc_group', { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'replacement' });
  expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: row.id })).status).toBe(409);
  expect(deletion).toHaveBeenCalledTimes(1);
});

it('disables group deletion on offline or unreadable workers even with an old confirmed archive marker', async () => {
  const h = await harness(); await h.replies.stop(); h.bindings.archive('kilo', h.client.sourceId, 'native');
  const list = vi.spyOn(h.client, 'listSessions').mockRejectedValue(Error('unreadable'));
  let row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row.canDissolve).toBe(false);
  list.mockRestore(); vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  row = (await h.consoleService.snapshot(true)).bindings[0]!; expect(row.canDissolve).toBe(false);
});

it('archives a proven dissolved chat before scanning without enqueueing a notification to it', async () => {
  const h = await harness(); await h.replies.stop();
  vi.spyOn(h.channel.rawClient.im.v1.chat, 'get').mockResolvedValue({ code: 232009 });
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect((await h.request('/api/console/action', { action: 'personal-archive', id: row.id })).status).toBe(200);
  expect(h.catalog.pendingArchiveNotifications()).toHaveLength(0); expect(h.catalog.isChatDissolved('oc_group')).toBe(true);
  expect(h.catalog.dissolvedPersonalGroups()).toHaveLength(0); expect(h.bindings.get('oc_group')).toBeUndefined();
  expect(h.catalog.entries().filter(r => r.scopeId === 'oc_group')).toEqual([]);
});


it('shows queued messages and cancels one through the authenticated session API without running it', async () => {
  const h = await harness(); h.pending.block('oc_group');
  await h.login(); const session = (await h.service.list())[0]!;
  const acknowledgement = await h.service.send(session.id, 'queued-request-123456', '删除这个待处理消息');
  expect(acknowledgement.queuedMessages).toHaveLength(1);
  const conversation = await h.service.read(session.id);
  expect(conversation.queuedMessages).toHaveLength(1);
  const response = await h.request('/api/sessions/' + session.id + '/queue', { id: conversation.queuedMessages![0]!.id });
  expect(response.status).toBe(200); expect((await response.json() as any).queuedMessages).toEqual([]);
  expect(h.inbox.receipts('oc_group')[0]!.status).toBe('cancelled');
  expect((await h.service.read(session.id)).turns.some(t => t.status === 'cancelled')).toBe(true);
  expect(h.calls).toHaveLength(0);
});

it('updates native reply queue rows after the controls without sending a separate queue card', async () => {
  const h = await harness('claude'); let clock = Date.now() + 1000;
  h.pending.block('oc_group');
  const mirror = await startNativeTurnSync({ toolId: 'claude', displayName: 'Claude', channel: h.channel, controls: h.controls,
    catalog: h.catalog, sourceId: h.client.sourceId, statePath: join(h.dir, 'inline-native-queue.json'), intervalMs: 60_000, now: () => clock,
    reader: { read: id => h.client.conversation(id), close: async () => {}, stopTurn: async () => true } });
  try {
    h.conversation.turns.push({ id: 'live-native', input: 'native task', bridge: false, createdAtMs: clock + 1,
      state: reduce(initialState, { type: 'text', delta: 'native response in progress' }) });
    clock += 2; await mirror.runNow();
    const sends = h.create.mock.calls.length, cards = vi.mocked(h.channel.createCard).mock.calls.length;
    const session = (await h.service.list())[0]!;
    await h.service.send(session.id, 'native-queue-request-123', 'pending native followup');
    const afterSend = h.create.mock.calls.length; expect(afterSend).toBe(sends); // Queued input does not depend on an IM post.
    await mirror.runNow();
    expect(h.create).toHaveBeenCalledTimes(afterSend); expect(h.channel.createCard).toHaveBeenCalledTimes(cards);
    const card = vi.mocked(h.channel.updateCardById).mock.calls.at(-1)![1] as any;
    expect(card.body.elements.at(-3).columns).toHaveLength(5);
    expect(card.body.elements.at(-2).content).toContain('排队消息（1）');
    expect(card.body.elements.at(-1).columns[0].elements[0].text.content).toBe('pending native followup');
    const queued = (await h.service.read(session.id)).queuedMessages![0]!;
    await h.service.removeQueuedMessage(session.id, queued.id); await mirror.runNow();
    expect(JSON.stringify(vi.mocked(h.channel.updateCardById).mock.calls.at(-1)![1])).not.toContain('排队消息');
    expect(h.create).toHaveBeenCalledTimes(afterSend); expect(h.stop).not.toHaveBeenCalled();
  } finally { await mirror.stop(); }
});

it.each(['relative-project', '../project', 'C:relative-project', '/project\u0000bad'])('rejects invalid project paths before creating a group: %s', async cwd => {
  const h=await harness();const create=vi.fn();h.channel.rawClient.im.v1.chat.create=create as any;
  await expect(h.service.create('kilo',cwd,'AA-invalid-path')).rejects.toMatchObject({status:400});
  expect(create).not.toHaveBeenCalled();
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('shows new %s project groups before their first message, including reserved native ids', async tool => {
  const h = await harness(tool, '127.0.0.1', {}, true); await h.login();
  const chatCreate = vi.fn(async () => ({ code: 0, data: { chat_id: 'oc_new' } }));
  h.channel.rawClient.im.v1.chat.create = chatCreate as any;
  vi.spyOn(h.channel.rawClient.im.v1.chat, 'get').mockImplementation(async payload => ({ code: 0, data: { name: payload?.path.chat_id === 'oc_new' ? 'AA-new' : 'AA-web', chat_mode: 'group' } }));
  const result = await h.request('/api/sessions', { toolId: tool, cwd: h.dir, name: 'AA-new' });
  expect(result.status).toBe(200); const created = await result.json() as any;
  expect(created.session).toMatchObject({ scope: 'oc_new', name: 'AA-new', cwd: h.dir, online: true, canSend: true });
  expect(h.bindings.get('oc_new')).toMatchObject({ toolId: tool, nativeCreated: false });
  expect(h.workspaces.cwdFor('oc_new')).toBe(h.dir); expect(chatCreate).toHaveBeenCalledOnce();
  h.bindings.set('oc_new', { ...h.bindings.get('oc_new')!, nativeId: 'reserved', nativeCreated: false });
  const fresh = h.makeService(); await fresh.load();
  const row = (await fresh.list()).find(r => r.scope === 'oc_new')!;
  expect(row).toMatchObject({ online: true, canSend: true, cwd: h.dir });
  const read = vi.spyOn(h.client, 'conversation');
  expect((await fresh.read(row.id)).turns).toEqual([]); expect(read).not.toHaveBeenCalledWith('reserved');
  const management = await h.consoleService.snapshot(true);
  expect(management.bindings.find(r => r.scope === 'oc_new')).toMatchObject({ sessionState: 'pending', issues: [] });
  h.pending.block('oc_new');
  const acknowledgement = await fresh.send(row.id, 'first-message-request-123', 'first message');
  expect(acknowledgement.queuedMessages).toHaveLength(1);
  expect(h.calls).toHaveLength(0);
});

it('uses the bound project for Web and management when the native execution cwd changes', async () => {
  const h = await harness('claude'); h.workspaces.setCwd('oc_group', '/project');
  h.native.cwd = '/project/tools';
  expect((await h.service.list())[0]).toMatchObject({ cwd: '/project', project: 'project' });
  expect((await h.consoleService.snapshot(true)).bindings[0]).toMatchObject({ cwd: '/project' });
  h.native.cwd = '/project/tests';
  const restored = h.makeService(); await restored.load();
  expect((await restored.list())[0]).toMatchObject({ cwd: '/project', project: 'project' });
});

it.each([true, false])('reads omitted native sessions by exact identity and hides closed pairs only after proven archival (%s)', async archived => {
  const h = await harness('codex'); await h.replies.stop();
  h.provider.list.mockResolvedValue([]); h.conversation.archived = archived;
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row.sessionState).toBe(archived ? 'archived' : 'active');
  vi.spyOn(h.channel.rawClient.im.v1.chat, 'get').mockResolvedValue({ code: 232009 });
  const next = await h.consoleService.snapshot(true);
  expect(next.bindings).toHaveLength(archived ? 0 : 1);
  if (!archived) expect(next.bindings[0]).toMatchObject({ canArchive: true });
});

it('preserves uncertain native sessions when exact reads fail or return a different identity', async () => {
  const h = await harness('codex'); await h.replies.stop(); h.provider.list.mockResolvedValue([]);
  h.provider.conversation.mockRejectedValue(Error('unavailable'));
  expect((await h.consoleService.snapshot(true)).bindings[0]).toMatchObject({ sessionState: undefined, canDissolve: false, issues: ['原生会话读取失败：unavailable'] });
  h.provider.conversation.mockResolvedValue({ ...h.conversation, id: 'other', archived: true });
  expect((await h.consoleService.snapshot(true)).bindings[0]).toMatchObject({ sessionState: undefined, canDissolve: false });
});

it('caches omitted-session observations during polling but refreshes them before management actions', async () => {
  const h = await harness('codex'); await h.replies.stop(); h.provider.list.mockResolvedValue([]);
  await h.consoleService.snapshot(true); h.provider.conversation.mockClear();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
  expect((await h.consoleService.snapshot()).bindings[0]).toMatchObject({ sessionState: 'active' });
  expect(h.provider.conversation).not.toHaveBeenCalled();
  h.conversation.archived = true;
  expect((await h.consoleService.snapshot(true)).bindings[0]).toMatchObject({ sessionState: 'archived', canDissolve: true });
  expect(h.provider.conversation).toHaveBeenCalledWith('native');
});

it('retains confirmed session and group states across failures and bridge restarts without enabling destructive actions', async () => {
  const h = await harness('codex'); await h.replies.stop();
  const first = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(first).toMatchObject({ sessionState: 'active', sessionInspection: { result: 'ok' }, groupState: 'active' });
  const confirmedAt = first.sessionInspection.checkedAt;
  const health = vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  let row = (await h.makeConsole().snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ sessionState: 'active', sessionInspection: { result: 'offline', checkedAt: confirmedAt }, canArchive: false, canDissolve: false });
  vi.spyOn(h.channel.rawClient.im.v1.chat, 'get').mockRejectedValue(Error('network'));
  row = (await h.makeConsole().snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ groupState: 'active', groupInspection: { result: 'failed' }, sessionState: 'active', canArchive: false, canDissolve: false });
  health.mockRestore();
  const binding = h.bindings.get('oc_group')!;
  h.bindings.set('oc_group', { ...binding, nativeId: 'replacement' });
  row = (await h.makeConsole().snapshot(true)).bindings[0]!;
  expect(row.sessionState).toBeUndefined(); expect(row.sessionInspection.result).toBe('failed');
});

it.each(['missing', 'unsupported', 'legacy-mode'] as const)('records explicit %s responses as entity states independently of inspection failure', async kind => {
  const h = await harness('codex'); await h.replies.stop();
  await h.consoleService.snapshot(true); h.provider.list.mockResolvedValue([]);
  const error = kind === 'missing' ? new WorkerApiError(404, 'deleted', 'not-found') : kind === 'unsupported' ?
    new WorkerApiError(501, 'session mode not supported', 'unsupported-operation') : Error('当前配置仅支持 A 会话，不处理 B 会话');
  h.provider.conversation.mockRejectedValue(error);
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ sessionState: kind === 'missing' ? 'missing' : 'unsupported', sessionInspection: { result: 'ok' }, canArchive: false, canDissolve: false });
  expect(row.issues).toContain(kind === 'missing' ? '会话不存在' : '工具不支持');
  vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  expect((await h.makeConsole().snapshot(true)).bindings[0]).toMatchObject({ sessionState: row.sessionState, sessionInspection: { result: 'offline' } });
});

it('does not reinterpret a transient 404 as a missing session without an explicit not-found response', async () => {
  const h = await harness('codex'); await h.replies.stop(); h.provider.list.mockResolvedValue([]);
  h.provider.conversation.mockRejectedValue(new WorkerApiError(404, 'service unavailable', 'unavailable'));
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row.sessionState).toBeUndefined(); expect(row.sessionInspection.result).toBe('failed');
  expect(row.canDissolve).toBe(false); expect(row.canArchive).toBe(false);
});

it('retains an archived label but rejects dissolution when the fresh native check fails', async () => {
  const h = await harness('codex'); await h.replies.stop(); h.native.archived = true;
  const first = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(first.canDissolve).toBe(true);
  h.provider.list.mockRejectedValue(Error('cannot read roster'));
  const row = (await h.consoleService.snapshot(true)).bindings[0]!;
  expect(row).toMatchObject({ sessionState: 'archived', sessionInspection: { result: 'failed', checkedAt: first.sessionInspection.checkedAt }, canDissolve: false });
  expect((await h.request('/api/console/action', { action: 'personal-dissolve', id: first.id })).status).toBe(409);
  expect(vi.mocked(h.channel.rawClient.im.v1.chat.delete)).not.toHaveBeenCalled();
});

it('returns durable send confirmations across restart and native read failures without exposing another owner\'s receipts', async () => {
  const h = await harness('codex'); h.pending.block('oc_group'); const session = (await h.service.list())[0]!;
  const requestId = 'durable-ack-request-123'; await h.service.send(session.id, requestId, 'receipt confirmation');
  expect((await h.service.read(session.id)).confirmedRequestIds).toContain(requestId);
  const restarted = h.makeService(); await restarted.load();
  vi.spyOn(h.client, 'conversation').mockRejectedValue(Error('native temporarily unavailable'));
  expect((await restarted.read(session.id)).confirmedRequestIds).toContain(requestId);
  h.controls.botOwnerId = 'ou_new_owner';
  expect((await restarted.read(session.id)).confirmedRequestIds).not.toContain(requestId);
  expect(h.create).not.toHaveBeenCalled(); expect(h.calls).toHaveLength(0);
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('loads inline %s settings and refreshes models through authenticated common commands', async tool => {
  const h = await harness(tool, '127.0.0.2', { trustedNetworks: [] }); const id = (await h.service.list())[0]!.id;
  expect((await h.request('/api/sessions/' + id + '/settings')).status).toBe(401); await h.login();
  const response = await h.request('/api/sessions/' + id + '/settings'); expect(response.status).toBe(200);
  const elements = flatten((await response.json() as WebControlResult).elements);
  const save = elements.find(e => e.kind === 'button' && e.command === 'config.submit')!;
  const refresh = elements.find(e => e.kind === 'button' && e.command === 'config.models.0')!;
  expect(save).toBeDefined(); expect(refresh).toBeDefined();
  expect(elements.find(e => e.kind === 'select' && e.name === 'reasoning_effort')).toBeDefined();
  if (refresh.kind !== 'button') throw Error('refresh');
  const field = tool === 'codex' ? 'session_model' : 'model';
  const refreshed = await h.request('/api/sessions/' + id + '/control', { action: refresh.action, values: { [field]: 'default', reasoning_effort: 'high' } });
  expect(refreshed.status).toBe(200);
  expect(flatten((await refreshed.json() as WebControlResult).elements)).toContainEqual(expect.objectContaining({ kind: 'select', name: field }));
  expect(h.provider.setModel).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled(); expect(h.calls).toHaveLength(0);
});

it('writes the Codex model only when an existing session explicitly selects one', async () => {
  const h = await harness('codex');
  h.bindings.set('oc_group', { ...h.bindings.get('oc_group')!, model: 'gpt-6.1-sol' });
  vi.spyOn(h.client, 'models').mockResolvedValue([{ value: 'gpt-6.1-sol', label: 'GPT 6.1 Sol' }]);
  const id = (await h.service.list())[0]!.id;
  const open = async () => {
    const initial = flatten((await h.service.control(id, 'config')).elements);
    const refresh = initial.find(e => e.kind === 'button' && e.command === 'config.models.0');
    if (refresh?.kind !== 'button') throw Error('missing refresh action');
    const fields = flatten((await h.service.control(id, refresh.action)).elements);
    const save = fields.find(e => e.kind === 'button' && e.command === 'config.submit');
    if (save?.kind !== 'button') throw Error('missing save action');
    return { fields, save: save.action };
  };
  const form = await open();
  expect(form.fields).toContainEqual(expect.objectContaining({
    name: 'session_model', value: 'default',
    options: expect.arrayContaining([
      { value: 'default', text: '沿用会话当前模型' },
      { value: 'gpt-6.1-sol', text: 'GPT 6.1 Sol' },
    ]),
  }));
  await h.service.control(id, form.save, { session_model: 'default', max_concurrent_runs: '8' });
  expect(h.provider.setModel).not.toHaveBeenCalled();

  const changed = await h.service.control(id, (await open()).save, { session_model: 'gpt-6.1-sol' });
  expect(JSON.stringify(changed)).toContain('GPT 6.1 Sol');
  expect(h.provider.setModel).toHaveBeenCalledTimes(1);
  expect(h.provider.setModel).toHaveBeenCalledWith('native', 'gpt-6.1-sol');
  await h.service.control(id, (await open()).save, { max_concurrent_runs: '9' });
  expect(h.provider.setModel).toHaveBeenCalledTimes(1);
});

it('serves exact Feishu control PNGs from same-origin URLs under the existing image security policy', async () => {
  const h = await harness();
  for (const [action, encoded] of Object.entries({ stop: RUN_BUTTON_IMAGES.stop, refresh: RUN_BUTTON_IMAGES.refresh,
    config: RUN_BUTTON_IMAGES.config, fork: RUN_BUTTON_IMAGES.fork, finish: RUN_BUTTON_IMAGES.finish, 'stop-completed': COMPLETED_STOP_IMAGE })) {
    const response = await h.request('/assets/run-controls/' + action + '.png');
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-security-policy')).toContain("img-src 'self';");
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from(encoded, 'base64'))).toBe(true);
  }
  expect((await h.request('/assets/run-controls/unknown.png')).status).toBe(404);
});

it('warns that Pi archive deletes history and confirms deletion through the worker before closing the route', async () => {
  const h = await harness('pi', '127.0.0.1', {}, true, 'delete'), id = (await h.service.list())[0]!.id;
  const confirmation = await h.service.control(id, 'finish');
  expect(JSON.stringify(confirmation)).toContain('归档会删除');expect(JSON.stringify(confirmation)).not.toContain('历史保留');
  const archive = flatten(confirmation.elements).find(e => e.kind === 'button' && e.text === '归档')!;
  if (archive.kind !== 'button') throw Error('archive');
  await h.service.control(id, archive.action);
  expect(h.provider.archive).toHaveBeenCalledWith('native');expect(await h.client.listSessions()).toEqual([]);
  expect(h.bindings.isArchived('pi', h.client.sourceId, 'native')).toBe(true);
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.bindings[0]).toMatchObject({sessionState:'archived',archiveEffect:'delete',canDissolve:true});
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('opens the fixed %s archive menu without worker reads and revalidates confirmation', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  const health = vi.spyOn(h.client, 'health').mockRejectedValue(Error('worker offline'));
  const models = vi.spyOn(h.client, 'models').mockRejectedValue(Error('worker offline'));
  const sessions = vi.spyOn(h.client, 'listSessions').mockRejectedValue(Error('worker offline'));
  const conversation = vi.spyOn(h.client, 'conversation').mockRejectedValue(Error('worker offline'));
  const confirmation = flatten((await h.service.control(id, 'finish')).elements);
  expect(confirmation.filter(e => e.kind === 'button').map(e => e.text)).toEqual(['归档', '归档并解散群']);
  for (const spy of [health, models, sessions, conversation]) expect(spy).not.toHaveBeenCalled();
  expect(h.provider.archive).not.toHaveBeenCalled();
  const archive = confirmation.find(e => e.kind === 'button' && e.text === '归档')!;
  if (archive.kind !== 'button') throw Error('archive');
  await expect(h.service.control(id, archive.action)).rejects.toMatchObject({ status: 503 });
  expect(health).toHaveBeenCalled(); expect(h.provider.archive).not.toHaveBeenCalled();
});

it('uses historical execution details in the shared status format and freezes completed snapshot clocks', async () => {
  const h = await harness(), id = (await h.service.list())[0]!.id;
  const state = h.conversation.turns[0]!.state;
  Object.assign(state, { execution: { model: 'old-model', reasoningEffort: 'high' },
    runtime: { startedAtMs: 1000, checkedAtMs: 61000, lastActivityAtMs: 61000, processRunning: false } });
  h.controls.profileConfig.preferences.model = 'new-model';
  const first = (await h.service.read(id)).turns[0]!;
  expect(first).toMatchObject({ statusColor: 'green' });
  expect(first.statusText).toContain('✅ 已完成 · 用时 1分');
  expect(first.statusText).toContain('项目 project · old-model · high');
  expect(first.statusText).not.toContain('new-model');
  state.runtime!.checkedAtMs += 60000; state.runtime!.lastActivityAtMs += 60000;
  expect((await h.service.read(id)).turns[0]!.statusText).toBe(first.statusText);
  state.terminal = 'running'; state.footer = 'streaming';
  expect((await h.service.read(id)).turns[0]).toMatchObject({ statusColor: 'blue', statusText: expect.stringContaining('运行中 · 正在输出') });
  state.terminal = 'interrupted';
  expect((await h.service.read(id)).turns[0]).toMatchObject({ statusColor: 'red', statusText: expect.stringContaining('⏹ 已中断') });
});

it.each(['token', 'password'] as const)('preserves %s credentials and browser login across server redeployment while persisting logout', async kind => {
  const h = await harness('kilo', '127.0.0.2', { trustedNetworks: [] });
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.passwordHash = await webPasswordHash('restart-test-password'); await writeFile(h.configPath, JSON.stringify(cfg));
  const credentialsBefore = await readFile(h.configPath, 'utf8');
  const login = await h.request('/api/login', { secret: kind === 'token' ? h.secret : 'restart-test-password' });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const token = cookie.split('=')[1]!;
  const path = join(h.dir, 'web-sessions.json'), stored = await readFile(path, 'utf8');
  expect(stored).not.toContain(token); expect(stored).not.toContain(h.secret); expect(stored).not.toContain('restart-test-password');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await h.web.close();
  const next = (await startBridgeWeb({ configPath: h.configPath, service: h.service }))!; cleanups.push(() => next.close());
  expect(await readFile(h.configPath, 'utf8')).toBe(credentialsBefore);
  expect((await h.request('/api/sessions', undefined, { Cookie: cookie })).status).toBe(200);
  expect((await h.request('/api/sessions', undefined, { Authorization: 'Bearer ' + h.secret })).status).toBe(200);
  expect((await h.request('/api/logout', {}, { Cookie: cookie })).status).toBe(200);
  await next.close();
  const third = (await startBridgeWeb({ configPath: h.configPath, service: h.service }))!; cleanups.push(() => third.close());
  expect((await h.request('/api/sessions', undefined, { Cookie: cookie })).status).toBe(401);
  expect((await h.request('/api/login', { secret: kind === 'token' ? h.secret : 'restart-test-password' })).status).toBe(200);
});

it.each(['expiry', 'owner', 'password', 'access'] as const)('rejects a persisted login after %s changes across restart', async change => {
  const h = await harness('kilo', '127.0.0.2', { trustedNetworks: [] });
  const login = await h.request('/api/login', { secret: h.secret });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  await h.web.close();
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  if (change === 'owner') h.controls.botOwnerId = 'ou_new_owner';
  if (change === 'password') cfg.passwordHash = await webPasswordHash('changed-password');
  if (change === 'access') cfg.trustedNetworks = ['10.0.0.0/8'];
  await writeFile(h.configPath, JSON.stringify(cfg));
  const clock = change === 'expiry' ? vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 24 * 60 * 60_000) : undefined;
  try {
    const next = (await startBridgeWeb({ configPath: h.configPath, service: h.service }))!; cleanups.push(() => next.close());
    expect((await h.request('/api/sessions', undefined, { Cookie: cookie })).status).toBe(401);
  } finally { clock?.mockRestore(); }
});

it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('opens %s settings from persistent models without worker reads, including when offline', async tool => {
  const h = await harness(tool), id = (await h.service.list())[0]!.id;
  const field = tool === 'codex' ? 'session_model' : 'model';
  const models = vi.spyOn(h.client, 'models').mockResolvedValue([{ value: 'provider/first', label: 'First' }]);
  const open = flatten((await h.service.control(id, 'config')).elements);
  expect(models).not.toHaveBeenCalled();
  const refresh = open.find(e => e.kind === 'button' && e.command === 'config.models.0')!;
  if (refresh.kind !== 'button') throw Error('refresh');
  const refreshed = flatten((await h.service.control(id, refresh.action)).elements);
  expect(models).toHaveBeenCalledOnce();
  expect(refreshed.find(e => e.kind === 'select' && e.name === field)).toMatchObject({ options: expect.arrayContaining([{ value: 'provider/first', text: 'First' }]) });
  const health = vi.spyOn(h.client, 'health').mockRejectedValue(Error('offline'));
  const roster = vi.spyOn(h.client, 'listSessions').mockRejectedValue(Error('offline'));
  const conversation = vi.spyOn(h.client, 'conversation').mockRejectedValue(Error('offline'));
  const reasoning = vi.spyOn(h.client, 'readReasoning').mockRejectedValue(Error('offline'));
  models.mockClear(); models.mockRejectedValue(Error('offline'));
  const restarted = h.makeService(); await restarted.load();
  const cached = flatten((await restarted.control(id, 'config')).elements);
  expect(cached.find(e => e.kind === 'select' && e.name === field)).toMatchObject({ options: expect.arrayContaining([{ value: 'provider/first', text: 'First' }]) });
  for (const spy of [models, health, roster, conversation, reasoning]) expect(spy).not.toHaveBeenCalled();
});


it('removes only confirmed closed shared groups with archived sources and persists cleanup without removing peer groups', async () => {
  const h = await harness(); await h.replies.stop(); const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  const original = h.catalog.entries().find(r => r.scopeId === 'oc_group')!;
  h.catalog.upsertActive({ ...original, scopeId: 'oc_shared', sessionId: 'previous' });
  await groups.prepareScope('oc_shared', { ...original, scopeId: 'oc_shared' });
  h.catalog.upsertActive({ ...original, scopeId: 'oc_shared:topic' });
  h.sessions.set('oc_shared:topic', 'native', h.dir); h.workspaces.setCwd('oc_shared:topic', h.dir);
  const chatGet = vi.mocked(h.channel.rawClient.im.v1.chat.get);
  chatGet.mockImplementation(async ({ path }: any) => path.chat_id === 'oc_shared'
    ? { code: 0, data: { name: '机器人已退出', chat_status: 'normal' } } as any
    : { code: 0, data: { name: '个人群', chat_mode: 'group', chat_status: 'normal' } } as any);
  expect((await h.consoleService.snapshot(true)).sharedGroups).toHaveLength(1);
  h.native.archived = true;
  chatGet.mockImplementation(async ({ path }: any) => {
    if (path.chat_id === 'oc_shared') throw Error('temporary network failure');
    return { code: 0, data: { name: '个人群', chat_mode: 'group' } } as any;
  });
  expect((await h.consoleService.snapshot(true)).sharedGroups).toHaveLength(1);
  expect(groups.get('oc_shared')).toBeDefined();
  chatGet.mockImplementation(async ({ path }: any) => path.chat_id === 'oc_shared'
    ? { code: 0, data: { name: '群状态不完整', chat_status: 'normal' } } as any
    : { code: 0, data: { name: '个人群', chat_mode: 'group' } } as any);
  expect((await h.consoleService.snapshot(true)).sharedGroups).toHaveLength(1);
  expect(h.catalog.entries().some(r => r.scopeId === 'oc_shared')).toBe(true);
  chatGet.mockImplementation(async ({ path }: any) => path.chat_id === 'oc_shared'
    ? { code: 232011 } as any : { code: 0, data: { name: '个人群', chat_mode: 'group' } } as any);
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.sharedGroups).toEqual([]); expect(snapshot.summary.sharedGroups).toBe(0);
  expect(groups.get('oc_shared')).toBeUndefined(); expect(h.bindings.get('oc_shared')).toBeUndefined();
  expect(h.catalog.entries().filter(r => r.scopeId.split(':')[0] === 'oc_shared')).toEqual([]);
  expect(h.sessions.getRaw('oc_shared:topic')).toBeUndefined(); expect(h.workspaces.cwdFor('oc_shared:topic')).toBeUndefined();
  expect(h.bindings.get('oc_group')?.nativeId).toBe('native'); expect(h.provider.archive).not.toHaveBeenCalled();
  const stored = JSON.parse(await readFile(join(h.dir, 'managed-groups.json'), 'utf8'));
  expect(JSON.stringify(stored.groups)).not.toContain('oc_shared');
  const restored = new SessionCatalog(join(h.dir, 'catalog.json')); await restored.load();
  expect(restored.entries().filter(r => r.scopeId.split(':')[0] === 'oc_shared')).toEqual([]);
});

it('keeps a dissolved shared group off the console while its session is still live', async () => {
  const h = await harness(); await h.replies.stop();
  const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  expect((await h.consoleService.snapshot(true)).sharedGroups.map(g => g.chatId)).toEqual(['oc_shared']);
  await groups.closeDissolvedChat('oc_shared');
  const snapshot = await h.consoleService.snapshot(true);
  expect(snapshot.sharedGroups).toEqual([]); expect(snapshot.summary.sharedGroups).toBe(0);
  // The relationship is only hidden: a live session keeps its binding and its record.
  expect(groups.get('oc_shared')?.status).toBe('archived');
  expect(h.bindings.get('oc_shared')).toBeDefined();
});


it.each(['codex', 'claude', 'zcode', 'kilo', 'dsh', 'pi'] as const)('automatically reads source history when creating a fresh %s Web copy, returns recent sessions and omits read-button cards', async tool => {
  const h = await harness(tool); await h.replies.stop();
  h.native.cwd = h.dir; h.workspaces.setCwd('oc_group', h.dir);
  h.catalog.upsertActive({ ...h.catalog.entries().find(row => row.scopeId === 'oc_group')!, cwdRealpath: h.dir });
  h.channel.rawClient.im.v1.chat.create = vi.fn(async () => ({ code: 0, data: { chat_id: 'oc_copy' } })) as any;
  const history = join(h.dir, 'source-history.jsonl'); await writeFile(history, 'source history');
  h.controls.toolRegistry!.get(tool).sessions!.historyPointer = async () => ({ format: 'jsonl', path: history });
  const submit = vi.fn(async (msg: NormalizedMessage) => { await h.inbox.receive(msg.chatId, msg); });
  h.controls.submitMessage = submit;
  const id = (await h.service.list())[0]!.id;
  const menu = flatten((await h.service.control(id, 'fork')).elements);
  const create = menu.find(e => e.kind === 'button' && e.command === 'fork.to')!;
  if (create.kind !== 'button') throw Error('missing create');
  const values = { new_session_name: 'AA-web-2' };
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockImplementation(async ({ path }: any) => ({ code: 0,
    data: { name: path.chat_id === 'oc_copy' ? values.new_session_name : 'AA-web', chat_mode: 'group' } } as any));
  const response = await h.request('/api/sessions/' + id + '/control', { action: create.action, values });
  expect(response.status).toBe(200);
  const result = await response.json() as { sessions: WebSession[]; elements: WebControlElement[] };
  expect(h.bindings.get('oc_copy'), JSON.stringify(result.elements)).toBeDefined();
  const copy = result.sessions.find(row => row.scope === 'oc_copy')!;
  expect(copy).toMatchObject({ name: values.new_session_name, online: true });
  expect(copy.updatedAtMs).toBeGreaterThan(h.native.updatedAtMs);
  expect(copy.updatedAtMs).toBeGreaterThanOrEqual(h.bindings.get('oc_copy')!.createdAtMs!);
  expect(submit).toHaveBeenCalledOnce();
  const input = submit.mock.calls[0]![0]; expect(input).toMatchObject({ chatId: 'oc_copy', content: expect.stringContaining(history), threadId: undefined });
  expect(input.content).toContain('会话创建自'); expect(input.content).toContain('后续问题如有需要，可读取原会话。');
  expect(h.send).toHaveBeenCalledWith('oc_copy', { text: input.content }, {});
  expect(JSON.stringify(vi.mocked(h.channel.createCard).mock.calls)).not.toContain('fork.read');
  expect(JSON.stringify(result.elements)).not.toContain('读取原会话内容'); expect(h.provider.fork).not.toHaveBeenCalled();
  await h.request('/api/sessions/' + id + '/control', { action: create.action, values });
  expect(submit).toHaveBeenCalledOnce();
});


it('shows the copy notice the bridge sends itself when the job is keyed by the callback request id', async () => {
  const h = await harness('pi'); await h.replies.stop();
  const notice = "会话创建自 Codex 'ts_hmi/AA-imu驱动'。后续问题如有需要，可读取原会话。\n原会话记录：/home/pc/.codex/sessions/2026/10/27/rollout-2026-10-27T10-12-44-01a17b21.jsonl";
  await h.inbox.receive('oc_group', { messageId: 'om_notice', chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner', content: notice,
    resources: [], mentions: [], mentionedBot: true, mentionAll: false, rawContentType: 'card_action',
    raw: { bridgeCallbackId: 'copy-read-abc' }, createTime: Date.now() } as unknown as NormalizedMessage);
  const job = await h.client.submit({ requestKey: 'copy-notice', options: { ...h.options, sessionId: 'native', threadId: undefined,
    prompt: 'bridge policy prompt', delivery: { ...h.options.delivery!, messageIds: ['om_notice:callback:copy-read-abc'] } } });
  await h.inbox.reconcile(await h.client.list());
  h.conversation.turns.push({ id: 'copy-turn', input: notice, bridge: true, bridgeJobId: job.id, createdAtMs: Date.now(),
    state: reduce(initialState, { type: 'text', delta: '已读取原会话' }) } as unknown as (typeof h.conversation.turns)[number]);
  const id = (await h.service.list())[0]!.id;
  const view = await h.service.read(id);
  expect(view.turns.filter(turn => turn.id.startsWith('receipt:'))).toEqual([]);
  expect(view.turns.find(turn => turn.id === 'job:' + job.id)?.input).toBe(notice);
  expect(JSON.stringify(view.turns)).not.toContain('bridge policy prompt');
  h.finish();
});


it('falls back to the native turn text when a bridge-sent job has no matching receipt', async () => {
  const h = await harness('pi'); await h.replies.stop();
  const notice = "会话创建自 Codex 'ts_hmi/AA-imu驱动'。后续问题如有需要，可读取原会话。";
  const job = await h.client.submit({ requestKey: 'copy-notice-2', options: { ...h.options, sessionId: 'native', threadId: undefined,
    prompt: 'bridge policy prompt', delivery: { ...h.options.delivery!, messageIds: ['om_missing'] } } });
  h.conversation.turns.push({ id: 'copy-turn-2', input: notice, bridge: true, bridgeJobId: job.id, createdAtMs: Date.now(),
    state: reduce(initialState, { type: 'text', delta: '已读取原会话' }) } as unknown as (typeof h.conversation.turns)[number]);
  const id = (await h.service.list())[0]!.id;
  const view = await h.service.read(id);
  expect(view.turns.find(turn => turn.id === 'job:' + job.id)?.input).toBe(notice);
  expect(JSON.stringify(view.turns)).not.toContain('bridge policy prompt');
  h.finish();
});


it('keeps a native turn that only a bridge follow-up answer marked as bridge', async () => {
  const h = await harness('pi'); await h.replies.stop();
  await h.inbox.receive('oc_group', { messageId: 'om_first', chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner', content: '旧的群内提问',
    resources: [], mentions: [], mentionedBot: true, mentionAll: false, createTime: Date.now() } as unknown as NormalizedMessage);
  await h.client.submit({ requestKey: 'first-turn', options: { ...h.options, sessionId: 'native', threadId: undefined, prompt: 'bridge policy prompt',
    delivery: { ...h.options.delivery!, messageIds: ['om_first'] } } });
  // Codex flags a whole turn as bridge when the bridge submits an answer inside it, even though the
  // prompt came from the desktop; the Web must still show the turn's own text instead of dropping it.
  h.conversation.turns.push({ id: 'answered-native', input: '桌面提问', bridge: true, createdAtMs: Date.now() + 1000,
    state: reduce(initialState, { type: 'text', delta: '桌面回答' }) } as unknown as (typeof h.conversation.turns)[number]);
  const id = (await h.service.list())[0]!.id;
  const view = await h.service.read(id);
  expect(view.turns.some(turn => turn.id === 'native:answered-native' && turn.input === '桌面提问' && turn.answer === '桌面回答')).toBe(true);
  expect(JSON.stringify(view.turns)).not.toContain('bridge policy prompt');
  h.finish();
});


it('shows actual shared group and native session states without exposing archived entrance markers', async () => {
  const h = await harness(); await h.replies.stop(); const groups = await managedShared(h), row = groups.get('oc_shared')!;
  await groups.bindSession(row.chatId, row.ownerId, row.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  h.catalog.archiveScope('oc_shared', 'native');
  let group = (await h.consoleService.snapshot(true)).sharedGroups[0]!;
  expect(group).toMatchObject({ groupState: 'active', sessionState: 'active', sessionArchived: false });
  expect(group.issues).not.toContain('本群入口已归档');
  expect(h.catalog.isScopeArchived('oc_shared')).toBe(true);
  h.native.archived = true;
  group = (await h.consoleService.snapshot(true)).sharedGroups[0]!;
  expect(group).toMatchObject({ groupState: 'active', sessionState: 'archived' });
  h.native.archived = false;
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockImplementation(async ({ path }: any) => path.chat_id === 'oc_shared'
    ? { code: 232009 } as any : { code: 0, data: { name: '个人群', chat_mode: 'group' } } as any);
  // A dissolved group leaves no usable entrance, so the page drops it while its session is live.
  expect((await h.consoleService.snapshot(true)).sharedGroups).toEqual([]);
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockRejectedValue(Error('network unavailable'));
  vi.spyOn(h.client, 'health').mockRejectedValue(Error('worker offline'));
  group = (await h.consoleService.snapshot(true)).sharedGroups[0]!;
  expect(group.groupState).toBeUndefined(); expect(group.sessionState).toBeUndefined();
});


it('stores the optional shared-session prefix via authenticated Web settings and renames the shared source through its worker', async () => {
  const h = await harness(); await h.replies.stop(); const groups = await managedShared(h), group = groups.get('oc_shared')!;
  await groups.bindSession(group.chatId, group.ownerId, group.generation, { toolId: 'kilo', sourceId: h.client.sourceId, nativeId: 'native' }, async () => {});
  expect(await (await h.request('/api/settings')).json()).toEqual({ sharedSessionPrefix: false });
  expect((await h.request('/api/settings', { sharedSessionPrefix: 'true' })).status).toBe(400);
  const response = await h.request('/api/settings', { sharedSessionPrefix: true });
  expect(response.status).toBe(200); expect((await response.json() as { sharedSessionPrefix: boolean }).sharedSessionPrefix).toBe(true);
  expect(h.native.name).toBe('FF-web');
  expect(h.bindings.get('oc_group')!.name).toBe('FF-web');
  expect(groups.isActive('oc_shared')).toBe(true);
  expect((await h.consoleService.snapshot(true)).sharedTargets.some(row => row.name === 'FF-web')).toBe(true);
  await h.request('/api/settings', { sharedSessionPrefix: false }); expect(h.native.name).toBe('FF-web');
  expect(JSON.parse(await readFile(join(h.dir, 'managed-groups.json'), 'utf8')).sharedSessionPrefix).toBe(false);
  expect((await h.request('/api/settings', { sharedSessionPrefix: true }, { Origin: 'http://evil.test' })).status).toBe(403);
});

it('stores the console default model per tool and refuses values it cannot verify', async () => {
  const h = await harness('kilo'); await h.replies.stop();
  const noList = await (await h.request('/api/agent-defaults')).json() as { tools: Record<string, unknown>[] };
  expect(noList.tools).toHaveLength(1);
  expect(noList.tools[0]).toMatchObject({ tool: 'kilo', available: false });
  expect(noList.tools[0]).not.toHaveProperty('value');
  // An unverified default would be sent on every later run, so it is rejected;
  // this worker advertises no model capability, so no retry would ever help.
  const rejected = await h.request('/api/agent-defaults', { tool: 'kilo', value: 'a/one' });
  expect(rejected.status).toBe(400);
  expect(h.agentDefaults.get('kilo')).toBeUndefined();
  const models = vi.spyOn(h.client, 'models').mockResolvedValue([{ value: 'a/one', label: 'One', isDefault: true }, { value: 'a/two', label: 'Two' }]);
  const refreshed = await (await h.request('/api/agent-defaults/refresh', { tool: 'kilo' })).json() as { tools: Record<string, unknown>[] };
  expect(refreshed.tools[0]).toMatchObject({ tool: 'kilo', available: true, effective: 'a/one' });
  expect(models).toHaveBeenCalledOnce();
  expect((await h.request('/api/agent-defaults', { tool: 'codex', value: 'a/one' })).status).toBe(400);
  expect((await h.request('/api/agent-defaults', { tool: 'kilo', value: '-x' })).status).toBe(400);
  expect((await h.request('/api/agent-defaults', { tool: 'kilo', value: 'a three' })).status).toBe(400);
  expect((await h.request('/api/agent-defaults', { tool: 'kilo', value: 'missing/one' })).status).toBe(400);
  expect((await h.request('/api/agent-defaults', { tool: 'kilo' })).status).toBe(400);
  const saved = await (await h.request('/api/agent-defaults', { tool: 'kilo', value: 'a/two' })).json() as { tools: Record<string, unknown>[] };
  expect(saved.tools).toHaveLength(1); expect(saved.tools[0]).toMatchObject({ value: 'a/two' });
  expect(JSON.parse(await readFile(join(h.dir, 'agent-defaults.json'), 'utf8'))).toEqual({ version: 1, models: { kilo: 'a/two' } });
  expect(h.agentDefaults.get('kilo')).toBe('a/two');
  const cleared = await (await h.request('/api/agent-defaults', { tool: 'kilo', value: 'default' })).json() as { tools: Record<string, unknown>[] };
  expect(cleared.tools[0]).not.toHaveProperty('value');
  expect(h.agentDefaults.get('kilo')).toBeUndefined();
  expect((await h.request('/api/agent-defaults', { tool: 'kilo', value: 'a/two' }, { Origin: 'http://evil.test' })).status).toBe(403);
  expect((await h.request('/api/agent-defaults/refresh', { tool: 'kilo' }, { Origin: 'http://evil.test' })).status).toBe(403);
});

it('shares one re-list between two refreshes that overlap', async () => {
  const h = await harness('kilo'); await h.replies.stop();
  const slow = vi.spyOn(h.client, 'models').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 20)); return [{ value: 'a/one', label: 'One' }];
  });
  const [first, second] = await Promise.all([
    h.request('/api/agent-defaults/refresh', { tool: 'kilo' }),
    h.request('/api/agent-defaults/refresh', { tool: 'kilo' })]);
  expect(first.status).toBe(200); expect(second.status).toBe(200);
  expect(slow).toHaveBeenCalledOnce();
});

it('refuses to save a default while the model catalogue cannot be read', async () => {
  const h = await harness('kilo'); await h.replies.stop();
  vi.spyOn(h.client, 'models').mockRejectedValue(new Error('worker offline'));
  vi.spyOn(h.client, 'health').mockRejectedValue(new Error('worker offline'));
  // A transient read failure must never be stored: it would fail every later run.
  expect((await h.request('/api/agent-defaults', { tool: 'kilo', value: 'a/one' })).status).toBe(503);
  expect(h.agentDefaults.get('kilo')).toBeUndefined();
  await expect(stat(join(h.dir, 'agent-defaults.json'))).rejects.toThrow();
});

it('distinguishes idle submission from a blocked queue and preserves Web request identity across restart', async () => {
  const h = await harness(); await h.replies.stop(); h.pending.block('oc_group');
  const session = (await h.service.list())[0]!;
  const busy = await h.service.send(session.id, 'busy-request-123456', '确实排队');
  expect(busy.status).toBe('queued'); expect(busy.queuedMessages[0]!.requestIds).toEqual(['busy-request-123456']);
  await h.service.removeQueuedMessage(session.id, busy.queuedMessages[0]!.id);
  h.pending.unblock('oc_group');
  h.create.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_idle' } });
  h.enqueue.mockImplementationOnce(async msg => { await h.inbox.receive(msg.chatId, msg); return { queued: false }; });
  const idle = await h.service.send(session.id, 'idle-request-123456', '直接提交');
  expect(idle).toMatchObject({ status: 'submitted', queuedMessages: [] });
  const restored = h.makeService(); await restored.load();
  const view = await restored.read(session.id);
  expect(view.turns.find(t => t.input === '直接提交')).toMatchObject({ status: 'submitted', requestIds: ['idle-request-123456'] });
  expect(view.queuedMessages).toEqual([]);
  const repeated = await restored.send(session.id, 'idle-request-123456', '直接提交');
  expect(repeated.status).toBe('submitted'); expect(h.enqueue).toHaveBeenCalledTimes(2);
});

it('keeps a group renamed while an older listing was still reading it, even with a frozen clock', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  let release!: (value: unknown) => void;
  const slow = new Promise(resolve => { release = resolve; });
  let stalled = true;
  vi.mocked(h.channel.rawClient.im.v1.chat.get).mockImplementation((async () => {
    // The first read belongs to a listing that started before the rename.
    if (stalled) { stalled = false; return slow; }
    return { code: 0, data: { name: 'AA-旧名', chat_mode: 'group' } };
  }) as any);
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
  try {
    const restarted = h.makeService(); await restarted.load(); const listing = restarted.list();
    await vi.waitFor(() => expect(stalled).toBe(false));
    await restarted.rename(id, 'AA-新名');
    release({ code: 0, data: { name: 'AA-旧名', chat_mode: 'group' } });
    const stale = await listing; expect(stale.find(row => row.id === id)).toMatchObject({ name: 'AA-新名' });
    // The same clock tick produced both writes, so only a monotonic order can decide.
    expect((await restarted.list()).find(row => row.id === id)).toMatchObject({ name: 'AA-新名', online: true });
    expect(h.channel.rawClient.im.v1.chat.update).toHaveBeenCalledOnce();
  } finally { now.mockRestore(); }
});

it('returns a native fork in the control response instead of waiting for the next listing', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  h.native.cwd = h.dir; h.workspaces.setCwd('oc_group', h.dir);
  h.channel.rawClient.im.v1.chat.create = vi.fn(async () => ({ code: 0, data: { chat_id: 'oc_copy' } })) as any;
  configureGroupNotifications(h.channel, { appId: 'cli_test', ownerId: () => 'ou_owner' },
    vi.fn(async (args: string[]) => args[0] === 'auth' ? { appId: 'cli_test', identities: { user: { available: true, openId: 'ou_owner' } } } : { ok: true, identity: 'user', data: { invalid_ids: [] } }));
  const menu = flatten((await h.service.control(id, 'fork')).elements);
  const fork = menu.find(e => e.kind === 'button')!; if (fork.kind !== 'button') throw Error('copy');
  const result = (await h.service.control(id, fork.action, { new_session_name: 'AA-web自定义副本' })) as { sessions?: WebSession[] };
  expect(result.sessions?.find(row => row.scope === 'oc_copy')).toMatchObject({ online: true, canSend: true, name: 'AA-web自定义副本' });
});

it('stops a send as soon as the targeted read sees a native archive', async () => {
  const h = await harness('kilo'), id = (await h.service.list())[0]!.id;
  h.native.archived = true;
  await expect(h.service.send(id, 'archived-send-0001', '还在吗')).rejects.toMatchObject({ status: 404 });
  expect(h.enqueue).not.toHaveBeenCalled();
});
