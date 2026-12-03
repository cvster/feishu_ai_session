import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, open, rm, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import type { AgentEvent } from '../agent/types';
import { isJobActive, type JobSnapshot, type StoredEvent, type WorkerJob, type WorkerJobListUpdate, type WorkerSubmission } from './protocol';

export const jobIdFor = (key: string): string => createHash('sha256').update(key).digest('hex');
export function submissionFingerprint(input: WorkerSubmission): string {
  // Native IDs may appear between an initial submission and its redelivery.
  // The request key owns the original invocation; redelivery never resumes it anew.
  const o = input.options;
  const fields: unknown[] = [o.prompt, o.cwd, o.model, o.permissionMode, o.sandbox,
    o.images, o.attachmentPaths, o.delivery?.scope, o.delivery?.botAppId, o.delivery?.sourceId];
  if (o.accessMode !== undefined) fields.push({ accessMode: o.accessMode });
  // Preserve fingerprints of tasks accepted before CC effort was configurable.
  if (o.reasoningEffort !== undefined) fields.push({ reasoningEffort: o.reasoningEffort });
  return jobIdFor(JSON.stringify(fields));
}

/** Finished jobs stay replayable for this long; the bridge inbox keeps receipts longer so redelivery cannot re-run them. */
export const JOB_RETENTION_MS = 14 * 24 * 60 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const JOB_LIST_HISTORY_LIMIT = 256;

/** Worker-only writer. Records acceptance before spawning and fsyncs every event. */
export class JobStore {
  private jobs = new Map<string, WorkerJob>();
  private events = new Map<string, StoredEvent[]>();
  private prunedAt = 0;
  private readonly listEpoch = randomUUID();
  private listRevision = 0;
  private readonly listChanges = new Map<number, string>();
  constructor(readonly root: string, private readonly now: () => number = Date.now) {}
  async load(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const job = JSON.parse(await readFile(join(this.root, name), 'utf8')) as WorkerJob;
      if (job.version !== 1 || job.id !== name.slice(0, -5) || !job.options || !job.requestKey || !job.fingerprint) throw new Error('Invalid worker job ledger');
      this.jobs.set(job.id, job);
      const path = join(this.root, `${job.id}.ndjson`);
      const bytes = await readFile(path).catch(error => { if (error.code === 'ENOENT') return Buffer.alloc(0); throw error; });
      const end = bytes.lastIndexOf(10) + 1;
      if (end < bytes.length) await truncate(path, end);
      const rows: StoredEvent[] = [];
      for (const line of bytes.subarray(0, end).toString('utf8').split('\n').filter(Boolean)) {
        const row = JSON.parse(line) as StoredEvent;
        if (row.seq !== rows.length + 1 || !row.event?.type) throw new Error('Invalid worker event ledger');
        rows.push(row);
      }
      this.events.set(job.id, rows);
    }
    await this.prune();
  }
  /** Removes the event log first, so an interrupted prune leaves a loadable job without events. */
  async prune(): Promise<void> {
    const now = this.now(); this.prunedAt = now;
    for (const job of [...this.jobs.values()]) {
      if (isJobActive(job) || job.queue?.recoveryPending || now - job.updatedAt < JOB_RETENTION_MS) continue;
      await rm(join(this.root, `${job.id}.ndjson`), { force: true });
      await rm(join(this.root, `${job.id}.json`), { force: true });
      this.jobs.delete(job.id); this.events.delete(job.id);
      // A deleted ID may be submitted again. Reset readers to preserve membership and order.
      this.listRevision++;
      this.listChanges.clear();
    }
  }
  get(id: string): WorkerJob | undefined { return this.jobs.get(id); }
  list(): WorkerJob[] { return [...this.jobs.values()]; }
  listSince(cursor: string): WorkerJobListUpdate {
    const current = `${this.listEpoch}:${this.listRevision}`;
    if (cursor === current) return { cursor: current, reset: false, jobs: [] };
    const after = Number(cursor.slice(this.listEpoch.length + 1));
    if (!Number.isSafeInteger(after) || cursor !== `${this.listEpoch}:${after}` ||
        after < this.listRevision - this.listChanges.size || after > this.listRevision) {
      return { cursor: current, reset: true, jobs: this.list() };
    }
    const ids = new Set<string>();
    for (let revision = after + 1; revision <= this.listRevision; revision++) {
      ids.add(this.listChanges.get(revision)!);
    }
    return { cursor: current, reset: false, jobs: [...ids].map(id => this.jobs.get(id)!) };
  }
  snapshot(id: string, after = 0): JobSnapshot | undefined {
    const job = this.jobs.get(id);
    return job ? { job, events: (this.events.get(id) ?? []).filter(row => row.seq > after) } : undefined;
  }
  async put(job: WorkerJob): Promise<void> {
    await writeFileAtomic(join(this.root, `${job.id}.json`), `${JSON.stringify(job)}\n`, { mode: 0o600 });
    this.jobs.set(job.id, job);
    this.listChanges.set(++this.listRevision, job.id);
    this.listChanges.delete(this.listRevision - JOB_LIST_HISTORY_LIMIT);
    if (!isJobActive(job) && this.now() - this.prunedAt >= PRUNE_INTERVAL_MS) await this.prune();
  }
  async append(id: string, event: AgentEvent): Promise<void> {
    const rows = this.events.get(id) ?? [];
    const row: StoredEvent = { seq: rows.length + 1, at: Date.now(), event };
    const file = await open(join(this.root, `${id}.ndjson`), 'a', 0o600);
    try { await file.write(`${JSON.stringify(row)}\n`); await file.sync(); } finally { await file.close(); }
    rows.push(row); this.events.set(id, rows);
  }
}
