import type { CardActionEvent } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import type { ChatModeCache } from '../../../src/bot/chat-mode-cache.js';
import { PendingQueue } from '../../../src/bot/pending-queue.js';
import { CallbackAuth } from '../../../src/card/callback-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { handleCardAction } from '../../../src/card/dispatcher.js';
import type { Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter, type FakeAgentRun } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

describe('signed card callback dispatch', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('opens the fixed archive menu without resolving the tool session', async () => {
    const h = await createHarness();
    h.controls.botOwnerId = 'ou_operator';
    const cwd = vi.spyOn(h.workspaces, 'cwdFor').mockImplementation(() => { throw Error('must not resolve session'); });
    await h.dispatch({ cmd: 'finish' });
    expect(cwd).not.toHaveBeenCalled();
    const cards = JSON.stringify(h.channel.sent);
    expect(cards).toContain('finish.archive'); expect(cards).toContain('finish.archive-dissolve');
    expect(h.agent.runs).toHaveLength(0);
  });

  it.each(['stop', 'panel.stop'])('preserves unsent worker intake after a %s card action', async cmd => {
    const h = await createHarness();
    h.pending.push('oc_group', { messageId: 'next', content: 'keep next' } as any);
    await h.dispatch({ cmd });
    expect(h.pending.cancel('oc_group').map(m => m.messageId)).toEqual(['next']);
  });

  it('routes a marked native stop without interrupting a later run when its ledger entry is unavailable', async () => {
    const h = await createHarness();
    const later = h.agent.run({ runId: 'later-worker', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', later);
    await h.dispatch({ cmd: 'stop', nativeMirror: true });
    expect(later.stopped).toBe(false);
    expect(JSON.stringify(h.channel.sent)).toContain('未停止其他任务');
  });

  it.each([true, false])('routes a recovered worker card stop without touching a later queued run (native stop=%s)', async result => {
    const h = await createHarness();
    const later = h.agent.run({ runId: 'later-worker', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', later);
    const stopMessage = vi.fn(async () => result), stopScope = vi.fn(async () => true);
    h.controls.workerReplySync = { runNow: async () => {}, stopScope,
      ownsRecoveredMessage: (scope, messageId) => scope === 'oc_group' && messageId === 'om_card', stopMessage };
    await h.dispatch({ cmd: 'stop' });
    expect(stopMessage).toHaveBeenCalledWith('oc_group', 'om_card');
    expect(stopScope).not.toHaveBeenCalled(); expect(later.stopped).toBe(false);
  });

  it('routes queue deletion to the exact message without dispatching input or stopping a run', async () => {
    const h = await createHarness();
    const later = h.agent.run({ runId: 'active-task', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', later);
    const remove = vi.fn(async () => true);
    h.controls.messageQueue = { list: () => [], remove };
    await h.dispatch({ cmd: 'queue.remove', arg: 'queue-token' });
    expect(remove).toHaveBeenCalledWith('oc_group', 'queue-token', 'ou_operator');
    expect(later.stopped).toBe(false); expect(h.pending.snapshot()).toEqual([]);
  });

  it('routes immediate execution to the queue without stopping the current run', async () => {
    const h = await createHarness();
    const active = h.agent.run({ runId: 'active-task', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', active);
    const steer = vi.fn(async () => true), remove = vi.fn(async () => true);
    h.controls.messageQueue = { list: () => [], remove, steer };
    await h.dispatch({ cmd: 'queue.steer', arg: 'current-queue-token' });
    expect(steer).toHaveBeenCalledWith('oc_group', 'current-queue-token', 'ou_operator');
    expect(remove).not.toHaveBeenCalled();
    expect(active.stopped).toBe(false);
    expect(h.pending.snapshot()).toEqual([]);
  });

  it('routes legacy form answers through the common worker handler to the live request without queueing or launching a run', async () => {
    const h = await createHarness();
    const handleAction = vi.fn(async () => {});
    h.controls.workerQuestions = { handleAction };
    await h.dispatch({ __codex_input: 'opaque-token' }, { q_0: '1' });
    expect(handleAction).toHaveBeenCalledWith('oc_group', 'om_card', 'opaque-token', { q_0: '1' });
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
    expect(h.agent.runs).toHaveLength(0);
  });

  it('checks group access before answering an interactive request', async () => {
    const h = await createHarness();
    h.controls.profileConfig.access.allowedChats = [];
    const handleAction = vi.fn(async () => {});
    h.controls.workerQuestions = { handleAction };
    await h.dispatch({ __codex_input: 'opaque-token' }, { q_0: '1' });
    expect(handleAction).not.toHaveBeenCalled();
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it.each(['__worker_input', '__codex_input'])('routes %s answers from active auxiliary groups without launching a run', async marker => {
    const h = await createHarness(), handleAction = vi.fn(async () => {});
    h.controls.auxiliary = { isAuxiliary: () => true, isActive: () => true, canStop: () => false } as unknown as Controls['auxiliary'];
    h.controls.workerQuestions = { handleAction };
    await h.dispatch({ [marker]: 'opaque-token' }, { custom_0: '平板上的重启按键' });
    expect(handleAction).toHaveBeenCalledWith('oc_group', 'om_card', 'opaque-token', { custom_0: '平板上的重启按键' });
    expect(h.agent.runs).toHaveLength(0); expect(h.pending.snapshot()).toEqual([]);
  });

  it('still rejects auxiliary answers after leaving the group and unrelated auxiliary controls', async () => {
    const h = await createHarness(), handleAction = vi.fn(async () => {});
    let active = false;
    h.controls.auxiliary = { isAuxiliary: () => true, isActive: () => active, canStop: () => false } as unknown as Controls['auxiliary'];
    h.controls.workerQuestions = { handleAction };
    await h.dispatch({ __worker_input: 'opaque-token' }, { custom_0: 'answer' });
    active = true;
    for (const cmd of ['config', 'finish', 'fork', 'unknown']) await h.dispatch({ cmd });
    expect(handleAction).not.toHaveBeenCalled(); expect(h.channel.sent).toHaveLength(0);
    expect(h.agent.runs).toHaveLength(0); expect(h.pending.snapshot()).toEqual([]);
  });

  it('runs built-in command callbacks only when the bridge token verifies', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      cmd: 'stop',
      __bridge_cb: true,
      bridge_token: h.token('stop'),
    });

    expect(activeRun.stopped).toBe(true);

    const deniedRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', deniedRun);
    await h.dispatch({
      cmd: 'stop',
      __bridge_cb: true,
      bridge_token: h.token('stop', { operatorOpenId: 'ou_other' }),
    });

    expect(deniedRun.stopped).toBe(false);
  });

  it('forwards signed bridge callbacks without leaking auth fields into the agent payload', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' });
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch(
      {
        __bridge_cb: true,
        bridge_token: h.token('agent_callback', { nonce: 'nonce-agent' }),
        choice: 'a',
      },
      { note: 'from form' },
    );

    const queued = h.pending.cancel('oc_group');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toBe('[card-click] {"choice":"a","form_value":{"note":"from form"}}');
    expect(queued[0]?.chatType).toBe('group');
  });

  it('drops legacy Claude callback markers before command dispatch', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      __claude_cb: true,
      cmd: 'stop',
    });

    expect(activeRun.stopped).toBe(false);
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('scopes topic-group callbacks by the carrier message thread_id', async () => {
    const h = await createHarness({ chatMode: 'topic' });
    // The dispatcher must read items[0].thread_id from the raw message get to
    // compose the `${chatId}:${threadId}` scope. A regression here (e.g. using
    // channel.fetchMessage, whose normalized shape drops thread_id) would fall
    // back to the bare chatId and route the click into the wrong session.
    h.channel.rawThreadIds.set('om_card', 'th_topic');
    h.activeRuns.register('oc_group:th_topic', h.agent.run({ runId: 'run-active', prompt: 'running' }));

    await h.dispatch({
      __bridge_cb: true,
      bridge_token: h.token('agent_callback', { nonce: 'nonce-topic', scope: 'oc_group:th_topic' }),
      choice: 'a',
    });

    expect(h.pending.cancel('oc_group')).toHaveLength(0);
    const queued = h.pending.cancel('oc_group:th_topic');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toBe('[card-click] {"choice":"a"}');
  });

  it('rejects bridge callbacks when callback auth is unavailable', async () => {
    const h = await createHarness({ callbackAuth: false });
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      __bridge_cb: true,
      choice: 'unsafe',
    });

    expect(activeRun.stopped).toBe(false);
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('dispatches model-page callbacks generated by the actual config card', async () => {
    const h = await createHarness();
    h.controls.botOwnerId = 'ou_operator';
    const listModels = vi.fn(async () => Array.from({ length: 160 }, (_, i) => ({ value: `native-${i}`, label: `Native ${i}` })));
    Object.assign(h.agent, { listModels });
    await h.dispatch({ cmd: 'config.models.0' });
    listModels.mockClear();
    const card = (h.channel.sent.at(-1)?.content as any).card;
    const buttons = card.body.elements.find((element: any) => element.tag === 'column_set').columns.map((column: any) => column.elements[0]);
    const next = buttons.find((button: any) => button.name === 'models_next');
    await h.dispatch(next.behaviors[0].value, undefined, 'om_fake_1');
    const page = JSON.stringify(h.channel.rawClient.requests.filter(request => request.method === 'cardkit.v1.card.update').at(-1)?.params);
    expect(page).toContain('native-159'); expect(page).not.toContain('"value":"native-0"');
    expect(listModels).not.toHaveBeenCalled();
    expect(h.channel.sent).toHaveLength(1); expect(h.agent.runs).toHaveLength(0);
  });

  it('redirects private-chat card actions to group creation', async () => {
    const h = await createHarness({ chatMode: 'p2p' });

    await h.dispatch({ cmd: 'status' });

    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('new_chat_form');
    expect(h.agent.runs).toHaveLength(0);
  });
});

type Harness = {
  tmp: TmpProfile;
  channel: FakeChannel;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  agent: FakeAgentAdapter;
  controls: Controls;
  pending: PendingQueue;
  auth: CallbackAuth;
  dispatch(value: Record<string, unknown>, formValue?: Record<string, unknown>, messageId?: string): Promise<void>;
  token(
    action: string,
    overrides?: { operatorOpenId?: string; nonce?: string; scope?: string },
  ): string;
};

async function createHarness(
  opts: { callbackAuth?: boolean; chatMode?: 'p2p' | 'group' | 'topic' } = {},
): Promise<Harness> {
  const tmp = await createTmpProfile('callback-dispatch-test-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(`${tmp.profile}/sessions.json`);
  const workspaces = new WorkspaceStore(`${tmp.profile}/workspaces.json`);
  const activeRuns = new ActiveRuns();
  const agent = new FakeAgentAdapter();
  const pending = new PendingQueue(60_000, () => {});
  const store = new CallbackNonceStore(`${tmp.profile}/callback-nonces.json`);
  const controls = {
    profile: 'claude',
    profileConfig: createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_operator'], allowedChats: ['oc_group'] },
    }),
    botOwnerId: 'ou_owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: `${tmp.profile}/config.json`,
    cfg: createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
      access: { allowedUsers: ['ou_operator'], allowedChats: ['oc_group'] },
    }),
    processId: 'proc-1',
  } satisfies Controls;
  let nonce = 'nonce-stop';
  const auth = new CallbackAuth({
    keys: [{ version: 1, secret: 'secret-1' }],
    nonceStore: store,
    now: () => 1000,
    createNonce: () => nonce,
  });
  const chatModeCache = {
    resolve: async () => opts.chatMode ?? 'group',
  } as unknown as ChatModeCache;
  cleanups.push(async () => {
    pending.cancelAll();
    await Promise.all([sessions.flush(), workspaces.flush(), store.flush()]);
    await tmp.cleanup();
  });

  return {
    tmp,
    channel,
    sessions,
    workspaces,
    activeRuns,
    agent,
    controls,
    pending,
    auth,
    token: (action, overrides = {}) => {
      nonce = overrides.nonce ?? `nonce-${action}`;
      return auth.sign({
        runId: 'run-active',
        scope: overrides.scope ?? 'oc_group',
        chatId: 'oc_group',
        operatorOpenId: overrides.operatorOpenId ?? 'ou_operator',
        action,
        policyFingerprint: 'fp-1',
        ttlMs: 60_000,
      });
    },
    dispatch: (value, formValue, messageId) =>
      handleCardAction({
        channel: channel as unknown as Parameters<typeof handleCardAction>[0]['channel'],
        evt: { ...cardEvent(value, formValue), ...(messageId ? { messageId } : {}) },
        sessions,
        workspaces,
        activeRuns,
        agent,
        controls,
        pending,
        chatModeCache,
        ...(opts.callbackAuth === false ? {} : { callbackAuth: auth }),
        callbackPolicyFingerprint: 'fp-1',
      }),
  };
}

function cardEvent(
  value: Record<string, unknown>,
  formValue?: Record<string, unknown>,
): CardActionEvent {
  return {
    action: { value },
    chatId: 'oc_group',
    messageId: 'om_card',
    operator: {
      openId: 'ou_operator',
      name: 'Operator',
    },
    raw: formValue ? { action: { form_value: formValue } } : undefined,
  } as unknown as CardActionEvent;
}
