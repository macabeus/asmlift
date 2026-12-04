// How many shards `bench run` and `bench fidelity` start when no `--jobs` is given.
import { cpus, totalmem } from 'node:os';

import { type MemoryReading, SHARD_BYTES, readAdmissibleMemory, shardsThatFit } from './admission';

export { SHARD_BYTES };

export const MAX_DEFAULT_JOBS = 8;

// Fewest of the cap, the CPU count, what physical memory holds at SHARD_BYTES each, and the most
// shards whose need (admission.ts `runNeedBytes`) fits in the RAM that is AVAILABLE NOW after
// admission.ts's reserve — and at least 1.
//
// Physical memory: 8 shards on a host with 7.5 GiB of RAM exhausted it and 9.5 GiB of swap, and the
// kernel OOM killer took the desktop session's D-Bus, not a shard; without this bound a host with a
// large swap would be handed more shards than its RAM can run without stalling. Available memory:
// physical memory leaves out everything else on the machine — the desktop, the session that
// launched the run, another heavy job — so a default run beside a heavy job starts fewer shards.
//
// RAM, with no zram credit (`MemoryReading.ramBytes`). The credit is what lets an EXPLICIT `--jobs`
// lean on compressed swap, a choice somebody made. Sized with it, the default on a host with
// 7.5 GiB of RAM read 5.8 + 3.5 = 9.3 GB quiet and started 3 shards, and full runs at that count
// were killed for low memory twice (docs/bench-cost.md §5). Sized to RAM that host starts 1, and
// `--jobs 2` is still there to be asked for.
//
// `bigFan` says the run holds a row with a big fan (queue.ts `BIG_FAN`), whose shard needs more
// than SHARD_BYTES; a caller that does not know says true, the dearer reading.
//
// At least 1 even when not one shard fits: the run's own admission check is what refuses then, with
// the numbers, rather than a 0 here that `cli.ts` would read as a bad `--jobs`.
export const defaultJobs = (
  cpuCount = cpus().length,
  memBytes = totalmem(),
  available: MemoryReading = readAdmissibleMemory(),
  bigFan = true,
): number =>
  Math.max(
    1,
    Math.min(
      MAX_DEFAULT_JOBS,
      cpuCount,
      Math.floor(memBytes / SHARD_BYTES),
      shardsThatFit(available.ramBytes ?? available.availableBytes, bigFan),
    ),
  );
