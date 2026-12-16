import { migrateMirrorLedger } from '../worker/mirror-migration';
import { migrateLegacyIntake } from '../worker/migration';
import { startWorkerModelCache } from './worker-model-cache';
import { startWorkerNameSync } from './tool-name-sync';
import { toolDefinition, workerInboxName, workerRepliesName, type ToolId } from '../tools/definitions';
import { auxiliaryLinkError } from './auxiliary-membership';
import { AuxiliaryApprovals } from './auxiliary-approvals';
import { AuxiliaryGroups } from './auxiliary-groups';
import { isRetiredPrivateInput } from './auxiliary-private';
import { startBridgeWeb } from '../web/server';
import { loadWebConfig } from '../web/config';
import { connectForLocalWeb } from '../web/offline-start';
import { isWebInput } from '../web/input';
import {WebRoutes,isWebScope} from '../web/routes';
import {executionBinding,setExecutionBinding} from '../tools/execution-routes';
import { createMessageQueue, retireQueueCards } from './message-queue';
import { enqueuePersonalInput } from './intake-queue';
import { PersonalSessionService, WebError } from '../web/service';
import { WebSessionControls } from '../web/controls';
import { BridgeConsoleService } from '../web/console';
import { startA2AServer } from '../a2a/server';
import { createA2ARunner } from '../a2a/runner';
import { NativeSessionLocks } from '../tools/locks';
import { sessionRefKey } from '../tools/bindings';
import { createToolRegistry } from '../tools/runtime';
import { ToolBindingStore } from '../tools/bindings';
import { AgentDefaultStore } from '../agent/defaults';
import { controlsForTool, effectiveModel, toolForScope } from '../tools/context';
import { resolveAppPaths } from '../config/app-paths';
import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuite/channel';
import { createLarkChannel } from '@larksuite/channel';
import { dirname, join } from 'node:path';
import { capabilityForTool } from '../agent/capability';
import { DEFAULT_MODEL, modelLabel } from '../agent/models';
import {
  buildDirectUserPrompt,
  type BridgePromptInteractiveCard,
  type BridgePromptMention,
  type BridgePromptQuotedMessage,
  type BridgePromptTopicMessage,
} from '../agent/prompt';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import { handleCardAction } from '../card/dispatcher';
import { expandInteractiveCard } from './interactive-card';
import { CallbackAuth } from '../card/callback-auth';
import { CallbackNonceStore } from '../card/callback-store';
import { renderCard, type RunCardRenderOptions } from '../card/run-renderer';
import { prepareRunControlIcons } from '../card/run-control-icons';
import { installFeishuCardTransport } from '../card/transport';
import {
  renderMarkdownContinuation,
  renderMarkdownWindowClosed,
  type MarkdownContinuationReason,
} from '../card/stream-recovery';
import {
  finalizeIfRunning,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  startRunRuntime,
  type RunState,
  projectNameFromCwd,
  updateRunRuntime,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { tryHandleCommand, type Controls } from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
  getCotMessages,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
} from '../config/schema';
import { resolveAppSecret } from '../config/secret-resolver';
import { getLogContext, log, reportMetric, withTrace, redactDiagnosticText } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import {
  toPolicyAttachment,
  toPromptAttachment,
} from '../media/attachment';
import { canUseDm, canUseGroup } from '../policy/access';
import type { ScopeContext } from '../policy/run-policy';
import { createOwnerRefreshController } from '../policy/owner';
import { RunExecutor } from '../runtime/run-executor';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { ActiveRuns, type RunHandle } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { recordRunSessionEvent, startRunFlow } from './run-flow';
import { submitQueuedRunFlow } from './queued-run-flow';
import { commandSessionCatalogIdentity } from './session-catalog-identity';
import { startKeepalive } from './keepalive';
import { PendingQueue } from './pending-queue';
import { ProcessPool } from './process-pool';
import { fetchQuotedContext, fetchTopicContext, type QuotedContext } from './quote';
import { lookupMessageThreadId } from './thread-id';
import { addWorkingReaction, removeReaction } from './reaction';
import { fetchKnownChats } from './lark-info';
import { isSoloUserBotChat } from './group';
import { isPersonalWorkgroup } from '../tools/bindings';
import { multipartStreamUpdater, publishCards, splitCard } from '../card/multipart';
import { notifyCompletion } from './completion-notification';
import { configureGroupNotifications } from './group-notifications';
import { startWorkerQuestions } from './worker-questions';
import { loadWorkerRegistry, workerTool } from '../worker/discovery';
import { isWorkerScopeArchived } from '../tools/context';
import { startAaSessionGroupSync } from './aa-session-groups';
import { cleanDissolvedChat, createGroupCleanup } from './group-cleanup';
import { startSessionArchiveNotifications } from './session-archive-notifications';
import { isArchivedGroupAction } from './archived-group-actions';
import { startNativeTurnSync } from './native-turn-sync';
import { DurableAgentAdapter } from '../worker/adapter';
import { startWorkerReplies } from '../worker/replies';
import { ReplyFolding } from '../card/reply-folding';
import { messageRequestId } from '../worker/identity';
import { WorkerInbox } from '../worker/inbox';
import { isJobActive } from '../worker/protocol';
import { registerLiveRunCardRefresh } from '../card/run-refresh';
import type { AppPaths } from '../config/app-paths';
import {
  clearCardStreamProgress,
  createDirectLarkHttpInstance,
  getConfirmedCardStreamContent,
} from '../platform/lark-http';
import {
  consumeCotEvents,
  CotClient,
  CotPublisher,
  finalAnswerOnlyState,
} from './cot';

const DEBOUNCE_MS = 600;
const RUN_STATUS_POLL_MS = 15_000;
// Feishu automatically closes CardKit streaming mode after 10 minutes. Rotate
// early enough that the handoff marker itself can still be flushed reliably.
const MARKDOWN_STREAM_ROTATE_MS = 8 * 60_000;
const STREAM_TERMINAL_GRACE_MS = 3000;
const REACTION_CLEANUP_GRACE_MS = 1000;
const LARK_HTTP_TIMEOUT_MS = 30_000;

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

const SUPPRESSED_ENDPOINT_API_ERRORS = [
  {
    code: 99991672,
    urlPart: '/open-apis/wiki/v2/spaces/get_node',
  },
];

function codeFromObj(m: unknown): number | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const top = (m as { code?: unknown }).code;
  if (typeof top === 'number') return top;
  const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof nested === 'number' ? nested : undefined;
}

function urlFromObj(m: unknown): string | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const configUrl = (m as { config?: { url?: unknown } })?.config?.url;
  if (typeof configUrl === 'string') return configUrl;
  const requestPath = (m as { request?: { path?: unknown } })?.request?.path;
  return typeof requestPath === 'string' ? requestPath : undefined;
}

function isSuppressedSdkMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.some(isSuppressedSdkMessage);
  const code = codeFromObj(msg);
  if (code === undefined) return false;
  if (SUPPRESSED_API_ERROR_CODES.has(code)) return true;
  const url = urlFromObj(msg);
  return SUPPRESSED_ENDPOINT_API_ERRORS.some(
    (rule) => code === rule.code && url?.includes(rule.urlPart),
  );
}

export function shouldSuppressSdkErrorLog(args: unknown[]): boolean {
  return args.some(isSuppressedSdkMessage);
}

export function isSdkStreamUpdateFailure(args: unknown[]): boolean {
  return args.some((arg) => typeof arg === 'string' && arg.includes('[stream] update failed'));
}

function buildQuietLogger(onStreamUpdateFailure?: (args: unknown[]) => void): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  return {
    error: (...args: unknown[]) => {
      if (shouldSuppressSdkErrorLog(args)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => {
      if (isSdkStreamUpdateFailure(args)) onStreamUpdateFailure?.(args);
      log.warn('sdk', 'warn', { args: stringifyArgs(args) });
    },
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

export interface BridgeChannel {
  channel: LarkChannel;
  startWeb(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  controls: Controls;
  appPaths?: Pick<AppPaths, 'secretsFile' | 'keystoreSaltFile' | 'mediaDir' | 'profileDir'>;
  deferWeb?: boolean;
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, sessionCatalog, workspaces, controls } = deps;
  const activeRuns = new ActiveRuns();
  const replyFolding = new ReplyFolding();
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));
  const executor = new RunExecutor({ agent, pool, activeRuns, sessionNameForScope: scope => controls.toolBindings?.get(scope)?.name });
  const executors = new Map<string, RunExecutor>();
  if (deps.appPaths?.profileDir) {
    await migrateLegacyIntake(deps.appPaths.profileDir);
    const runtimePaths = { ...resolveAppPaths({ rootDir: dirname(controls.configPath), profile: controls.profile }), profileDir: deps.appPaths.profileDir };
    controls.toolRegistry ??= await createToolRegistry(controls.profileConfig, runtimePaths, agent);
    controls.defaultToolId = controls.profileConfig.agentKind;
    controls.toolBindings = new ToolBindingStore(join(deps.appPaths.profileDir, 'tool-bindings.json'));
    await controls.toolBindings.load();
    controls.webRoutes=new WebRoutes(join(deps.appPaths.profileDir,'web-session-routes.json'),controls.profile,cfg.accounts.app.id);await controls.webRoutes.load();
    for(const [scope,binding]of controls.webRoutes.entries())if(!workspaces.cwdFor(scope))workspaces.setCwd(scope,binding.cwd);
    controls.agentDefaults = new AgentDefaultStore(join(deps.appPaths.profileDir, 'agent-defaults.json'));
    await controls.agentDefaults.load();
    if (sessionCatalog) {
      controls.toolBindings.enforcePersonalUniqueness(sessionCatalog, controls.profileConfig.accounts.app.id, id => controls.toolRegistry!.all().find(tool => tool.id === id)?.sourceId);
      controls.toolBindings.migrate(sessionCatalog, id => controls.toolRegistry!.all().find(tool => tool.id === id)?.sourceId);
    }
    await Promise.all([controls.toolBindings.flush(), sessionCatalog?.flush()]);
    controls.workerRuntimes = new Map();
    for (const tool of controls.toolRegistry.all()) if (tool.agent instanceof DurableAgentAdapter) {
      const inbox = new WorkerInbox(join(deps.appPaths.profileDir, workerInboxName(tool.id))); await inbox.load();
      controls.workerRuntimes.set(tool.id, { inbox });
    }
    const nativeSessionLocks = new NativeSessionLocks();
    controls.executorForTool = id => {
      let instance = executors.get(id);
      if (!instance) {
        instance = new RunExecutor({
          agent: controls.toolRegistry!.get(id).agent, pool, activeRuns,
          sessionNameForScope: scope => executionBinding(controls,scope)?.name,
          initialSessionIdForScope: scope => {
            const binding = executionBinding(controls,scope);
            return binding?.nativeCreated === false ? binding.nativeId : undefined;
          },
          nativeSessionLocks,
          nativeSessionKey: nativeId => sessionRefKey(id, controls.toolRegistry!.get(id).sourceId, nativeId),
        });
        executors.set(id, instance);
      }
      return instance;
    };
  }

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg, deps.appPaths);
  const callbackNonceStore = deps.appPaths?.mediaDir
    ? new CallbackNonceStore(join(dirname(deps.appPaths.mediaDir), 'callback-nonces.json'))
    : undefined;
  await callbackNonceStore?.load();
  const callbackAuth = callbackNonceStore
    ? new CallbackAuth({
        keys: [{ version: 1, secret: appSecret }],
        nonceStore: callbackNonceStore,
      })
    : undefined;
  const activePolicyFingerprints = new Map<string, string>();
  // Per-scope record of the model used on the last run, so a `/config` model
  // switch can inject a one-time "model changed" note into the next (resumed)
  // prompt. In-memory only: on restart the first run re-seeds silently.
  const lastRunModelByScope = new Map<string, string>();
  // The channel SDK logs markdown/card update failures but can resolve the
  // stream normally. Keep a per-message marker so we can send the complete
  // final answer as a fresh message instead of leaving a half-rendered card.
  const streamDeliveryFailures = new Map<string, Error>();
  const cotClient = new CotClient({
    tenant: cfg.accounts.app.tenant,
    appId: cfg.accounts.app.id,
    appSecret,
  });
  const threadModeOverrideWarnedChats = new Set<string>();
  const logThreadModeOverride: LogThreadModeOverride = ({ chatId, resolvedMode, threadId }) => {
    const fields = { chatId, cachedMode: resolvedMode, threadId };
    if (threadModeOverrideWarnedChats.has(chatId)) {
      log.info('chat', 'mode-overridden-by-thread', fields);
      return;
    }
    threadModeOverrideWarnedChats.add(chatId);
    log.warn('chat', 'mode-overridden-by-thread', fields);
  };

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain:
      cfg.accounts.app.tenant === 'lark'
        ? 'https://open.larksuite.com'
        : 'https://open.feishu.cn',
    source: 'lark-channel-bridge',
    logger: buildQuietLogger((args) => {
      const traceId = getLogContext()?.traceId;
      if (!traceId) return;
      streamDeliveryFailures.set(traceId, new Error(stringifyArgs(args)));
    }),
    policy: {
      dmMode: 'open',
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    safety: {
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    outbound: {
      streamThrottleMs: 400,
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Default to direct Feishu traffic; deployments that require a proxy opt
    // in explicitly for both HTTP and WebSocket. Agent subprocess proxy
    // settings remain independent.
    httpInstance: process.env.LARK_CHANNEL_FEISHU_USE_PROXY === '1' ? undefined : createDirectLarkHttpInstance(LARK_HTTP_TIMEOUT_MS),
    // WebSocket and HTTP use the same explicit proxy choice.
    respectProxyEnv: process.env.LARK_CHANNEL_FEISHU_USE_PROXY === '1',
  };

  const channel = createLarkChannel(opts);
  installFeishuCardTransport(channel);
  configureGroupNotifications(channel, {
    appId: cfg.accounts.app.id,
    ownerId: () => controls.ownerRefreshState === 'ok' ? controls.botOwnerId : undefined,
  });
  const media = new MediaCache(channel, deps.appPaths?.mediaDir);
  const batchTasks = new Set<Promise<void>>();
  let a2a: Awaited<ReturnType<typeof startA2AServer>>;
  let bridgeWeb: Awaited<ReturnType<typeof startBridgeWeb>>;
  let disconnecting = false;

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const pending = new PendingQueue(DEBOUNCE_MS, (scope, batch) => {
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    const task = withTrace({ chatId: firstMsg.chatId }, async () => {
      log.info('flush', 'start', {
        scope,
        batchSize: batch.length,
        chatId: firstMsg.chatId,
        threadId: firstMsg.threadId,
        msgId: firstMsg.messageId,
      });
      try {
        const drain = async () => {
          const resolvedMode = batch.every(isWebInput) ? 'group' : await chatModeCache.resolve(channel, firstMsg.chatId);
          // Feishu/Lark converted topic groups may still resolve as `group` from
          // the chat info API/cache, while message events already carry threadId.
          // Treat threadId as authoritative for IM messages so scope and replies
          // stay isolated per topic.
          if (firstMsg.threadId && resolvedMode !== 'topic') {
            chatModeCache.invalidate(firstMsg.chatId);
            logThreadModeOverride({
              chatId: firstMsg.chatId,
              resolvedMode,
              threadId: firstMsg.threadId,
            });
          }
          const requests = controls.auxiliary?.isAuxiliary(scope)
            ? controls.auxiliary.splitRequests(scope, batch, message => controls.auxiliaryApprovals?.batchKey(scope, message.messageId) ?? '') : [batch];
          for (const requestBatch of requests) {
            if (disconnecting) break;
            await runAgentBatch({
              channel,
              executor,
              sessions,
              sessionCatalog,
              workspaces,
              media,
              batch: requestBatch,
              controls,
              cotClient,
              callbackAuth,
              activePolicyFingerprints,
              lastRunModelByScope,
              streamDeliveryFailures,
              agent,
              scope,
              mode: requestBatch[0]?.threadId ? 'topic' : resolvedMode,
            });
          }
        };
        if (controls.auxiliary?.isAuxiliary(scope)) await controls.auxiliary.withRun(scope, drain);
        else await drain();
      } catch (err) {
        log.fail('flush', err);
      } finally {
        controlsForTool(controls, toolForScope(controls, scope), scope).workerInbox?.releaseQueued(scope, batch);
        pending.unblock(scope);
        log.info('flush', 'end');
      }
    });
    batchTasks.add(task);
    void task.finally(() => batchTasks.delete(task)).catch(() => {});
  });

  if (deps.appPaths?.profileDir && controls.toolRegistry && controls.toolBindings) {
    controls.auxiliary = new AuxiliaryGroups({
      path: join(deps.appPaths.profileDir, 'auxiliary-groups.json'), appId: cfg.accounts.app.id,
      channel, tools: controls.toolRegistry, bindings: controls.toolBindings, sessions, catalog: sessionCatalog, workspaces, webRoutes: () => controls.webRoutes,
      ownerId: () => controls.botOwnerId, refreshOwner: () => controls.refreshOwner(channel),
      cancelPending: async chatId => {
        const dropped = pending.cancel(chatId);
        for (const runtime of controls.workerRuntimes?.values() ?? []) {
          if (dropped.length) await runtime.inbox.reject(chatId, dropped); await runtime.inbox.rejectScope(chatId);
        }
      },
    });
    await controls.auxiliary.load();
    controls.auxiliaryApprovals = new AuxiliaryApprovals({
      path: join(deps.appPaths.profileDir, 'ff-approvals.json'), channel, auxiliary: controls.auxiliary,
      bindings: controls.toolBindings, ownerId: () => controls.botOwnerId,
      validateApi: scope => a2a?.validScope(scope) ?? Promise.resolve(false),
      resume: async approval => {
        if (controls.auxiliary?.apiRequest(approval.scope)) {
          if (!a2a) throw new Error('A2A 服务未启用');
          await a2a.resume(approval); return;
        }
        const msg: NormalizedMessage = { ...approval.message, messageId: approval.receiptMessageId!,
          senderId: approval.actorId, createTime: Date.now(), resources: [], mentions: [], mentionAll: false,
          mentionedBot: true, rawContentType: 'text', raw: undefined,
          content: `继续此前请求：${approval.text}\n本次仅执行已确认操作：${approval.action}。不要重复已完成的动作。` };
        const id = toolForScope(controls, approval.scope);
        if (controls.workerRuntimes?.has(id)) {
          const inbox = controls.workerRuntimes.get(id)!.inbox;
          if (!await inbox.receive(approval.scope, msg)) return;
          if (!inbox.markQueued(approval.scope, msg)) return;
        }
        await controls.auxiliary!.noteRequest(approval.scope, msg.messageId, msg.senderId);
        pending.push(approval.scope, msg);
      },
    });
    await controls.auxiliaryApprovals.load();
  }

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  controls.submitMessage = async msg => {
    if (disconnecting) throw new Error('桥接正在重连，请稍后再试。');
    await intakeMessage({ channel, agent, sessions, sessionCatalog, workspaces, activeRuns, pending, msg, controls,
      chatModeCache, logThreadModeOverride, executor, pool });
  };

  channel.on({
    botAdded: evt => { void controls.auxiliary?.joined(evt).catch(error => log.warn('auxiliary', 'join-failed', { error: String(error) })); },
    message: async (msg) => {
      if (disconnecting) return;
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          channel,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          pending,
          msg,
          controls,
          chatModeCache,
          logThreadModeOverride,
          executor,
          pool,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: (evt) => {
      if (disconnecting) return { toast: { type: 'warning', content: '桥接正在重连，请稍后再试。' } };
      if (sessionCatalog?.isScopeArchived(evt.chatId) && !isArchivedGroupAction(evt.action.value)) return {};
      // Feishu requires a callback response within 3s. Acknowledge receipt
      // before any REST/worker I/O; results still use the existing card and
      // message paths, with all authorization checks in the dispatchers.
      // Defer to the next event-loop turn so even synchronous work cannot
      // hold the response or the client's card/form interaction lock.
      setImmediate(() => {
        if (disconnecting) return;
        void withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
          if (sessionCatalog?.isScopeArchived(evt.chatId) && !isArchivedGroupAction(evt.action.value)) return;
          try { if (await controls.auxiliaryApprovals?.action(evt)) return; }
          catch (error) { await channel.send(evt.operator.openId, { text: `权限确认处理未完成：${auxiliaryLinkError(error)}。请查看原请求状态；不会自动重复执行。` }); return; }
          try { if (await controls.auxiliary?.action(evt)) return; }
          catch (error) { await channel.send(evt.operator.openId, { text: `会话共享未完成：${auxiliaryLinkError(error)} 可私聊发送 /aux 重新选择。` }); return; }
          await handleCardAction({
            channel,
            evt,
            sessions,
            sessionCatalog,
            workspaces,
            activeRuns,
            agent,
            processPool: pool,
            runExecutor: executor,
            controls,
            pending,
            chatModeCache,
            callbackAuth,
            callbackPolicyFingerprintForScope: (scope) => activePolicyFingerprints.get(scope),
          });
        }).catch((err) => log.fail('cardAction', err));
      });
      return {};
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({
          channel,
          evt,
          agent,
          sessions,
          sessionCatalog,
          workspaces,
          activeRuns,
          executor,
          controls,
        }).catch((err) => log.fail('comment', err));
      }).catch((err) => log.fail('comment', err));
    },
    reconnecting: () => {
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      reportMetric('ws_reconnect', 1, { kind: 'ws' });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ 已连续重连 3 次,网络可能不稳。');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ 已连续重连 10 次,建议在飞书发 /reconnect 或重启 bot。');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  const localWebEnabled = deps.appPaths?.profileDir ? (await loadWebConfig(join(deps.appPaths.profileDir, 'web.json')).catch(() => undefined))?.enabled === true : false;
  const feishuConnected = await connectForLocalWeb(channel, localWebEnabled);
  if (!feishuConnected) log.warn('web', 'feishu-offline-start', { reason: '飞书暂不可用；仅启动本地 Web，不启动飞书投递及维护轮询' });
  // Clear keys on account changes: Feishu image keys belong to one app only.
  controls.runControlIcons = undefined;
  if (feishuConnected && deps.appPaths?.profileDir && channel.rawClient.im?.v1?.image?.create) {
    try {
      controls.runControlIcons = await prepareRunControlIcons({
        appId: cfg.accounts.app.id,
        cachePath: join(deps.appPaths.profileDir, 'run-control-icons.json'),
        upload: async (png) => {
          const response = await channel.rawClient.im.v1.image.create({
            data: { image_type: 'message', image: png },
          });
          const key = response?.image_key;
          if (!key) throw new Error('Image upload returned no key');
          return key;
        },
      });
      log.info('card-icons', 'ready', { fork: 'git-double-branch' });
    } catch (err) {
      log.warn('card-icons', 'upload-failed', { error: String(err) });
    }
  }
  const ownerRefresh = createOwnerRefreshController({
    controls,
    source: channel,
    appId: cfg.accounts.app.id,
  });
  await ownerRefresh.start();
  const groupCleanupDeps = sessionCatalog ? {
    channel, controls, catalog: sessionCatalog, sessions, workspaces,
    cancelPending: async (scope: string) => {
      const matches = (other: string) => other === scope || (!scope.includes(':') && other.startsWith(`${scope}:`));
      for (const item of pending.snapshot()) if (matches(item.scope)) pending.cancel(item.scope);
      for (const runtime of controls.workerRuntimes?.values() ?? []) {
        if (scope.includes(':')) await runtime.inbox.rejectScope(scope);
        else await runtime.inbox.rejectChat(scope);
      }
    },
  } : undefined;
  const groupCleanup = feishuConnected && groupCleanupDeps ? createGroupCleanup(groupCleanupDeps) : undefined;
  await groupCleanup?.start();
  const archiveNotifications = feishuConnected && groupCleanupDeps ? startSessionArchiveNotifications({
    channel, controls, catalog: groupCleanupDeps.catalog,
    cleanDissolvedGroup: async chatId => {
      await cleanDissolvedChat(groupCleanupDeps, chatId);
      groupCleanupDeps.catalog.unlinkChat(chatId);
      await groupCleanupDeps.catalog.flush();
    },
  }) : undefined;
  controls.sessionArchiveNotifications = archiveNotifications;
  if (feishuConnected) await controls.auxiliary?.recover().catch(error => log.warn('auxiliary', 'recovery-failed', { error: String(error) }));
  controls.messageQueue = createMessageQueue(controls, pending, sessionCatalog);
  if (feishuConnected && deps.appPaths?.profileDir) await retireQueueCards({ controls, channel, path: join(deps.appPaths.profileDir, 'queue-cards.json') });
  const knownChatsRefresh = feishuConnected ? startKnownChatsRefreshTimer(channel, controls) : undefined;
  const aaSessionGroupSync =
    feishuConnected && sessionCatalog && deps.appPaths?.profileDir
      ? startAaSessionGroupSync({
          channel,
          controls,
          sessionCatalog,
          workspaces,
          profileStateDir: deps.appPaths.profileDir,
        })
      : undefined;
  controls.withAaSessionGroupSyncPaused = aaSessionGroupSync
    ? (operation) => aaSessionGroupSync.withPaused(operation)
    : undefined;
  const nativeSyncs = new Map<string, Awaited<ReturnType<typeof startNativeTurnSync>>>();
  const nameSyncs = new Map<string, Awaited<ReturnType<typeof startWorkerNameSync>>>();
  const questionSyncs = new Map<string, Awaited<ReturnType<typeof startWorkerQuestions>>>();
  const nativeSyncForScope = (scope: string, messageId?: string) => messageId
    ? [...nativeSyncs.values()].find(sync => sync.ownsMessage(scope, messageId)) : nativeSyncs.get(toolForScope(controls, scope));
  controls.nativeReplySync = {
    ownsMessage: (scope, messageId) => nativeSyncForScope(scope, messageId)?.ownsMessage(scope, messageId) ?? false,
    stopScope: async (scope, messageId) => await nativeSyncForScope(scope, messageId)?.stopScope(scope, messageId) ?? false,
  };
  controls.refreshMirroredRunCard = async (scope, messageId) => {
    const replies = controls.workerRuntimes?.get(toolForScope(controls, scope))?.replies;
    if (await replies?.refreshMessage?.(scope, messageId)) return true;
    return await nativeSyncForScope(scope, messageId)?.refreshMessage(scope, messageId) ?? false;
  };
  controls.workerQuestions = { handleAction: async (scope, messageId, token, form) => {
    for (const handle of questionSyncs.values()) if (handle.ownsToken(token)) { await handle.handleAction(scope, messageId, token, form); return; }
    throw new Error('问题已失效或对应 worker 尚未连接，请在工具界面回答');
  } };
  const workerReplies: Awaited<ReturnType<typeof startWorkerReplies>>[] = [];
  const attached = new Set<string>();
  const attachWorker = async (tool: import('../tools/types').AgentTool) => {
    const workerTool = tool.agent; const runtime = controls.workerRuntimes?.get(tool.id);
    if (!(workerTool instanceof DurableAgentAdapter) || !runtime || !sessionCatalog || !deps.appPaths?.profileDir) return;
    const scopedControls = controlsForTool(controls, tool.id);
    if (!attached.has(tool.id)) {
    const replies = await startWorkerReplies({
      canPublish: () => feishuConnected && controls.ownerRefreshState !== 'failed',
      adapter: workerTool, channel, controls: scopedControls, sessions, catalog: sessionCatalog, activeRuns,
      statePath: join(deps.appPaths.profileDir, workerRepliesName(tool.id)), replyFolding,
      onReady: async jobs => {
        if (disconnecting) return;
        runtime.jobs=jobs;
        const queueCapabilities = (await workerTool.client.health()).capabilities?.jobs;
        const queuedWorker = queueCapabilities?.persistentQueue === true;
        runtime.canSteerQueue = queueCapabilities?.steer === true;
        await runtime.inbox?.reconcile(jobs);
        for(const job of jobs){
          const delivery=job.options.delivery,binding=delivery&&executionBinding(controls,delivery.scope);
          if(!delivery||!binding||binding.nativeCreated!==false||binding.toolId!==tool.id||binding.sourceId!==tool.sourceId||sessionCatalog.isScopeArchived(delivery.scope))continue;
          const snapshot=await workerTool.client.snapshot(job.id);const event=snapshot.events.find(r=>r.event.type==='system'&&(r.event.threadId||r.event.sessionId))?.event;
          if(event?.type!=='system')continue;const native=event.threadId??event.sessionId;if(!native)continue;
          const cwd=job.options.cwd;if(!cwd)continue;
          setExecutionBinding(controls,delivery.scope,{...binding,nativeId:native,nativeCreated:true});
          sessionCatalog.upsertActive({preserveBinding:true,scopeId:delivery.scope,agentId:tool.id,cwdRealpath:cwd,policyFingerprint:delivery.policyFingerprint,botAppId:delivery.botAppId,...(toolDefinition(tool.id).nativeField==='threadId'?{threadId:native}:{sessionId:native})});
          if(toolDefinition(tool.id).nativeField==='sessionId')sessions.set(delivery.scope,native,cwd);
        }
        const busy = new Set(jobs.filter(isJobActive).map(job => job.options.delivery?.scope).filter((scope): scope is string => Boolean(scope)));
        for (const entry of pending.snapshot()) if (!queuedWorker&&controls.toolBindings?.get(entry.scope)?.toolId === tool.id && !busy.has(entry.scope) && !activeRuns.get(entry.scope)) pending.unblock(entry.scope);
        for (const entry of runtime.inbox?.available() ?? []) {
          if (!feishuConnected && !isWebInput(entry.message)) continue;
          const binding = executionBinding(controls,entry.scope);
          if ((controls.auxiliary?.isAuxiliary(entry.scope) && !controls.auxiliary.isActive(entry.scope)) || binding?.toolId !== tool.id || binding.sourceId !== workerTool.client.sourceId || sessionCatalog.isScopeArchived(entry.scope)) {
            await runtime.inbox?.reject(entry.scope, [entry.message]); continue;
          }
          if (!queuedWorker&&(busy.has(entry.scope) || activeRuns.get(entry.scope))) continue;
          if (runtime.inbox!.markQueued(entry.scope, entry.message)) pending.push(entry.scope, entry.message);
        }
      },
      renderOptions: job => ({ ...controls.runControlIcons, supportsFork: true,
        ...(controls.auxiliary?.isAuxiliary(job.options.delivery?.scope ?? '') ? { auxiliary: true, auxiliaryRunId: job.id, auxiliaryScope: job.options.delivery?.scope } : {}),
        ...(callbackAuth && job.options.delivery && !controls.auxiliary?.isAuxiliary(job.options.delivery.scope) ? { signCallback: action => callbackAuth.sign({
          runId: job.id, scope: job.options.delivery!.scope, chatId: job.options.delivery!.chatId,
          operatorOpenId: job.options.delivery!.operatorOpenId, action,
          policyFingerprint: job.options.delivery!.policyFingerprint, ttlMs: 24 * 60 * 60 * 1000,
        }) } : {}),
      }),
    });
    runtime.replies = replies; workerReplies.push(replies); attached.add(tool.id);
    }
    const health = await workerTool.client.health().catch(() => undefined);
    if (feishuConnected && health?.capabilities?.conversation && !nativeSyncs.has(tool.id)) try {
    await migrateMirrorLedger(join(deps.appPaths.profileDir, `${tool.id}-turn-sync.json`), join(deps.appPaths.profileDir, `${tool.id}-native-turn-sync.json`), tool.id, tool.sourceId, sessionCatalog);
    nativeSyncs.set(tool.id, await startNativeTurnSync({
      channel, controls, catalog: sessionCatalog, toolId: tool.id, displayName: tool.label, sourceId: tool.sourceId,
      statePath: join(deps.appPaths.profileDir, `${tool.id}-native-turn-sync.json`), replyFolding, initialSync: 'background',
      ...(health.capabilities.sessionListAuthoritative ? { available: (id: string) => workerTool.client.sessionAvailable(id) } : {}),
      reader: { read: id => workerTool.client.conversation(id), close: async () => {},
        ...(health.capabilities.nativeTurnStop ? { stopTurn: async (id: string, turnId: string) => {
          const snapshot = await workerTool.client.conversation(id); return workerTool.client.stopNativeTurn(id, turnId, snapshot.cwd);
        } } : {}) },
    }));
    } catch (error) { log.warn('worker', 'native-monitor-failed', { toolId: tool.id, error: String(error) }); }
    if (feishuConnected && health?.capabilities?.questions && !questionSyncs.has(tool.id)) try { questionSyncs.set(tool.id, await startWorkerQuestions({
      channel, controls, catalog: sessionCatalog, tool, client: workerTool.client, profileDir: deps.appPaths.profileDir,
    }));
    } catch (error) { log.warn('worker', 'question-monitor-failed', { toolId: tool.id, error: String(error) }); }
    if (feishuConnected && health?.capabilities?.nativeSessionNames && !nameSyncs.has(tool.id)) try { nameSyncs.set(tool.id, await startWorkerNameSync({
      channel, controls: { ...controls, toolRegistry: { all: () => [tool] } as import('../tools/types').ToolRegistry }, catalog: sessionCatalog,
      profileDir: deps.appPaths.profileDir,
    }));
    } catch (error) { log.warn('worker', 'name-monitor-failed', { toolId: tool.id, error: String(error) }); }
  };
  let modelCacheSync: ReturnType<typeof startWorkerModelCache> | undefined;
  for (const tool of controls.toolRegistry?.all() ?? []) await attachWorker(tool).catch(error => log.warn('worker', 'attach-failed', { toolId: tool.id, error: String(error) }));
  let discovering: Promise<void> | undefined;
  const discover = () => discovering ??= (async () => {
    if (disconnecting || !deps.appPaths?.profileDir || !controls.toolRegistry) return;
    const discovered = await loadWorkerRegistry(deps.appPaths.profileDir, cfg.accounts.app.id);
    for (const tool of controls.toolRegistry.all()) if (!discovered.some(record => record.health.toolId === tool.id)) {
      await runtimeStop(tool.id); await nativeSyncs.get(tool.id)?.stop(); await questionSyncs.get(tool.id)?.stop(); await nameSyncs.get(tool.id)?.stop();
      nativeSyncs.delete(tool.id); questionSyncs.delete(tool.id); nameSyncs.delete(tool.id); attached.delete(tool.id); executors.delete(tool.id);
      controls.toolRegistry.remove(tool.id);
    }
    for (const record of discovered) {
      const current = controls.toolRegistry.all().find(tool => tool.id === record.health.toolId);
      if (current && (current.sourceId !== record.health.sourceId || (current.agent instanceof DurableAgentAdapter && current.agent.client.stateDir !== record.directory))) continue;
      const tool = current ?? workerTool(record);
      if (!current) { controls.toolRegistry.register(tool);
        const inbox = new WorkerInbox(join(deps.appPaths.profileDir, workerInboxName(tool.id))); await inbox.load();
        controls.workerRuntimes!.set(tool.id, { inbox });
      }
      controls.toolBindings?.migrate(sessionCatalog!, id => controls.toolRegistry!.all().find(tool => tool.id === id)?.sourceId);
      await controls.toolBindings?.flush();
      await attachWorker(tool).catch(error => log.warn('worker', 'attach-failed', { toolId: tool.id, error: String(error) }));

    }
    void modelCacheSync?.tick();
  })().catch(error => log.warn('worker', 'discovery-failed', { error: String(error) })).finally(() => { discovering = undefined; });
  const runtimeStop = async (id: string) => { const replies = controls.workerRuntimes?.get(id)?.replies;
    await (replies as { stop?(): Promise<void> } | undefined)?.stop?.(); };
  controls.refreshWorkerDiscovery = discover;
  const discoveryTimer = setInterval(() => void discover(), 10_000); discoveryTimer.unref();

  const identity = channel.botIdentity;
  if (identity) for (const tool of controls.toolRegistry?.all() ?? []) tool.agent.setBotIdentity?.(identity);
  // Late-bind the bot's own IM identity into the agent adapter so the system
  // prompt can state "this open_id is you" with the real value. Covers both
  // initial start and credential-swap reconnects (both go through here).
  if (identity?.openId) {
    agent.setBotIdentity?.({
      openId: identity.openId,
      ...(identity.name ? { name: identity.name } : {}),
    });
  }
  if (feishuConnected) log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log(feishuConnected ? '正在监听消息。按 Ctrl+C 退出。\n' : '飞书暂不可用：本地 Web 可聊天，飞书消息同步暂停。\n');

  if (deps.appPaths?.profileDir && controls.auxiliary && controls.auxiliaryApprovals) {
    try {
      a2a = await startA2AServer({ configPath: join(deps.appPaths.profileDir, 'a2a.json'),
        tasksPath: join(deps.appPaths.profileDir, 'a2a-tasks.json'), auxiliary: controls.auxiliary,
        approvals: controls.auxiliaryApprovals, ownerId: () => controls.ownerRefreshState === 'ok' ? controls.botOwnerId : undefined,
        execute: createA2ARunner({ controls, sessions, sessionCatalog, workspaces }) });
      if (a2a) log.info('a2a', 'listening', { profile: controls.profile });
    } catch (error) { log.warn('a2a', 'startup-failed', { error: String(error) }); }
  }
  async function startWeb(): Promise<void> {
    if (disconnecting || bridgeWeb || !deps.appPaths?.profileDir || !controls.toolBindings) return;
    const webControls = new WebSessionControls(async (scope, owner) => {
      if (disconnecting) throw new WebError(503, '桥接正在重连，请稍后重试');
      const localControls=isWebScope(scope)?new Proxy(controls,{get(target,key,receiver){
        if(key==='botOwnerId')return owner;
        if(key==='ownerRefreshState')return 'ok';
        if(key==='refreshOwner')return async()=>{};
        return Reflect.get(target,key,receiver);
      }}):controls;
      return { channel, scope, chatMode: 'group', sessions, sessionCatalog, workspaces, activeRuns, pending,
        processPool: pool, agent, controls:localControls,
        msg: { messageId: 'web-control', chatId: scope, chatType: 'group', senderId: owner, content: '',
          resources: [], mentions: [], mentionedBot: true, mentionAll: false, rawContentType: 'interactive', createTime: Date.now() } };
    });
    const service = new PersonalSessionService({ controls, catalog: sessionCatalog, channel,
      path: join(deps.appPaths.profileDir, 'web-receipts.json'),
      control: (id, scope, owner, action, values) => webControls.execute(id, scope, owner, action, values),
      create: (owner, toolId, cwd, name) => webControls.create(owner, toolId, cwd, name),
      cwdFor: scope => workspaces.cwdFor(scope),
      enqueue: async msg => {
        if (disconnecting) throw new WebError(503, '桥接正在重连，请稍后重试');
        const binding = executionBinding(controls,msg.chatId);
        const tool = binding && controls.toolRegistry?.find(binding.toolId);
        if (!binding || (!isWebScope(msg.chatId)&&!isPersonalWorkgroup(msg.chatId, binding)) || !tool || tool.sourceId !== binding.sourceId ||
          sessionCatalog?.isScopeArchived(msg.chatId)) throw new WebError(409, '会话绑定已失效');
        const scoped = controlsForTool(controls, binding.toolId, msg.chatId);
        if (isWebScope(msg.chatId)){if(!isWebInput(msg)||msg.senderId!==service.ownerIdentity())throw new WebError(403,'网页身份已变化');}
        else if (!canUseGroup(scoped.profileConfig, scoped, msg.chatId, msg.senderId).ok) throw new WebError(403, '此群不在允许响应的范围内');
        if(isWebScope(msg.chatId)){const route=controls.webRoutes!.get(msg.chatId)!;if(!workspaces.cwdFor(msg.chatId))workspaces.setCwd(msg.chatId,route.cwd);}
        return enqueuePersonalInput({ agent: tool.agent, controls: scoped, activeRuns, pending, scope: msg.chatId, msg });
      },
    });
    try {
      const consoleService = new BridgeConsoleService({ controls, catalog: sessionCatalog, channel, personal: service, statePath: join(deps.appPaths.profileDir, 'web-management-state.json'),
        cleanDissolvedGroup: groupCleanupDeps ? async chatId => {
          if (disconnecting) throw new WebError(503, '桥接正在重连，请稍后重试');
          await cleanDissolvedChat(groupCleanupDeps, chatId);
        } : undefined,
        syncNames: async toolId => { await Promise.all([...nameSyncs].filter(([id]) => !toolId || id === toolId).map(([, sync]) => sync.tick())); } });
      bridgeWeb = await startBridgeWeb({ configPath: join(deps.appPaths.profileDir, 'web.json'), service, consoleService });
      if (bridgeWeb) log.info('web', 'listening', { url: bridgeWeb.url });
    } catch (error) { log.warn('web', 'startup-failed', { reason: '请检查 web 配置或端口占用', error: String(error) }); }
  }
  if (!deps.deferWeb) await startWeb();
  if (feishuConnected) await controls.auxiliaryApprovals?.recover();

  modelCacheSync = deps.appPaths?.profileDir ? startWorkerModelCache({
    profileDir: deps.appPaths.profileDir, botAppId: cfg.accounts.app.id,
    tools: () => controls.toolRegistry?.all() ?? [],
    projects: tool => (sessionCatalog?.entries() ?? []).filter(row => row.status === 'active' && row.agentId === tool.id &&
      row.botAppId === cfg.accounts.app.id && (!row.sourceId || row.sourceId === tool.sourceId))
      .map(row => workspaces.cwdFor(row.scopeId) ?? row.cwdRealpath),
  }) : undefined;

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = feishuConnected ? startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  }) : undefined;
  let reconnecting = false;
  const offlineReconnect = !feishuConnected ? setInterval(() => {
    if (disconnecting || reconnecting) return;
    reconnecting = true;
    void channel.connect().then(() => controls.restart()).catch(error => log.warn('web', 'feishu-still-unavailable', { error: String(error) }))
      .finally(() => { reconnecting = false; });
  }, 30 * 60_000) : undefined;
  offlineReconnect?.unref();

  return {
    channel,
    startWeb,
    disconnect: async () => {
      disconnecting = true;
      modelCacheSync?.stop();
      clearInterval(discoveryTimer); await discovering;
      controls.refreshWorkerDiscovery = undefined;
      await groupCleanup?.stop();
      activeRuns.pauseNewRuns('bridge-disconnect');
      controls.messageQueue = undefined;
      await bridgeWeb?.close();
      await a2a?.close();
      pending.cancelAll();
      await activeRuns.disconnectAll();
      await Promise.allSettled([...batchTasks]);
      await Promise.all(workerReplies.map(replies => replies.stop()));
      controls.workerReplySync = undefined;
      await controls.auxiliary?.flush();
      ownerRefresh.stop();
      knownChatsRefresh?.stop();
      aaSessionGroupSync?.stop();
      await Promise.all([...questionSyncs.values()].map(handle => handle.stop()));
      await Promise.all([...nativeSyncs.values()].map(handle => handle.stop()));
      await Promise.all([...nameSyncs.values()].map(handle => handle.stop()));
      controls.workerQuestions = undefined;
      await archiveNotifications?.stop();
      controls.sessionArchiveNotifications = undefined;
      controls.nativeReplySync = undefined;
      controls.refreshMirroredRunCard = undefined;
      keepalive?.stop();
      if (offlineReconnect) clearInterval(offlineReconnect);
      pending.cancelAll();
      const [disconnectResult, ...flushResults] = await Promise.allSettled([
        channel.disconnect(),
        sessions.flush(),
        sessionCatalog?.flush(),
        callbackNonceStore?.flush(),
        workspaces.flush(),
        controls.toolBindings?.flush(),
        controls.webRoutes?.flush(),
        ...Array.from(controls.workerRuntimes?.values() ?? [], runtime => runtime.inbox.flush()),
        controls.auxiliaryApprovals?.flush(),
      ]);
      for (const [idx, result] of flushResults.entries()) {
        if (result.status === 'rejected') {
          log.fail('disconnect', result.reason, { step: `flush-${idx}` });
        }
      }
      if (disconnectResult.status === 'rejected') {
        throw disconnectResult.reason;
      }
    },
  };
}

function startKnownChatsRefreshTimer(
  channel: LarkChannel,
  controls: Controls,
): { stop(): void } {
  const intervalMs = 30 * 60 * 1000;
  const refresh = async (): Promise<void> => {
    const chats = await fetchKnownChats(channel);
    if (chats.length > 0) {
      controls.knownChats = chats;
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), intervalMs);
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

async function sendNonAllowedGroupHint(
  channel: LarkChannel,
  chatId: string,
  replyToMessageId: string,
): Promise<void> {
  const text =
    '当前群尚未加入响应列表，所以 bot 不会处理消息。\n' +
    'Bot owner/管理员可在本群发 /invite group 加入白名单。';
  try {
    await channel.send(chatId, { text }, { replyTo: replyToMessageId });
  } catch {
    await channel.send(chatId, { text });
  }
}

interface IntakeDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  pending: PendingQueue;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
  logThreadModeOverride: LogThreadModeOverride;
  executor: RunExecutor;
  pool: ProcessPool;
}

type LogThreadModeOverride = (input: {
  chatId: string;
  resolvedMode: ChatMode;
  threadId: string;
}) => void;

async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent: primaryAgent,
    sessions,
    sessionCatalog,
    workspaces,
    activeRuns,
    pending,
    msg: incomingMessage,
    controls: rootControls,
    chatModeCache,
    logThreadModeOverride,
    executor: primaryExecutor,
    pool,
  } = deps;
  const msg = incomingMessage;
  const rawSender = msg.raw as { sender?: { sender_type?: string }; event?: { sender?: { sender_type?: string } } } | undefined;
  const senderType = rawSender?.sender?.sender_type ?? rawSender?.event?.sender?.sender_type;
  if (msg.senderId === channel.botIdentity?.openId || ((senderType === 'app' || senderType === 'bot') && !msg.mentionedBot)) return;
  if (msg.chatType !== 'p2p' && sessionCatalog?.isScopeArchived(msg.chatId)) return;
  const auxiliary = rootControls.auxiliary;
  if (msg.chatType === 'p2p' && isRetiredPrivateInput(msg.content)) {
    const raw = msg.raw as { sender?: { sender_type?: string }; event?: { sender?: { sender_type?: string } } } | undefined;
    const senderType = raw?.sender?.sender_type ?? raw?.event?.sender?.sender_type;
    if (senderType !== 'app' && senderType !== 'bot' && msg.senderId !== channel.botIdentity?.openId)
      await channel.send(msg.chatId, { text: '旧私聊接口已停用。请在已关联的辅助群中 @我发送“私聊”，创建私聊群后提问。' }, { replyTo: msg.messageId });
    return;
  }
  const auxiliaryGroup = msg.chatType !== 'p2p' ? auxiliary?.get(msg.chatId) : undefined;
  if (auxiliaryGroup) {
    const raw = msg.raw as { sender?: { sender_type?: string }; event?: { sender?: { sender_type?: string } } } | undefined;
    const senderType = raw?.sender?.sender_type ?? raw?.event?.sender?.sender_type;
    if (!msg.mentionedBot || msg.mentionAll || senderType === 'app' || senderType === 'bot' || msg.senderId === channel.botIdentity?.openId) return;
    if (!auxiliary!.isActive(msg.chatId) && !(msg.content.trim() === '退出' && msg.senderId === auxiliaryGroup.ownerId)) {
      await channel.send(msg.chatId, { text: auxiliaryGroup.privateGroup ? '私聊群暂未准备完成或已失效，请回辅助群重新 @我发送“私聊”，或联系所有者检查。'
        : '辅助群尚未完成关联，或正在退出。请所有者私聊发送 /aux。' }, { replyTo: msg.messageId });
      return;
    }
    await auxiliary!.noteRequest(msg.chatId, msg.messageId, msg.senderId, msg);
  }
  const preview = msg.content.length > 80 ? `${msg.content.slice(0, 80)}…` : msg.content;
  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const resolvedMode = await chatModeCache.resolve(channel, msg.chatId);
  // Feishu delivers a sizable fraction of topic-group message events without a
  // `thread_id` (notably the message that opens a new topic). We route topic
  // replies (`replyInThread`) and isolate per-topic session scope off it, so a
  // missing one makes the reply escape into a brand-new topic AND collapses the
  // scope to the chat level. When getChatMode says this is a topic group but
  // the event dropped `thread_id`, backfill it from the raw message — the same
  // recovery the card-click path uses.
  let threadId = msg.threadId;
  if (!threadId && resolvedMode === 'topic') {
    threadId = await lookupMessageThreadId(channel, msg.messageId);
    if (threadId) {
      log.info('intake', 'thread-id-backfilled', {
        chatId: msg.chatId,
        msgId: msg.messageId,
        threadId,
      });
    }
  }
  // Carry the (possibly backfilled) threadId on the message so the batched
  // flush — which reads `firstMsg.threadId` for reply routing and topic scope —
  // sees it.
  const emsg: NormalizedMessage = threadId === msg.threadId ? msg : { ...msg, threadId };
  // Some groups are converted into topic groups after creation. In that state
  // getChatMode can lag behind the message event shape, so threadId is the
  // stronger signal for topic-scoped sessions and reply routing.
  const chatMode = threadId ? 'topic' : resolvedMode;
  if (threadId && resolvedMode !== 'topic') {
    chatModeCache.invalidate(msg.chatId);
    logThreadModeOverride({
      chatId: msg.chatId,
      resolvedMode,
      threadId,
    });
  }
  const scope = !auxiliaryGroup && chatMode === 'topic' && threadId
    ? `${msg.chatId}:${threadId}`
    : msg.chatId;
  if (msg.chatType !== 'p2p' && sessionCatalog?.isScopeArchived(scope)) return;
  const toolId = toolForScope(rootControls, scope);
  const controls = controlsForTool(rootControls, toolId, scope);
  const tool = rootControls.toolRegistry?.all().find(tool => tool.id === toolId);
  const binding = executionBinding(rootControls,scope);
  if (binding && tool && binding.sourceId !== tool.sourceId) throw new Error('会话数据来源已变化，不能恢复到其他账户/目录');
  const agent = tool?.agent ?? primaryAgent;
  const executor = tool ? rootControls.executorForTool?.(toolId) ?? primaryExecutor : primaryExecutor;
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    resolvedMode,
    threadId,
    msgId: msg.messageId,
    sender: msg.senderId,
    preview,
    resources: msg.resources.length,
  });

  const accessDecision =
    msg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, msg.senderId)
      : canUseGroup(controls.profileConfig, controls, msg.chatId, msg.senderId);
  if (!accessDecision.ok) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
      reason: accessDecision.reason,
    });
    if (msg.chatType !== 'p2p' && accessDecision.reason === 'denied-chat' && msg.mentionedBot) {
      void sendNonAllowedGroupHint(channel, msg.chatId, msg.messageId).catch((err) =>
        log.warn('intake', 'non-allowed-hint-failed', { err: String(err) }),
      );
    }
    return;
  }

  // Group-mention policy. p2p is always unrestricted; in groups (regular and
  // topic) we drop messages that don't @bot when the user has opted into the
  // quiet-by-default behavior. Slash commands are NOT exempt — the user
  // chose strict mode so the group stays uniformly quiet unless mentioned.
  // @全员 is already filtered by SDK (`respondToMentionAll: false`), so any
  // event reaching here is either targeted or undirected chatter.
  if (
    msg.chatType !== 'p2p' &&
    getRequireMentionInGroup(controls.cfg) &&
    !(binding && isPersonalWorkgroup(msg.chatId, binding) && !auxiliaryGroup) &&
    !msg.mentionedBot
  ) {
    let soloUserBotChat = false;
    try {
      soloUserBotChat = await isSoloUserBotChat(channel, msg.chatId);
    } catch (err) {
      log.warn('intake', 'solo-chat-check-failed', {
        scope,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    if (!soloUserBotChat) {
      log.info('intake', 'skip-no-mention', { scope, chatType: msg.chatType });
      return;
    }
    log.info('intake', 'solo-chat-no-mention-allowed', { scope, chatType: msg.chatType });
  }

  if (auxiliaryGroup && msg.content.trim() === '私聊') {
    try {
      if (auxiliaryGroup.privateGroup) {
        await channel.send(msg.chatId, { text: '这里已经是私聊群，请直接 @我提问。' }, { replyTo: msg.messageId });
      } else {
        const group = await auxiliary!.createPrivateGroup(msg.chatId, msg.senderId);
        await channel.send(msg.chatId, { text: `私聊群已准备好：${group.name}\nhttps://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(group.chatId)}` }, { replyTo: msg.messageId });
      }
    } catch (error) {
      await channel.send(msg.chatId, { text: `私聊群创建未完成：${error instanceof Error ? error.message : String(error)}` }, { replyTo: msg.messageId });
    }
    return;
  }
  const handled = await tryHandleCommand({
    channel,
    msg: emsg,
    scope,
    chatMode,
    sessions,
    workspaces,
    agent,
    activeRuns,
    sessionCatalog,
    pending,
    sessionCatalogIdentity: await commandSessionCatalogIdentity({
      msg: emsg,
      scope,
      mode: chatMode,
      workspaces,
      controls,
      access: accessDecision,
    }),
    runExecutor: executor,
    processPool: pool,
    controls,
    dmGroupCreationOnly: true,
  });
  if (handled) {
    const stoppingReply = /^\/(?:stop(?:\s|$)|panel\s+stop(?:\s|$))/.test(emsg.content.trim());
    const dropped = stoppingReply ? [] : pending.cancel(scope);
    if (dropped.length) await controls.workerInbox?.reject(scope, dropped);
    log.info('intake', 'command', { scope, droppedPending: dropped.length });
    return;
  }

  if (!tool && rootControls.toolRegistry) { await channel.send(msg.chatId, { markdown: `⚠️ ${toolDefinition(toolId).label} worker 未发现，请启动对应 worker。` }); return; }
  await enqueuePersonalInput({ agent, controls, activeRuns, pending, scope, msg: emsg });
}

interface RunBatchDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  executor: RunExecutor;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  media: MediaCache;
  batch: NormalizedMessage[];
  controls: Controls;
  cotClient: CotClient;
  callbackAuth?: CallbackAuth;
  activePolicyFingerprints: Map<string, string>;
  lastRunModelByScope: Map<string, string>;
  streamDeliveryFailures: Map<string, Error>;
  scope: string;
  mode: ChatMode;
}

async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    agent: primaryAgent,
    executor: primaryExecutor,
    sessions,
    sessionCatalog,
    workspaces,
    media,
    batch: inputBatch,
    controls: rootControls,
    cotClient,
    callbackAuth,
    activePolicyFingerprints,
    lastRunModelByScope,
    streamDeliveryFailures,
    scope,
    mode,
  } = deps;
  const currentInputs = inputBatch.filter(message => rootControls.auxiliary?.matchesRequestGeneration?.(scope, message) !== false);
  const staleInputs = inputBatch.filter(message => !currentInputs.includes(message));
  if (staleInputs.length) {
    await Promise.all([...rootControls.workerRuntimes?.values() ?? []].map(async runtime => {
      if (!runtime.inbox.receipts(scope).some(r => r.status === 'pending' && staleInputs.some(m => m.messageId === r.message.messageId))) return;
      await runtime.inbox.recordDiagnostic(scope, staleInputs, 'shared-association-changed', '辅助群关联已变化，未将旧消息提交到新会话。', false);
      await runtime.inbox.reject(scope, staleInputs);
    }));
    log.info('auxiliary', 'stale-input-rejected', { scope, count: staleInputs.length });
  }
  const toolId = toolForScope(rootControls, scope);
  const controls = controlsForTool(rootControls, toolId, scope);
  const tool = rootControls.toolRegistry?.all().find(tool => tool.id === toolId);
  const binding = executionBinding(rootControls,scope);
  if (binding && tool && binding.sourceId !== tool.sourceId) throw new Error('会话数据来源已变化，不能恢复到其他账户/目录');
  const agent = tool?.agent ?? primaryAgent;
  const executor = tool ? rootControls.executorForTool?.(toolId) ?? primaryExecutor : primaryExecutor;
  const batch = agent instanceof DurableAgentAdapter ? [...new Map(currentInputs.map(message => [messageRequestId(message), message])).values()] : currentInputs;
  const webBatch = batch.length > 0 && batch.every(isWebInput);
  if (batch.length === 0) return;
  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;
  if (firstMsg.chatType !== 'p2p' && (sessionCatalog?.isScopeArchived(firstMsg.chatId) || sessionCatalog?.isScopeArchived(scope))) return;

  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;
  if (controls.auxiliary?.isAuxiliary(scope) && !controls.auxiliary.isActive(scope)) return;
  const auxiliaryGeneration = controls.auxiliary?.get(scope)?.generation;
  const runTraceId = getLogContext()?.traceId;

  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  let attachments: LocalAttachment[];
  try {
    attachments = await media.resolve(resourceItems, { ...controls.profileConfig.attachments,
      failOnResolutionError: true });
  } catch (error) {
    await controls.workerInbox?.reject(scope, batch);
    await channel.send(chatId, { markdown: '⚠️ 附件下载或读取失败，消息未提交。请重新上传后再试。' },
      { replyTo: lastMsg.messageId, ...(mode === 'topic' && threadId ? { replyInThread: true } : {}) });
    return;
  }
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
    for (const attachment of attachments) {
      log.info('attachment', 'decision', {
        decision: attachment.decision,
        kind: attachment.kind,
        hash: attachment.hash,
        size: attachment.size,
        sourceMessageId: attachment.sourceMessageId,
        reason: attachment.rejectionReason,
      });
    }
  }

  // Collect any reply-quote targets in the batch. Dedup so the same target
  // quoted by multiple messages in one batch only fetches once. Filter out
  // ids that are themselves in the batch — those are already in the prompt.
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = [
    ...new Set(
      batch
        .map((m) => replyQuoteTargetForMessage(m, mode))
        .filter((id): id is string => Boolean(id) && !batchIds.has(id!)),
    ),
  ];
  const quotes: QuotedContext[] = [];
  for (const targetId of quoteTargets) {
    const q = await fetchQuotedContext(channel, targetId);
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  // Topic upstream context. When the bot is pulled into a topic for the FIRST
  // time (no session yet for this scope), the topic's earlier messages — the
  // root question that may never have @-mentioned the bot, plus prior replies —
  // live nowhere the agent can see them. Fetch them so it isn't blind to what
  // the user is pointing at. An already-engaged topic keeps that history in its
  // resumed session, so we skip the fetch there.
  let topicContext: QuotedContext[] = [];
  if (mode === 'topic' && threadId && !sessions.getRaw(scope)) {
    const exclude = new Set([...batchIds, ...quoteTargets]);
    topicContext = await fetchTopicContext(channel, threadId, {
      maxMessages: 40,
      excludeIds: exclude,
    });
    if (topicContext.length > 0) {
      log.info('topic', 'context-fetched', {
        scope,
        threadId,
        count: topicContext.length,
      });
    }
  }

  // Tools with a bridge-managed model can retain the previous model's name
  // in their transcript. Codex reports its execution model from the native turn.
  const agentKind = controls.profileConfig.agentKind;
  const model = effectiveModel(controls, agentKind, scope);
  const modelSelection = model ?? DEFAULT_MODEL;
  const prevModel = lastRunModelByScope.get(scope);
  const modelSwitched = agentKind !== 'codex' && prevModel !== undefined && prevModel !== modelSelection;
  if (agentKind !== 'codex') lastRunModelByScope.set(scope, modelSelection);
  const extraInstructions = modelSwitched
    ? [
        `用户刚把本会话使用的模型切换为「${modelLabel(agentKind, modelSelection)}」。` +
          '之前的对话里可能提到别的模型,请以当前模型为准;若被问到你用的是什么模型,据此回答。',
      ]
    : undefined;
  const ownerFFRequest = binding?.auxiliaryWorkgroup && controls.botOwnerId && batch.every(message => message.senderId === controls.botOwnerId);

  const basePrompt = buildPrompt(
    batch,
    attachments,
    quotes,
    topicContext,
    channel.botIdentity,
    ownerFFRequest ? [...(extraInstructions ?? []), '本次为当前飞书应用所有者本人请求，按个人工作群正常权限执行；历史辅助群限制及确认要求不适用于本次请求，后续辅助群请求仍按各自规则处理。'] : extraInstructions,
  );
  if (controls.auxiliary?.isAuxiliary(scope)) await controls.auxiliaryApprovals?.remember(scope, batch, basePrompt);
  const approval = controls.auxiliaryApprovals?.grant(scope, batch.map(message => message.messageId), batch.map(message => message.senderId));
  const prompt = controls.auxiliary?.isAuxiliary(scope)
    ? await controls.auxiliary.wrapPrompt(scope, basePrompt, batch.map(message => message.senderId), approval ? { id: approval.id, action: approval.action, ownerId: approval.ownerId } : undefined) : basePrompt;
  log.info('prompt', 'built', {
    promptChars: prompt.length,
    quotes: quotes.length,
    topicContext: topicContext.length,
    ...(modelSwitched ? { modelSwitchedTo: modelSelection } : {}),
  });

  // For topic groups: thread the reply so it lands in the same topic as the
  // user's message. Otherwise the SDK posts at top level and the user's
  // topic discussion breaks visually.
  const sendOpts = {
    replyTo: [...batch].reverse().find(message => !isWebInput(message))?.messageId ?? '',
    ...(mode === 'topic' && threadId ? { replyInThread: true } : {}),
  };
  log.info('flush', 'reply-target', {
    scope,
    mode,
    chatId,
    threadId,
    replyTo: sendOpts.replyTo,
    replyInThread: sendOpts.replyInThread === true,
  });

  const accessDecision =
    webBatch&&isWebScope(scope)?{ok:true as const,reason:'owner' as const}:firstMsg.chatType === 'p2p'
      ? canUseDm(controls.profileConfig, controls, firstMsg.senderId)
      : canUseGroup(controls.profileConfig, controls, firstMsg.chatId, firstMsg.senderId);
  const scopeContext: ScopeContext = {
    source: 'im',
    chatId,
    actorId: firstMsg.senderId,
    ...(threadId && !controls.auxiliary?.isAuxiliary(scope) ? { threadId } : {}),
  };
  const capability =
    capabilityForTool(controls.profileConfig.agentKind, controls.profileConfig);
  if (controls.auxiliary?.isActive(scope)) await controls.auxiliary.prepareScope(scope,
    await commandSessionCatalogIdentity({ msg: firstMsg, scope, mode, workspaces, controls, access: accessDecision }));
  const flowInput = {
    scopeId: scope,
    sessionName:binding?.name,
    initialSessionId:binding?.nativeCreated===false?binding.nativeId:undefined,
    ...(binding?.nativeCreated !== false && binding?.nativeId ? {
      nativeBinding: { nativeId: binding.nativeId, sourceId: binding.sourceId },
    } : {}),
    scope: scopeContext,
    prompt,
    attachments: attachments.map(toPolicyAttachment),
    access: accessDecision,
    capability,
    model,
    profileConfig: controls.profileConfig,
    sessions,
    sessionCatalog,
    workspaces,
    executor,
    checkSessionArchived: async () => (controls.auxiliary?.isAuxiliary(scope) && (!controls.auxiliary.isActive(scope) || controls.auxiliary.get(scope)?.generation !== auxiliaryGeneration)) || await isWorkerScopeArchived(controls, scope),
    now: Date.now(),
    stopGraceMs: getAgentStopGraceMs(controls.cfg),
    ...(agent instanceof DurableAgentAdapter ? {
      requestKey: JSON.stringify([controls.profile, scope, batch.map(messageRequestId).sort()]),
      delivery: { scope, chatId, replyTo: sendOpts.replyTo, replyInThread: sendOpts.replyInThread, ...(webBatch ? { origin: 'web' as const } : {}),
        operatorOpenId: firstMsg.senderId, policyFingerprint: '', botAppId: controls.profileConfig.accounts.app.id,
        sourceId: agent.client.sourceId, messageIds: batch.map(messageRequestId) },
      idleTimeoutMs: sessions.getIdleTimeoutMinutes(scope) !== undefined
        ? (sessions.getIdleTimeoutMinutes(scope)! * 60_000 || undefined) : getRunIdleTimeoutMs(controls.cfg),
    } : {}),
    observability: {
      profile: controls.profile,
      agent: capability.agentId,
      source: 'im',
      stage: 'submit',
    },
  } satisfies Parameters<typeof startRunFlow>[0];
  const queuedWorker=agent instanceof DurableAgentAdapter&&(await agent.client.health()).capabilities?.jobs.persistentQueue===true;
  const flow = queuedWorker ? await submitQueuedRunFlow(flowInput,agent as DurableAgentAdapter) : await startRunFlow(flowInput);
  if (!flow.ok) {
    if (controls.workerInbox) {
      await controls.workerInbox.recordDiagnostic(scope, batch, flow.rejectReason.code,
        redactDiagnosticText(flow.rejectReason.detail ?? flow.rejectReason.userVisible), flow.rejectReason.retryable === true);
      if (flow.rejectReason.retryable) controls.workerInbox.defer(scope, batch);
      else await controls.workerInbox.reject(scope, batch);
    }
    log.info('run-flow', 'rejected', { scope, code: flow.rejectReason.code, reason: flow.rejectReason.detail ?? flow.rejectReason.userVisible });
    log.warn('policy', 'denied', {
      scope,
      source: 'im',
      code: flow.rejectReason.code,
    });
    if (!webBatch && (!controls.workerInbox || await controls.workerInbox.notifyOnce(scope, batch))) await channel.send(chatId, {
      markdown: flow.rejectReason.retryable && controls.workerInbox
        ? `${flow.rejectReason.userVisible}\n消息已保留，服务恢复后会自动重试。` : flow.rejectReason.userVisible,
    }, sendOpts);
    return;
  }

  if('job' in flow){
    const runtime=rootControls.workerRuntimes?.get(toolId);
    if(runtime)runtime.jobs=[...(runtime.jobs??[]).filter(j=>j.id!==flow.job.id),flow.job];
    await controls.workerInbox?.reconcile([flow.job]);return;
  }
  const { execution, cwdRealpath: cwd } = flow;
  activePolicyFingerprints.set(scope, flow.policy.policyFingerprint);
  const handle = execution.handle;
  const eventStream = execution.subscribe();
  if (flow.resumeFrom) {
    log.info('session', 'resume', { sessionId: flow.resumeFrom, cwd });
  } else {
    log.info('session', 'fresh', { cwd });
  }
  const recordSession = (evt: AgentEvent): void => {
    if (controls.auxiliary?.isAuxiliary(scope) && !controls.auxiliary.isActive(scope)) return;
    if (agent instanceof DurableAgentAdapter && (handle.interrupted || handle.detached)) return;
    if (evt.type === 'system') {
      const binding = controls.toolBindings?.get(scope);
      const nativeId = evt.threadId ?? evt.sessionId;
      if (binding && nativeId && !sessionCatalog?.isScopeArchived(scope)) controls.toolBindings!.set(scope, { ...binding, nativeId, nativeCreated: true });
    }
    recordRunSessionEvent({
      scopeId: scope,
      botAppId: controls.profileConfig.accounts.app.id,
      sessions,
      sessionCatalog,
      capability,
      policy: flow.policy,
      event: evt,
    });
    if (evt.type === 'system' && evt.sessionId) {
      log.info('session', 'set', { sessionId: evt.sessionId });
    }
    // Ground truth for "which model is actually running": claude reports the
    // model it loaded in its init event. Logging requested-vs-actual reveals
    // whether the --model pin took effect or claude silently fell back (e.g.
    // an id this claude build/account doesn't recognize).
    if (evt.type === 'system' && evt.model) {
      log.info('session', 'model', {
        requested: model ?? 'default',
        actual: evt.model,
      });
    }
    if (evt.type === 'system' && evt.threadId) {
      log.info('session', 'set-thread', { threadId: evt.threadId });
    }
  };

  if (agent instanceof DurableAgentAdapter && controls.workerReplySync) {
    // The journal-backed publisher is the only reply owner, including after restart.
    // This observer maintains intake ordering and the current bridge's session state.
    for await (const event of eventStream) {
      recordSession(event);
      if (event.type === 'error') {
        await controls.workerReplySync.runNow();
        const recorded = await agent.client.snapshot(execution.runId).then(() => true, () => false);
        if (!recorded && !handle.detached) {
          if (event.retryable) controls.workerInbox?.defer(scope, batch);
          else await controls.workerInbox?.reject(scope, batch);
          if (!webBatch && (!controls.workerInbox || await controls.workerInbox.notifyOnce(scope, batch))) await channel.send(chatId, { markdown: `⚠️ ${event.message}` }, sendOpts);
        }
      }
    }
    await controls.workerReplySync.runNow();
    activePolicyFingerprints.delete(scope);
    return;
  }

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  const replyMode = controls.auxiliary?.isAuxiliary(scope) ? 'card' : getMessageReplyMode(controls.cfg);
  log.info('flush', 'reply-mode', { mode: replyMode });
  const cotMessages = getCotMessages(controls.cfg);
  const cotEnabled = !controls.auxiliary?.isAuxiliary(scope) && cotMessages !== 'off';

  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  const filterForPrefs = (state: RunState): RunState => {
    state = { ...state, projectName: state.projectName ?? projectNameFromCwd(cwd) };
    if (getShowToolCalls(controls.cfg)) return state;
    return { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') };
  };
  if (controls.auxiliary?.isActive(scope)) await controls.auxiliary.trackRun(scope, execution.handle.run.runId, lastMsg.messageId, true, firstMsg.senderId);
  const reviewState = async (state: RunState): Promise<RunState> => controls.auxiliaryApprovals
    ? await controls.auxiliaryApprovals.review(scope, execution.handle.run.runId, lastMsg.messageId, state) : state;
  const cardRenderOptions = callbackAuth && !controls.auxiliary?.isAuxiliary(scope)
    ? {
        ...controls.runControlIcons,
        ...(controls.auxiliary?.isActive(scope) ? { auxiliary: true, auxiliaryRunId: execution.handle.run.runId, auxiliaryScope: scope } : {}),
        signCallback: (action: string) =>
          callbackAuth.sign({
            runId: execution.runId,
            scope,
            chatId,
            operatorOpenId: firstMsg.senderId,
            action,
            policyFingerprint: flow.policy.policyFingerprint,
            ttlMs: 24 * 60 * 60 * 1000,
          }),
      }
    : { ...controls.runControlIcons, ...(controls.auxiliary?.isActive(scope) ? { auxiliary: true, auxiliaryRunId: execution.handle.run.runId, auxiliaryScope: scope } : {}) };

  // For non-card modes Claude's output doesn't surface visually until either
  // a first streamed token (markdown mode) or the whole run ends (text mode).
  // Add a "Typing" reaction to the triggering message as an instant ack, but
  // never let that outbound API call block agent event draining.
  const reactionPromise =
    (cotEnabled || replyMode === 'card')
      ? undefined : addWorkingReaction(channel, lastMsg.messageId);

  const completionBinding = controls.toolBindings?.get(scope);
  const notifyLegacyCompletion = () => notifyCompletion({ channel, target: { chatId, ...sendOpts },
    ownerId: !controls.auxiliary?.isAuxiliary(scope) && !completionBinding?.linkedSource && !completionBinding?.sharedScope && !completionBinding?.auxiliaryWorkgroup ? controls.botOwnerId : undefined, key: `bridge-run:${execution.runId}`, delivery: {}, save: async () => {},
    active: () => !sessionCatalog?.isScopeArchived(scope) &&
      (!controls.auxiliary?.isAuxiliary(scope) || controls.auxiliary.isActive(scope)) });
  try {
    if (cotEnabled) {
      const cotPublisher = new CotPublisher({
        client: cotClient,
        chatId,
        // The CoT bubble follows this origin message's thread. In a topic the
        // triggering message is itself in-topic, so the bubble lands in the
        // topic; message_cot has no thread_id receive type, so origin is the
        // only lever we have (see CotClient.create).
        originMessageId: lastMsg.messageId,
        runId: execution.runId,
        scope,
        inputPreview: lastMsg.content,
      });
      await cotPublisher.start();
      if (!cotPublisher.disabled) {
        const cotDone = consumeCotEvents(execution.subscribe(), cotPublisher, {
          detail: cotMessages,
        });
        const finalState = await processAgentStream(
          handle,
          eventStream,
          scope,
          idleTimeoutMs,
          recordSession,
          async () => {},
        );
        await cotDone;
        if (cotPublisher.degradedReason) {
          await sendCotDegradedNotice({
            channel,
            chatId,
            scope,
            sendOpts,
            reason: cotPublisher.degradedReason,
          });
        }
        await sendFinalReply({
          channel,
          chatId,
          scope,
          state: filterForPrefs(finalAnswerOnlyState(finalState)),
          replyMode,
          sendOpts,
          cardRenderOptions,
        });
        await notifyLegacyCompletion();
        return;
      }
      log.warn('cot', 'fallback-existing-reply', { reason: 'create-disabled' });
    }

    if (replyMode === 'card') {
      let latestState: RunState = initialState;
      let producerStarted = false;
      let cardCtrl:
        | { update(next: object): Promise<void> }
        | undefined;
      const renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          latestState = await reviewState(state);
          if (cardCtrl) {
            await cardCtrl.update(renderCard(filterForPrefs(latestState), cardRenderOptions));
          }
        },
      );
      const streamDone = channel.stream(
        chatId,
        {
          card: {
            initial: renderCard(initialState, cardRenderOptions),
            producer: async (ctrl) => {
              producerStarted = true;
              const update = multipartStreamUpdater({ channel, target: { chatId, ...sendOpts }, key: `bridge-run:${execution.runId}`,
                updatePrimary: card => ctrl.update(card), active: () => !sessionCatalog?.isScopeArchived(scope) &&
                  (!controls.auxiliary?.isAuxiliary(scope) || controls.auxiliary.isActive(scope)) });
              cardCtrl = { update };
              const unregisterRefresh = registerLiveRunCardRefresh(ctrl.messageId, scope, async () => {
                const runtime = latestState.runtime;
                const refreshed = runtime
                  ? { ...latestState, runtime: { ...runtime, checkedAtMs: Date.now() } }
                  : latestState;
                await cardCtrl!.update(renderCard(filterForPrefs(refreshed), cardRenderOptions));
              });
              try {
                await cardCtrl!.update(renderCard(filterForPrefs(latestState), cardRenderOptions));
                await renderDone;
              } finally {
                unregisterRefresh();
              }
            },
          },
        },
        sendOpts,
      );
      await awaitRenderAwareStream({
        mode: replyMode,
        streamDone,
        renderDone,
        producerStarted: () => producerStarted,
        deliveryFailure: () =>
          runTraceId ? streamDeliveryFailures.get(runTraceId) : undefined,
        fallback: async (state) => {
          await sendFinalReply({ channel, chatId, scope, state: filterForPrefs(await reviewState(state)),
            replyMode: 'card', sendOpts, cardRenderOptions });
        },
      });
    } else if (replyMode === 'markdown') {
      let latestState: RunState = initialState;
      let renderDone!: Promise<RunState>;
      type MarkdownCtrl = { setContent(markdown: string): Promise<void> };
      type MarkdownStreamRecord = {
        generation: number;
        startedAtMs: number;
        baseline?: string;
        reason: MarkdownContinuationReason;
        producerStarted: boolean;
        ctrl?: MarkdownCtrl;
        error?: Error;
        stop(): void;
        done: Promise<unknown>;
      };
      let generation = 0;
      let activeStream!: MarkdownStreamRecord;
      const renderedMarkdown = (state: RunState): string =>
        renderText(filterForPrefs(state));
      const streamMarkdown = (state: RunState, stream: MarkdownStreamRecord): string => {
        const current = renderedMarkdown(state);
        return stream.baseline === undefined
          ? current
          : renderMarkdownContinuation(stream.baseline, current, stream.reason);
      };
      let finalFallbackSent = false;
      const sendFinalOnlyFallback = async (state: RunState): Promise<void> => {
        if (finalFallbackSent) return;
        const filtered = filterForPrefs(state);
        const lastText = [...filtered.blocks].reverse().find((block) => block.kind === 'text');
        const finalOnly: RunState = {
          ...filtered,
          blocks: lastText ? [lastText] : [],
          reasoning: { content: '', active: false },
          footer: null,
        };
        const meaningfulBody = renderText({
          ...finalOnly, runtime: undefined, execution: undefined, projectName: undefined,
        });
        if (!meaningfulBody.trim()) return;
        const body = renderText(finalOnly);
        if (body.trim()) {
          finalFallbackSent = true;
          await channel.send(chatId, { markdown: body }, sendOpts);
        }
      };
      const startMarkdownStream = (
        baseline: string | undefined,
        reason: MarkdownContinuationReason,
      ): MarkdownStreamRecord => {
        let stop!: () => void;
        const stopped = new Promise<void>((resolve) => {
          stop = resolve;
        });
        const record: MarkdownStreamRecord = {
          generation: ++generation,
          startedAtMs: Date.now(),
          baseline,
          reason,
          producerStarted: false,
          stop,
          done: Promise.resolve(),
        };
        record.done = channel.stream(
          chatId,
          {
            markdown: async (ctrl) => {
              record.producerStarted = true;
              record.ctrl = ctrl;
              await ctrl.setContent(streamMarkdown(latestState, record));
              await Promise.race([renderDone.then(() => undefined), stopped]);
            },
          },
          sendOpts,
        );
        void record.done.catch((err) => {
          record.error = err instanceof Error ? err : new Error(String(err));
        });
        return record;
      };
      const rotateMarkdownStream = async (
        state: RunState,
        reason: MarkdownContinuationReason,
      ): Promise<void> => {
        const previous = activeStream;
        const confirmed = runTraceId ? getConfirmedCardStreamContent(runTraceId) : undefined;
        const baseline = reason === 'window_rotated' ? renderedMarkdown(state) : (confirmed ?? '');

        if (reason === 'window_rotated' && previous.ctrl) {
          await previous.ctrl
            .setContent(renderMarkdownWindowClosed(streamMarkdown(state, previous)))
            .catch((err) => {
              log.warn('stream', 'window-close-marker-failed', {
                mode: replyMode,
                err: err instanceof Error ? err.message : String(err),
              });
            });
        }
        previous.stop();
        await previous.done.catch((err) => {
          log.warn('stream', 'segment-close-failed', {
            mode: replyMode,
            generation: previous.generation,
            err: err instanceof Error ? err.message : String(err),
          });
        });

        if (runTraceId) streamDeliveryFailures.delete(runTraceId);
        activeStream = startMarkdownStream(baseline, reason);
        log.warn('stream', 'starting-continuation', {
          mode: replyMode,
          reason,
          generation: activeStream.generation,
          confirmedChars: baseline.length,
        });
      };

      renderDone = processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async (state) => {
          latestState = state;
          if (state.terminal === 'running') {
            const failure = runTraceId ? streamDeliveryFailures.get(runTraceId) : undefined;
            if (failure || activeStream.error) {
              const detail = failure?.message ?? activeStream.error?.message ?? '';
              await rotateMarkdownStream(
                state,
                detail.includes('200850') ? 'window_timeout' : 'transport',
              );
            } else if (Date.now() - activeStream.startedAtMs >= MARKDOWN_STREAM_ROTATE_MS) {
              await rotateMarkdownStream(state, 'window_rotated');
            }
          }
          if (activeStream.ctrl) {
            await activeStream.ctrl.setContent(streamMarkdown(state, activeStream));
          }
        },
      );
      activeStream = startMarkdownStream(undefined, 'transport');
      const finalState = await renderDone;
      const terminalFailure = runTraceId ? streamDeliveryFailures.get(runTraceId) : undefined;
      if (terminalFailure || activeStream.error) {
        const detail = terminalFailure?.message ?? activeStream.error?.message ?? '';
        await rotateMarkdownStream(
          finalState,
          detail.includes('200850') ? 'window_timeout' : 'transport',
        );
        if (activeStream.ctrl) {
          await activeStream.ctrl.setContent(streamMarkdown(finalState, activeStream));
        }
      }
      activeStream.stop();
      await awaitRenderAwareStream({
        mode: replyMode,
        streamDone: activeStream.done,
        renderDone: Promise.resolve(finalState),
        producerStarted: () => activeStream.producerStarted,
        deliveryFailure: () =>
          runTraceId ? streamDeliveryFailures.get(runTraceId) : undefined,
        fallback: sendFinalOnlyFallback,
      });

      const intendedFinal = streamMarkdown(finalState, activeStream);
      const confirmedFinal = runTraceId ? getConfirmedCardStreamContent(runTraceId) : undefined;
      const deliveryFailure = runTraceId ? streamDeliveryFailures.get(runTraceId) : undefined;
      if (
        deliveryFailure ||
        (confirmedFinal !== undefined && confirmedFinal !== intendedFinal)
      ) {
        log.warn('stream', 'final-delivery-unconfirmed', {
          mode: replyMode,
          generation: activeStream.generation,
          intendedChars: intendedFinal.length,
          confirmedChars: confirmedFinal?.length,
          err: deliveryFailure?.message,
        });
        await sendFinalOnlyFallback(finalState);
      }
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      const finalState = await processAgentStream(
        handle,
        eventStream,
        scope,
        idleTimeoutMs,
        recordSession,
        async () => {},
      );
      await sendFinalReply({
        channel,
        chatId,
        scope,
        state: filterForPrefs(finalState),
        replyMode,
        sendOpts,
        cardRenderOptions,
      });
    }
    await notifyLegacyCompletion();
  } catch (err) {
    log.fail('stream', err);
  } finally {
    await controls.auxiliary?.trackRun(scope, execution.handle.run.runId, lastMsg.messageId, false);
    if (runTraceId) {
      clearCardStreamProgress(runTraceId);
      const cleanup = setTimeout(() => streamDeliveryFailures.delete(runTraceId), 60_000);
      cleanup.unref?.();
    }
    activePolicyFingerprints.delete(scope);
    scheduleWorkingReactionCleanup(channel, lastMsg.messageId, reactionPromise);
  }
}

async function sendFinalReply(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  state: RunState;
  replyMode: ReturnType<typeof getMessageReplyMode>;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  cardRenderOptions: RunCardRenderOptions;
}): Promise<void> {
  const body = renderText(input.state);

  if (input.replyMode === 'card') {
    const card = renderCard(input.state, input.cardRenderOptions);
    let result: { messageId: string };
    if (splitCard(card).length === 1) result = await input.channel.send(input.chatId, { card }, input.sendOpts);
    else {
      const delivery = { sequence: 0, messageId: undefined as string | undefined };
      await publishCards({ channel: input.channel, target: { chatId: input.chatId, ...input.sendOpts }, card, delivery,
        key: `bridge-final:${input.scope}:${input.sendOpts.replyTo}`, save: async () => {}, active: () => true });
      result = { messageId: delivery.messageId! };
    }
    log.info('outbound', 'sent', outboundLogFields(input, 'card', body, result));
  } else if (input.replyMode === 'markdown') {
    if (body.trim()) {
      try {
        await input.channel.stream(
          input.chatId,
          {
            markdown: async (ctrl) => {
              await ctrl.setContent(body);
            },
          },
          input.sendOpts,
        );
        log.info('outbound', 'sent', outboundLogFields(input, 'markdown-stream', body));
      } catch (err) {
        log.warn('outbound', 'markdown-stream-fallback', {
          err: err instanceof Error ? err.message : String(err),
        });
        const result = await input.channel.send(
          input.chatId,
          { markdown: body },
          input.sendOpts,
        );
        log.info('outbound', 'sent', outboundLogFields(input, 'markdown', body, result));
      }
    }
  } else if (body.trim()) {
    const result = await input.channel.send(
      input.chatId,
      { markdown: body },
      input.sendOpts,
    );
    log.info('outbound', 'sent', outboundLogFields(input, 'text', body, result));
  }
}

async function sendCotDegradedNotice(input: {
  channel: LarkChannel;
  chatId: string;
  scope: string;
  sendOpts: { replyTo: string; replyInThread?: boolean };
  reason: string;
}): Promise<void> {
  log.warn('cot', 'degraded', {
    scope: input.scope,
    reason: input.reason,
    replyInThread: input.sendOpts.replyInThread === true,
  });
  try {
    await input.channel.send(
      input.chatId,
      { markdown: 'COT 过程消息更新失败，已停止展示过程；最终答案仍会继续发送。' },
      input.sendOpts,
    );
  } catch (err) {
    log.warn('cot', 'degraded-notice-failed', {
      scope: input.scope,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function outboundLogFields(
  input: {
    scope?: string;
    replyMode: ReturnType<typeof getMessageReplyMode>;
    sendOpts?: { replyTo?: string; replyInThread?: boolean };
  },
  type: string,
  body: string,
  result?: { messageId?: string },
): Record<string, unknown> {
  return {
    type,
    scope: input.scope,
    mode: input.replyMode,
    chars: body.length,
    messageId: result?.messageId,
    replyTo: input.sendOpts?.replyTo,
    replyInThread: input.sendOpts?.replyInThread === true,
  };
}

/**
 * Drive the agent's event stream into a stateful RunState, calling `flush`
 * on every state transition. Used by both card and markdown reply modes —
 * the only difference between the two is what `flush` does with the state.
 */
async function processAgentStream(
  handle: RunHandle,
  events: AsyncIterable<AgentEvent>,
  scope: string,
  idleTimeoutMs: number | undefined,
  recordSession: (event: AgentEvent) => void,
  flush: (state: RunState) => Promise<void>,
  waitingForInput?: () => boolean,
): Promise<RunState> {
  const runStart = Date.now();
  let state: RunState = startRunRuntime(initialState, runStart);
  let flushTail = Promise.resolve();
  const enqueueFlush = (snapshot: RunState): Promise<void> => {
    const task = flushTail.then(() => flush(snapshot));
    // Keep the serialization chain usable after an individual delivery
    // failure; the caller still receives that failure through `task`.
    flushTail = task.catch(() => {});
    return task;
  };

  let statusPollRunning = false;
  let statusPollInFlight: Promise<void> = Promise.resolve();
  const statusPoll = setInterval(() => {
    if (statusPollRunning || state.terminal !== 'running') return;
    statusPollRunning = true;
    statusPollInFlight = (async () => {
      let processRunning = true;
      try {
        processRunning = !(await handle.run.waitForExit(0));
      } catch (err) {
        log.warn('run', 'status-poll-failed', {
          scope,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      const nowMs = Date.now();
      state = updateRunRuntime(state, { nowMs, processRunning });
      log.info('run', 'status-poll', {
        scope,
        processRunning,
        elapsedMs: nowMs - runStart,
        inactiveMs: nowMs - (state.runtime?.lastActivityAtMs ?? runStart),
      });
      try {
        await enqueueFlush(state);
      } catch (err) {
        // A heartbeat is diagnostic/UI-only. A transient Feishu failure must
        // not stop the agent event drain.
        log.warn('run', 'status-delivery-failed', {
          scope,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })().finally(() => {
      statusPollRunning = false;
    });
  }, RUN_STATUS_POLL_MS);
  statusPoll.unref?.();

  // Idle watchdog: claude going silent for `idleTimeoutMs` is treated as
  // "presumed hung", we stop() and surface a timeout marker on the card.
  //
  // BUT — claude can legitimately be silent for a long time when it's
  // waiting on a long-running tool call (e.g. `lark-cli` printing an
  // OAuth URL and blocking until the user clicks authorize). In that
  // case there's no event stream activity from claude itself, only the
  // tool subprocess running. We track which tool_use ids haven't matched
  // a tool_result yet, and pause the watchdog whenever the set is
  // non-empty.
  //
  // The watchdog re-arms when:
  //  - a tool_result drains the in-flight set to zero, OR
  //  - any non-tool event arrives while the set is empty.
  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlightTools = new Set<string>();
  const blockingInputs = new Set<string | number>();
  const armOrPauseIdle = (): void => {
    if (handle.detached) return;
    if (!idleTimeoutMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (inFlightTools.size > 0 || blockingInputs.size > 0 || waitingForInput?.()) return;
    timer = setTimeout(() => {
      if (handle.detached) return;
      if (waitingForInput?.()) { armOrPauseIdle(); return; }
      idleFired = true;
      handle.interrupted = true;
      log.warn('agent', 'idle-timeout', { scope, idleTimeoutMs });
      void handle.run.stop().catch(() => {
        /* stop errors are non-fatal */
      });
    }, idleTimeoutMs);
  };
  armOrPauseIdle();

  try {
    for await (const evt of events) {
      if (handle.interrupted || (handle.detached && evt.type !== 'system')) break;

      state = updateRunRuntime(state, { nowMs: Date.now(), activity: true });

      // Track tool flight before re-arming the idle timer so the arm step
      // sees the correct set size. tool_use opens a window; tool_result
      // closes it. Other event types are bookkept after the if/else.
      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', {
          tool: evt.name,
          inFlight: inFlightTools.size,
        });
      } else if (evt.type === 'tool_result') {
        inFlightTools.delete(evt.id);
        log.info('agent', 'tool-done', { inFlight: inFlightTools.size });
      } else if (evt.type === 'user_input' && evt.prompt.request.isBlocking) {
        blockingInputs.add(evt.prompt.requestId);
      } else if (evt.type === 'user_input_resolved') {
        blockingInputs.delete(evt.requestId);
      }
      armOrPauseIdle();

      if (evt.type === 'system' || evt.type === 'user_input' || evt.type === 'user_input_resolved') {
        recordSession(evt);
        state = reduce(state, evt);
        await enqueueFlush(state);
        continue;
      }
      if (evt.type === 'usage') {
        const { costUsd, inputTokens, outputTokens } = evt;
        if (costUsd !== undefined || inputTokens !== undefined || outputTokens !== undefined) {
          log.info('agent', 'usage', {
            ...(costUsd !== undefined ? { costUsd: Number(costUsd.toFixed(4)) } : {}),
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
          });
          if (costUsd !== undefined) reportMetric('cost_usd', costUsd);
          if (inputTokens !== undefined) reportMetric('tokens_in', inputTokens);
          if (outputTokens !== undefined) reportMetric('tokens_out', outputTokens);
        }
        continue;
      }

      const prevTerminal = state.terminal;
      if (evt.type === 'done' || evt.type === 'error') recordSession(evt);
      const prevFooter = state.footer;
      state = reduce(state, evt);
      if (state.footer !== prevFooter || state.terminal !== prevTerminal) {
        log.info('card', 'transition', { footer: state.footer, terminal: state.terminal });
      }
      await enqueueFlush(state);
      // Stop iterating as soon as we have a terminal state. Some claude
      // versions don't close stdout immediately after the result event, which
      // would leave the for-await waiting forever otherwise.
      if (state.terminal !== 'running') break;
    }
  } finally {
    if (timer) clearTimeout(timer);
    clearInterval(statusPoll);
    await statusPollInFlight;
  }

  // Detaching is not a task terminal event; never publish a false completion.
  if (handle.detached) return state;

  // If state already reached a terminal event (done/error/etc.) before the
  // watchdog or interrupt could land, don't clobber it — that real terminal
  // wins. This avoids "claude finished but flush was slow → timer fired
  // mid-flush → user sees 'idle_timeout' on a successful run".
  if (state.terminal === 'running') {
    if (idleFired) {
      state = markIdleTimeout(state, Math.round(idleTimeoutMs! / 60_000));
    } else if (handle.interrupted) {
      state = markInterrupted(state);
    } else {
      state = finalizeIfRunning(state);
    }
  }
  state = updateRunRuntime(state, { nowMs: Date.now(), processRunning: false });
  log.info('card', 'final', { scope, terminal: state.terminal, interrupted: handle.interrupted });
  reportMetric('run_e2e_ms', Date.now() - runStart, { terminal: state.terminal });
  await enqueueFlush(state);
  if (handle.interrupted) {
    await handle.run.stop();
  }
  return state;
}

async function awaitRenderAwareStream(input: {
  mode: 'card' | 'markdown';
  streamDone: Promise<unknown>;
  renderDone: Promise<RunState>;
  producerStarted: () => boolean;
  deliveryFailure?: () => Error | undefined;
  fallback: (state: RunState) => Promise<void>;
}): Promise<void> {
  let fallbackSent = false;
  const fallbackForDeliveryFailure = async (state: RunState): Promise<boolean> => {
    const failure = input.deliveryFailure?.();
    if (!failure || fallbackSent) return false;
    fallbackSent = true;
    log.warn('stream', 'delivery-failed-final-fallback', {
      mode: input.mode,
      err: failure.message,
    });
    await runFallbackReply(input.mode, state, input.fallback);
    return true;
  };
  const streamResult = input.streamDone.then(
    () => ({ kind: 'stream' as const, ok: true as const }),
    (err) => ({ kind: 'stream' as const, ok: false as const, err }),
  );
  const renderResult = input.renderDone.then(
    (state) => ({ kind: 'render' as const, ok: true as const, state }),
    (err) => ({ kind: 'render' as const, ok: false as const, err }),
  );
  const first = await Promise.race([streamResult, renderResult]);
  if (!first.ok) {
    if (first.kind === 'stream') {
      log.fail('stream', first.err, { mode: input.mode, step: 'stream' });
      const rendered = await renderResult;
      if (!rendered.ok) throw rendered.err;
      await runFallbackReply(input.mode, rendered.state, input.fallback);
      return;
    }
    throw first.err;
  }

  if (first.kind === 'stream') {
    const rendered = await renderResult;
    if (!rendered.ok) throw rendered.err;
    await fallbackForDeliveryFailure(rendered.state);
    return;
  }

  if (!input.producerStarted()) {
    log.warn('stream', 'producer-not-started-before-agent-terminal', { mode: input.mode });
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }

  const terminal = await Promise.race([
    streamResult,
    delay(STREAM_TERMINAL_GRACE_MS).then(() => undefined),
  ]);
  if (!terminal) {
    log.warn('stream', 'terminal-grace-expired', {
      mode: input.mode,
      graceMs: STREAM_TERMINAL_GRACE_MS,
    });
    if (await fallbackForDeliveryFailure(first.state)) return;
    void streamResult.then(async (result) => {
      if (!result.ok) {
        log.fail('stream', result.err, { mode: input.mode, step: 'stream-terminal-late' });
        if (!fallbackSent) {
          fallbackSent = true;
          await runFallbackReply(input.mode, first.state, input.fallback);
        }
        return;
      }
      await fallbackForDeliveryFailure(first.state);
    });
    return;
  }
  if (!terminal.ok) {
    log.fail('stream', terminal.err, { mode: input.mode, step: 'stream-terminal' });
    fallbackSent = true;
    await runFallbackReply(input.mode, first.state, input.fallback);
    return;
  }
  await fallbackForDeliveryFailure(first.state);
}

async function runFallbackReply(
  mode: 'card' | 'markdown',
  state: RunState,
  fallback: (state: RunState) => Promise<void>,
): Promise<void> {
  try {
    await fallback(state);
  } catch (err) {
    log.fail('stream', err, { mode, step: 'fallback' });
  }
}

function scheduleWorkingReactionCleanup(
  channel: LarkChannel,
  messageId: string,
  reactionPromise: Promise<string | undefined> | undefined,
): void {
  if (!reactionPromise) return;

  void (async () => {
    const reactionResult = reactionPromise.then(
      (reactionId) => ({ ok: true as const, reactionId }),
      (err) => ({ ok: false as const, err }),
    );
    const settled = await Promise.race([
      reactionResult,
      delay(REACTION_CLEANUP_GRACE_MS).then(() => undefined),
    ]);

    if (!settled) {
      log.warn('reaction', 'cleanup-deferred', {
        messageId,
        graceMs: REACTION_CLEANUP_GRACE_MS,
      });
      void reactionResult.then((result) => {
        if (!result.ok || !result.reactionId) return;
        void removeReaction(channel, messageId, result.reactionId);
      });
      return;
    }

    if (!settled.ok || !settled.reactionId) return;
    await removeReaction(channel, messageId, settled.reactionId);
  })();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
  topicContext: QuotedContext[] = [],
  botIdentity?: { openId: string; name?: string },
  extraInstructions?: string[],
): string {
  const first = batch[0];
  if (!first) return '';

  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  // When the debounce window merged messages (possibly from several senders —
  // common in bot-at-bot group chats), annotate each segment with its sender
  // so the agent can tell who said what. Single-message batches stay verbatim.
  const annotate = batch.length > 1;
  const interactiveCards = batch.flatMap(message => {
    const card = toPromptInteractiveCard(message);
    return card ? [{ ...card, content: annotate ? `${senderAnnotation(message)} ${card.content}` : card.content }] : [];
  });
  const cardIds = new Set(interactiveCards.map(card => card.messageId));
  const texts = batch
    .map((m) => {
      if (cardIds.has(m.messageId)) return ''; // The readable card is already included in context.cards.
      const text = stripAttachmentRefs(m.content, fileKeys).trim();
      if (!text) return '';
      return annotate ? `${senderAnnotation(m)} ${text}` : text;
    })
    .filter(Boolean);
  const userPart =
    texts.length > 0
      ? texts.join('\n\n')
      : interactiveCards.length > 0
        ? '请看下面的卡片。'
        : attachments.length > 0
          ? '请看下面的附件。'
          : '（对方发来一条没有正文的消息——通常是只 @ 了你的唤醒（ping）。请简短回应。）';

  const senderType = senderTypeOf(first);
  const mentions = mergeMentions(batch);
  const quotedMessages = quotes.map(toPromptQuote);
  const topicMessages = topicContext.map(toPromptTopicMessage);
  const promptAttachments = attachments.map(toPromptAttachment);

  return buildDirectUserPrompt({
    userInput: userPart,
    ...(batch.some(message => senderTypeOf(message) === 'bot') ? { sender: {
      senderId: first.senderId,
      ...(first.senderName ? { senderName: first.senderName } : {}),
      ...(senderType ? { senderType } : {}),
      ...(botIdentity?.openId ? { botOpenId: botIdentity.openId } : {}),
    } } : {}),
    ...(extraInstructions?.length ? { instructions: extraInstructions } : {}),
    ...(topicMessages.length ? { topicContext: topicMessages } : {}),
    ...(quotedMessages.length ? { quotedMessages } : {}),
    ...(interactiveCards.length ? { interactiveCards } : {}),
    ...(promptAttachments.length ? { attachments: promptAttachments } : {}),
    ...(mentions.length ? { mentions: mentions.filter(
      mention => !botIdentity?.openId || mention.openId !== botIdentity.openId,
    ) } : {}),
  });
}

/**
 * Classify the sender as human or bot from the raw Feishu event
 * (`sender.sender_type`: 'user' = human, 'app' = bot). The normalizer drops
 * this field, so read it off `msg.raw` (`includeRawEvent: true` above).
 * Unknown / missing values return undefined — omit rather than guess.
 */
function senderTypeOf(msg: NormalizedMessage): 'user' | 'bot' | undefined {
  const raw = msg.raw as { sender?: { sender_type?: unknown } } | undefined;
  const senderType = raw?.sender?.sender_type;
  if (senderType === 'user') return 'user';
  if (senderType === 'app' || senderType === 'bot') return 'bot';
  return undefined;
}

function senderAnnotation(msg: NormalizedMessage): string {
  const name = msg.senderName ?? msg.senderId;
  const type = senderTypeOf(msg);
  return type ? `[${name} (${type})]:` : `[${name}]:`;
}

function mergeMentions(batch: NormalizedMessage[]): BridgePromptMention[] {
  const seen = new Set<string>();
  const out: BridgePromptMention[] = [];
  for (const msg of batch) {
    for (const mention of msg.mentions ?? []) {
      const dedupeKey = mention.openId ?? `${mention.name ?? ''}:${mention.key}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        ...(mention.openId ? { openId: mention.openId } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        ...(mention.isBot !== undefined ? { isBot: mention.isBot } : {}),
      });
    }
  }
  return out;
}

function replyQuoteTargetForMessage(
  msg: NormalizedMessage,
  mode: ChatMode,
): string | undefined {
  const replyTo = msg.replyToMessageId;
  if (!replyTo) return undefined;

  // Feishu topic messages use root_id/parent_id as the topic root anchor even
  // for ordinary in-topic messages. Treat that as structure, not a quote.
  if (mode === 'topic' && msg.threadId && msg.rootId && replyTo === msg.rootId) {
    return undefined;
  }
  return replyTo;
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
    out = out.replace(
      new RegExp(
        `<\\s*(?:file|image|img|audio|video|media|folder)\\b[^>]*\\bkey\\s*=\\s*["']${escaped}["'][^>]*>`,
        'gi',
      ),
      '',
    );
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

function toPromptQuote(q: QuotedContext): BridgePromptQuotedMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptTopicMessage(q: QuotedContext): BridgePromptTopicMessage {
  return {
    messageId: q.messageId,
    senderId: q.senderId,
    ...(q.senderName ? { senderName: q.senderName } : {}),
    ...(q.senderType ? { senderType: q.senderType } : {}),
    ...(q.createdAt ? { createdAt: q.createdAt } : {}),
    rawContentType: q.rawContentType,
    content: q.content,
  };
}

function toPromptInteractiveCard(m: NormalizedMessage): BridgePromptInteractiveCard | undefined {
  if (m.rawContentType !== 'interactive') return undefined;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string' || rawContent.length === 0) return undefined;
  return {
    messageId: m.messageId,
    content: expandInteractiveCard(m.content, rawContent),
  };
}
