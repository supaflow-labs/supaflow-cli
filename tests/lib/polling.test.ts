import type { SupabaseClient } from '@supabase/supabase-js';
import { expect, it, vi } from 'vitest';
import { pollJobUntilDone } from '../../src/lib/polling.js';

it.each([true, false])('only cancels an abandoned edit preview on timeout (preview=%s)', async preview => {
  vi.useFakeTimers();
  try {
    const query = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({data: {job_status: 'queued'}}) };
    const rpc = vi.fn().mockResolvedValue({data: true});
    const client = {from: () => query, rpc} as unknown as SupabaseClient;
    const rejected = expect(pollJobUntilDone(client, 'test-job', {cancelOnTimeout: preview})).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(300_000);
    await rejected;
    if (preview) expect(rpc).toHaveBeenCalledWith('cancel_job', {p_job_id: 'test-job'});
    else expect(rpc).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
