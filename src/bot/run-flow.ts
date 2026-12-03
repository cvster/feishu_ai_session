import { toolDefinition } from '../tools/definitions';
import type { AgentCapability } from '../agent/capability';
import { resolveReasoningEffort, resolveModelArg } from '../agent/models';
import type { AgentEvent } from '../agent/types';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import type { RunDelivery } from '../worker/protocol';

export interface StartRunFlowInput {
  scopeId: string;
  nativeBinding?: { nativeId: string; sourceId: string };
  sessionName?: string;
  initialSessionId?: string;
  scope: ScopeContext;
  prompt: string;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  /** Resolved `--model` value for this run; callers compute it so the log,
   * the switch notice and the submission can never disagree. */
  model?: string;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  checkSessionArchived?: () => Promise<boolean>;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  now: number;
  stopGraceMs?: number;
  requestKey?: string;
  delivery?: RunDelivery;
  idleTimeoutMs?: number;
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode
  | 'session-archived'
  | 'archive-check-unavailable';

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
        retryable?: boolean;
        detail?: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  botAppId?: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
}

export type PreparedRunFlowResult = Extract<StartRunFlowResult, { ok: false }> | {
  ok: true; policy: RunPolicyAllow; workspace: Extract<WorkingDirectoryResolveResult, { ok: true }>;
  cwdRealpath: string; resumeFrom?: string; sessionId?: string; threadId?: string;
};

export async function checkRunArchive(input: Pick<StartRunFlowInput, 'scopeId' | 'sessionCatalog' | 'checkSessionArchived'>):
  Promise<Extract<StartRunFlowResult, { ok: false }> | undefined> {
  const isScopeArchived = () => input.sessionCatalog?.isScopeArchived(input.scopeId);
  try {
    if (isScopeArchived() || await input.checkSessionArchived?.() || isScopeArchived()) {
      return { ok: false, rejectReason: { code: 'session-archived',
        userVisible: '会话已归档。请通过控制台手动绑定未归档的会话。' } };
    }
  } catch (error) {
    return { ok: false, rejectReason: { code: 'archive-check-unavailable',
      userVisible: '暂时无法确认会话归档状态，请稍后重试。',
      detail: error instanceof Error ? error.message : String(error),
      retryable: !(error instanceof RunRejected) || error.retryable } };
  }
}

export async function prepareRunFlow(input: StartRunFlowInput): Promise<PreparedRunFlowResult> {
  const archiveRejection = await checkRunArchive(input);
  if (archiveRejection) return archiveRejection;
  const requestedCwd =
    input.workspaces.cwdFor(input.scopeId) ?? input.profileConfig.workspaces.default ?? '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  let resumeFrom: string | undefined;
  let sessionId: string | undefined;
  let threadId: string | undefined;
  if (input.sessionCatalog) {
    const catalogEntry = input.sessionCatalog.activeFor({
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath: workspace.cwdRealpath,
      policyFingerprint: policy.policyFingerprint,
    });
    if (catalogEntry && toolDefinition(catalogEntry.agentId).nativeField === 'sessionId') {
      sessionId = catalogEntry.sessionId;
      resumeFrom = sessionId;
    } else if (catalogEntry && toolDefinition(catalogEntry.agentId).nativeField === 'threadId') {
      threadId = catalogEntry.threadId;
      resumeFrom = threadId;
    }
  }
  if (input.nativeBinding) {
    const rows = input.sessionCatalog?.entries().filter(row => row.scopeId === input.scopeId && row.agentId === input.capability.agentId &&
      row.status === 'active' && (row.threadId ?? row.sessionId) === input.nativeBinding!.nativeId &&
      (!row.sourceId || row.sourceId === input.nativeBinding!.sourceId)) ?? [];
    if (rows.length && !rows.some(row => row.cwdRealpath === workspace.cwdRealpath)) return { ok: false, rejectReason: { code: 'archive-check-unavailable', userVisible: '原会话工作目录已变化，请重新核对绑定。' }, workspace };
    resumeFrom = input.nativeBinding.nativeId;
    if (toolDefinition(input.capability.agentId).nativeField === 'threadId') threadId = resumeFrom;
    else sessionId = resumeFrom;
  }
  if (!resumeFrom && toolDefinition(input.capability.agentId).nativeField === 'sessionId') {
    resumeFrom = input.sessions.resumeFor(input.scopeId, workspace.cwdRealpath);
    sessionId = resumeFrom;
    const stale = input.sessions.getRaw(input.scopeId);
    if (!resumeFrom && stale?.cwd && stale.cwd !== workspace.cwdRealpath) {
      input.sessions.clear(input.scopeId);
    }
  }

  return { ok: true, policy, workspace, cwdRealpath: workspace.cwdRealpath, resumeFrom, sessionId, threadId };
}

export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const prepared = await prepareRunFlow(input);
  if (!prepared.ok) return prepared;
  const { policy, workspace, resumeFrom, sessionId, threadId } = prepared;
  let execution: RunExecution;
  try {
    const validateBeforeStart = () => {
      if (input.sessionCatalog?.isScopeArchived(input.scopeId) ||
          (threadId && input.sessionCatalog?.isThreadArchived(threadId))) {
        throw new RunRejected('session-archived', '会话已归档。请通过控制台手动绑定未归档的会话。');
      }
    };
    validateBeforeStart();
    execution = await input.executor.submit({
      validateBeforeStart,
      beforeSpawn: input.checkSessionArchived ? async () => {
        let archived: boolean;
        try { archived = await input.checkSessionArchived!(); }
        catch (error) { throw Object.assign(new RunRejected('archive-check-unavailable', '暂时无法确认会话归档状态，请稍后重试。',
          !(error instanceof RunRejected) || error.retryable), { cause: error }); }
        if (archived) throw new RunRejected('session-archived', '会话已归档。请通过控制台手动绑定未归档的会话。');
      } : undefined,
      scopeId: input.scopeId,
      policy,
      sessionId,
      threadId,
      model: input.model !== undefined ? input.model : resolveModelArg(
        input.profileConfig.agentKind,
        input.profileConfig.preferences.model,
      ),
      reasoningEffort: resolveReasoningEffort(input.profileConfig.preferences.reasoningEffort),
      images: policy.attachments
        .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
        .map((attachment) => attachment.path)
        .filter((path): path is string => Boolean(path)),
      stopGraceMs: input.stopGraceMs,
      requestKey: input.requestKey,
      delivery: input.delivery ? { ...input.delivery, policyFingerprint: policy.policyFingerprint } : undefined,
      idleTimeoutMs: input.idleTimeoutMs,
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          retryable: err.retryable,
          detail: err.cause instanceof Error ? err.cause.message : err.message,
          userVisible:
            err.code === 'session-archived' || err.code === 'archive-check-unavailable' || err.code === 'native-session-busy' || err.code === 'execution-worker-unavailable' || err.code === 'model-unavailable'
              ? err.message
              : err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
  };
}

export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type !== 'system') return;
  if (toolDefinition(input.capability.agentId).nativeField === 'sessionId' && input.event.sessionId) {
    if (input.sessionCatalog?.isScopeArchived(input.scopeId)) return;
    const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
    input.sessionCatalog?.upsertActive({
      preserveBinding: true,
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      sessionId: input.event.sessionId,
      ...(input.botAppId ? { botAppId: input.botAppId } : {}),
    });
    input.sessions.set(input.scopeId, input.event.sessionId, cwdRealpath);
    return;
  }
  if (toolDefinition(input.capability.agentId).nativeField === 'threadId' && input.event.threadId) {
    // A late system event from a stopped/archived run must not reopen its group.
    if (input.sessionCatalog?.isScopeArchived(input.scopeId) ||
        input.sessionCatalog?.isThreadArchived(input.event.threadId)) return;
    input.sessionCatalog?.upsertActive({
      preserveBinding: true,
      scopeId: input.scopeId,
      agentId: input.capability.agentId,
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      threadId: input.event.threadId,
      ...(input.botAppId ? { botAppId: input.botAppId } : {}),
    });
  }
}
