import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { WorkerClient } from '../../../src/worker/client';
import type { WorkerEndpoint, WorkerJob, WorkerJobListUpdate, WorkerSubmission } from '../../../src/worker/protocol';
import { JOB_RETENTION_MS, jobIdFor, submissionFingerprint } from '../../../src/worker/store';
import { cleanups, fixture } from '../../helpers/worker-fixture';

function job(cwd: string, requestKey: string, status: WorkerJob['status'] = 'completed'): WorkerJob {
  const input: WorkerSubmission = { requestKey, options: { runId: requestKey, prompt: 'task', cwd } };
  return { ...input, version: 1, id: jobIdFor(requestKey), fingerprint: submissionFingerprint(input),
    status, createdAt: Date.now(), updatedAt: Date.now() };
}

async function jobsRequest(stateDir: string) {
  const endpoint = JSON.parse(await readFile(join(stateDir, 'endpoint.json'), 'utf8')) as WorkerEndpoint;
  async function list(): Promise<WorkerJob[]>;
  async function list(cursor: string): Promise<WorkerJobListUpdate>;
  async function list(cursor?: string): Promise<WorkerJob[] | WorkerJobListUpdate> {
    const query = cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`;
    const response = await fetch(`${endpoint.url}/jobs${query}`, { headers: { Authorization: `Bearer ${endpoint.token}` } });
    expect(response.ok).toBe(true);
    return await response.json() as WorkerJob[] | WorkerJobListUpdate;
  }
  return list;
}

it('lists all jobs for legacy bridges and sends only changed job summaries with a cursor', async () => {
  const h = await fixture(), list = await jobsRequest(h.stateDir);
  const existing = job(h.dir, 'existing');
  await h.server.store.put(existing);
  expect(await list()).toEqual([existing]);

  const first = await list('');
  expect(first).toEqual({ reset: true, cursor: expect.any(String), jobs: [existing] });
  expect(await list(first.cursor)).toEqual({ reset: false, cursor: first.cursor, jobs: [] });

  const accepted = job(h.dir, 'next', 'accepted');
  await h.server.store.put(accepted);
  const second = await list(first.cursor);
  expect(second).toEqual({ reset: false, cursor: expect.any(String), jobs: [accepted] });

  await h.server.store.append(accepted.id, { type: 'text', delta: 'example' });
  expect(await list(second.cursor)).toEqual({ reset: false, cursor: second.cursor, jobs: [] });
  const running = { ...accepted, status: 'running' } as const;
  await h.server.store.put(running);
  expect(await list(first.cursor)).toEqual({ reset: false, cursor: expect.any(String), jobs: [running] });
  expect(await list('invalid-cursor')).toEqual({ reset: true, cursor: expect.any(String), jobs: [existing, running] });
});

it('resets a lagging client after the journal rolls over', { timeout: 15_000 }, async () => {
  const h = await fixture(), list = await jobsRequest(h.stateDir);
  const first = await list('');
  const existing = job(h.dir, 'existing');
  for (let index = 0; index < 300; index++) {
    await h.server.store.put({ ...existing, updatedAt: existing.updatedAt + index });
  }
  expect(await list(first.cursor)).toEqual({ reset: true, cursor: expect.any(String),
    jobs: [{ ...existing, updatedAt: existing.updatedAt + 299 }] });
});

it('coalesces concurrent client lists and evicts summaries removed by pruning', async () => {
  const h = await fixture();
  const expiredAt = Date.now() - JOB_RETENTION_MS - 1000;
  const expired = { ...job(h.dir, 'expired'), createdAt: expiredAt, updatedAt: expiredAt };
  const existing = job(h.dir, 'existing');
  await h.server.store.put(expired);
  await h.server.store.put(existing);
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const jobQueries = () => fetchSpy.mock.calls.map(([url]) => new URL(String(url)))
      .filter(url => url.pathname === '/jobs').map(url => url.searchParams.get('cursor'));
    const callerResults = await Promise.all([h.client.list(), h.client.list(), h.client.list()]);
    expect(callerResults).toEqual([[expired, existing], [expired, existing], [expired, existing]]);
    expect(jobQueries()).toEqual(['']);
    callerResults[0]!.reverse();

    const next = job(h.dir, 'next', 'accepted');
    await h.server.store.put(next);
    expect(await h.client.list()).toEqual([expired, existing, next]);
    expect(jobQueries()).toEqual(['', expect.any(String)]);
    expect(jobQueries()[1]).toBeTruthy();

    const running = { ...next, status: 'running' } as const;
    await h.server.store.put(running);
    expect(await h.client.list()).toEqual([expired, existing, running]);

    await h.server.store.prune();
    expect(await h.client.list()).toEqual([existing, running]);
  } finally {
    fetchSpy.mockRestore();
  }
});

it('resets a cursor from another worker process and re-verifies client lists against the replacement endpoint', async () => {
  const previous = await fixture(), current = await fixture();
  const oldJob = job(previous.dir, 'old'), newJob = job(current.dir, 'new');
  await previous.server.store.put(oldJob);
  await current.server.store.put(newJob);
  const first = await (await jobsRequest(previous.stateDir))('');
  expect(await previous.client.list()).toEqual([oldJob]);
  expect(await (await jobsRequest(current.stateDir))(first.cursor)).toEqual({ reset: true, cursor: expect.any(String), jobs: [newJob] });

  const endpoint = await readFile(join(current.stateDir, 'endpoint.json'));
  await writeFile(join(previous.stateDir, 'endpoint.json'), endpoint);
  expect(await previous.client.list()).toEqual([newJob]);
});

it('accepts fresh arrays from a worker that predates job cursors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-jobs-worker-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const existing = job(dir, 'existing'), next = job(dir, 'next');
  let rows = [existing];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const response = path === '/health' ? { version: 1, toolId: 'claude', sourceId: 'legacy', botAppId: 'cli_test' } : rows;
    res.writeHead(path === '/health' || path === '/jobs' ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected an HTTP server address');
  await writeFile(join(dir, 'endpoint.json'), JSON.stringify({ version: 1, url: `http://127.0.0.1:${address.port}`, token: 'legacy' }));

  const client = new WorkerClient(dir, 'legacy', 'cli_test');
  expect(await client.list()).toEqual([existing]);
  rows = [next];
  expect(await client.list()).toEqual([next]);
});
