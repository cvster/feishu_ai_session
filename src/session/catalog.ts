import { isToolId, toolDefinition } from '../tools/definitions';
import { randomUUID } from 'node:crypto';
import { open, readFile, rename, mkdir, copyFile, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname } from 'node:path';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import type { AgentCapabilityId } from '../agent/capability';
import { writeFileAtomic } from '../platform/atomic-write';

export type CatalogAgentId = AgentCapabilityId;
export type SessionCatalogStatus = 'active' | 'archived';

export interface SessionCatalogIdentity {
  scopeId: string;
  agentId: CatalogAgentId;
  cwdRealpath: string;
  policyFingerprint: string;
}

export interface SessionCatalogEntry extends SessionCatalogIdentity {
  key: string;
  fingerprintVersion?: number;
  /** Native tool data source that established this binding. Legacy entries omit it. */
  sourceId?: string;
  botAppId?: string;
  /** Recent completed turns to replay on first attachment, also enabling the current native live turn. */
  recentTurnReplayCount?: number;
  status: SessionCatalogStatus;
  /** Last binding establishment time; archival must not reorder current bindings. */
  boundAt?: number;
  updatedAt: number;
  sessionId?: string;
  threadId?: string;
  lastSummary?: string;
}

export interface UpsertSessionCatalogInput extends SessionCatalogIdentity {
  /** System events refresh an existing binding without establishing it again. */
  preserveBinding?: boolean;
  /** Only an explicit user-selected resume may reopen an archived group. */
  rebindArchivedScope?: boolean;
  now?: number;
  sourceId?: string;
  botAppId?: string;
  /** `null` explicitly clears a pending creation-time replay marker. */
  recentTurnReplayCount?: number | null;
  sessionId?: string;
  threadId?: string;
  lastSummary?: string;
}

export interface ArchiveSessionCatalogInput extends SessionCatalogIdentity {
  now?: number;
}

export interface SessionArchiveNotification {
  id: string;
  scopeId: string;
  agentId: CatalogAgentId;
  nativeId: string;
  sourceId?: string;
  botAppId?: string;
  sendingAt?: number;
  /** Records that auto-dissolution was enabled when this archive was confirmed. */
  autoDissolve?: true;
}

/** A dissolved chat retains its last relationship until native archival is also confirmed. */
export interface DissolvedPersonalGroup {
  chatId: string; agentId: CatalogAgentId; sourceId: string; nativeId: string;
  name?: string; cwd?: string; botAppId?: string; boundAt?: number;
}

export interface SessionCatalogGcOptions {
  now?: number;
  maxArchivedAgeMs?: number;
  maxEntriesPerScope?: number;
  maxEntriesPerProfile?: number;
}

const DEFAULT_MAX_ARCHIVED_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES_PER_SCOPE = 20;
const DEFAULT_MAX_ENTRIES_PER_PROFILE = 1000;
const KEY_SEPARATOR = '\x1f';
export const CURRENT_FINGERPRINT_VERSION = 3;

export function sessionCatalogKey(input: SessionCatalogIdentity): string {
  return [
    input.scopeId,
    input.agentId,
    input.cwdRealpath,
    input.policyFingerprint,
  ].join(KEY_SEPARATOR);
}

function nativeArchiveKey(agentId: string, sourceId: string, nativeId: string): string {
  return JSON.stringify([agentId, sourceId, nativeId]);
}

/** Current routes are structurally unique by scope. Policy keys identify a
 * revision, not another live route. History never participates in routing. */
class CatalogRecords {
  private current = new Map<string, SessionCatalogEntry>();
  private history = new Map<string, SessionCatalogEntry>();
  private historyKey(entry: SessionCatalogEntry): string {
    return 'history:' + JSON.stringify([entry.key, entry.sourceId, entry.botAppId, entry.threadId ?? entry.sessionId, entry.boundAt ?? entry.updatedAt]);
  }
  clear() { this.current.clear(); this.history.clear(); }
  get(key: string): SessionCatalogEntry | undefined {
    const current = this.current.get(key.split(KEY_SEPARATOR)[0]!);
    if (current?.key === key) return current;
    return [...this.history.values()].filter(row => row.key === key).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }
  set(_key: string, entry: SessionCatalogEntry): void {
    if (entry.status === 'archived') {
      const current = this.current.get(entry.scopeId);
      if (current && this.historyKey(current) === this.historyKey(entry)) this.current.delete(entry.scopeId);
      this.history.set(this.historyKey(entry), entry); return;
    }
    const prior = this.current.get(entry.scopeId);
    if (prior && (prior.key !== entry.key || prior.agentId !== entry.agentId || prior.sourceId !== entry.sourceId ||
        prior.botAppId !== entry.botAppId || (prior.threadId ?? prior.sessionId) !== (entry.threadId ?? entry.sessionId))) {
      const archived = { ...prior, status: 'archived' as const };
      this.history.set(this.historyKey(archived), archived);
    }
    this.current.set(entry.scopeId, entry);
    // A replay marker belongs to one establishment, including after reload.
    this.history.delete(this.historyKey(entry));
  }
  delete(key: string): void {
    if (this.history.delete(key)) return;
    const current = this.current.get(key.split(KEY_SEPARATOR)[0]!);
    if (current?.key === key) this.current.delete(current.scopeId);
  }
  *entries(): IterableIterator<[string, SessionCatalogEntry]> {
    yield* this.history.entries();
    for (const row of this.current.values()) yield [row.key, row];
  }
  *values(): IterableIterator<SessionCatalogEntry> { for (const [, row] of this.entries()) yield row; }
  [Symbol.iterator]() { return this.entries(); }
  serialize() { return { version: 2, current: Object.fromEntries(this.current), history: [...this.history.values()] }; }
}

export class SessionCatalog {
  private data = new CatalogRecords();
  // Separate from GC'd history: an archive must not expire into a new task.
  private archivedThreads = new Set<string>();
  private archivedScopes = new Map<string, string>();
  private dissolvedChats = new Set<string>();
  private dissolvedPersonal = new Map<string, DissolvedPersonalGroup>();
  private suppressedAutoGroups = new Set<string>();
  /** Native archives actually observed as archived; the only proof a route can reopen. */
  private nativeArchived = new Set<string>();
  private archiveNotifications = new Map<string, SessionArchiveNotification>();
  private autoDissolveArchivedGroups?: () => boolean;
  private saving: Promise<void> = Promise.resolve();
  private persistenceError: unknown;
  private readonly path: string;
  private personalBindingGuard?: (input: UpsertSessionCatalogInput) => boolean;
  private personalBindingCommitted?: (entry: SessionCatalogEntry) => void;

  constructor(path = `${paths.sessionsFile}.catalog.json`) {
    this.path = path;
  }

  setAutoDissolveArchivedGroups(enabled: () => boolean): void {
    this.autoDissolveArchivedGroups = enabled;
  }

  /** Runtime supplies group classification and the reverse native-session index. */
  setPersonalBindingGuard(guard: (input: UpsertSessionCatalogInput) => boolean, committed: (entry: SessionCatalogEntry) => void): void {
    this.personalBindingGuard = guard;
    this.personalBindingCommitted = committed;
  }

  async load(): Promise<void> {
    let migrate = false;
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      this.data.clear();
      if (Array.isArray(raw)) {
        migrate = true;
        const entries = raw.map(normalizeEntry).filter((row): row is SessionCatalogEntry => !!row);
        const toolsByScope = new Map<string, CatalogAgentId>();
        for (const entry of entries) if (entry.status === 'active') {
          const tool = toolsByScope.get(entry.scopeId);
          if (tool && tool !== entry.agentId) throw new Error(`工具身份冲突：${entry.scopeId}`);
          toolsByScope.set(entry.scopeId, entry.agentId);
        }
        // Later establishment wins; system refresh time breaks ties for policy migrations.
        entries.sort((a, b) => (a.status === 'active' ? 1 : 0) - (b.status === 'active' ? 1 : 0) ||
          (a.boundAt ?? a.updatedAt) - (b.boundAt ?? b.updatedAt) || a.updatedAt - b.updatedAt);
        for (const entry of entries) this.data.set(entry.key, entry);
      } else {
        const state = raw as { version?: number; current?: Record<string, unknown>; history?: unknown[] };
        if (state?.version !== 2 || !state.current || typeof state.current !== 'object' || Array.isArray(state.current) || !Array.isArray(state.history)) throw new Error('Invalid session catalog');
        for (const item of state.history) {
          const entry = normalizeEntry(item);
          if (!entry || entry.status !== 'archived') throw new Error('Invalid catalog history');
          this.data.set(entry.key, entry);
        }
        for (const [scope, item] of Object.entries(state.current)) {
          const entry = normalizeEntry(item);
          if (!entry || entry.status !== 'active' || entry.scopeId !== scope) throw new Error('Invalid current catalog binding');
          this.data.set(entry.key, entry);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.fail('session-catalog', err, { step: 'load' });
        this.data.clear();
        throw err;
      }
    }
    try {
      const state = JSON.parse(await readFile(`${this.path}.archives.json`, 'utf8'));
      if (!Array.isArray(state.threads) || !Array.isArray(state.scopes) ||
          !state.threads.every((id: unknown) => typeof id === 'string') ||
          !state.scopes.every((pair: unknown) => Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === 'string'))) {
        throw new Error('Invalid persistent archive state');
      }
      this.archivedThreads = new Set(state.threads);
      this.archivedScopes = new Map(state.scopes);
      for (const field of ['dissolvedChats', 'suppressedAutoGroups', 'nativeArchives']) {
        if (state[field] !== undefined && (!Array.isArray(state[field]) || !state[field].every((v: unknown) => typeof v === 'string'))) {
          throw new Error('Invalid dissolved chat state');
        }
      }
      this.dissolvedChats = new Set(state.dissolvedChats ?? []);
      this.suppressedAutoGroups = new Set(state.suppressedAutoGroups ?? []);
      this.nativeArchived = new Set(state.nativeArchives ?? []);
      if (state.dissolvedPersonal !== undefined && (!Array.isArray(state.dissolvedPersonal) ||
          !state.dissolvedPersonal.every((r: DissolvedPersonalGroup) => r && /^oc_[^:]+$/.test(r.chatId) &&
            isToolId(r.agentId) && typeof r.sourceId === 'string' && typeof r.nativeId === 'string' && !!r.nativeId &&
            ['name', 'cwd', 'botAppId'].every(k => (r as unknown as Record<string, unknown>)[k] === undefined || typeof (r as unknown as Record<string, unknown>)[k] === 'string') &&
            (r.boundAt === undefined || Number.isFinite(r.boundAt))))) throw new Error('Invalid dissolved personal relationships');
      this.dissolvedPersonal = new Map((state.dissolvedPersonal ?? []).map((r: DissolvedPersonalGroup) => [r.chatId, r]));
      if (state.notifications !== undefined && (!Array.isArray(state.notifications) ||
          !state.notifications.every((n: SessionArchiveNotification) => n && typeof n.id === 'string' &&
            typeof n.scopeId === 'string' && isToolId(n.agentId) && typeof n.nativeId === 'string' &&
            (n.sourceId === undefined || typeof n.sourceId === 'string') &&
            (n.botAppId === undefined || typeof n.botAppId === 'string') &&
            (n.sendingAt === undefined || Number.isFinite(n.sendingAt))))) throw new Error('Invalid archive notification state');
      this.archiveNotifications = new Map((state.notifications ?? []).map((n: SessionArchiveNotification) => [n.id, n]));
    } catch (err) {
      // A damaged archive ledger must fail closed, not silently reopen groups.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    for (const [key, row] of this.data) if (row.status === 'active' && this.isScopeArchived(row.scopeId)) {
      this.data.set(key, { ...row, status: 'archived' }); migrate = true;
    }
    // Recover pre-ledger records once, before ordinary history GC can remove them.
    let recovered = false;
    for (const row of this.latestEntries()) {
      const nativeId = row.threadId ?? row.sessionId;
      if (!row.scopeId.includes(':') && this.isChatDissolved(row.scopeId) && row.sourceId && nativeId &&
          this.isAutoGroupSuppressed(row.agentId, row.sourceId, nativeId) && !this.dissolvedPersonal.has(row.scopeId)) {
        this.dissolvedPersonal.set(row.scopeId, { chatId: row.scopeId, agentId: row.agentId, sourceId: row.sourceId,
          nativeId, cwd: row.cwdRealpath, botAppId: row.botAppId, boundAt: row.boundAt }); recovered = true;
      }
    }
    if (migrate) {
      try { await copyFile(this.path, `${this.path}.v1-backup`, constants.COPYFILE_EXCL); await chmod(`${this.path}.v1-backup`, 0o600); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
    }
    if (migrate || recovered) await this.persist();
  }

  archiveScope(scopeId: string, nativeId: string, notify = false): void {
    if (notify && !this.isScopeArchived(scopeId)) {
      const row = this.latestEntries().find(e => e.scopeId === scopeId && (e.threadId ?? e.sessionId) === nativeId);
      if (row?.status === 'active') this.queueArchiveNotification(row);
    }
    this.archivedScopes.set(scopeId, nativeId);
    for (const [key, row] of this.data) if (row.scopeId === scopeId) this.data.set(key, { ...row, status: 'archived', updatedAt: Date.now() });
    this.schedulePersist();
  }

  archiveNativeSession(agentId: CatalogAgentId, nativeId: string, sourceId?: string, notify = false): void {
    // Legacy callers also use this method to retire stale bindings. Only
    // confirmed session archival closes routes and produces a notification.
    if (notify) for (const row of this.latestEntries()) if (row.agentId === agentId && (row.threadId ?? row.sessionId) === nativeId &&
      (!sourceId || !row.sourceId || row.sourceId === sourceId) && row.status === 'active') {
      if (!this.isScopeArchived(row.scopeId)) this.queueArchiveNotification(row);
      this.archivedScopes.set(row.scopeId, nativeId);
    }
    for (const [key, row] of this.data) {
      if (row.agentId !== agentId || (sourceId && row.sourceId && row.sourceId !== sourceId)) continue;
      if ((row.threadId ?? row.sessionId) === nativeId) this.data.set(key, { ...row, status: 'archived', updatedAt: Date.now() });
    }
    this.schedulePersist();
  }

  isScopeArchived(scopeId: string): boolean { return this.archivedScopes.has(scopeId) || this.dissolvedChats.has(scopeId.split(':')[0]!); }

  /** Explicit route re-selection clears only this entrance's archival marker. */
  reopenScope(scopeId: string): void {
    if (this.isChatDissolved(scopeId.split(':')[0]!)) throw new Error('飞书群已解散，不能重新绑定。');
    if (this.archivedScopes.delete(scopeId)) {
      for (const [id, notice] of this.archiveNotifications) if (notice.scopeId === scopeId) this.archiveNotifications.delete(id);
      this.schedulePersist();
    }
  }

  /** Why a route was closed; native archival records the native session ID. */
  scopeArchiveReason(scopeId: string): string | undefined { return this.archivedScopes.get(scopeId); }

  /** Reopen only while the marker still records the same native session. */
  reopenScopeForNative(scopeId: string, nativeId: string): boolean {
    if (this.isChatDissolved(scopeId.split(':')[0]!)) return false;
    if (this.archivedScopes.get(scopeId) !== nativeId) return false;
    this.reopenScope(scopeId);
    return true;
  }

  /** Inverse of the thread marker written by {@link archiveCodexThread}. */
  unarchiveThread(threadId: string): boolean {
    if (!this.archivedThreads.delete(threadId)) return false;
    this.schedulePersist();
    return true;
  }

  /**
   * Records that a scan saw this native session archived while the bridge also
   * considered it archived. A later scan that sees `archived: false` may only
   * reopen routes that carry this proof, so a marker written without a native
   * archive (tool unavailable, unsupported capability) never comes back to life.
   */
  noteNativeArchive(agentId: CatalogAgentId, sourceId: string, nativeId: string): void {
    if (this.nativeArchived.has(nativeArchiveKey(agentId, sourceId, nativeId))) return;
    this.nativeArchived.add(nativeArchiveKey(agentId, sourceId, nativeId));
    this.schedulePersist();
  }
  observedNativeArchive(agentId: CatalogAgentId, sourceId: string, nativeId: string): boolean {
    return this.nativeArchived.has(nativeArchiveKey(agentId, sourceId, nativeId));
  }
  clearNativeArchive(agentId: CatalogAgentId, sourceId: string, nativeId: string): void {
    if (this.nativeArchived.delete(nativeArchiveKey(agentId, sourceId, nativeId))) this.schedulePersist();
  }
  isThreadArchived(threadId: string): boolean { return this.archivedThreads.has(threadId); }
  isChatDissolved(chatId: string): boolean { return this.dissolvedChats.has(chatId); }
  dissolvedChatIds(): string[] { return [...this.dissolvedChats]; }
  dissolvedPersonalGroups(): DissolvedPersonalGroup[] { return [...this.dissolvedPersonal.values()].map(r => ({ ...r })); }
  isAutoGroupSuppressed(agentId: CatalogAgentId, sourceId: string, nativeId: string): boolean {
    return this.suppressedAutoGroups.has(JSON.stringify([agentId, sourceId, nativeId]));
  }

  /** Close bridge routes without archiving a native conversation shared elsewhere. */
  markChatDissolved(chatId: string, personalSessions: Array<{ agentId: CatalogAgentId; sourceId: string; nativeId: string }>, personalGroup?: Pick<DissolvedPersonalGroup, 'agentId' | 'sourceId' | 'nativeId' | 'name'>): void {
    if (!this.dissolvedPersonal.has(chatId) && personalSessions.length) {
      const row = this.latestEntries().find(r => r.scopeId === chatId);
      const ref = personalGroup ?? personalSessions.find(r => r.agentId === row?.agentId && r.sourceId === row.sourceId && r.nativeId === (row.threadId ?? row.sessionId));
      if (ref) this.dissolvedPersonal.set(chatId, { chatId, ...ref,
        cwd: row && (row.threadId ?? row.sessionId) === ref.nativeId ? row.cwdRealpath : undefined,
        botAppId: row?.botAppId, boundAt: row?.boundAt });
    }
    this.dissolvedChats.add(chatId);
    this.archiveScope(chatId, 'dissolved');
    for (const entry of this.data.values()) if (entry.scopeId.startsWith(`${chatId}:`)) this.archiveScope(entry.scopeId, 'dissolved');
    for (const ref of personalSessions) this.suppressedAutoGroups.add(JSON.stringify([ref.agentId, ref.sourceId, ref.nativeId]));
    this.schedulePersist();
  }

  /** Actual Codex archival, unlike retiring an obsolete bridge binding. */
  archiveCodexThread(threadId: string, now = Date.now()): void {
    this.archivedThreads.add(threadId);
    const latest = new Map<string, SessionCatalogEntry>();
    for (const entry of this.data.values()) {
      if (entry.agentId !== 'codex') continue;
      const current = latest.get(entry.scopeId);
      if (!current || (entry.status === 'active' && current.status !== 'active') ||
          (entry.status === current.status && (entry.boundAt ?? entry.updatedAt) >= (current.boundAt ?? current.updatedAt))) {
        latest.set(entry.scopeId, entry);
      }
    }
    for (const entry of latest.values()) {
      if (entry.threadId === threadId) {
        if (entry.status === 'active' && !this.isScopeArchived(entry.scopeId)) this.queueArchiveNotification(entry);
        this.archivedScopes.set(entry.scopeId, threadId);
      }
    }
    this.archiveThread(threadId, now);
    // Retire obsolete active rows in a closed group too: reply/name/question
    // observers must not continue through an older policy or workspace binding.
    for (const [key, entry] of this.data) {
      if (entry.agentId === 'codex' && entry.status === 'active' && this.isScopeArchived(entry.scopeId)) {
        this.data.set(key, { ...entry, status: 'archived', updatedAt: now });
      }
    }
    this.schedulePersist();
  }

  activeFor(input: SessionCatalogIdentity): SessionCatalogEntry | undefined {
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key) ?? this.migrateLegacyActive(input);
    if (!entry || entry.status !== 'active') return undefined;
    if (!matchesIdentity(entry, input)) return undefined;
    if (!isValidAgentEntry(entry)) {
      log.warn('session-catalog', 'damaged-entry', {
        key: entry.key,
        agentId: entry.agentId,
      });
      return undefined;
    }
    return { ...entry };
  }

  upsertActive(input: UpsertSessionCatalogInput): SessionCatalogEntry {
    assertAgentIdentity(input);
    const personal = this.personalBindingGuard?.(input) === true;
    if (this.isChatDissolved(input.scopeId.split(':')[0]!)) throw new Error('飞书群已解散，不能重新绑定。');
    if (input.agentId === 'codex' && input.threadId && this.isThreadArchived(input.threadId)) {
      throw new Error('会话已归档，不能重新绑定。');
    }
    if (this.isScopeArchived(input.scopeId)) {
      if (!input.rebindArchivedScope) throw new Error('会话已归档，请手动绑定未归档的会话。');
      this.reopenScope(input.scopeId);
    }
    const key = sessionCatalogKey(input);
    const existing = this.data.get(key);
    const current = input.preserveBinding ? this.latestEntries().find(row => row.scopeId === input.scopeId) : undefined;
    const retained = current?.status === 'active' && current.agentId === input.agentId &&
      current.cwdRealpath === input.cwdRealpath && (current.threadId ?? current.sessionId) === (input.threadId ?? input.sessionId) &&
      (!input.sourceId || !current.sourceId || current.sourceId === input.sourceId) &&
      (!input.botAppId || !current.botAppId || current.botAppId === input.botAppId) ? current : undefined;
    const metadata = retained ?? existing;
    const recentTurnReplayCount = input.recentTurnReplayCount === null
      ? undefined
      : normalizeReplayCount(input.recentTurnReplayCount ?? metadata?.recentTurnReplayCount);
    const entry: SessionCatalogEntry = {
      key,
      fingerprintVersion: CURRENT_FINGERPRINT_VERSION,
      ...((input.sourceId ?? metadata?.sourceId) ? { sourceId: input.sourceId ?? metadata?.sourceId } : {}),
      ...((input.botAppId ?? retained?.botAppId) ? { botAppId: input.botAppId ?? retained?.botAppId } : {}),
      ...(recentTurnReplayCount !== undefined ? { recentTurnReplayCount } : {}),
      scopeId: input.scopeId,
      agentId: input.agentId,
      cwdRealpath: input.cwdRealpath,
      policyFingerprint: input.policyFingerprint,
      status: 'active',
      boundAt: retained ? retained.boundAt ?? retained.updatedAt : input.now ?? Date.now(),
      updatedAt: input.now ?? Date.now(),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.lastSummary ? { lastSummary: input.lastSummary } : {}),
    };
    // The scope-keyed current map replaces the route atomically and retains
    // the old revision in history for personal, shared and topic routes alike.
    this.data.set(key, entry);
    if (personal) this.personalBindingCommitted?.(entry);
    this.schedulePersist();
    return { ...entry };
  }

  archiveActive(input: ArchiveSessionCatalogInput): boolean {
    const key = sessionCatalogKey(input);
    const entry = this.data.get(key);
    if (!entry || entry.status !== 'active') return false;
    this.data.set(key, {
      ...entry,
      status: 'archived',
      updatedAt: input.now ?? Date.now(),
    });
    this.schedulePersist();
    return true;
  }

  entries(): SessionCatalogEntry[] {
    return [...this.data.values()].map((entry) => ({ ...entry }));
  }

  /** Remove local associations without archiving native data or dissolving a group. */
  unlinkChat(chatId: string, refs: Array<{ agentId: CatalogAgentId; sourceId: string; nativeId: string }> = []): void {
    this.dissolvedPersonal.delete(chatId);
    this.archivedScopes.set(chatId, 'unlinked');
    for (const [key, row] of this.data) if (row.scopeId === chatId || row.scopeId.startsWith(`${chatId}:`)) {
      this.archivedScopes.set(row.scopeId, 'unlinked'); this.data.delete(key);
    }
    for (const ref of refs) this.suppressedAutoGroups.add(JSON.stringify([ref.agentId, ref.sourceId, ref.nativeId]));
    for (const [id, notice] of this.archiveNotifications) if (notice.scopeId.split(':')[0] === chatId) this.archiveNotifications.delete(id);
    this.schedulePersist();
  }

  pendingArchiveNotifications(): SessionArchiveNotification[] {
    return [...this.archiveNotifications.values()].map(n => ({ ...n }));
  }

  hasArchiveNotification(id: string): boolean {
    return this.archiveNotifications.has(id);
  }

  startArchiveNotification(id: string, now = Date.now()): void {
    const notice = this.archiveNotifications.get(id);
    if (notice && notice.sendingAt === undefined) {
      this.archiveNotifications.set(id, { ...notice, sendingAt: now });
      this.schedulePersist();
    }
  }

  completeArchiveNotification(id: string): void {
    if (this.archiveNotifications.delete(id)) this.schedulePersist();
  }

  private latestEntries(): SessionCatalogEntry[] {
    const latest = new Map<string, SessionCatalogEntry>();
    for (const row of this.data.values()) {
      const old = latest.get(row.scopeId);
      if (!old || (row.status === 'active' && old.status !== 'active') ||
          (row.status === old.status && (row.boundAt ?? row.updatedAt) >= (old.boundAt ?? old.updatedAt))) latest.set(row.scopeId, row);
    }
    return [...latest.values()];
  }

  private queueArchiveNotification(entry: SessionCatalogEntry): void {
    const nativeId = entry.threadId ?? entry.sessionId;
    if (!nativeId || !/^oc_[A-Za-z0-9]+$/.test(entry.scopeId) ||
        [...this.archiveNotifications.values()].some(n => n.scopeId === entry.scopeId && n.agentId === entry.agentId &&
          n.nativeId === nativeId && n.sourceId === entry.sourceId)) return;
    const notice: SessionArchiveNotification = { id: randomUUID(), scopeId: entry.scopeId, agentId: entry.agentId, nativeId,
      sourceId: entry.sourceId, botAppId: entry.botAppId, ...(this.autoDissolveArchivedGroups?.() ? { autoDissolve: true } : {}) };
    this.archiveNotifications.set(notice.id, notice);
  }

  gc(options: SessionCatalogGcOptions = {}): void {
    const now = options.now ?? Date.now();
    const maxArchivedAgeMs = options.maxArchivedAgeMs ?? DEFAULT_MAX_ARCHIVED_AGE_MS;
    const maxEntriesPerScope = options.maxEntriesPerScope ?? DEFAULT_MAX_ENTRIES_PER_SCOPE;
    const maxEntriesPerProfile =
      options.maxEntriesPerProfile ?? DEFAULT_MAX_ENTRIES_PER_PROFILE;

    for (const [key, entry] of this.data.entries()) {
      if (entry.status === 'archived' && now - entry.updatedAt > maxArchivedAgeMs) {
        this.data.delete(key);
      }
    }

    for (const scopeId of new Set([...this.data.values()].map((entry) => entry.scopeId))) {
      const scoped = [...this.data.entries()]
        .filter(([, entry]) => entry.scopeId === scopeId)
        .sort(([, a], [, b]) => Number(b.status === 'active') - Number(a.status === 'active') || b.updatedAt - a.updatedAt);
      for (const [key, row] of scoped.slice(maxEntriesPerScope)) {
        if (row.status === 'active') continue;
        this.data.delete(key);
      }
    }

    const all = [...this.data.entries()].sort(([, a], [, b]) => Number(b.status === 'active') - Number(a.status === 'active') || b.updatedAt - a.updatedAt);
    for (const [key, row] of all.slice(maxEntriesPerProfile)) {
      if (row.status === 'active') continue;
      this.data.delete(key);
    }
    this.schedulePersist();
  }

  async flush(): Promise<void> {
    await this.saving;
    if (this.persistenceError) throw this.persistenceError;
  }

  async replaceForTest(entries: SessionCatalogEntry[]): Promise<void> {
    await this.saving;
    this.data = new CatalogRecords();
    for (const entry of entries) this.data.set(entry.key, { ...entry });
    await this.persist();
  }

  /** Archive every active bridge binding that points at the same Codex thread. */
  archiveThread(threadId: string, now = Date.now()): number {
    let archived = 0;
    for (const [key, entry] of this.data.entries()) {
      if (entry.status !== 'active' || entry.agentId !== 'codex' || entry.threadId !== threadId) continue;
      this.data.set(key, { ...entry, status: 'archived', updatedAt: now });
      archived += 1;
    }
    if (archived > 0) this.schedulePersist();
    return archived;
  }

  /** Consume the one-shot history replay marker after the new group is first observed. */
  clearRecentTurnReplay(scopeId: string, nativeId: string, agentId: CatalogAgentId = 'codex', sourceId?: string): number {
    let cleared = 0;
    for (const [key, entry] of this.data.entries()) {
      if (
        entry.status !== 'active' ||
        entry.scopeId !== scopeId ||
        entry.agentId !== agentId ||
        (entry.threadId ?? entry.sessionId) !== nativeId ||
        (sourceId !== undefined && entry.sourceId !== undefined && entry.sourceId !== sourceId) ||
        entry.recentTurnReplayCount === undefined
      ) continue;
      const { recentTurnReplayCount: _ignored, ...next } = entry;
      this.data.set(key, next);
      cleared += 1;
    }
    if (cleared > 0) this.schedulePersist();
    return cleared;
  }

  private migrateLegacyActive(input: SessionCatalogIdentity): SessionCatalogEntry | undefined {
    const candidates = [...this.data.values()]
      .filter(
        (entry) =>
          entry.status === 'active' &&
          (entry.fingerprintVersion ?? 2) < CURRENT_FINGERPRINT_VERSION &&
          entry.scopeId === input.scopeId &&
          entry.agentId === input.agentId &&
          entry.cwdRealpath === input.cwdRealpath &&
          isValidAgentEntry(entry),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const selected = candidates[0];
    if (!selected) return undefined;
    const personal = this.personalBindingGuard?.({ ...selected, ...input }) === true;

    for (const legacy of candidates) {
      this.data.set(legacy.key, {
        ...legacy,
        status: 'archived',
      });
    }

    const key = sessionCatalogKey(input);
    const migrated: SessionCatalogEntry = {
      ...selected,
      ...input,
      key,
      fingerprintVersion: CURRENT_FINGERPRINT_VERSION,
      status: 'active',
    };
    this.data.set(key, migrated);
    if (personal) this.personalBindingCommitted?.(migrated);
    this.schedulePersist();
    log.info('session-catalog', 'fingerprint-migrated', {
      scopeId: input.scopeId,
      agentId: input.agentId,
      legacyEntries: candidates.length,
    });
    return migrated;
  }

  private schedulePersist(): void {
    this.saving = this.saving
      .then(async () => { await this.persist(); this.persistenceError = undefined; })
      .catch((err: unknown) => {
        this.persistenceError = err;
        log.fail('session-catalog', err, { step: 'persist' });
      });
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFileAtomic(`${this.path}.archives.json`, `${JSON.stringify({
      threads: [...this.archivedThreads], scopes: [...this.archivedScopes],
      dissolvedChats: [...this.dissolvedChats], dissolvedPersonal: [...this.dissolvedPersonal.values()], suppressedAutoGroups: [...this.suppressedAutoGroups],
      nativeArchives: [...this.nativeArchived],
      notifications: [...this.archiveNotifications.values()],
    })}\n`);
    const tmp = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify(this.data.serialize(), null, 2)}\n`;
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(payload, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, this.path);
    try {
      const dir = await open(dirname(this.path), 'r');
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      // Directory fsync is not available on every platform.
    }
  }
}

function normalizeEntry(input: unknown): SessionCatalogEntry | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Partial<SessionCatalogEntry>;
  if (
    typeof raw.key !== 'string' ||
    typeof raw.scopeId !== 'string' ||
    !isToolId(raw.agentId) ||
    typeof raw.cwdRealpath !== 'string' ||
    typeof raw.policyFingerprint !== 'string' ||
    (raw.status !== 'active' && raw.status !== 'archived') ||
    typeof raw.updatedAt !== 'number'
  ) {
    return undefined;
  }
  return {
    key: raw.key,
    fingerprintVersion:
      typeof raw.fingerprintVersion === 'number' ? raw.fingerprintVersion : 2,
    ...(typeof raw.sourceId === 'string' ? { sourceId: raw.sourceId } : {}),
    ...(typeof raw.botAppId === 'string' ? { botAppId: raw.botAppId } : {}),
    ...(normalizeReplayCount(raw.recentTurnReplayCount) !== undefined
      ? { recentTurnReplayCount: normalizeReplayCount(raw.recentTurnReplayCount) }
      : {}),
    scopeId: raw.scopeId,
    agentId: raw.agentId,
    cwdRealpath: raw.cwdRealpath,
    policyFingerprint: raw.policyFingerprint,
    status: raw.status,
    boundAt: typeof raw.boundAt === 'number' ? raw.boundAt : raw.updatedAt,
    updatedAt: raw.updatedAt,
    ...(typeof raw.sessionId === 'string' ? { sessionId: raw.sessionId } : {}),
    ...(typeof raw.threadId === 'string' ? { threadId: raw.threadId } : {}),
    ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary } : {}),
  };
}

function normalizeReplayCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

function matchesIdentity(entry: SessionCatalogEntry, input: SessionCatalogIdentity): boolean {
  return (
    entry.scopeId === input.scopeId &&
    entry.agentId === input.agentId &&
    entry.cwdRealpath === input.cwdRealpath &&
    entry.policyFingerprint === input.policyFingerprint &&
    entry.key === sessionCatalogKey(input)
  );
}

function isValidAgentEntry(entry: SessionCatalogEntry): boolean {
  if (toolDefinition(entry.agentId).nativeField === 'sessionId') return Boolean(entry.sessionId) && !entry.threadId;
  return Boolean(entry.threadId) && !entry.sessionId;
}

function assertAgentIdentity(input: UpsertSessionCatalogInput): void {
  if (toolDefinition(input.agentId).nativeField === 'sessionId') {
    if (!input.sessionId || input.threadId) {
      throw new Error(`${toolDefinition(input.agentId).label} catalog entries require sessionId and must not include threadId`);
    }
    return;
  }
  if (!input.threadId || input.sessionId) {
    throw new Error('Codex catalog entries require threadId and must not include sessionId');
  }
}
