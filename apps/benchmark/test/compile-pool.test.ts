// A row's candidate compiles in worker processes (src/eval/compile-pool.ts): a worker compiles what
// the ranked pass's own compiler compiles, a rejection comes back as the rejection it was, and the
// workers' candidate-cache counters reach this process's; a worker that dies fails the pool. Real
// workers and a real agbcc row, so it needs agbcc and skips without it.
import { absorbCacheStats, cacheLookups, cacheStats } from '@asmlift/cli/candcache';
import type { CandidateCompiler } from '@asmlift/cli/compile-command';
import { decompileRankedParallel } from '@asmlift/cli/rank';
import { EngineFailedError, scoreObjects } from '@asmlift/cli/score';
import { CompilerRejection, attemptsOf } from '@asmlift/core/compiler-diagnostics';
import { agbccAvailable, ppcDockerAvailable } from '@asmlift/toolchains';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

import { realCases } from '../src/cases/real';
import { syntheticCases } from '../src/cases/synthetic';
import { benchCompilerFor } from '../src/decomp-config';
import {
  PARALLEL_FAN,
  WORKER_AFTER,
  WORKER_FAN,
  fanSize,
  rankOptionsFor,
  rankRow,
  rowCompiler,
  runAsmlift,
  workerFanFor,
} from '../src/eval/asmlift';
import { CompilePoolDied, compilePool, lazyWorker, scoreFailure } from '../src/eval/compile-pool';

describe.skipIf(!agbccAvailable())('a row compile pool', () => {
  test('compiles as the row compiler does, and returns a rejection as a CompilerRejection', async () => {
    const [c] = syntheticCases({ only: 'divc', toolchain: 'agbcc' }).filter((x) => x.id === 'synthetic:divc:agbcc');
    const direct = benchCompilerFor(c.toolchain.id, c.codegen.cflags);
    const source = 's32 divc(s32 a0) {\n    return a0 / 7;\n}\n';
    const pool = compilePool({ tier: 'synthetic', id: c.id, sym: 'divc' });
    try {
      const compile = pool.worker();
      const viaWorker = await compile(source, 'divc', 'c');
      expect(readFileSync(viaWorker)).toEqual(readFileSync(await direct(source, 'divc', 'c')));
      const refused = await compile('s32 divc(s32 a0) { return a0 +; }\n', 'divc', 'c').catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(CompilerRejection);
      expect((refused as CompilerRejection).diagnostic).toMatch(/error/i);
    } finally {
      await pool.close();
    }
  }, 120_000);

  // The real tier ranks with the project-context compile, so a worker must rebuild the row's own
  // compiler rather than the synthetic tier's.
  test('compiles a real row in its project context, as the row compiler does', async () => {
    const [c] = realCases({ only: 'DivideQ8' }).filter((x) => x.id === 'kleod:DivideQ8:agbcc');
    const source = 's32 DivideQ8(s16 a0, u32 a1) {\n    return (s16)((a0 << 8) / (s16)a1);\n}\n';
    const pool = compilePool({ tier: 'real', id: c.id, sym: c.sym });
    try {
      const viaWorker = await pool.worker()(source, c.sym, 'c');
      expect(readFileSync(viaWorker)).toEqual(
        readFileSync(await rowCompiler(c.toolchain, c.codegen, c.compile)(source, c.sym, 'c')),
      );
    } finally {
      await pool.close();
    }
  }, 120_000);

  // A compile whose attempts are unread reaches the worker's ladder as one: a pikmin row is C++, its
  // C fallback cannot read its C++ context, so the worker skips that rung.
  test.runIf(ppcDockerAvailable('mwcc_233_163n'))(
    'passes on a compile whose attempts are unread',
    async () => {
      const [c] = realCases({ only: 'getStartHour__11PlayerStateFv' }).filter(
        (x) => x.id === 'pikmin:getStartHour__11PlayerStateFv:mwcc_233_163n',
      );
      const pool = compilePool({ tier: 'real', id: c.id, sym: c.sym });
      const labels = (e: unknown) => attemptsOf((e as CompilerRejection).diagnostic).map((a) => a.label);
      try {
        const compile = pool.worker();
        const refused = `int ${c.sym}(void) { int x = ; }\n`;
        const read = await compile(refused, c.sym, 'c').catch((e: unknown) => e);
        const unread = await compile(refused, c.sym, 'c', undefined, { attemptsUnread: true }).catch((e: unknown) => e);
        expect(labels(read)).toContain('vendored ctx (c)');
        expect(labels(unread)).toEqual(labels(read).filter((l) => l !== 'vendored ctx (c)'));
      } finally {
        await pool.close();
      }
    },
    240_000,
  );

  test('a worker that dies fails its compiles and the pool, never a candidate alone', async () => {
    const pool = compilePool({ tier: 'synthetic', id: 'synthetic:nosuchrow:agbcc', sym: 'nosuchrow' });
    const refused = await pool
      .worker()('int nosuchrow;', 'nosuchrow', 'c')
      .catch((e: unknown) => e);
    expect(refused).not.toBeInstanceOf(CompilerRejection);
    expect(String(refused)).toMatch(/compile worker for synthetic:nosuchrow:agbcc died/);
    await expect(pool.close()).rejects.toThrow(/died/);
  }, 120_000);

  // A worker that dies while `close()` waits for its stats — here it fails at start and no compile
  // ever waits on it — settles the wait instead of leaving `close()` open forever.
  test('close() settles when a worker dies with its stats outstanding', async () => {
    const pool = compilePool({ tier: 'synthetic', id: 'synthetic:nosuchrow:agbcc', sym: 'nosuchrow' });
    pool.worker();
    await expect(pool.close()).rejects.toThrow(/died/);
  }, 60_000);

  // …and the row fails its evaluation rather than publishing the crash as every candidate's refusal.
  // dmascope's fan is past PARALLEL_FAN, so its compiles go to workers.
  test('a big fan whose workers die fails the row instead of publishing a noncompile', async () => {
    const [c] = syntheticCases({ only: 'dmascope', toolchain: 'agbcc' }).filter(
      (x) => x.id === 'synthetic:dmascope:agbcc',
    );
    const { obj, asm } = c.build();
    const lost = { tier: 'synthetic' as const, id: 'synthetic:nosuchrow:agbcc', sym: c.sym };
    await expect(runAsmlift(c.toolchain, c.codegen, c.sym, asm, obj, lost, c.proto)).rejects.toBeInstanceOf(
      CompilePoolDied,
    );
  }, 300_000);

  // A mid-sized fan starts in the shard and moves to a worker once it has run a compiler a few
  // times. Where that falls must change nothing ranking reads: the same row ranked with its worker
  // from the first candidate, with one started after the first compile that ran a compiler, and
  // with none at all, is one ordered fan. dotprod's fan is 32, inside the band.
  test('a mid-sized fan ranks the same wherever its worker starts', async () => {
    const [c] = syntheticCases({ only: 'dotprod', toolchain: 'agbcc' }).filter(
      (x) => x.id === 'synthetic:dotprod:agbcc',
    );
    const { obj, asm } = c.build();
    const row = { tier: 'synthetic' as const, id: c.id, sym: c.sym };
    const opts = rankOptionsFor(c.toolchain, c.codegen, obj, c.sym, c.proto);
    const fanOf = async (workerAfter: number) => {
      const r = await rankRow(c.codegen, c.sym, asm, obj, opts, row, workerAfter);
      return {
        fanSize: fanSize(r),
        candidates: r.candidates.map((x) => ({ variations: x.variations, source: x.source, score: x.score })),
        dropped: r.dropped,
        withheld: r.withheld,
      };
    };
    const fromTheStart = await fanOf(0);
    expect(fromTheStart.fanSize).toBeGreaterThanOrEqual(WORKER_FAN);
    expect(fromTheStart.fanSize).toBeLessThan(PARALLEL_FAN);
    expect(fromTheStart.candidates.length).toBeGreaterThan(1);
    expect(await fanOf(1)).toEqual(fromTheStart);
    expect(await fanOf(WORKER_AFTER)).toEqual(fromTheStart);
    expect(await fanOf(Infinity)).toEqual(fromTheStart);
  }, 300_000);

  // A big fan's workers score the objects they build. The ranking must not be able to tell: the same
  // row ranked over workers that score and over workers that hand their objects back to be scored
  // here is one ordered fan, score, rows and breakdown per candidate, with the same drops.
  test('a fan scored in its workers is the fan scored in the shard', async () => {
    const [c] = syntheticCases({ only: 'dotprod', toolchain: 'agbcc' }).filter(
      (x) => x.id === 'synthetic:dotprod:agbcc',
    );
    const { obj, asm } = c.build();
    const opts = rankOptionsFor(c.toolchain, c.codegen, obj, c.sym, c.proto);
    const fanOf = async (where: 'worker' | 'scorer') => {
      const pool = compilePool({ tier: 'synthetic', id: c.id, sym: c.sym });
      try {
        const r = await decompileRankedParallel(c.sym, asm, c.codegen.target, obj, {
          ...opts,
          jobs: 2,
          worker: () => pool[where](),
        });
        return {
          fanSize: fanSize(r),
          winner: { variations: r.winner.variations, source: r.winner.source, score: r.winner.score },
          candidates: r.candidates.map((x) => ({ variations: x.variations, source: x.source, score: x.score })),
          dropped: r.dropped,
          withheld: r.withheld,
        };
      } finally {
        await pool.close();
      }
    };
    const inShard = await fanOf('worker');
    const inWorkers = await fanOf('scorer');
    expect(inShard.candidates.length).toBeGreaterThan(1);
    expect(inWorkers).toEqual(inShard);
    expect(JSON.stringify(inWorkers)).toBe(JSON.stringify(inShard));
    for (const x of inWorkers.candidates) {
      expect(Object.isFrozen(x.score) && Object.isFrozen(x.score.breakdown)).toBe(true);
    }
  }, 300_000);

  // A scorer's throw crosses the process as its name and message: scoring divc's object for a
  // symbol it does not hold throws in a worker what it throws here.
  test('a worker returns a scorer throw under the name and message it has here', async () => {
    const [c] = syntheticCases({ only: 'divc', toolchain: 'agbcc' }).filter((x) => x.id === 'synthetic:divc:agbcc');
    const { obj } = c.build();
    const source = 's32 divc(s32 a0) {\n    return a0 / 7;\n}\n';
    const direct = await benchCompilerFor(c.toolchain.id, c.codegen.cflags)(source, 'divc', 'c');
    const here = (() => {
      try {
        scoreObjects(obj, direct, 'nosuchsym');
      } catch (e) {
        return e as Error;
      }
      throw new Error('scored a symbol neither object holds');
    })();
    const pool = compilePool({ tier: 'synthetic', id: c.id, sym: 'divc' });
    try {
      const scorer = pool.scorer();
      const there = (await scorer.compileAndScore(obj, source, 'nosuchsym', 'c').catch((e: unknown) => e)) as Error;
      expect(there).toBeInstanceOf(Error);
      expect(there).not.toBeInstanceOf(EngineFailedError);
      expect({ name: there.name, message: there.message }).toEqual({ name: here.name, message: here.message });
      // …and the worker goes on scoring, as this process's scorer does after such a throw
      const scored = await scorer.compileAndScore(obj, source, 'divc', 'c');
      expect(scored.score).toEqual(scoreObjects(obj, direct, 'divc'));
      // a compile's refusal is still the rejection it was
      const refused = await scorer
        .compileAndScore(obj, 's32 divc(s32 a0) { return a0 +; }\n', 'divc', 'c')
        .catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(CompilerRejection);
    } finally {
      await pool.close();
    }
  }, 120_000);

  test('a dead engine in a worker is an EngineFailedError here, any other scorer throw is not', () => {
    const dead = new EngineFailedError();
    expect(scoreFailure(dead.name, dead.message)).toBeInstanceOf(EngineFailedError);
    expect(scoreFailure(dead.name, dead.message).message).toBe(dead.message);
    const other = scoreFailure('UndiffableError', 'row 3 does not decode');
    expect(other).not.toBeInstanceOf(EngineFailedError);
    expect({ name: other.name, message: other.message }).toEqual({
      name: 'UndiffableError',
      message: 'row 3 does not decode',
    });
  });

  test('reads the store lookups a compile made off this process counters', () => {
    const before = cacheLookups();
    absorbCacheStats({ hit: 2, failHit: 1, miss: 4, sampled: 3, verified: 9 });
    expect(cacheLookups()).toEqual({ served: before.served + 3, compiled: before.compiled + 7 });
  });

  test('adds another worker counters to this one', () => {
    const before = cacheStats().hit ?? 0;
    absorbCacheStats({ hit: 3 });
    expect(cacheStats().hit).toBe(before + 3);
  });

  test('refuses a worker that ended with an audit still withheld', () => {
    expect(() => absorbCacheStats({ hit: 1, sampledPending: 2 })).toThrow(/2 sampled audit/);
  });
});

// Toolchain-free: which fans leave the shard. On Linux a spawn forks the shard, so a mid-sized fan
// goes to one worker; on macOS a spawn costs the same from either, so only a big fan does.
describe('the worker band', () => {
  test.each([
    ['linux', WORKER_FAN],
    ['darwin', PARALLEL_FAN],
    ['win32', PARALLEL_FAN],
  ] as const)('%s → fans of %i or more', (platform, fan) => {
    expect(workerFanFor(platform)).toBe(fan);
  });
});

// Toolchain-free: when a mid-sized fan's worker starts. Each fake compile moves the lookup counters
// the way one candidate's store lookups would.
describe('a worker started on demand', () => {
  type Step = { served?: number; compiled?: number; throws?: true };
  const drive = async (steps: readonly Step[], after: number) => {
    const counters = { served: 0, compiled: 0 };
    const where: string[] = [];
    let started = 0;
    let next = 0;
    const inShard: CandidateCompiler = (source) => {
      const step = steps[next++];
      counters.served += step.served ?? 0;
      counters.compiled += step.compiled ?? 0;
      where.push('shard');
      return step.throws ? Promise.reject(new Error(`refused ${source}`)) : Promise.resolve(`shard:${source}`);
    };
    const start = (): CandidateCompiler => {
      started++;
      return (source) => {
        next++;
        where.push('worker');
        return Promise.resolve(`worker:${source}`);
      };
    };
    const compile = lazyWorker(inShard, start, after, () => ({ ...counters }));
    const answers: string[] = [];
    for (const [i] of steps.entries()) {
      answers.push(await compile(`c${i}`, 'f', 'c').catch((e: unknown) => String((e as Error).message)));
    }
    return { started, where, answers };
  };

  test('a row the store answers whole starts no worker', async () => {
    const steps = Array.from({ length: 40 }, (_, i) => ({ served: 1 + (i % 3) }));
    const r = await drive(steps, 4);
    expect(r.started).toBe(0);
    expect(r.where).toEqual(steps.map(() => 'shard'));
    expect(r.answers[39]).toBe('shard:c39');
  });

  test('the worker starts once, at the compile that reaches the count, and takes every later one', async () => {
    // one missed lookup, an all-served compile, a ladder of two served rungs and two missed, a
    // key withheld for its audit: 1 + 0 + 2 + 1 = 4
    const steps: Step[] = [{ compiled: 1 }, { served: 2 }, { served: 2, compiled: 2 }, { compiled: 1 }, {}, {}, {}];
    const r = await drive(steps, 4);
    expect(r.started).toBe(1);
    expect(r.where).toEqual(['shard', 'shard', 'shard', 'shard', 'worker', 'worker', 'worker']);
    expect(r.answers).toEqual(['shard:c0', 'shard:c1', 'shard:c2', 'shard:c3', 'worker:c4', 'worker:c5', 'worker:c6']);
  });

  test('a compile that met no store counts as one, a rejected one too', async () => {
    const steps: Step[] = [{}, { throws: true }, {}, {}, {}];
    const r = await drive(steps, 3);
    expect(r.started).toBe(1);
    expect(r.where).toEqual(['shard', 'shard', 'shard', 'worker', 'worker']);
    expect(r.answers[1]).toBe('refused c1');
  });

  test('a count of zero starts the worker before the first candidate', async () => {
    const r = await drive([{ served: 1 }, { served: 1 }], 0);
    expect(r.started).toBe(1);
    expect(r.where).toEqual(['worker', 'worker']);
  });
});
