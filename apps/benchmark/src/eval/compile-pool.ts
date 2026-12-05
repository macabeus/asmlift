// A row's candidate compiles in worker PROCESSES, for the ranked driver (cli
// `decompileRankedParallel`). The harness's compile ladders are synchronous — each rung a blocking
// spawn — so a compiler that runs beside others needs a thread of control of its own; the ranking
// itself stays in this process, over the same enumeration and the same memoized scores, so the
// winner, the tie-breaks, the dropped list and the stillborn verdict are a one-worker ranking's.
//
// PROCESSES, NOT THREADS: on Linux, libuv starts every child with fork(), which copies the parent's
// page tables, so a spawn costs in proportion to the parent's memory — and a worker THREAD forks the
// whole `bench run` shard, which holds a great deal of it, for every rung of every candidate. A
// small worker process forks only itself. macOS libuv uses posix_spawn, whose cost does not depend
// on the parent; there the two are alike, and only fans past PARALLEL_FAN come here (asmlift.ts
// `workerFanFor`).
import { absorbCacheStats, cacheLookups, cacheSampleSeed } from '@asmlift/cli/candcache';
import type { CandidateCompiler } from '@asmlift/cli/compile-command';
import { withLoadedCodeArgv } from '@asmlift/cli/loaded-code';
import { CompilerRejection } from '@asmlift/core/compiler-diagnostics';
import { type ChildProcess, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./compile-worker.ts', import.meta.url));

/** A worker process loads TypeScript under tsx, hashing the code it loads (loaded-code.ts) for the
 *  namespaces it stamps; the rest of this process's flags are handed on. */
const WORKER_EXEC_ARGV = withLoadedCodeArgv(process.execArgv);

/** The row a worker rebuilds its case from. */
export interface RowRef {
  tier: 'synthetic' | 'real';
  id: string;
  sym: string;
}

export type CompileRequest =
  | {
      kind: 'compile';
      seq: number;
      source: string;
      symbol: string;
      backendId: string;
      declarations?: string;
      attemptsUnread?: true;
    }
  | { kind: 'stats' };

export type CompileReply =
  | { kind: 'object'; seq: number; obj: string }
  | { kind: 'error'; seq: number; message: string; diagnostic?: string }
  | { kind: 'stats'; stats: Record<string, number> };

/** A compile worker died: the harness failed, not a candidate, and the row fails its evaluation. */
export class CompilePoolDied extends Error {}

/** A pool of compile workers for one row: `worker()` starts one, `close()` collects every worker's
 *  candidate-cache counters into this process's and stops them.
 *
 *  A worker that dies is a HARNESS failure, never a candidate's: the compiles it held reject, and
 *  `close()` throws, so the row fails its evaluation instead of ranking over candidates a crash
 *  refused. */
export function compilePool(row: RowRef): { worker: () => CandidateCompiler; close: () => Promise<void> } {
  const threads: ChildProcess[] = [];
  let seq = 0;
  let closing = false;
  let failure: CompilePoolDied | undefined;
  const worker = (): CandidateCompiler => {
    const t = fork(WORKER, [JSON.stringify(row)], {
      execArgv: WORKER_EXEC_ARGV,
      // the process's audit sample, so the `[candcache]` line's `seed=` replays every worker's
      env: { ...process.env, ASMLIFT_CANDCACHE_SAMPLE_SEED: cacheSampleSeed() },
    });
    threads.push(t);
    const waiting = new Map<number, { resolve: (obj: string) => void; reject: (e: Error) => void }>();
    let died: Error | undefined;
    const die = (e: Error): void => {
      died ??= e;
      failure ??= new CompilePoolDied(`compile worker for ${row.id} died: ${e.message}`, { cause: e });
      for (const w of waiting.values()) {
        w.reject(failure);
      }
      waiting.clear();
    };
    t.on('message', (m: CompileReply) => {
      if (m.kind === 'stats') {
        return;
      }
      const w = waiting.get(m.seq);
      waiting.delete(m.seq);
      if (m.kind === 'object') {
        w?.resolve(m.obj);
      } else {
        w?.reject(m.diagnostic === undefined ? new Error(m.message) : new CompilerRejection(m.message, m.diagnostic));
      }
    });
    t.on('error', die);
    t.on('exit', (code, signal) => {
      if (!closing) {
        die(new Error(`exited with ${signal ?? `code ${code}`}`));
      }
    });
    return (source, symbol, backendId, declarations, options) =>
      new Promise<string>((resolve, reject) => {
        if (died !== undefined) {
          reject(failure);
          return;
        }
        const n = ++seq;
        waiting.set(n, { resolve, reject });
        const req: CompileRequest = {
          kind: 'compile',
          seq: n,
          source,
          symbol,
          backendId,
          ...(declarations === undefined ? {} : { declarations }),
          ...(options?.attemptsUnread === true ? { attemptsUnread: true as const } : {}),
        };
        t.send(req);
      });
  };
  const close = async (): Promise<void> => {
    closing = true;
    if (failure !== undefined) {
      await Promise.all(threads.map(stop));
      throw failure;
    }
    // a worker that dies with its stats outstanding — killed from outside, or already dead with its
    // `exit` not yet delivered — settles its wait instead of leaving it open forever
    const collected = await Promise.allSettled(
      threads.map(
        (t) =>
          new Promise<void>((resolve, reject) => {
            const settle = (): void => {
              t.off('message', onStats);
              t.off('exit', onGone);
            };
            const onStats = (m: CompileReply): void => {
              if (m.kind === 'stats') {
                settle();
                absorbCacheStats(m.stats);
                resolve();
              }
            };
            const onGone = (): void => {
              settle();
              failure ??= new CompilePoolDied(`compile worker for ${row.id} died before its stats`);
              reject(failure);
            };
            t.on('message', onStats);
            t.once('exit', onGone);
            if (!t.connected) {
              onGone();
              return;
            }
            t.send({ kind: 'stats' } satisfies CompileRequest, (e) => {
              if (e) {
                onGone();
              }
            });
          }),
      ),
    );
    await Promise.all(threads.map(stop));
    if (failure !== undefined || collected.some((c) => c.status === 'rejected')) {
      throw failure ?? new CompilePoolDied(`a compile worker for ${row.id} died`);
    }
  };
  return { worker, close };
}

/** A compiler that runs `compile` in this process until the row has run a compiler `after` times,
 *  then starts a worker (`start`, called at most once) and hands every later candidate to it.
 *
 *  A worker's start costs a module load, the row's case rebuilt and a namespace stamp, about a
 *  second, and a candidate a warm store answers costs a file read wherever it is asked: a row the
 *  store answers whole never starts one. What repays the start is compiler processes, each of
 *  which forks this process on Linux when it is spawned here (the note at the top of this file),
 *  so the count is of those: per compile, the lookups the store left to the compiler (`lookups`),
 *  or one where the compile met no store. A cold row, and a row on a toolchain whose store is
 *  refused, reaches `after` within its first candidates.
 *
 *  For a ranking that compiles one candidate at a time, which is what makes the counters read
 *  around a compile that compile's own. Either compiler is the row's (`rowCompiler`, here and in
 *  compile-worker.ts) over the same store, so where the switch falls changes no object and no
 *  rejection. */
export function lazyWorker(
  compile: CandidateCompiler,
  start: () => CandidateCompiler,
  after: number,
  lookups: () => { served: number; compiled: number } = cacheLookups,
): CandidateCompiler {
  let ran = 0;
  let worker: CandidateCompiler | undefined = after <= 0 ? start() : undefined;
  return async (source, symbol, backendId, declarations, options) => {
    if (worker !== undefined) {
      return worker(source, symbol, backendId, declarations, options);
    }
    const before = lookups();
    try {
      return await compile(source, symbol, backendId, declarations, options);
    } finally {
      const now = lookups();
      const compiled = now.compiled - before.compiled;
      ran += compiled > 0 ? compiled : now.served === before.served ? 1 : 0;
      if (ran >= after) {
        worker = start();
      }
    }
  };
}

/** Stop a worker and wait until it is gone: disconnecting ends it (compile-worker.ts exits on
 *  `disconnect`), and a worker that has not exited within five seconds is killed. */
function stop(t: ChildProcess): Promise<void> {
  if (t.exitCode !== null || t.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const kill = setTimeout(() => t.kill('SIGKILL'), 5000);
    t.once('exit', () => {
      clearTimeout(kill);
      resolve();
    });
    if (t.connected) {
      t.disconnect();
    } else {
      t.kill('SIGKILL');
    }
  });
}
