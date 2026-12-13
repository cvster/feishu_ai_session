import { expect, it, vi } from 'vitest';
import { fixture } from '../../helpers/worker-fixture';

it.each(['pi', 'codex'] as const)('steers only the selected durable job into the current %s task', async tool => {
  const steerRun = vi.fn(async () => true);
  const steerTurn = vi.fn(async () => true);
  const h = await fixture(tool, tool === 'codex' ? {
    list: async () => [], history: async () => undefined, steerTurn,
  } : undefined, tool === 'pi' ? steerRun : undefined);
  const submit = (key: string, policy = 'fp') => h.client.submit({ requestKey: key, enqueue: true, options: {
    ...h.options, prompt: key, sessionId: 'native', initialSessionId: undefined,
    delivery: { ...h.options.delivery!, messageIds: [key], policyFingerprint: policy },
  } });
  const active = await submit('active');
  const other = await submit('other');
  const selected = await submit('selected');
  const differentPolicy = await submit('different-policy', 'other-fp');
  await vi.waitFor(async () => expect((await h.client.snapshot(active.id)).job.queue?.activeTurnId).toBe('current-turn'));
  expect((await h.client.health()).capabilities?.jobs.steer).toBe(true);
  await expect(h.client.steerQueued(selected.id, other.id)).rejects.toThrow();
  await expect(h.client.steerQueued(differentPolicy.id, active.id)).rejects.toThrow();
  const steer = tool === 'pi' ? steerRun : steerTurn;
  expect(steer).not.toHaveBeenCalled();
  steer.mockResolvedValueOnce(false);
  await expect(h.client.steerQueued(other.id, active.id)).rejects.toThrow();
  expect((await h.client.snapshot(other.id)).job.status).toBe('accepted');
  steer.mockClear();
  expect(await h.client.steerQueued(selected.id, active.id)).toMatchObject({ status: 'completed', queue: { steeredInto: active.id } });
  expect(await h.client.steerQueued(selected.id, active.id)).toMatchObject({ status: 'completed' });
  expect(steer).toHaveBeenCalledOnce();
  expect(steer).toHaveBeenCalledWith(...(tool === 'codex' ? ['native', 'current-turn'] : []), expect.objectContaining({prompt:'selected', runId:selected.id}));
  expect(h.calls).toHaveLength(1);
  expect(h.stop).not.toHaveBeenCalled();
  steer.mockRejectedValueOnce(new Error('lost acknowledgement'));
  await expect(h.client.steerQueued(other.id, active.id)).rejects.toThrow('未确认');
  await expect(h.client.steerQueued(other.id, active.id)).rejects.toThrow('未确认');
  expect(steer).toHaveBeenCalledTimes(2);
  expect((await h.client.snapshot(other.id)).job).toMatchObject({status:'unknown', queue:{steeredInto:active.id}});
  h.finish();
  await vi.waitFor(() => expect(h.calls).toHaveLength(2));
  expect(h.calls[1]!.prompt).toBe('different-policy');
});

it('does not advertise immediate execution for an unsupported worker', async () => {
  const h = await fixture('claude');
  expect((await h.client.health()).capabilities?.jobs.steer).toBeUndefined();
  const job = await h.client.submit({ requestKey: 'one', enqueue: true, options: h.options });
  await expect(h.client.steerQueued(job.id, job.id)).rejects.toMatchObject({status:501});
  h.finish();
});
