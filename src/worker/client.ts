import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { JobSnapshot, WorkerCapabilities, WorkerEndpoint, WorkerErrorCode, WorkerHealth, WorkerJob, WorkerJobListUpdate, WorkerManifest, WorkerSessionHistory, WorkerSubmission } from './protocol';
import type { ToolSession } from '../tools/types';

export type HealthDetails = Omit<WorkerHealth, 'version' | 'toolId' | 'sourceId' | 'botAppId'>;
export async function probeWorker(stateDir: string, botAppId: string, timeoutMs = 2000): Promise<WorkerHealth> {
  const endpoint = JSON.parse(await readFile(join(stateDir, 'endpoint.json'), 'utf8')) as WorkerEndpoint;
  if (endpoint.version !== 1 || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url) || typeof endpoint.token !== 'string') throw new Error('Invalid worker endpoint');
  const response = await fetch(`${endpoint.url}/health`, { headers: { Authorization: `Bearer ${endpoint.token}` }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error('Worker unavailable');
  const health = await response.json() as WorkerHealth;
  if (!validWorkerHealth(health, botAppId)) throw new Error('Incompatible worker identity or protocol');
  return health;
}

export function validWorkerHealth(value: unknown, botAppId: string): value is WorkerHealth {
  if (!value || typeof value !== 'object') return false;
  const h = value as WorkerHealth, c = h.capabilities, m = h.manifest;
  return h.version === 1 && h.botAppId === botAppId && typeof h.sourceId === 'string' && !!h.sourceId && h.sourceId.length <= 4096 && !/[\u0000-\u001f]/.test(h.sourceId) &&
    typeof h.toolId === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(h.toolId) && !!c && c.apiVersion === 2 &&
    !!c.jobs && ['submit', 'read', 'stop', 'eventCursor'].every(key => c.jobs[key as keyof typeof c.jobs] === true) &&
    typeof c.models === 'boolean' && typeof c.nativeTurnStop === 'boolean' && !!c.sessions &&
    ['list', 'history', 'rename', 'archive', 'fork'].every(key => typeof c.sessions[key as keyof typeof c.sessions] === 'boolean') &&
    (c.sessions.archiveEffect === undefined || c.sessions.archiveEffect === 'delete' && c.sessions.archive === true) &&
    ['conversation', 'questions', 'nativeSessionNames', 'sessionListAuthoritative', 'reasoningMapping'].every(key => c[key as 'conversation'] === undefined || typeof c[key as 'conversation'] === 'boolean') &&
    !!m && typeof m.label === 'string' && !!m.label.trim() && m.label.length <= 100 && !/[\u0000-\u001f]/.test(m.label) &&
    ['threadId', 'sessionId'].includes(m.nativeField) && typeof m.sessionKind === 'string' && !!m.sessionKind.trim() && m.sessionKind.length <= 100 &&
    ['json', 'jsonl'].includes(m.historyFormat) && typeof m.nativeHistory === 'boolean';
}

export class WorkerRequestError extends Error {
  constructor(readonly status: number, message: string, readonly retryable = false, readonly code?: WorkerErrorCode) { super(message); }
}
/** A worker writes a fresh random token on every start, so url+token names one process. */
const VERIFIED_HEALTH_TTL_MS = 5_000;
const endpointKey = (endpoint: WorkerEndpoint): string => `${endpoint.url}\n${endpoint.token}`;
const IDENTITY_MISMATCH = '执行服务的工具、账户目录、会话格式或飞书应用不匹配';

interface JobListCache {
  key: string;
  cursor?: string;
  jobs: Map<string, WorkerJob>;
  loading?: Promise<WorkerJob[]>;
}

export class WorkerClient {
  private sessionRoster?: { at: number; ids: Set<string> };
  private verified?: { key: string; at: number; health: WorkerHealth };
  private rosterLoading?: Promise<ToolSession[]>;
  private jobList?: JobListCache;
  constructor(readonly stateDir: string, readonly sourceId: string, readonly botAppId: string, readonly toolId = 'claude',
    private readonly expectedManifest?: Pick<WorkerManifest, 'nativeField' | 'sessionKind'>) {}
  private matchesIdentity(value: WorkerHealth | undefined): value is WorkerHealth {
    return !!value && value.version === 1 && value.toolId === this.toolId &&
      (!this.sourceId || value.sourceId === this.sourceId) && value.botAppId === this.botAppId &&
      (!this.expectedManifest || (validWorkerHealth(value, this.botAppId) &&
        value.manifest!.nativeField === this.expectedManifest.nativeField &&
        value.manifest!.sessionKind === this.expectedManifest.sessionKind));
  }
  private async endpoint(): Promise<WorkerEndpoint> {
    const endpoint = JSON.parse(await readFile(join(this.stateDir, 'endpoint.json'), 'utf8')) as WorkerEndpoint;
    if (endpoint.version !== 1 || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url) || typeof endpoint.token !== 'string') throw new WorkerRequestError(400, 'Invalid worker endpoint', false, 'invalid-request');
    return endpoint;
  }
  /** Every call is identity-checked; a restarted worker has a new token and is re-verified. */
  private async verifiedHealth(endpoint: WorkerEndpoint, mismatch = 'Worker identity changed or unavailable'): Promise<WorkerHealth> {
    const key = endpointKey(endpoint);
    if (this.verified?.key === key && Date.now() - this.verified.at < VERIFIED_HEALTH_TTL_MS) return this.verified.health;
    this.verified = undefined;
    const identity = await fetch(`${endpoint.url}/health`, { headers: { Authorization: `Bearer ${endpoint.token}` }, signal: AbortSignal.timeout(2000) });
    if (!identity.ok) throw new WorkerRequestError(identity.status, 'Worker unavailable', identity.status >= 500 || identity.status === 429, 'unavailable');
    const value = await identity.json() as WorkerHealth;
    if (!this.matchesIdentity(value)) throw new WorkerRequestError(409, mismatch, false, 'conflict');
    this.verified = { key, at: Date.now(), health: value };
    return value;
  }
  private async request<T>(path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    const endpoint = await this.endpoint();
    await this.verifiedHealth(endpoint);
    return this.requestEndpoint(endpoint, path, body, timeoutMs);
  }
  private async requestEndpoint<T>(endpoint: WorkerEndpoint, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
    let result: Response;
    try {
      result = await fetch(`${endpoint.url}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) { this.verified = undefined; throw error; }
    const value = await result.json();
    if (!result.ok) throw new WorkerRequestError(result.status, (value as { error: string }).error, (value as { retryable?: boolean }).retryable === true, (value as { code?: WorkerErrorCode }).code);
    return value as T;
  }
  async health(): Promise<HealthDetails> {
    const value = await this.verifiedHealth(await this.endpoint(), IDENTITY_MISMATCH);
    const { version: _version, toolId: _toolId, sourceId: _sourceId, botAppId: _botAppId, ...details } = value;
    return details;
  }
  async capabilities(): Promise<WorkerCapabilities | undefined> { return (await this.health()).capabilities; }
  private unsupported(): never { throw new WorkerRequestError(501, 'Worker does not support this operation', false, 'unsupported-operation'); }
  async stopNativeTurn(id: string, turnId: string, cwd: string): Promise<boolean> {
    const health = await this.health();
    const supported = health.capabilities?.nativeTurnStop;
    if (supported === true) return (await this.request<{ stopped: boolean }>(`/sessions/${encodeURIComponent(id)}/turn-stop`, { turnId, cwd }, 60_000)).stopped;
    throw new WorkerRequestError(501, 'Worker 尚未支持原生任务停止，请单独升级对应 worker', false, 'unsupported-operation');
  }
  async renameSession(id: string, name: string, cwd?: string): Promise<void> {
    const health = await this.health();
    if (health.capabilities?.sessions.rename) {
      await this.request(`/sessions/${encodeURIComponent(id)}/rename`, { name, ...(cwd ? { cwd } : {}) }, 60_000); return;
    }
    this.unsupported();
  }
  async listSessions(): Promise<ToolSession[]> {
    if (!(await this.capabilities())?.sessions.list) this.unsupported();
    return this.rosterLoading ??= this.request<ToolSession[]>('/sessions', undefined, 60_000).then(rows => {
      if (!Array.isArray(rows) || rows.some(row => typeof row.nativeId !== 'string')) throw new Error('Invalid worker session list');
      this.sessionRoster = { at: Date.now(), ids: new Set(rows.map(row => row.nativeId)) }; return rows;
    }).finally(() => { this.rosterLoading = undefined; });
  }
  async sessionAvailable(id: string): Promise<boolean> {
    if (!(await this.capabilities())?.sessionListAuthoritative) return true;
    if (!this.sessionRoster || Date.now() - this.sessionRoster.at >= 15_000) await this.listSessions();
    return this.sessionRoster!.ids.has(id);
  }
  async sessionHistory(id: string): Promise<WorkerSessionHistory> {
    if (!(await this.capabilities())?.sessions.history) this.unsupported();
    return this.request(`/sessions/${encodeURIComponent(id)}/history`, undefined, 60_000);
  }
  async archiveSession(id: string): Promise<void> {
    if (!(await this.capabilities())?.sessions.archive) this.unsupported();
    await this.request(`/sessions/${encodeURIComponent(id)}/archive`, {}, 60_000);
  }
  async forkSession(id: string): Promise<{ nativeId: string; name: string; cwd: string }> {
    if (!(await this.capabilities())?.sessions.fork) this.unsupported();
    return this.request(`/sessions/${encodeURIComponent(id)}/fork`, {}, 60_000);
  }
  async conversation(id: string, timeoutMs = 60_000): Promise<import('../agent/native-conversation').NativeConversationSnapshot> {
    return this.request(`/sessions/${encodeURIComponent(id)}/conversation`, undefined, timeoutMs);
  }
  async questions(id: string): Promise<import('./protocol').WorkerQuestion[]> {
    return this.request(`/sessions/${encodeURIComponent(id)}/questions`, undefined, 60_000);
  }
  async answer(id: string, questionId: string, answers: import('../session/codex-user-input').CodexInputAnswers): Promise<boolean> {
    return (await this.request<{ accepted: boolean }>(`/sessions/${encodeURIComponent(id)}/answer`, { questionId, answers }, 60_000)).accepted;
  }
  async list(): Promise<WorkerJob[]> {
    const endpoint = await this.endpoint();
    const key = endpointKey(endpoint);
    const cache: JobListCache = this.jobList?.key === key ? this.jobList : (this.jobList = { key, jobs: new Map() });
    cache.loading ??= this.refreshJobList(endpoint, cache).finally(() => { cache.loading = undefined; });
    return (await cache.loading).slice();
  }
  private async refreshJobList(endpoint: WorkerEndpoint, cache: JobListCache): Promise<WorkerJob[]> {
    await this.verifiedHealth(endpoint, IDENTITY_MISMATCH);
    const value = await this.requestEndpoint<WorkerJob[] | WorkerJobListUpdate>(endpoint, `/jobs?cursor=${encodeURIComponent(cache.cursor ?? '')}`);
    if (Array.isArray(value)) {
      cache.cursor = undefined;
      cache.jobs.clear();
      return value;
    }
    if (typeof value?.reset !== 'boolean' || typeof value.cursor !== 'string' || !value.cursor ||
        !Array.isArray(value.jobs) || value.jobs.some(job => typeof job?.id !== 'string') || (!value.reset && !cache.cursor)) {
      throw new Error('Invalid worker job list');
    }
    if (value.reset) cache.jobs.clear();
    for (const job of value.jobs) cache.jobs.set(job.id, job);
    cache.cursor = value.cursor;
    return [...cache.jobs.values()];
  }
  async models(cwd?: string): Promise<import('../agent/models').ModelOption[]> {
    const health = await this.health();
    if (health.capabilities && !health.capabilities.models) this.unsupported();
    return this.request(`/models?cwd=${encodeURIComponent(cwd ?? '')}`, undefined, 60_000);
  }
  async setSessionModel(nativeId: string, model: string): Promise<void> {
    await this.health();
    await this.request(`/sessions/${encodeURIComponent(nativeId)}/model`, { model }, 60_000);
  }
  async readReasoning(nativeId: string, cwd?: string): Promise<import('./reasoning').ReasoningSelection> {
    if (!(await this.capabilities())?.reasoningMapping) throw new WorkerRequestError(501, 'worker 尚未升级统一推理档位', false, 'unsupported-operation');
    return this.request(`/sessions/${encodeURIComponent(nativeId)}/reasoning?cwd=${encodeURIComponent(cwd ?? '')}`, undefined, 60_000);
  }
  async submit(input: WorkerSubmission): Promise<WorkerJob> { await this.health(); return this.request('/jobs', input); }
  async snapshot(id: string, after = 0): Promise<JobSnapshot> { return this.request(`/jobs/${id}?after=${after}`); }
  async stop(id: string): Promise<void> { await this.request(`/jobs/${id}/stop`, {}); }
  async acknowledgeRecovery(id:string):Promise<void>{await this.request(`/jobs/${id}/recover`,{confirm:id});}
  async cancelQueued(id: string): Promise<void> { await this.request(`/jobs/${id}/stop`, {queuedOnly:true}); }
  async steerQueued(id: string, activeJobId: string): Promise<WorkerJob> {
    try {
      return await this.request(`/jobs/${id}/steer`, { activeJobId }, 45_000);
    } catch (error) {
      if (error instanceof WorkerRequestError) throw error;
      throw new Error('无法确认立即执行结果，请刷新队列核对。');
    }
  }
  async drain():Promise<{draining:true;active:number;queued:number}>{return this.request('/drain',{});}
}
