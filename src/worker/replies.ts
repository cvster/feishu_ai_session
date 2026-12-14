import type { NativeConversationSnapshot, NativeConversationTurn } from '../agent/native-conversation';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { LarkChannel } from '@larksuite/channel';
import type { Controls } from '../commands';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { ActiveRuns, RunHandle } from '../bot/active-runs';
import { writeFileAtomic } from '../platform/atomic-write';
import { initialState, reduce, startRunRuntime, updateRunRuntime } from '../card/run-state';
import { restoreMessageBoundaries } from '../card/message-boundaries';
import { hasFoldedReplyPanel, renderCard, type RunCardRenderOptions } from '../card/run-renderer';
import { renderText } from '../card/text-renderer';
import { getMessageReplyMode, getShowToolCalls } from '../config/schema';
import { log } from '../core/logger';
import { PollHealth } from '../core/poll-health';
import { publishCards, checkSendWindow, deliveryUuid, sendDeliveryMessage, SendWindowExpiredError, type CardPart } from '../card/multipart';
import { notifyCompletion, type CompletionDelivery } from '../bot/completion-notification';
import { ReplyFolding, replyFoldKey } from '../card/reply-folding';
import { FeishuCardUpdateError } from '../card/transport';
import { DurableAgentAdapter } from './adapter';
import { isJobActive, isJobWaiting, type RunDelivery, type WorkerJob } from './protocol';
import { nativeSessionFields } from '../tools/definitions';
import { sharedJobPersonalScope, namedSharedMessages } from './shared-history';
import { messageRequestId } from './identity';
import {isWebScope} from '../web/routes';
import {executionBinding} from '../tools/execution-routes';

interface ReplyDelivery extends CompletionDelivery {
  parts?: CardPart[];
  mode: 'card' | 'markdown' | 'text';
  cardId?: string;
  messageId?: string;
  sequence: number;
  lastEvent: number;
  pushedAt: number;
  sendingSince?: number;
  finished?: boolean;
  controlsVersion?: number;
  textLayoutVersion?: number;
  auxiliaryPreviousReply?: boolean;
  replyFolded?: boolean;
  foldedPanel?: true;
  replyCompleted?: boolean;
  foldTrigger?: boolean;
  foldPredecessor?: string;
  foldPending?: boolean;
  foldNativeId?: string;
  foldExpired?: boolean;
  skipped?: boolean;
  pausedAt?: number;
  completionPausedAt?: number;
  inputMessageId?: string;
  inputSendingSince?: number;
  queueSignature?: string;
  nativeRecovery?: { turnId: string; signature?: string; finished?: boolean };
}
interface ReplyMirror { scope: string; key: string; input: string }
export interface WorkerRepliesDeps {
  canPublish?(): boolean;
  adapter: DurableAgentAdapter;
  channel: LarkChannel;
  controls: Controls;
  sessions: SessionStore;
  catalog: SessionCatalog;
  activeRuns: ActiveRuns;
  statePath: string;
  replyFolding?: ReplyFolding;
  intervalMs?: number;
  renderOptions?(job: WorkerJob): RunCardRenderOptions;
  onReady?(jobs: WorkerJob[]): Promise<void>;
}

/** Sole worker IM reply writer; reconstructs output from the worker journal. */
export async function startWorkerReplies(deps: WorkerRepliesDeps) {
  const folding = deps.replyFolding ?? new ReplyFolding();
  let deliveries: Record<string, ReplyDelivery> = {};
  // One bounded repair window on upgrade; subsequent restarts retain the same cutoff.
  let sharedMirrorSince = Date.now() - 2 * 60 * 60_000;
  try {
    const raw = JSON.parse(await readFile(deps.statePath, 'utf8'));
    if (raw.version !== 1 || !raw.deliveries || Array.isArray(raw.deliveries)) throw new Error('Invalid worker reply ledger');
    deliveries = raw.deliveries;
    if (Number.isFinite(raw.sharedMirrorSince)) sharedMirrorSince = raw.sharedMirrorSince;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const save = () => writeFileAtomic(deps.statePath, `${JSON.stringify({ version: 1, deliveries, sharedMirrorSince })}\n`, { mode: 0o600 });
  await save();
  const recovered = new Map<string, { handle: RunHandle; scope: string }>();
  // Only repair existing, recent deliveries; old history is not replayed on upgrade.
  const nativeCache = new Map<string, { at: number; value: Promise<NativeConversationSnapshot | undefined> }>();
  const refreshKeys = new Set<string>();
  const deliveryScopes = new Map<string, string>();
  const foldKey = (scope: string, nativeId: string) => replyFoldKey(scope, deps.adapter.id, deps.adapter.client.sourceId, nativeId);
  function observeFinished(key: string, job: WorkerJob, delivery: ReplyDelivery | undefined, completedNow = false): boolean {
    if (!delivery?.messageId || !(delivery.replyCompleted || delivery.finished) || delivery.skipped || delivery.pausedAt !== undefined) return false;
    const predecessor = folding.observe(key, { messageId: delivery.messageId,
      createdAt: job.queue?.dispatchedAt ?? job.createdAt, sentAt: delivery.sendingSince,
      triggersFold: delivery.foldTrigger, predecessor: delivery.foldPredecessor,
      folded: delivery.replyFolded || delivery.foldExpired || delivery.mode !== 'card' }, completedNow);
    if (predecessor) delivery.foldPredecessor = predecessor;
    return !delivery.replyFolded && !delivery.foldExpired && delivery.mode === 'card' &&
      (delivery.foldPending === true || folding.shouldFold(key, delivery.messageId));
  }
  async function nativeConversation(nativeId: string, force = false) {
    const cached = nativeCache.get(nativeId);
    if (!force && cached && Date.now() - cached.at < 15_000) return cached.value;
    const value = (async () => {
      if (!(await deps.adapter.client.health()).capabilities?.conversation) return undefined;
      return deps.adapter.client.conversation(nativeId);
    })().catch(() => undefined);
    nativeCache.set(nativeId, { at: Date.now(), value });
    return value;
  }
  async function recoveryTurn(job: WorkerJob, delivery: ReplyDelivery | undefined, nativeId: string, forceLayout = false): Promise<NativeConversationTurn | undefined> {
    if (!delivery?.messageId || (delivery.nativeRecovery?.finished && !forceLayout && !refreshKeys.has(job.id) && delivery.controlsVersion === 1) || isJobActive(job) ||
      (!delivery.nativeRecovery && (job.createdAt < Date.now() - 24 * 60 * 60_000 || !['interrupted', 'unknown'].includes(job.status)))) return;
    const snapshot = await nativeConversation(nativeId, forceLayout || refreshKeys.has(job.id));
    if (!snapshot || snapshot.archived || snapshot.id !== nativeId || snapshot.cwd !== job.options.cwd) return;
    const turn = snapshot.turns.find(turn => turn.bridgeJobId === job.id &&
      (!delivery.nativeRecovery || turn.id === delivery.nativeRecovery.turnId));
    if (!turn || (!delivery.nativeRecovery && !['running', 'done', 'error'].includes(turn.state.terminal))) return;
    if (!delivery.nativeRecovery) {
      delivery.nativeRecovery = { turnId: turn.id };
      // Persist the association even if publishing fails; reconnect keeps the same writer.
      await save();
    }
    return turn;
  }
  let stopped = false;
  let running: Promise<void> | undefined;
  const health = new PollHealth('worker-replies', 'sync-unavailable', { toolId: deps.adapter.id });
  async function sync(): Promise<void> {
    const jobs = await deps.adapter.client.list();
    // Intake/reconciliation must not wait behind an IM publish request.
    if (!stopped) await deps.onReady?.(jobs);
    for (const [id, cached] of nativeCache) if (Date.now() - cached.at > 60_000) nativeCache.delete(id);
    for (const job of jobs) {
      const scope = job.options.delivery?.scope;
      const binding = scope && deps.controls.toolBindings?.get(scope);
      const nativeId = job.options.threadId ?? job.options.sessionId ?? job.options.initialSessionId;
      if (scope) deps.controls.messageQueue?.observeReply?.(scope, `worker:${scope}:${job.id}`, job.createdAt,
        !!binding && binding.toolId === deps.adapter.id && binding.sourceId === job.options.delivery?.sourceId &&
        (!nativeId || nativeId === binding.nativeId) && (!isJobWaiting(job)&&isJobActive(job) || !!(deliveries[job.id]?.nativeRecovery && !deliveries[job.id]!.nativeRecovery!.finished)));
    }
    for (const job of [...jobs].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))) {
      if (stopped || !job.options.delivery || isJobWaiting(job) || job.queue?.steeredInto) continue;
      if (deps.canPublish?.() === false) continue;
      try { await publish(job); } catch (error) { log.warn('worker-replies', 'publish-failed', { toolId: deps.adapter.id, jobId: job.id, error: error instanceof Error ? error.message : String(error) }); }
      try {
        const scope = sharedJobPersonalScope(deps.controls, deps.catalog, job);
        if (!scope) continue;
        const binding = deps.controls.toolBindings!.get(scope)!;
        const boundAt = deps.catalog.entries().find(r => r.scopeId === scope && r.status === 'active' &&
          (r.threadId ?? r.sessionId) === binding.nativeId)?.boundAt;
        if (boundAt && job.createdAt < boundAt) continue;
        const key = `shared-reply:${job.id}:${deliveryUuid(JSON.stringify([scope, binding.toolId, binding.sourceId, binding.nativeId]))}`;
        const delivery = deliveries[key];
        if (delivery?.pausedAt !== undefined || (!delivery && !isJobActive(job) && job.createdAt < sharedMirrorSince)) continue;
        if (delivery?.finished && delivery.controlsVersion === 1 &&
            (!binding.nativeId || !observeFinished(foldKey(scope, binding.nativeId), job, delivery))) continue;
        const messages = delivery?.inputMessageId ? undefined : await namedSharedMessages(deps.controls, deps.channel, job);
        if (messages && !messages.length) continue;
        const input = messages?.map(m => `${m.senderName}：\n${m.content}`).join('\n\n') ?? '';
        await publish(job, { scope, key, input });
      } catch (error) { log.warn('worker-replies', 'shared-mirror-failed', { toolId: deps.adapter.id, jobId: job.id, error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  async function publish(job: WorkerJob, mirror?: ReplyMirror): Promise<void> {
    const source = job.options.delivery!;
    const webBinding=isWebScope(source.scope)?executionBinding(deps.controls,source.scope):undefined;
    const webGroup=webBinding&&deps.controls.toolBindings?.activePersonalBindings().find(([,b])=>b.toolId===webBinding.toolId&&b.sourceId===webBinding.sourceId&&b.nativeId===webBinding.nativeId)?.[0];
    if(isWebScope(source.scope)&&!webGroup)return; // A Web-only session never targets the IM API.
    const target = mirror ? { ...source, scope: mirror.scope, chatId: mirror.scope, replyTo: '', replyInThread: false,
      operatorOpenId: deps.controls.botOwnerId! } : webGroup?{...source,scope:webGroup,chatId:webGroup,replyTo:'',replyInThread:false}:{ ...source };
    const webKey=webGroup?`web-reply:${job.id}:${deliveryUuid(webGroup)}`:undefined;
    const ledgerKey = mirror?.key ?? webKey ?? job.id, messageKey = mirror?.key ?? webKey ?? `worker-reply:${job.id}`;
    try {
      await updateDelivery(job, { source, target, ledgerKey, messageKey, mirror });
    } catch (error) {
      const delivery = deliveries[ledgerKey];
      if (!(error instanceof SendWindowExpiredError) || !delivery) throw error;
      delivery.pausedAt = Date.now();
      try { await save(); } catch (saveError) { delete delivery.pausedAt; throw saveError; }
      refreshKeys.delete(ledgerKey);
      log.warn('worker-replies', 'delivery-paused', { toolId: deps.adapter.id, jobId: job.id, error: error.message });
    }
  }

  async function updateDelivery(job: WorkerJob, { source, target, ledgerKey, messageKey, mirror }: {
    source: RunDelivery; target: RunDelivery; ledgerKey: string; messageKey: string; mirror?: ReplyMirror;
  }) {
    if (mirror && sharedJobPersonalScope(deps.controls, deps.catalog, job) !== mirror.scope) return;
    if (deps.controls.auxiliary?.isAuxiliary(target.scope) && !deps.controls.auxiliary.isActive(target.scope)) return;
    const observer = recovered.get(job.id);
    if (!mirror && !isJobActive(job) && observer) {
      deps.activeRuns.unregister(target.scope, observer.handle.run); recovered.delete(job.id);
    }
    if (target.botAppId !== deps.controls.profileConfig.accounts.app.id || target.sourceId !== deps.adapter.client.sourceId) return;
    const binding = deps.controls.toolBindings?.get(target.scope);
    const originalNative = job.options.threadId ?? job.options.sessionId ?? job.options.initialSessionId;
    if (!binding || binding.toolId !== deps.adapter.id || binding.sourceId !== target.sourceId ||
      (originalNative && binding.nativeId && originalNative !== binding.nativeId) || deps.catalog.isScopeArchived(target.scope)) {
      if (deliveries[ledgerKey] && !deliveries[ledgerKey]!.skipped) { deliveries[ledgerKey]!.skipped = true; await save(); }
      return;
    }
    if (!mirror && isJobActive(job) && !deps.activeRuns.get(target.scope)) {
      const run = deps.adapter.observe(job.id);
      recovered.set(job.id, { handle: deps.activeRuns.register(target.scope, run), scope: target.scope });
    }
    const auxiliary = !mirror && deps.controls.auxiliary?.isAuxiliary(target.scope) === true;
    const previousDelivery = deliveries[ledgerKey];
    if (previousDelivery?.skipped) return;
    deliveryScopes.set(ledgerKey, target.scope);
    if (previousDelivery?.pausedAt !== undefined && (previousDelivery.finished || isJobActive(job) ||
        (!auxiliary && !previousDelivery.nativeRecovery))) return;
    const oldNativeId = previousDelivery?.foldNativeId ?? originalNative;
    const layoutChanged = binding.nativeId && oldNativeId === binding.nativeId
      ? observeFinished(foldKey(target.scope, binding.nativeId), job, previousDelivery) : false;
    const repairControls = previousDelivery?.mode === 'card' && previousDelivery.controlsVersion !== 1;
    const nativeTurn = binding.nativeId ? await recoveryTurn(job, previousDelivery, binding.nativeId, layoutChanged) : undefined;
    deps.controls.messageQueue?.observeReply?.(target.scope, `worker:${target.scope}:${job.id}`, job.createdAt,
      nativeTurn ? nativeTurn.state.terminal === 'running' : isJobActive(job));
    const queuedMessages = deps.controls.messageQueue?.forReply?.(target.scope, `worker:${target.scope}:${job.id}`) ?? [];
    const queueSignature = deliveryUuid(JSON.stringify(queuedMessages));
    const queueChanged = previousDelivery?.queueSignature !== queueSignature && (!!queuedMessages.length || previousDelivery?.queueSignature !== undefined);
    const repairTextLayout = deps.adapter.id === 'codex' && previousDelivery?.finished &&
      !!previousDelivery.messageId &&
      previousDelivery.textLayoutVersion !== 2 && job.createdAt >= Date.now() - 24 * 60 * 60_000;
    const forceRefresh = refreshKeys.has(ledgerKey) || queueChanged || !!repairTextLayout;
    if (previousDelivery?.nativeRecovery && !nativeTurn) return;
    if (previousDelivery?.finished && !repairControls && !nativeTurn && !forceRefresh && !layoutChanged) return;
    const snapshot = await deps.adapter.client.snapshot(job.id);
    const init = snapshot.events.find(row => row.event.type === 'system' && (row.event.sessionId || row.event.threadId))?.event;
    const deliveryNativeId = init?.type === 'system' ? init.sessionId ?? init.threadId ?? binding.nativeId : binding.nativeId;
    if (mirror && init?.type === 'system' && (init.sessionId ?? init.threadId) !== binding.nativeId) return;
    if (init?.type === 'system' && (init.sessionId || init.threadId) && (binding.nativeId !== (init.sessionId ?? init.threadId) || !binding.nativeCreated)) {
      if ((previousDelivery?.finished || previousDelivery?.replyCompleted) && binding.nativeId !== (init.sessionId ?? init.threadId)) return;
      const sessionId = (init.sessionId ?? init.threadId)!;
      deps.controls.toolBindings!.set(target.scope, { ...binding, nativeId: sessionId, nativeCreated: true });
      deps.sessions.set(target.scope, sessionId, job.options.cwd ?? '');
      deps.catalog.upsertActive({ preserveBinding: true, scopeId: target.scope, agentId: binding.toolId, cwdRealpath: job.options.cwd!,
        policyFingerprint: target.policyFingerprint, ...nativeSessionFields(binding.toolId, sessionId), sourceId: target.sourceId, botAppId: target.botAppId });
      await Promise.all([deps.controls.toolBindings!.flush(), deps.sessions.flush(), deps.catalog.flush()]);
    }
    let state = startRunRuntime(initialState, job.createdAt);
    for (const row of snapshot.events) state = reduce(state, row.event);
    if (nativeTurn) state = deps.adapter.id === 'codex' ? restoreMessageBoundaries(nativeTurn.state, nativeTurn.state) : nativeTurn.state;
    // A completed turn has stable text; old workers still expose its native
    // message boundaries through the read-only conversation API.
    if (deps.adapter.id === 'codex' && !nativeTurn && binding.nativeId && !isJobActive(snapshot.job)) {
      const conversation = await nativeConversation(binding.nativeId, true);
      const turnIds = new Set(snapshot.events.flatMap(row => row.event.type === 'system' && row.event.turnId ? [row.event.turnId] : []));
      const turn = conversation?.turns.find(turn => turn.bridgeJobId === job.id && (!turnIds.size || turnIds.has(turn.id)));
      if (conversation?.id === binding.nativeId && !conversation.archived && conversation.cwd === job.options.cwd && turn)
        state = restoreMessageBoundaries(state, turn.state);
    }
    state = updateRunRuntime(state, { nowMs: Date.now(), processRunning: nativeTurn ? nativeTurn.state.terminal === 'running' : isJobActive(snapshot.job) });
    if (!getShowToolCalls(deps.controls.cfg)) state = { ...state, blocks: state.blocks.filter(block => block.kind !== 'tool') };
    if (deps.controls.auxiliaryApprovals) state = await deps.controls.auxiliaryApprovals.review(source.scope, job.id, source.replyTo, state);
    const lastEvent = snapshot.events.at(-1)?.seq ?? 0;
    const finished = nativeTurn ? nativeTurn.state.terminal !== 'running' : !isJobActive(snapshot.job);
    if (previousDelivery?.foldedPanel && state.terminal === 'running') return;
    if (previousDelivery?.pausedAt !== undefined) {
      if (!finished) return;
      // Approval cards and native-run bookkeeping do not resend the paused reply.
      if (auxiliary) await deps.controls.auxiliary!.trackRun(target.scope, job.id, target.replyTo, false, target.operatorOpenId);
      const nativeRecovery = previousDelivery.nativeRecovery;
      deliveries[ledgerKey] = { ...previousDelivery, finished: true,
        ...(nativeRecovery ? { nativeRecovery: { ...nativeRecovery, finished: true } } : {}) };
      try { await save(); } catch (error) { deliveries[ledgerKey] = previousDelivery; throw error; }
      return;
    }
    const nativeSignature = nativeTurn ? createHash('sha256').update(JSON.stringify(nativeTurn.state)).digest('hex') : undefined;
    let delivery = deliveries[ledgerKey];
    if (!delivery) {
      delivery = { mode: deps.controls.auxiliary?.isAuxiliary(target.scope) ? 'card' : getMessageReplyMode(deps.controls.cfg), sequence: 0, lastEvent: -1, pushedAt: 0 };
      deliveries[ledgerKey] = delivery;
    }
    const active = () => !stopped && !deps.catalog.isScopeArchived(target.scope) &&
      (!mirror || sharedJobPersonalScope(deps.controls, deps.catalog, job) === mirror.scope) &&
      (!deps.controls.auxiliary?.isAuxiliary(target.scope) || deps.controls.auxiliary.isActive(target.scope)) &&
      deps.controls.toolBindings?.get(target.scope)?.nativeId === deliveryNativeId &&
      deps.controls.toolBindings?.get(target.scope)?.sourceId === target.sourceId &&
      deps.controls.toolBindings?.get(target.scope)?.toolId === deps.adapter.id;
    const webInput = !mirror && source.origin === 'web' ? deps.controls.workerInbox?.receipts(source.scope)
      .filter(r => source.messageIds?.includes(messageRequestId(r.message))).map(r => r.message.content).join('\n\n') : undefined;
    if (mirror || webInput) {
      if (!delivery.inputMessageId) {
        checkSendWindow(delivery.inputSendingSince, Date.now());
        delivery.inputSendingSince ??= Date.now(); await save();
        if (!active()) return;
        delivery.inputMessageId = await sendDeliveryMessage(deps.channel, { chatId: target.chatId }, 'text',
          JSON.stringify({ text: mirror ? `来自辅助群\n${mirror.input}` : `来自网页\n${webInput}` }), deliveryUuid(`${messageKey}:input`));
        await save();
      }
      target.replyTo = delivery.inputMessageId;
    }
    if (delivery.mode === 'text' && !finished) return;
    if (!forceRefresh && !layoutChanged && delivery.lastEvent === lastEvent && (!nativeTurn || delivery.nativeRecovery?.signature === nativeSignature) &&
      delivery.finished === finished && Date.now() - delivery.pushedAt < 15_000) return;
    if (deps.controls.auxiliary?.isAuxiliary(target.scope)) await deps.controls.auxiliary.trackRun(target.scope, job.id, target.replyTo, !finished, target.operatorOpenId);
    const options = deps.renderOptions?.(mirror ? { ...job, options: { ...job.options, delivery: target } } : job);
    // Completed personal cards retain the same group controls as Codex. Active stops stay bound to their job token.
    const collapseReply = finished && (layoutChanged || delivery.replyFolded === true || delivery.foldedPanel === true);
    const card = renderCard(state, { ...options, collapseReply: delivery.foldedPanel ? 'always' : collapseReply,
      ...(auxiliary ? { auxiliary: true, auxiliaryPreviousReply: delivery.auxiliaryPreviousReply } : {}),
      queuedMessages, showStopButton: true, ...(finished || mirror || nativeTurn ? { signCallback: undefined } : {}) });
    // CardKit updates own the stream window across reconnects; avoid its 10-minute streaming timeout.
    (card as { config: { streaming_mode: boolean } }).config.streaming_mode = false;
    const text = renderText(state);
    const content = delivery.mode === 'card' ? undefined : JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text: text || '正在执行…' }]] } });
    if (delivery.mode === 'card') {
      if (layoutChanged && !delivery.foldPending) { delivery.foldPending = true; await save(); }
      try {
        await publishCards({ channel: deps.channel, target, card, delivery, key: messageKey, save, active,
          tailCount: queuedMessages.length ? queuedMessages.length + 2 : undefined, force: repairControls || forceRefresh, foldedReply: collapseReply });
      } catch (error) {
        if (!layoutChanged || !(error instanceof FeishuCardUpdateError) || error.code !== 200750) throw error;
        delivery.foldExpired = true;
        delete delivery.foldPending;
        await save();
        return;
      }
    } else {
      if (!active()) return;
      if (!delivery.messageId) {
        // Feishu uuid deduplicates for one hour. Pause ambiguous sends after it.
        checkSendWindow(delivery.sendingSince, Date.now());
        if (!delivery.sendingSince) { delivery.sendingSince = Date.now(); await save(); }
        const uuid = deliveryUuid(messageKey);
        const response = await deps.channel.rawClient.im.v1.message.reply({ path: { message_id: target.replyTo },
          data: { msg_type: 'post', content: content!, ...(target.replyInThread ? { reply_in_thread: true } : {}), uuid } });
        if (response.code || !response.data?.message_id) throw new Error(`回复未确认：${response.code ?? 'missing-message-id'} ${response.msg ?? ''}`);
        delivery.messageId = response.data.message_id; await save();
      }
      if (delivery.mode === 'markdown') {
        if (!active()) return;
        const response = await deps.channel.rawClient.im.v1.message.patch({ path: { message_id: delivery.messageId }, data: { content: content! } });
        if (response.code) throw new Error(`更新回复失败：${response.code} ${response.msg ?? ''}`);
      }
    }
    if (finished && delivery.messageId) {
      const completedNow = !(delivery.replyCompleted || delivery.finished);
      const panelPublished = delivery.mode === 'card' && hasFoldedReplyPanel(card);
      const foldChanged = delivery.mode === 'card' && (delivery.replyFolded !== collapseReply || panelPublished && !delivery.foldedPanel);
      if (completedNow) delivery.foldTrigger = true;
      delivery.replyCompleted = true;
      if (delivery.mode === 'card') delivery.replyFolded = collapseReply || panelPublished;
      if (panelPublished) delivery.foldedPanel = true;
      delete delivery.foldPending;
      if (deliveryNativeId) {
        delivery.foldNativeId = deliveryNativeId;
        observeFinished(foldKey(target.scope, deliveryNativeId), job, delivery, completedNow);
      }
      if (completedNow || foldChanged) await save();
    }
    // Finished ledgers from earlier versions are not retroactively notified.
    const sourceBinding = deps.controls.toolBindings?.get(source.scope);
    if (finished && !previousDelivery?.finished && delivery.completionPausedAt === undefined && !mirror && !deps.controls.auxiliary?.isAuxiliary(source.scope) &&
        !sourceBinding?.linkedSource && !sourceBinding?.sharedScope && !sourceBinding?.auxiliaryWorkgroup) {
      try {
        await notifyCompletion({ channel: deps.channel,
          target: { ...target, replyTo: delivery.parts?.filter(part => part.messageId).at(-1)?.messageId ?? delivery.messageId },
          ownerId: deps.controls.botOwnerId, key: messageKey, delivery, save, active });
      } catch (error) {
        if (!(error instanceof SendWindowExpiredError)) throw error;
        delivery.completionPausedAt = Date.now();
        log.warn('worker-replies', 'completion-paused', { toolId: deps.adapter.id, jobId: job.id, error: error.message });
      }
    }
    if (nativeTurn) delivery.nativeRecovery = { turnId: nativeTurn.id, signature: nativeSignature, finished };
    delivery.queueSignature = queueSignature;
    refreshKeys.delete(ledgerKey);
    delivery.lastEvent = lastEvent; delivery.pushedAt = Date.now(); delivery.finished = finished; delivery.controlsVersion = 1;
    if (finished) delivery.textLayoutVersion = 2;
    await save();
  }
  const runNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    return running ??= sync().then(() => health.ok(), error => health.failed(error)).finally(() => { running = undefined; });
  };
  const timer = setInterval(() => { if (health.due()) void runNow(); }, deps.intervalMs ?? 1000); timer.unref?.();
  void runNow();
  return {
    runNow,
    ownsRecoveredMessage(scope: string, messageId: string): boolean {
      return Object.entries(deliveries).some(([key, delivery]) => deliveryScopes.get(key) === scope && delivery.nativeRecovery &&
        (delivery.messageId === messageId || delivery.parts?.some(part => part.messageId === messageId))) &&
        deps.controls.toolBindings?.get(scope)?.toolId === deps.adapter.id;
    },
    async refreshMessage(scope: string, messageId: string): Promise<boolean> {
      const jobs = await deps.adapter.client.list();
      const job = jobs.find(job => job.options.delivery?.scope === scope &&
        (deliveries[job.id]?.messageId === messageId || deliveries[job.id]?.parts?.some(part => part.messageId === messageId)));
      if (!job) return false;
      // Serialize with the sole publisher, including a sync already in progress.
      await running;
      if (deliveries[job.id]?.pausedAt !== undefined) throw new SendWindowExpiredError();
      refreshKeys.add(job.id); nativeCache.delete(deps.controls.toolBindings?.get(scope)?.nativeId ?? '');
      await runNow(); return true;
    },
    async stopMessage(scope: string, messageId: string): Promise<boolean> {
      const jobs = await deps.adapter.client.list();
      const job = jobs.find(job => job.options.delivery?.scope === scope && deliveries[job.id]?.nativeRecovery &&
        (deliveries[job.id]?.messageId === messageId || deliveries[job.id]?.parts?.some(part => part.messageId === messageId)));
      const binding = deps.controls.toolBindings?.get(scope);
      if (!job || !binding?.nativeId || binding.sourceId !== job.options.delivery?.sourceId || binding.nativeId !== (job.options.threadId ?? job.options.sessionId ?? job.options.initialSessionId) || binding.toolId !== deps.adapter.id || deps.catalog.isScopeArchived(scope)) return false;
      const snapshot = await nativeConversation(binding.nativeId, true);
      const turn = snapshot?.turns.find(turn => turn.bridgeJobId === job.id && turn.id === deliveries[job.id]?.nativeRecovery?.turnId);
      if (!snapshot || snapshot.archived || snapshot.id !== binding.nativeId || snapshot.cwd !== job.options.cwd || turn?.state.terminal !== 'running' ||
        !(await deps.adapter.client.health()).capabilities?.nativeTurnStop) return false;
      const result = await deps.adapter.client.stopNativeTurn(binding.nativeId, turn.id, snapshot.cwd);
      nativeCache.delete(binding.nativeId); await runNow(); return result;
    },
    async stopScope(scope: string): Promise<boolean> {
      const binding=deps.controls.toolBindings?.get(scope);
      const jobs = (await deps.adapter.client.list()).filter(job => isJobActive(job) && !isJobWaiting(job) &&
        (job.options.delivery?.scope === scope || sharedJobPersonalScope(deps.controls, deps.catalog, job) === scope ||
          !!binding&&isWebScope(job.options.delivery?.scope??'')&&job.options.delivery?.sourceId===binding.sourceId&&
          (job.options.threadId??job.options.sessionId??job.options.initialSessionId)===binding.nativeId));
      await Promise.all(jobs.map(job => deps.adapter.client.stop(job.id))); return jobs.length > 0;
    },
    async stop(): Promise<void> {
      stopped = true; clearInterval(timer); await running;
      for (const { handle, scope } of recovered.values()) {
        handle.detached = true; await handle.run.detach?.();
        deps.activeRuns.unregister(scope, handle.run);
      }
    },
  };
}
