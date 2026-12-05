// The default shard count (src/run/default-jobs.ts): bounded by CPUs, by physical memory, by the RAM
// available now, and by the cap. Every reading is injected — the test must not depend on what else
// this host is running.
import { describe, expect, it } from 'vitest';

import {
  PEAK_BYTES,
  RESERVE_BYTES,
  SHARD_BYTES,
  admissionVerdict,
  readAdmissibleMemory,
  runRequest,
} from '../src/run/admission';
import { MAX_DEFAULT_JOBS, defaultJobs } from '../src/run/default-jobs';

const GiB = 1024 ** 3;

const avail = (bytes: number) => ({ availableBytes: bytes, how: 'test' });
const plenty = avail(1024 * GiB);

describe('defaultJobs', () => {
  it('starts 3 shards on an 8-thread host with 7.5 GiB, where 8 ran it out of memory', () => {
    expect(defaultJobs(8, 7.5 * GiB, plenty)).toBe(3);
  });

  // This host on 2026-12-04, quiet: MemAvailable 5.8 GB, 0.5 GB of its 8.1 GB zram device in use,
  // which the admission check reads as 5.8 + 3.5 = 9.3 GB. Sized to that, the default was 3 shards,
  // and full runs at the default were killed for low memory twice.
  const quietHost = () =>
    readAdmissibleMemory({
      platform: 'linux',
      meminfo: () => 'MemTotal: 7879056 kB\nMemAvailable: 5664062 kB\n',
      swaps: () =>
        'Filename\tType\tSize\tUsed\tPriority\n/swapfile file 2097148 0 -1\n/dev/zram0 partition 7878652 520000 100\n',
      lockState: () => ({ state: 'free', path: '/reg' }),
    });

  it('starts 1 shard on this host quiet, sized to RAM alone when the run holds a big fan', () => {
    const quiet = quietHost();
    expect(quiet.ramBytes).toBe(5664062 * 1024);
    expect(quiet.availableBytes).toBeGreaterThan(9.2e9);
    expect(defaultJobs(8, 7879056 * 1024, quiet)).toBe(1);
    expect(defaultJobs(8, 7879056 * 1024, quiet, true)).toBe(1);
    // a run with no big fan needs 2 × 2.5 GB at two shards, which RAM less the reserve holds
    expect(defaultJobs(8, 7879056 * 1024, quiet, false)).toBe(2);
  });

  it('leaves an explicit --jobs 2 admitted on that reading: the zram credit is for a size somebody asked for', () => {
    const req = runRequest(2, undefined, () => 0, true);
    expect(req.needBytes).toBe(PEAK_BYTES.shardBigFan + SHARD_BYTES);
    expect(req.needBytes).toBe(5.8e9);
    expect(admissionVerdict(req, quietHost())).toBeUndefined();
  });

  it('sizes to the RAM figure, not to the figure with swap credited', () => {
    const reading = { availableBytes: 1024 * GiB, ramBytes: 2 * SHARD_BYTES + RESERVE_BYTES, how: 'test' };
    expect(defaultJobs(8, 64 * GiB, reading, false)).toBe(2);
    expect(defaultJobs(8, 64 * GiB, { ...reading, ramBytes: reading.ramBytes - 1 }, false)).toBe(1);
  });

  it('starts fewer beside another heavy job, sized from what is available less the reserve', () => {
    expect(defaultJobs(8, 7.5 * GiB, avail(2 * SHARD_BYTES + RESERVE_BYTES), false)).toBe(2);
    expect(defaultJobs(8, 7.5 * GiB, avail(2 * SHARD_BYTES + RESERVE_BYTES - 1), false)).toBe(1);
    // with a big fan the first shard is the dearer one
    const two = PEAK_BYTES.shardBigFan + SHARD_BYTES + RESERVE_BYTES;
    expect(defaultJobs(8, 7.5 * GiB, avail(two))).toBe(2);
    expect(defaultJobs(8, 7.5 * GiB, avail(two - 1))).toBe(1);
  });

  it('is bounded by physical memory however much swap makes available', () => {
    expect(defaultJobs(16, 8 * GiB, plenty)).toBe(3);
  });

  it('is bounded by the CPU count when memory is plentiful', () => {
    expect(defaultJobs(4, 64 * GiB, plenty)).toBe(4);
  });

  it('never exceeds the cap', () => {
    expect(defaultJobs(32, 128 * GiB, plenty)).toBe(MAX_DEFAULT_JOBS);
  });

  it('starts at least one shard however little memory there is — admission refuses, not this', () => {
    expect(defaultJobs(8, 1 * GiB, plenty)).toBe(1);
    expect(defaultJobs(0, 16 * GiB, plenty)).toBe(1);
    expect(defaultJobs(8, 16 * GiB, avail(0))).toBe(1);
  });
});
