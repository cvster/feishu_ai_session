import { ToolRegistry } from '../../../src/tools/types';
import { ToolBindingStore } from '../../../src/tools/bindings';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { tryHandleCommand, type CommandContext, type Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig, type ProfileConfig } from '../../../src/config/profile-schema.js';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store.js';
import { SessionStore } from '../../../src/session/store.js';
import { SessionCatalog, type SessionCatalogIdentity } from '../../../src/session/catalog.js';
import { PendingQueue } from '../../../src/bot/pending-queue';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { CodexThreadReader } from '../../../src/session/codex-thread-reader.js';
import { CodexSubmissionStore } from '../../../src/session/codex-submissions.js';
import { registerLiveRunCardRefresh } from '../../../src/card/run-refresh.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';
import { syncAaSessionGroupsOnce } from '../../../src/bot/aa-session-groups';
import { startSessionArchiveNotifications } from '../../../src/bot/session-archive-notifications';

interface RunOverrides {
  fromCardAction?: boolean;
  nativeMirrorAction?: boolean;
  messageId?: string;
  scope?: string;
  senderId?: string;
  chatId?: string;
  chatMode?: CommandContext['chatMode'];
  mentions?: NormalizedMessage['mentions'];
  formValue?: Record<string, unknown>;
  sessionCatalogIdentity?: SessionCatalogIdentity;
  dmGroupCreationOnly?: boolean;
  codexHistoryProvider?: CommandContext['codexHistoryProvider'];
  pending?: PendingQueue;
}

interface Harness {
  tmp: TmpProfile;
  channel: FakeChannel;
  sessions: SessionStore;
  sessionCatalog: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  agent: ReturnType<typeof createFakeAgent>;
  controls: Controls;
  run(content: string, overrides?: RunOverrides): Promise<boolean>;
}

const cleanups: Array<() => Promise<void>> = [];

describe('Bridge command contracts', () => {
  it('returns the original personal group even when the cached chat list is empty', async () => {
    const h = await createHarness(), binding = await personalTools(h);
    h.sessionCatalog.upsertActive({ scopeId: 'oc_existing', agentId: 'codex', sourceId: 'home', botAppId: 'app-id',
      cwdRealpath: h.tmp.workspace, policyFingerprint: 'existing', threadId: 'native-one' });
    h.controls.knownChats = [];
    await h.run('/panel sessions');
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.session-group');
    await h.run(`/panel session-group ${token}`);
    expect(h.channel.createdChats).toHaveLength(0); expect(lastMarkdown(h.channel)).toContain('oc_existing');
    expect(binding.personalOwner({ toolId: 'codex', sourceId: 'home', nativeId: 'native-one' })).toBe('oc_existing');
    await binding.flush();
  });

  it('allows a first personal workgroup when auxiliary groups already share the original session', async () => {
    const h = await createHarness(), bindings = await personalTools(h);
    const linkedSource = { toolId: 'codex' as const, sourceId: 'home', nativeId: 'native-one' };
    bindings.set('aux_shared', { ...linkedSource, linkedSource }); bindings.linkAuxiliary('oc_aux', 'aux_shared');
    h.sessionCatalog.upsertActive({ scopeId: 'oc_aux', agentId: 'codex', sourceId: 'home', botAppId: 'app-id',
      cwdRealpath: h.tmp.workspace, policyFingerprint: 'aux', threadId: 'native-one' });
    await h.run('/panel sessions');
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.session-group');
    await h.run(`/panel session-group ${token}`);
    expect(h.channel.createdChats).toHaveLength(1);
    expect(bindings.personalOwner(linkedSource)).toBe('oc_fake_1');
    expect(bindings.get('oc_aux')?.nativeId).toBe('native-one'); await bindings.flush();
  });

  it.each([false, true])('creates only one group for simultaneous manual creation and %s automatic scan', async automatic => {
    const h = await createHarness(), bindings = await personalTools(h);
    h.controls.profileConfig.access.allowedChats = ['*'];
    Object.assign(h.channel, { listChats: vi.fn(async () => []) });
    await h.run('/panel sessions');
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.session-group');
    const command = () => h.run(`/panel session-group ${token}`);
    await Promise.all([command(), automatic ? syncAaSessionGroupsOnce({
      channel: h.channel as unknown as Parameters<typeof syncAaSessionGroupsOnce>[0]['channel'],
      controls: h.controls, sessionCatalog: h.sessionCatalog, workspaces: h.workspaces, profileStateDir: h.tmp.profile,
    }) : command()]);
    expect(h.channel.createdChats).toHaveLength(1);
    expect(bindings.personalOwner({ toolId: 'codex', sourceId: 'home', nativeId: 'native-one' })).toBe('oc_fake_1');
    expect(h.sessionCatalog.entries().filter(row => row.status === 'active' && row.threadId === 'native-one')).toHaveLength(1);
    await bindings.flush();
  });

  it('rejects a resume into another personal group before interrupting or changing the current binding', async () => {
    const h = await createHarness(); h.controls.profileConfig.agentKind = 'codex';
    h.controls.profileConfig.codex = { binaryPath: 'codex' };
    const bindings = new ToolBindingStore(join(h.tmp.profile, 'bindings')); await bindings.load();
    bindings.enforcePersonalUniqueness(h.sessionCatalog, 'app-id', () => 'home'); h.controls.toolBindings = bindings;
    const identity = { scopeId: 'oc_current', agentId: 'codex' as const, cwdRealpath: h.tmp.workspace, policyFingerprint: 'p' };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'native-old', sourceId: 'home', botAppId: 'app-id' });
    h.sessionCatalog.upsertActive({ ...identity, scopeId: 'oc_other', threadId: 'native-taken', sourceId: 'home', botAppId: 'app-id' });
    const overrides = { scope: 'oc_current', chatId: 'oc_current', sessionCatalogIdentity: identity };
    await h.run('/resume', { ...overrides, codexHistoryProvider: async () => [{ threadId: 'native-taken', name: 'taken', preview: '',
      cwd: h.tmp.workspace, createdAtMs: 1, updatedAtMs: 2, source: 'appServer' }] });
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'resume.use');
    const interrupt = vi.spyOn(h.activeRuns, 'interrupt');
    await h.run(`/resume use ${token}`, { ...overrides, chatMode: 'group' });
    expect(lastMarkdown(h.channel)).toContain('oc_other'); expect(interrupt).not.toHaveBeenCalled();
    expect(h.sessionCatalog.activeFor(identity)?.threadId).toBe('native-old');
    expect(bindings.get('oc_current')?.nativeId).toBe('native-old'); await bindings.flush();
  });
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('switches /cd to any existing non-risk working directory', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'plain-workdir');
    const file = join(h.tmp.workspace, 'not-a-directory.txt');
    await mkdir(target, { recursive: true });
    await writeFile(file, 'not a directory', 'utf8');

    await expect(h.run('/cd relative')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('绝对路径');

    await expect(h.run(`/cd ${file}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('路径不是目录');

    await expect(h.run(`/cd ${target}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换 cwd');
    expect(lastMarkdown(h.channel)).not.toContain('允许访问目录');
    await expect(realpath(target)).resolves.toBe(h.workspaces.cwdFor('chat-1'));

    await expect(h.run(`/cd ${h.tmp.workspace}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换 cwd');
    await expect(realpath(h.tmp.workspace)).resolves.toBe(h.workspaces.cwdFor('chat-1'));
  });

  it('applies a working directory submitted from a setup card', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'card-workdir');
    await mkdir(target, { recursive: true });

    await expect(h.run('/cd form', { formValue: { cwd: target } })).resolves.toBe(true);

    expect(h.workspaces.cwdFor('chat-1')).toBe(await realpath(target));
    expect(lastMarkdown(h.channel)).toContain('已切换 cwd');
  });

  it('creates an allowed group and proactively sends a concise welcome card', async () => {
    const h = await createHarness();

    await expect(h.run('/new chat Payment Debug')).resolves.toBe(true);

    expect(h.channel.createdChats).toHaveLength(1);
    expect(h.channel.createdChats[0]?.options).toMatchObject({
      name: 'Payment Debug',
      inviteUserIds: ['ou-admin'],
    });
    const root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedChats).toContain('oc_fake_1');
    expect(h.workspaces.cwdFor('oc_fake_1')).toBe(await realpath(h.tmp.workspace));
    const proactive = h.channel.sent.find((message) => message.chatId === 'oc_fake_1');
    const welcomeCard = JSON.stringify(proactive?.content);
    expect(welcomeCard).not.toContain('workspace_setup_form');
    expect(welcomeCard).not.toContain('保存目录并开启新会话');
    expect(welcomeCard).toContain('发送第一条任务时会自动创建会话');
    expect(welcomeCard).toContain('@机器人 + 任务内容');
    expect(welcomeCard).toContain('finish');
    expect(welcomeCard).toContain('panel');
  });

  it('opens the creation form from a friendly DM phrase', async () => {
    const h = await createHarness();

    await expect(h.run('新建会话')).resolves.toBe(true);

    expect(h.channel.createdChats).toHaveLength(0);
    expect(JSON.stringify(lastContent(h.channel))).toContain('new_chat_form');
    expect(JSON.stringify(lastContent(h.channel))).toContain('new.chat.form');
    expect(JSON.stringify(lastContent(h.channel))).toContain('agent_kind');
    expect(JSON.stringify(lastContent(h.channel))).toContain('Claude Code');
  });

  it('opens the creation form from the configured bot menu text', async () => {
    const h = await createHarness();
    h.controls.knownChats = [
      { id: 'oc-existing-1', name: 'Codex任务1' },
      { id: 'oc-existing-2', name: 'Codex任务2' },
    ];

    await expect(h.run('新建群会话')).resolves.toBe(true);

    const content = JSON.stringify(lastContent(h.channel));
    expect(content).toContain('new_chat_form');
    expect(content).toContain('Codex任务3');
  });

  it('opens a click-first task panel from friendly menu text', async () => {
    const h = await createHarness();

    await expect(h.run('打开控制台')).resolves.toBe(true);

    const panel = JSON.stringify(lastContent(h.channel));
    expect(panel).toContain('Claude 任务控制台');
    expect(panel).toContain('panel.new');
    expect(panel).toContain('config');
    expect(panel).toContain('ws.list');
    expect(panel).toContain('new.chat.setup');
    expect(panel).toContain('panel.groups');
    expect(panel).toContain('panel.sessions');
  });

  it('creates a work group for an existing Codex session and archives it while retaining the group', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'codex';
    h.controls.profileConfig.codex = { binaryPath: 'codex', inheritCodexHome: true };
    const cwd = await realpath(h.tmp.workspace);
    const provider: NonNullable<CommandContext['codexHistoryProvider']> = async () => [
      {
        threadId: 'thread-existing',
        preview: 'Linux 驱动学习',
        name: 'Linux驱动学习',
        cwd,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_100_000,
        source: 'appServer',
      },
    ];

    await expect(h.run('/panel sessions', { codexHistoryProvider: provider })).resolves.toBe(true);
    const sessionsCard = JSON.stringify(lastContent(h.channel));
    expect(sessionsCard).toContain('为此会话建群');
    const sessionToken = extractActionToken(sessionsCard, 'panel.session-group');

    await expect(h.run(`/panel session-group ${sessionToken}`)).resolves.toBe(true);
    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'Linux驱动学习' });
    expect(h.workspaces.cwdFor('oc_fake_1')).toBe(cwd);
    const binding = h.sessionCatalog.entries().find(
      (entry) => entry.scopeId === 'oc_fake_1' && entry.status === 'active',
    );
    expect(binding?.threadId).toBe('thread-existing');
    expect(JSON.stringify(h.channel.sent.find((message) => message.chatId === 'oc_fake_1')?.content))
      .toContain('已绑定现有 Codex 会话');

    await expect(h.run('/panel groups')).resolves.toBe(true);
    const groupsCard = JSON.stringify(lastContent(h.channel));
    const groupToken = extractActionToken(groupsCard, 'panel.group');
    await h.run(`/panel group-finish ${groupToken}`);
    const groupConfirmation = JSON.stringify(lastContent(h.channel));
    expect(groupConfirmation.match(/"tag":"button"/g)).toHaveLength(2);
    expect(groupConfirmation).toContain('"type":"danger"');
    expect(groupConfirmation).toContain('归档并解散群');
    await expect(h.run(`/panel group-finish-confirm ${groupToken}`)).resolves.toBe(true);

    expect(h.agent.archivedThreads).toContain('thread-existing');
    expect(h.sessionCatalog.entries().find((entry) => entry.threadId === 'thread-existing')?.status)
      .toBe('archived');
    expect(h.channel.rawClient.requests).not.toContainEqual({
      method: 'im.v1.chat.delete',
      params: { path: { chat_id: 'oc_fake_1' } },
    });
    await h.run(`/panel session-group ${sessionToken}`);
    expect(h.channel.createdChats).toHaveLength(1);
    expect(lastMarkdown(h.channel)).toContain('会话已归档');
  });

  it('restricts production private chat to workspace-group creation', async () => {
    const h = await createHarness();

    await expect(
      h.run('帮我检查项目', { dmGroupCreationOnly: true }),
    ).resolves.toBe(true);
    let content = JSON.stringify(lastContent(h.channel));
    expect(content).toContain('new_chat_form');
    expect(content).toContain('私聊仅用于创建工作群');

    await expect(
      h.run('/status', { dmGroupCreationOnly: true }),
    ).resolves.toBe(true);
    content = JSON.stringify(lastContent(h.channel));
    expect(content).toContain('new_chat_form');
    expect(content).not.toContain('当前状态');

    await expect(
      h.run('/new chat setup', { dmGroupCreationOnly: true }),
    ).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).toContain('new.chat.form');
  });

  it('checks a cached creation card against external archives before creating a group', async () => {
    const h = await createHarness(); h.controls.profileConfig.agentKind = 'codex';
    h.controls.profileConfig.codex = { binaryPath: 'codex' };
    const cwd = await realpath(h.tmp.workspace);
    await h.run('/panel sessions', { codexHistoryProvider: async () => [{
      threadId: 'external-archive', name: '旧卡片', cwd, preview: '', source: 'appServer', createdAtMs: 1, updatedAtMs: 2,
    }] });
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.session-group');
    const tool = h.controls.toolRegistry!.get('codex'); const list = tool.listSessions; tool.listSessions = async () => (await list()).map(row => ({ ...row, archived: true }));
    await h.run(`/panel session-group ${token}`);
    expect(h.channel.createdChats).toEqual([]);
    expect(lastMarkdown(h.channel)).toContain('会话已归档');
  });

  it('cancels group creation if archive happens during the naming lookup', async () => {
    const h = await createHarness(); h.controls.profileConfig.agentKind = 'codex';
    h.controls.profileConfig.codex = { binaryPath: 'codex' };
    const cwd = await realpath(h.tmp.workspace);
    await h.run('/panel sessions', { codexHistoryProvider: async () => [{
      threadId: 'late-archive', name: '待建群', cwd, preview: '', source: 'appServer', createdAtMs: 1, updatedAtMs: 2,
    }] });
    const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.session-group');
    Object.assign(h.channel, { listChats: async () => { h.sessionCatalog.archiveCodexThread('late-archive'); return []; } });
    await h.run(`/panel session-group ${token}`);
    expect(h.channel.createdChats).toEqual([]); expect(lastMarkdown(h.channel)).toContain('会话已归档');
  });

  it('forks a non-AA session into its own group without rebinding the source', async () => {
    const h = await createHarness();
    const source = prepareForkSource(h);
    const forkThread = vi.fn(async () => ({ threadId: 'fork-non-aa', name: 'project (1)', cwd: source.cwdRealpath }));
    Object.assign(h.agent, { forkThread });
    await h.run('/fork same', { chatMode: 'group' });
    expect(forkThread).toHaveBeenCalledWith(source.threadId);
    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'project (1)' });
    expect(h.sessionCatalog.activeFor(source)?.threadId).toBe('source-thread');
    expect(h.sessionCatalog.entries().find((entry) => entry.scopeId === 'oc_fake_1')?.threadId).toBe('fork-non-aa');
    expect(h.agent.archivedThreads).toEqual([]);
  });

  it('copies a ZCode session into a new ZCode workgroup and retries group creation without copying twice', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'zcode';
    const bindings = new ToolBindingStore(join(h.tmp.profile, 'tool-bindings')); await bindings.load();
    h.controls.toolBindings = bindings;
    bindings.set('chat-1', { toolId: 'zcode', sourceId: 'source-zcode', nativeId: 'sess_original', nativeCreated: true });
    h.sessionCatalog.upsertActive({ scopeId: 'chat-1', agentId: 'zcode', cwdRealpath: h.tmp.workspace,
      policyFingerprint: 'p', sessionId: 'sess_original', sourceId: 'source-zcode', botAppId: 'app-id' });
    const tools = new ToolRegistry();
    const fork = vi.fn(async () => ({ nativeId: 'sess_child', name: 'AA-ZCode (1)', cwd: h.tmp.workspace }));
    tools.register({ id: 'zcode', label: 'ZCode', sourceId: 'source-zcode', agent: h.agent, listSessions: async () => [],
      sessions: { historyPointer: async () => undefined, rename: async () => {}, archive: async () => {}, fork } });
    h.controls.toolRegistry = tools;
    vi.spyOn(h.channel.rawClient.im.v1.chat, 'create').mockRejectedValueOnce(new Error('temporary group failure'));
    await h.run('/fork same', { chatMode: 'group' });
    expect(fork).toHaveBeenCalledWith('sess_original'); expect(lastMarkdown(h.channel)).toContain('建群尚未完成');
    await h.run('/fork same', { chatMode: 'group' });
    expect(fork).toHaveBeenCalledTimes(1);
    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'AA-ZCode (1)' });
    expect(bindings.get('oc_fake_1')).toMatchObject({ toolId: 'zcode', sourceId: 'source-zcode', nativeId: 'sess_child' });
    expect(h.sessionCatalog.entries().find(entry => entry.scopeId === 'chat-1' && entry.status === 'active')?.sessionId).toBe('sess_original');
    expect(h.sessionCatalog.entries().find(entry => entry.scopeId === 'oc_fake_1')).toMatchObject({ agentId: 'zcode', sessionId: 'sess_child' });
    await bindings.flush();
  });

  it('retries failed group creation without creating a second fork', async () => {
    const h = await createHarness();
    const source = prepareForkSource(h);
    const forkThread = vi.fn(async () => ({ threadId: 'fork-retry', name: 'retry (1)', cwd: source.cwdRealpath }));
    Object.assign(h.agent, { forkThread });
    vi.spyOn(h.channel.rawClient.im.v1.chat, 'create').mockRejectedValueOnce(new Error('network failed'));
    await h.run('/fork same', { chatMode: 'group' });
    expect(lastMarkdown(h.channel)).toContain('建群尚未完成');
    await h.run('/fork same', { chatMode: 'group' });
    expect(forkThread).toHaveBeenCalledTimes(1);
    expect(h.channel.createdChats).toHaveLength(1);
  });

  it('immediately creates an AA fork group while keeping the scanner paused through binding', async () => {
    const h = await createHarness();
    const source = prepareForkSource(h);
    let paused = false;
    h.controls.withAaSessionGroupSyncPaused = async (operation) => {
      paused = true;
      try { return await operation(); } finally { paused = false; }
    };
    const forkThread = vi.fn(async () => {
      expect(paused).toBe(true);
      return { threadId: 'fork-aa', name: 'AA-test (1)', cwd: source.cwdRealpath };
    });
    Object.assign(h.agent, { forkThread });
    const create = h.channel.rawClient.im.v1.chat.create;
    vi.spyOn(h.channel.rawClient.im.v1.chat, 'create').mockImplementation(async (input) => {
      expect(paused).toBe(true);
      return create(input);
    });
    await h.run('/fork same', { chatMode: 'group' });
    expect(forkThread).toHaveBeenCalledTimes(1);
    expect(h.channel.createdChats).toHaveLength(1);
    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'AA-test (1)' });
    expect(h.sessionCatalog.entries().find((entry) => entry.scopeId === 'oc_fake_1'))
      .toMatchObject({ threadId: 'fork-aa', recentTurnReplayCount: 3 });
    expect(lastMarkdown(h.channel)).toContain('绑定同名的新会话');
    expect(h.sessionCatalog.activeFor(source)?.threadId).toBe('source-thread');
    expect(paused).toBe(false);
  });

  it('keeps the exact fork title even if a same-name group exists and the title exceeds 48 characters', async () => {
    const h = await createHarness();
    const source = prepareForkSource(h);
    const name = `project-${'x'.repeat(50)} (2)`;
    h.controls.knownChats = [{ id: 'unrelated-group', name }];
    Object.assign(h.agent, { forkThread: vi.fn(async () => ({ threadId: 'fork-exact-title', name, cwd: source.cwdRealpath })) });
    await h.run('/fork same', { chatMode: 'group' });
    expect(h.channel.createdChats[0]?.options).toMatchObject({ name });
    expect(h.sessionCatalog.entries().find((entry) => entry.scopeId === 'oc_fake_1')?.threadId)
      .toBe('fork-exact-title');
    expect(h.sessionCatalog.activeFor(source)?.threadId).toBe('source-thread');
  });

  it('does not fork a group binding belonging to another bot', async () => {
    const h = await createHarness();
    const source = prepareForkSource(h);
    h.sessionCatalog.upsertActive({ ...source, botAppId: 'other-bot' });
    const forkThread = vi.fn();
    Object.assign(h.agent, { forkThread });
    await h.run('/fork same', { chatMode: 'group' });
    expect(forkThread).not.toHaveBeenCalled();
    expect(lastMarkdown(h.channel)).toContain('尚未绑定本机器人');
  });

  it('asks for confirmation before starting a new session from the panel', async () => {
    const h = await createHarness();
    h.sessions.set('chat-1', 'session-old', await realpath(h.tmp.workspace));

    await expect(h.run('/panel new')).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).toContain('panel.new-confirm');

    await expect(h.run('/panel new-confirm')).resolves.toBe(true);
    expect(h.sessions.getRaw('chat-1')).toBeUndefined();
    expect(h.workspaces.cwdFor('chat-1')).toBe(await realpath(h.tmp.workspace));
    expect(JSON.stringify(lastContent(h.channel))).toContain('Claude 任务控制台');
  });

  it('increments a submitted default name if that group already exists', async () => {
    const h = await createHarness();
    h.controls.knownChats = [
      { id: 'oc-existing-1', name: 'Codex任务1' },
      { id: 'oc-existing-2', name: 'Codex任务2' },
    ];

    await expect(
      h.run('/new chat form', {
        formValue: { group_name: 'Codex任务2', cwd: h.tmp.workspace },
      }),
    ).resolves.toBe(true);

    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'Codex任务3' });
  });

  it('creates a group from the creation card values', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'selected-project');
    await mkdir(target, { recursive: true });

    await expect(
      h.run('/new chat form', {
        formValue: { group_name: 'Selected Project', cwd: target },
      }),
    ).resolves.toBe(true);

    expect(h.channel.createdChats[0]?.options).toMatchObject({ name: 'Selected Project' });
    expect(h.workspaces.cwdFor('oc_fake_1')).toBe(await realpath(target));
  });

  it('offers two red archive choices and makes legacy confirm archive without dissolving', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'codex';
    const cwd = await realpath(h.tmp.workspace);
    const identity: SessionCatalogIdentity = {
      scopeId: 'chat-1',
      agentId: 'codex',
      cwdRealpath: cwd,
      policyFingerprint: 'policy-1',
    };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'thread-1' });
    h.sessions.set('chat-1', 'legacy-session', cwd);

    await expect(
      h.run('终止任务', { chatMode: 'group', senderId: 'ou-colleague' }),
    ).resolves.toBe(true);
    const confirmationCard = JSON.stringify(lastContent(h.channel));
    expect(confirmationCard).toContain('finish.archive');
    expect(confirmationCard).not.toContain('finish.confirm');
    const buttons = (lastContent(h.channel) as any).card.body.elements.filter((e: any) => e.tag === 'button');
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatchObject({ type: 'danger', text: { content: '归档' } });
    expect(buttons[1]).toMatchObject({ type: 'danger', text: { content: '归档并解散群' } });
    expect(h.channel.rawClient.requests).not.toContainEqual(
      expect.objectContaining({ method: 'im.v1.chat.delete' }),
    );

    await expect(
      h.run('/finish confirm', {
        chatMode: 'group',
        senderId: 'ou-colleague',
        sessionCatalogIdentity: identity,
      }),
    ).resolves.toBe(true);

    expect(h.agent.archivedThreads).toEqual(['thread-1']);
    expect(h.sessionCatalog.activeFor(identity)).toBeUndefined();
    expect(h.sessions.getRaw('chat-1')).toBeUndefined();
    expect(h.workspaces.cwdFor('chat-1')).toBe(cwd);
    expect(h.channel.rawClient.requests).not.toContainEqual({
      method: 'im.v1.chat.delete',
      params: { path: { chat_id: 'chat-1' } },
    });
  });

  it('never calls group deletion even when the bot lacks deletion permission', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'codex';
    const cwd = await realpath(h.tmp.workspace);
    const identity: SessionCatalogIdentity = {
      scopeId: 'chat-1', agentId: 'codex', cwdRealpath: cwd, policyFingerprint: 'policy-1',
    };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'thread-no-delete-permission' });
    vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete').mockRejectedValue({
      response: { data: { code: 232017, msg: 'No permission' } },
    });
    await h.run('/finish confirm', { chatMode: 'group', sessionCatalogIdentity: identity });
    expect(h.agent.archivedThreads).toEqual(['thread-no-delete-permission']);
    expect(h.sessionCatalog.activeFor(identity)).toBeUndefined();
    expect(h.workspaces.cwdFor('chat-1')).toBe(cwd);
    expect(lastMarkdown(h.channel)).toContain('Codex 会话已归档');
    expect(h.sessionCatalog.isScopeArchived('chat-1')).toBe(true);
    expect(lastMarkdown(h.channel)).toContain('群和会话历史已保留');
    expect(h.channel.rawClient.im.v1.chat.delete).not.toHaveBeenCalled();
  });

  it('archives before dissolving and durably removes only the target group routes', async () => {
    const h = await createHarness(), bindings = await personalTools(h);
    const chatId = 'oc_group', identity: SessionCatalogIdentity = { scopeId: chatId, agentId: 'codex', cwdRealpath: h.tmp.workspace, policyFingerprint: 'finish' };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'native-one', sourceId: 'home', botAppId: 'app-id' });
    bindings.set(chatId, { toolId: 'codex', sourceId: 'home', nativeId: 'native-one' });
    h.sessions.set(chatId, 'native-one', h.tmp.workspace); h.workspaces.setCwd(chatId, h.tmp.workspace);
    h.workspaces.setCwd(chatId + ':topic', h.tmp.workspace);
    h.controls.knownChats = [{ id: chatId, name: 'AA-one' }, { id: 'oc_other', name: 'other' }];
    h.controls.profileConfig.access.allowedChats = [chatId, 'oc_other'];
    await saveRootConfig(createRootConfig(h.controls.profile, h.controls.profileConfig), h.controls.configPath);
    const deletion = vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete').mockImplementation(async () => {
      expect(h.agent.archivedThreads).toEqual(['native-one']);
      expect(h.sessionCatalog.isScopeArchived(chatId)).toBe(true);
      expect(h.channel.sent.some(m => m.chatId === chatId && JSON.stringify(m.content).includes('正在解散群'))).toBe(true);
      return { code: 0, data: {} };
    });
    await h.run('/finish archive-dissolve', { chatId, chatMode: 'group', sessionCatalogIdentity: identity });
    expect(deletion).toHaveBeenCalledOnce(); expect(bindings.get(chatId)).toBeUndefined();
    expect(h.workspaces.cwdFor(chatId)).toBeUndefined(); expect(h.workspaces.cwdFor(chatId + ':topic')).toBeUndefined();
    expect(h.workspaces.cwdFor('chat-1')).toBeDefined(); expect(h.sessions.getRaw(chatId)).toBeUndefined();
    expect(h.controls.knownChats?.map(c => c.id)).toEqual(['oc_other']);
    expect((await loadRootConfig(h.controls.configPath))?.profiles[h.controls.profile]?.access.allowedChats).toEqual(['oc_other']);
    const restored = new SessionCatalog(join(h.tmp.profile, 'sessions.catalog.json')); await restored.load();
    expect(restored.isChatDissolved(chatId)).toBe(true); expect(restored.isAutoGroupSuppressed('codex', 'home', 'native-one')).toBe(true);
  });

  it('keeps the archived group route when Feishu denies dissolution', async () => {
    const h = await createHarness(), bindings = await personalTools(h);
    bindings.set('oc_group', { toolId: 'codex', sourceId: 'home', nativeId: 'native-one' });
    h.workspaces.setCwd('oc_group', h.tmp.workspace);
    vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete').mockResolvedValue({ code: 232017, msg: 'No permission' });
    await h.run('/finish archive-dissolve', { chatId: 'oc_group', chatMode: 'group' });
    expect(h.agent.archivedThreads).toEqual(['native-one']); expect(h.sessionCatalog.isScopeArchived('oc_group')).toBe(true);
    expect(h.sessionCatalog.isChatDissolved('oc_group')).toBe(false); expect(bindings.get('oc_group')).toBeDefined();
    expect(h.workspaces.cwdFor('oc_group')).toBe(h.tmp.workspace);
    expect(lastMarkdown(h.channel)).toContain('会话已归档，解散群失败'); expect(lastMarkdown(h.channel)).toContain('232017');
  });

  it('does not dissolve or archive local routes after native archival fails', async () => {
    const h = await createHarness(), bindings = await personalTools(h);
    bindings.set('oc_group', { toolId: 'codex', sourceId: 'home', nativeId: 'native-one' });
    h.controls.toolRegistry!.get('codex').sessions!.archive = async () => { throw new Error('native unavailable'); };
    const deletion = vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete');
    await h.run('/finish archive-dissolve', { chatId: 'oc_group', chatMode: 'group' });
    expect(deletion).not.toHaveBeenCalled(); expect(h.sessionCatalog.isScopeArchived('oc_group')).toBe(false);
    expect(bindings.isArchived('codex', 'home', 'native-one')).toBe(false); expect(lastMarkdown(h.channel)).toContain('会话归档失败');
  });

  it('rejects dissolution by a colleague before stopping or archiving', async () => {
    const h = await createHarness(); await personalTools(h);
    const deletion = vi.spyOn(h.channel.rawClient.im.v1.chat, 'delete');
    await h.run('/finish archive-dissolve', { chatId: 'oc_group', chatMode: 'group', senderId: 'ou-colleague' });
    expect(deletion).not.toHaveBeenCalled(); expect(h.agent.archivedThreads).toEqual([]);
    expect(h.sessionCatalog.isScopeArchived('oc_group')).toBe(false); expect(lastMarkdown(h.channel)).toContain('仅所有者或管理员');
  });

  it('dissolves a panel-selected group after archival and reports success to the requester', async () => {
    const h = await createHarness(); await personalTools(h);
    h.workspaces.setCwd('oc_group', h.tmp.workspace);
    h.controls.knownChats = [{ id: 'oc_group', name: 'AA-one' }];
    h.sessionCatalog.upsertActive({ scopeId: 'oc_group', agentId: 'codex', cwdRealpath: h.tmp.workspace, policyFingerprint: 'finish', threadId: 'native-one', sourceId: 'home', botAppId: 'app-id' });
    await h.run('/panel groups'); const token = extractActionToken(JSON.stringify(lastContent(h.channel)), 'panel.group');
    await h.run(`/panel group-finish ${token}`);
    expect(JSON.stringify(lastContent(h.channel))).toContain('panel.group-finish-dissolve');
    await h.run(`/panel group-finish-dissolve ${token}`);
    expect(h.agent.archivedThreads).toEqual(['native-one']); expect(h.sessionCatalog.isChatDissolved('oc_group')).toBe(true);
    expect(lastMarkdown(h.channel)).toContain('会话已归档并解散群'); expect(h.channel.sent.at(-1)?.chatId).toBe('chat-1');
  });

  it('can archive the Codex thread while retaining the group and workspace', async () => {
    const h = await createHarness();
    h.controls.profileConfig.agentKind = 'codex';
    const cwd = await realpath(h.tmp.workspace);
    const identity: SessionCatalogIdentity = {
      scopeId: 'chat-1',
      agentId: 'codex',
      cwdRealpath: cwd,
      policyFingerprint: 'policy-1',
    };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'thread-keep-group' });
    h.sessions.set('chat-1', 'legacy-session', cwd);

    await expect(
      h.run('/finish archive', { chatMode: 'group', sessionCatalogIdentity: identity }),
    ).resolves.toBe(true);

    expect(h.agent.archivedThreads).toEqual(['thread-keep-group']);
    expect(h.sessionCatalog.isScopeArchived('chat-1')).toBe(true);
    expect(lastMarkdown(h.channel)).not.toContain('下一条消息将开启新会话');
    expect(h.sessionCatalog.activeFor(identity)).toBeUndefined();
    expect(h.sessions.getRaw('chat-1')).toBeUndefined();
    expect(h.workspaces.cwdFor('chat-1')).toBe(cwd);
    expect(h.channel.rawClient.requests).not.toContainEqual(
      expect.objectContaining({ method: 'im.v1.chat.delete' }),
    );
    expect(lastMarkdown(h.channel)).toContain('群和会话历史已保留');
  });

  it.each([false, true])('sends one concise archive notification when finishing a bound personal group with a %s routed identity', async routed => {
    const h = await createHarness(), bindings = await personalTools(h);
    if (!routed) h.controls.toolRegistry!.get('codex').sessions = { nativeArchive: true, historyPointer: async () => undefined, rename: async () => {}, archive: id => h.agent.archiveThread!(id) };
    const identity: SessionCatalogIdentity = { scopeId: 'oc_group', agentId: 'codex', cwdRealpath: h.tmp.workspace, policyFingerprint: 'finish' };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'native-one', sourceId: 'home', botAppId: 'app-id' });
    const notifications = startSessionArchiveNotifications({ channel: h.channel as unknown as CommandContext['channel'],
      controls: h.controls, catalog: h.sessionCatalog, intervalMs: 60_000 });
    h.controls.sessionArchiveNotifications = notifications;
    try {
      await h.run('/finish archive', { chatId: 'oc_group', chatMode: 'group', sessionCatalogIdentity: identity });
      await notifications.flush(); await notifications.flush();
      const messages = h.channel.rawClient.requests.filter(r => r.method === 'im.v1.message.create');
      expect(messages).toHaveLength(1);
      expect(messages[0]?.params).toMatchObject({ data: { receive_id: 'oc_group', msg_type: 'interactive' } });
      const notice = JSON.parse((messages[0]!.params as any).data.content);
      expect(notice.body.elements[0].content).toBe('<at id=ou-owner></at> 会话已归档。');
      expect(notice.body.elements[1]).toMatchObject({ type: 'danger', text: { content: '解散群' },
        behaviors: [{ value: { cmd: 'archive-group.confirm' } }] });
      expect(h.channel.sent.filter(m => JSON.stringify(m.content).includes('群和会话历史已保留'))).toEqual([]);
      if (!routed) expect(h.agent.archivedThreads).toEqual(['native-one']);
    } finally { await notifications.stop(); await bindings.flush(); }
  });

  it.each(['archive', 'archive-dissolve'])('dissolves a workgroup once with auto-dissolve enabled and /finish %s', async action => {
    const h = await createHarness(), bindings = await personalTools(h);
    h.controls.profileConfig.preferences.autoDissolveArchivedGroups = true;
    const identity: SessionCatalogIdentity = { scopeId: 'oc_group', agentId: 'codex', cwdRealpath: h.tmp.workspace, policyFingerprint: 'finish' };
    h.sessionCatalog.upsertActive({ ...identity, threadId: 'native-one', sourceId: 'home', botAppId: 'app-id' });
    const notifications = startSessionArchiveNotifications({ channel: h.channel as unknown as CommandContext['channel'],
      controls: h.controls, catalog: h.sessionCatalog, intervalMs: 60_000,
      cleanDissolvedGroup: async chatId => { h.sessionCatalog.markChatDissolved(chatId, []); } });
    h.controls.sessionArchiveNotifications = notifications;
    try {
      await h.run('/finish', { chatId: 'oc_group', chatMode: 'group' });
      const card = (lastContent(h.channel) as any).card;
      expect(card.body.elements.filter((e: any) => e.tag === 'button')).toMatchObject([
        { text: { content: '归档并解散群' }, behaviors: [{ value: { cmd: 'finish.archive' } }] },
      ]);
      await h.run(`/finish ${action}`, { chatId: 'oc_group', chatMode: 'group', sessionCatalogIdentity: identity });
      await notifications.flush();
      expect(h.sessionCatalog.isChatDissolved('oc_group')).toBe(true);
      expect(h.channel.rawClient.requests.filter(r => r.method === 'im.v1.chat.delete')).toHaveLength(1);
      expect(h.channel.rawClient.requests.filter(r => r.method === 'im.v1.message.create')).toHaveLength(0);
    } finally { await notifications.stop(); await bindings.flush(); }
  });

  it('persists group archival before the first session and cancels only that group queued input', async () => {
    const h = await createHarness(); h.controls.profileConfig.agentKind = 'codex';
    const queue = new PendingQueue(60_000, async () => {});
    for (const scope of ['chat-1', 'chat-1:topic', 'chat-other']) queue.push(scope, message('queued', { chatId: scope, senderId: 'ou-owner' }));
    try {
      await h.run('/finish archive', { chatMode: 'group', pending: queue });
      expect(h.sessionCatalog.isScopeArchived('chat-1')).toBe(true);
      expect(h.sessionCatalog.isScopeArchived('chat-1:topic')).toBe(true);
      expect(queue.snapshot().map(e => e.scope)).toEqual(['chat-other']);
      const restored = new SessionCatalog(join(h.tmp.profile, 'sessions.catalog.json')); await restored.load();
      expect(restored.isScopeArchived('chat-1')).toBe(true);
      expect(h.agent.archivedThreads).toEqual([]);
      expect(h.channel.rawClient.requests.some(r => r.method === 'im.v1.chat.delete')).toBe(false);
      expect(lastMarkdown(h.channel)).toContain('后续消息不再响应');
    } finally { queue.cancelAll(); }
  });

  it('scopes named workspaces by profile, scope, and owner', async () => {
    const h = await createHarness();
    const alternate = join(h.tmp.root, 'alternate');
    await mkdir(alternate, { recursive: true });

    h.workspaces.setCwd('chat-a', h.tmp.workspace);
    await expect(h.run('/ws save main', { scope: 'chat-a', chatId: 'chat-a' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('工作目录别名已保存');

    h.workspaces.setCwd('chat-b', alternate);
    await expect(h.run('/ws', { scope: 'chat-b', chatId: 'chat-b' })).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).not.toContain('main');

    await expect(h.run('/ws use main', { scope: 'chat-b', chatId: 'chat-b' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('未找到工作目录别名');
    expect(h.workspaces.cwdFor('chat-b')).toBe(alternate);
  });

  it('continues to support legacy unscoped workspace aliases', async () => {
    const h = await createHarness();
    const legacy = join(h.tmp.root, 'legacy-alias');
    await mkdir(legacy, { recursive: true });
    h.workspaces.saveNamed('legacy', legacy);

    await expect(h.run('/ws')).resolves.toBe(true);
    expect(JSON.stringify(lastContent(h.channel))).toContain('legacy');

    await expect(h.run('/ws use legacy')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换到 `legacy`');
    await expect(realpath(legacy)).resolves.toBe(h.workspaces.cwdFor('chat-1'));

    await expect(h.run('/ws remove legacy')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
    expect(h.workspaces.getNamed('legacy')).toBeUndefined();
  });

  it('removes scoped workspace aliases without deleting same-name legacy aliases', async () => {
    const h = await createHarness();
    const legacy = join(h.tmp.root, 'legacy-main');
    await mkdir(legacy, { recursive: true });
    h.workspaces.saveNamed('main', legacy);

    await expect(h.run('/ws save main')).resolves.toBe(true);
    await expect(h.run('/ws remove main')).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
    expect(h.workspaces.getNamed('main')).toBe(legacy);

    await expect(h.run('/ws use main')).resolves.toBe(true);
    await expect(realpath(legacy)).resolves.toBe(h.workspaces.cwdFor('chat-1'));
  });

  it('keeps directory commands admin-only', async () => {
    const h = await createHarness();

    await expect(h.run(`/cd ${h.tmp.workspace}`, { senderId: 'ou-not-admin' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');

    await expect(h.run('/ws save mine', { senderId: 'ou-not-admin' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('does not expose authorization root management commands', async () => {
    const h = await createHarness();
    const plain = join(h.tmp.root, 'plain-nongit');
    await mkdir(plain, { recursive: true });

    await expect(h.run(`/ws add ${plain} docs`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('用法');
    expect(lastMarkdown(h.channel)).not.toContain('允许访问目录');

    await expect(h.run(`/ws remove --root ${plain}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('未找到工作目录别名');
  });

  it('keeps /ws remove as alias removal by default', async () => {
    const h = await createHarness();

    await expect(h.run('/ws save main')).resolves.toBe(true);
    await expect(h.run('/ws remove main')).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('已删除工作目录别名');
  });

  it('shows workspace paths in group-visible workspace replies', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-client-name');
    await mkdir(target, { recursive: true });
    const targetRealpath = await realpath(target);

    await expect(h.run(`/cd ${target}`, { chatMode: 'group' })).resolves.toBe(true);
    await expect(h.run('/ws save client', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('client');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws save main', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('工作目录别名已保存');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws', { chatMode: 'group' })).resolves.toBe(true);
    const card = JSON.stringify(lastContent(h.channel));
    expect(card).toContain(jsonStringFragment(targetRealpath));
    expect(card).not.toContain('使用 $HOME');

    await expect(h.run('/ws use main', { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('已切换到 `main`');
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);
  });

  it('shows full workspace paths in p2p workspace replies', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-p2p-client');
    await mkdir(target, { recursive: true });
    const targetRealpath = await realpath(target);

    await expect(h.run(`/cd ${target}`)).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws save client')).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain(targetRealpath);

    await expect(h.run('/ws')).resolves.toBe(true);
    const card = JSON.stringify(lastContent(h.channel));
    expect(card).toContain(jsonStringFragment(targetRealpath));
  });

  it('shows invalid /cd paths in group-visible replies', async () => {
    const h = await createHarness();
    const file = join(h.tmp.root, 'sensitive-client-name', 'not-a-directory.txt');
    await mkdir(join(h.tmp.root, 'sensitive-client-name'), { recursive: true });
    await writeFile(file, 'not a directory', 'utf8');

    await expect(h.run(`/cd ${file}`, { chatMode: 'group' })).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('路径不是目录');
    expect(lastMarkdown(h.channel)).toContain(await realpath(file));
  });

  it('treats legacy document workspace commands as informational no-ops', async () => {
    const h = await createHarness();
    const target = join(h.tmp.root, 'sensitive-doc-root');
    await mkdir(target, { recursive: true });

    await expect(h.run(`/doc ws bind doc-token ${target}`, { chatMode: 'group' })).resolves.toBe(true);
    expect(lastMarkdown(h.channel)).toContain('不需要绑定工作区');
    expect(lastMarkdown(h.channel)).not.toContain(target);
  });

  it('keeps Claude resume history details out of group chats', async () => {
    const h = await createHarness();

    await expect(h.run('/resume', { chatMode: 'group' })).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('私聊');
    expect(lastMarkdown(h.channel)).not.toContain(h.tmp.workspace);
  });

  it('renders /status passively with policy and owner state', async () => {
    const h = await createHarness();

    await expect(h.run('/status')).resolves.toBe(true);

    expect(h.agent.runOptions).toHaveLength(0);
    const status = JSON.stringify(lastContent(h.channel));
    expect(status).toContain('Claude Code');
    expect(status).toContain('工作目录');
    expect(status).toContain('**session**');
    expect(status).toContain('(无)');
    expect(status).not.toContain('**conversation**');
    expect(status).toContain('access');
    expect(status).toContain('read-only');
    expect(status).not.toContain('bypassPermissions');
    expect(status).not.toContain('workspace-write/workspace-write');
    expect(status).toContain('owner');
    expect(status).toContain(jsonStringFragment(await realpath(h.tmp.workspace)));
  });

  it('uses /refresh as the button-friendly current-status alias', async () => {
    const h = await createHarness();

    await expect(h.run('/refresh', { chatMode: 'group' })).resolves.toBe(true);

    const status = JSON.stringify(lastContent(h.channel));
    expect(status).toContain('当前状态');
    expect(status).toContain('Claude Code');
  });

  it('refreshes a live clicked reply with no duplicate card', async () => {
    const h = await createHarness();
    const refresh = vi.fn(async () => {});
    const remove = registerLiveRunCardRefresh('om_live_reply', 'chat-1', refresh);
    try {
      await h.run('/refresh', { chatMode: 'group', fromCardAction: true, messageId: 'om_live_reply' });
      expect(refresh).toHaveBeenCalledOnce();
      expect(h.channel.sent).toHaveLength(0);
      expect(h.channel.rawClient.requests).toHaveLength(0);
    } finally { remove(); }
  });

  it('delegates mirrored refresh to its original CardKit sequence owner', async () => {
    const h = await createHarness();
    h.controls.refreshMirroredRunCard = vi.fn(async () => true);
    await h.run('/refresh', { chatMode: 'group', fromCardAction: true, messageId: 'om_mirrored_reply' });
    expect(h.controls.refreshMirroredRunCard).toHaveBeenCalledWith('chat-1', 'om_mirrored_reply');
    expect(h.channel.sent).toHaveLength(0);
  });

  it('updates pre-restart bridge cards in place, retaining typed refresh behavior', async () => {
    const h = await createHarness();
    prepareForkSource(h);
    h.controls.refreshMirroredRunCard = async (scope, messageId) => { await h.channel.updateCard(messageId, { answer: 'fresh answer' }); return true; };
    try {
      await h.run('/refresh', { chatMode: 'group', fromCardAction: true, messageId: 'om_old_reply' });
      expect(h.channel.sent).toHaveLength(0);
      expect(h.channel.rawClient.requests.at(-1)).toMatchObject({
        method: 'im.v1.message.patch', params: { messageId: 'om_old_reply' },
      });
      expect(JSON.stringify(h.channel.rawClient.requests.at(-1))).toContain('fresh answer');
    } finally { h.controls.refreshMirroredRunCard = undefined; }
  });

  it('never falls back to a duplicate card after refresh delivery failure', async () => {
    const h = await createHarness();
    prepareForkSource(h);
    h.controls.refreshMirroredRunCard = async (scope, messageId) => { await h.channel.updateCard(messageId, {}); return true; };
    vi.spyOn(h.channel, 'updateCard').mockRejectedValue(new Error('timeout'));
    try {
      await h.run('/refresh', { chatMode: 'group', fromCardAction: true, messageId: 'om_old_reply' });
      expect(h.channel.sent).toHaveLength(1);
      expect(lastMarkdown(h.channel)).toContain('原卡片已保留');
      expect(h.channel.sent.some((message) => 'card' in (message.content as object))).toBe(false);
    } finally { h.controls.refreshMirroredRunCard = undefined; }
  });

  it('shows workspace paths in group-visible /status replies', async () => {
    const h = await createHarness();

    await expect(h.run('/status', { chatMode: 'group' })).resolves.toBe(true);

    const status = JSON.stringify(lastContent(h.channel));
    expect(status).toContain(jsonStringFragment(await realpath(h.tmp.workspace)));
    expect(status).toContain('chat-1');
  });

  it('rejects admin-only commands for non owner/admin users', async () => {
    const h = await createHarness();

    await expect(
      h.run('/ps', { senderId: 'ou-not-admin' }),
    ).resolves.toBe(true);

    expect(lastMarkdown(h.channel)).toContain('仅管理员可用');
  });

  it('stops the current worker job while preserving pending intake', async () => {
    const h = await createHarness(), pending = new PendingQueue(60_000, () => {});
    pending.push('chat-1', message('next', { chatId: 'chat-1', senderId: 'ou-admin' }));
    const stopScope = vi.fn(async () => true);
    h.controls.workerRuntimes = new Map([['claude', { replies: { stopScope } } as any]]);
    try { await h.run('/stop', { chatMode: 'group', pending }); expect(stopScope).toHaveBeenCalledWith('chat-1'); expect(pending.snapshot()).toHaveLength(1); }
    finally { pending.cancelAll(); }
  });

  it('does not let a stale native card interrupt a later active worker task', async () => {
    const h = await createHarness();
    const stopScope = vi.fn(async () => false), workerStop = vi.fn(async () => true);
    h.controls.nativeReplySync = { ownsMessage: () => true, stopScope };
    h.controls.workerReplySync = { stopScope: workerStop } as any;
    const interrupt = vi.spyOn(h.activeRuns, 'interrupt');
    await h.run('/stop', { chatMode: 'group', fromCardAction: true, messageId: 'om_native_old' });
    expect(stopScope).toHaveBeenCalledWith('chat-1', 'om_native_old');
    expect(interrupt).not.toHaveBeenCalled(); expect(workerStop).not.toHaveBeenCalled();
    expect(lastMarkdown(h.channel)).toContain('未停止其他任务');
  });

  it('keeps a marked native stop isolated even after its delivery record expires', async () => {
    const h = await createHarness(), interrupt = vi.spyOn(h.activeRuns, 'interrupt');
    await h.run('/stop', { chatMode: 'group', fromCardAction: true, nativeMirrorAction: true, messageId: 'om_expired_native' });
    expect(interrupt).not.toHaveBeenCalled(); expect(lastMarkdown(h.channel)).toContain('未停止其他任务');
  });

  it('leaves unsent input intact when no worker stop target exists', async () => {
    const h = await createHarness(), pending = new PendingQueue(60_000, () => {});
    pending.push('chat-1', message('next', { chatId: 'chat-1', senderId: 'ou-admin' }));
    try { await h.run('/stop', { chatMode: 'group', pending }); expect(pending.snapshot()).toHaveLength(1); }
    finally { pending.cancelAll(); }
  });

  it('does not expose access allowlists through the Lark /config form', async () => {
    const h = await createHarness();

    await expect(h.run('/config')).resolves.toBe(true);

    const configCard = JSON.stringify(lastContent(h.channel));
    expect(configCard).not.toContain('allowed_users');
    expect(configCard).not.toContain('allowed_chats');
    expect(configCard).not.toContain('admins');
  });

  it('manages profile access lists through /invite and /remove', async () => {
    const h = await createHarness();

    await expect(
      h.run('/invite user @Alice', { mentions: [mention('ou-alice', 'Alice')] }),
    ).resolves.toBe(true);
    await expect(
      h.run('/invite admin @Bob', { mentions: [mention('ou-bob', 'Bob')] }),
    ).resolves.toBe(true);
    await expect(
      h.run('/invite group', {
        chatId: 'oc-group-1',
        scope: 'oc-group-1',
        chatMode: 'group',
      }),
    ).resolves.toBe(true);

    let root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedUsers).toContain('ou-alice');
    expect(root?.profiles.claude?.access.admins).toEqual(['ou-admin', 'ou-bob']);
    expect(root?.profiles.claude?.access.allowedChats).toContain('oc-group-1');
    expect(root?.profiles.claude?.preferences).not.toHaveProperty('access');

    await expect(
      h.run('/remove user @Alice', { mentions: [mention('ou-alice', 'Alice')] }),
    ).resolves.toBe(true);
    root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedUsers).not.toContain('ou-alice');
  });

  it('adds every known bot group through /invite all group', async () => {
    const h = await createHarness();
    h.controls.knownChats = [
      { id: 'oc-group-1', name: 'Group One' },
      { id: 'oc-group-2', name: 'Group Two' },
    ];

    await expect(h.run('/invite all group')).resolves.toBe(true);

    const root = await loadRootConfig(h.controls.configPath);
    expect(root?.profiles.claude?.access.allowedChats).toEqual(['oc-group-1', 'oc-group-2']);
  });
});

function prepareForkSource(h: Harness) {
  h.controls.profileConfig.agentKind = 'codex';
  h.controls.profileConfig.codex = { binaryPath: 'codex', inheritCodexHome: true };
  const source = {
    scopeId: 'chat-1', agentId: 'codex' as const, cwdRealpath: h.workspaces.cwdFor('chat-1')!,
    policyFingerprint: 'fork-policy', threadId: 'source-thread', botAppId: 'app-id',
  };
  h.sessionCatalog.upsertActive(source);
  return source;
}

async function createHarness(): Promise<Harness> {
  const tmp = await createTmpProfile('commands-v1-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const sessionCatalog = new SessionCatalog(join(tmp.profile, 'sessions.catalog.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const toolBindings = new ToolBindingStore(join(tmp.profile, 'tool-bindings.json')); await toolBindings.load();
  const activeRuns = new ActiveRuns();
  const agent = createFakeAgent();
  const workspaceRealpath = await realpath(tmp.workspace);
  const profileConfig = appConfig(workspaceRealpath);
  const configPath = join(tmp.root, 'config.json');
  await saveRootConfig(createRootConfig('claude', profileConfig), configPath);
  const controls = {
    profile: 'claude',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    ownerRefreshedAt: 1_700_000_000_000,
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath,
    cfg: profileConfig,
    processId: 'proc-1',
    toolRegistry: new ToolRegistry(), toolBindings,
  } satisfies Controls;
  controls.toolRegistry.register({ id: 'claude', label: 'Claude Code', sourceId: 'claude-home', agent: { id: 'claude', displayName: 'Claude Code', isAvailable: () => agent.isAvailable(), run: options => agent.run(options) }, listSessions: async () => [], sessions: { historyPointer: async () => undefined, rename: async () => {}, archive: async () => {} } });
  controls.toolRegistry.register({ id: 'codex', label: 'Codex', sourceId: 'home', agent: { id: 'codex', displayName: 'Codex', isAvailable: () => agent.isAvailable(), run: options => agent.run(options), forkThread: id => (agent as unknown as { forkThread(id: string): Promise<{ threadId: string; name: string; cwd: string }> }).forkThread(id) },
    listSessions: async () => [], sessions: { nativeArchive: true, historyPointer: async () => undefined, rename: async () => {}, archive: id => agent.archiveThread!(id) } });

  workspaces.setCwd('chat-1', workspaceRealpath);

  const run = (content: string, overrides: RunOverrides = {}): Promise<boolean> => {
    if (overrides.codexHistoryProvider) controls.toolRegistry.get('codex').listSessions = async () => (await overrides.codexHistoryProvider!({ binary: 'unused', profileStateDir: tmp.profile, limit: 100 })).map(row => ({ nativeId: row.threadId, name: row.name ?? row.preview, cwd: row.cwd, createdAtMs: row.createdAtMs, updatedAtMs: row.updatedAtMs, archived: sessionCatalog.isThreadArchived(row.threadId) || toolBindings.isArchived('codex', 'home', row.threadId) }));
    const chatId = overrides.chatId ?? 'chat-1';
    const scope = overrides.scope ?? chatId;
    return tryHandleCommand({
      channel: channel as unknown as CommandContext['channel'],
      msg: { ...message(content, {
        chatId,
        senderId: overrides.senderId ?? 'ou-admin',
        mentions: overrides.mentions ?? [],
      }), ...(overrides.messageId ? { messageId: overrides.messageId } : {}) },
      scope,
      chatMode: overrides.chatMode ?? 'p2p',
      sessions,
      sessionCatalog,
      sessionCatalogIdentity: overrides.sessionCatalogIdentity,
      workspaces,
      agent,
      activeRuns,
      pending: overrides.pending,
      controls,
      formValue: overrides.formValue,
      fromCardAction: overrides.fromCardAction,
      nativeMirrorAction: overrides.nativeMirrorAction,
      dmGroupCreationOnly: overrides.dmGroupCreationOnly,
      codexHistoryProvider: overrides.codexHistoryProvider,
    });
  };

  cleanups.push(async () => {
    await Promise.all([sessions.flush(), sessionCatalog.flush(), workspaces.flush(), toolBindings.flush()]);
    await tmp.cleanup();
  });

  return { tmp, channel, sessions, sessionCatalog, workspaces, activeRuns, agent, controls, run };
}

async function personalTools(h: Harness): Promise<ToolBindingStore> {
  h.controls.profileConfig.agentKind = 'codex'; h.controls.profileConfig.codex = { binaryPath: 'codex' };
  const bindings = new ToolBindingStore(join(h.tmp.profile, 'bindings'));
  await bindings.load(); bindings.enforcePersonalUniqueness(h.sessionCatalog, 'app-id', () => 'home');
  const registry = new ToolRegistry();
  registry.register({ id: 'codex', label: 'Codex', sourceId: 'home', agent: h.agent,
    listSessions: async () => [{ nativeId: 'native-one', name: 'AA-one', cwd: h.tmp.workspace, createdAtMs: 1, updatedAtMs: 2, archived: bindings.isArchived('codex', 'home', 'native-one') }],
    sessions: { nativeArchive: true, historyPointer: async () => undefined, rename: async () => {}, archive: id => h.agent.archiveThread!(id) } });
  h.controls.toolBindings = bindings; h.controls.toolRegistry = registry;
  return bindings;
}

function extractActionToken(cardJson: string, cmd: string): string {
  const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`"cmd":"${escaped}","arg":"([^"]+)"`).exec(cardJson);
  if (!match?.[1]) throw new Error(`missing action token for ${cmd}`);
  return match[1];
}

function appConfig(defaultWorkspace: string): ProfileConfig {
  const config = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'] },
    sandbox: { defaultMode: 'read-only', maxMode: 'workspace-write' },
    preferences: { maxConcurrentRuns: 2 },
  });
  config.workspaces.default = defaultWorkspace;
  return config;
}

function message(
  content: string,
  opts: {
    chatId: string;
    senderId: string;
    mentions?: NormalizedMessage['mentions'];
  },
): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 20)}`,
    chatId: opts.chatId,
    chatType: 'p2p',
    senderId: opts.senderId,
    senderName: 'User',
    content,
    resources: [],
    mentions: opts.mentions ?? [],
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}

function mention(openId: string, name: string): NonNullable<NormalizedMessage['mentions']>[number] {
  return {
    openId,
    name,
    isBot: false,
  } as NonNullable<NormalizedMessage['mentions']>[number];
}

function lastContent(channel: FakeChannel): Record<string, unknown> {
  const content = channel.sent.at(-1)?.content;
  expect(content).toBeTypeOf('object');
  return content as Record<string, unknown>;
}

function lastMarkdown(channel: FakeChannel): string {
  const content = lastContent(channel);
  expect(content.markdown).toBeTypeOf('string');
  return content.markdown as string;
}

function jsonStringFragment(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}
