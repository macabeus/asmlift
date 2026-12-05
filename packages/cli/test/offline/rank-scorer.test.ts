// A ranking whose workers score their own objects (src/rank.ts `CandidateScorer`): the scores it is
// handed are the ones it ranks, a scorer's throw is one dropped candidate under the scorer's own
// message, and a dead engine ends the ranking as it does when this process scores. The scorers
// here are fakes, so nothing compiles; the benchmark's compile-pool test ranks a real row both ways.
import { ARMV4T_AGBCC } from '@asmlift/core/target';
import { EngineFailedError } from '@match-kit/scoring';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

import { PhaseClock } from '../../src/phase';
import { type CandidateScorer, decompileRankedParallel, enumerateRanked } from '../../src/rank';
import type { MatchScore } from '../../src/score';

const asm = readFileSync(join(import.meta.dirname, '../../../core/test/corpus/agbcc-clamp0.s'), 'utf8');
const fan = enumerateRanked('clamp0', asm, ARMV4T_AGBCC, {});

/** A score that depends on the candidate's place in the fan alone. */
const scoreAt = (i: number): MatchScore => {
  const score = (i * 7) % 5;
  return Object.freeze({
    symbol: 'clamp0',
    rows: 10,
    matching: 10 - score,
    score,
    match: score === 0,
    breakdown: Object.freeze({ insert: 0, delete: 0, replace: score, opMismatch: 0, argMismatch: 0 }),
  });
};
const indexOf = (source: string): number => fan.findIndex((c) => c.source === source);

test('the fan has several candidates', () => {
  expect(fan.length).toBeGreaterThan(2);
});

test('ranks the scores its workers hand it, at any worker count, and charges the clock their time', async () => {
  const asked: string[] = [];
  const worker = (): CandidateScorer => ({
    compileAndScore: async (targetObj, source, symbol) => {
      asked.push(`${targetObj} ${symbol}`);
      // later candidates answer sooner, so arrival order is not fan order
      await new Promise((r) => setTimeout(r, fan.length - indexOf(source)));
      return { score: scoreAt(indexOf(source)), scoreMs: 3 };
    },
  });
  const clock = new PhaseClock();
  const one = await decompileRankedParallel('clamp0', asm, ARMV4T_AGBCC, 'target.o', { jobs: 1, worker });
  const three = await decompileRankedParallel('clamp0', asm, ARMV4T_AGBCC, 'target.o', { jobs: 3, worker, clock });
  expect(three).toEqual(one);
  expect(one.candidates.length).toBe(fan.length);
  for (const c of one.candidates) {
    expect(c.score).toEqual(scoreAt(indexOf(c.source)));
  }
  expect(new Set(asked)).toEqual(new Set(['target.o clamp0']));
  expect(clock.charged('score')).toEqual({ ms: 3 * fan.length, calls: fan.length });
  expect(clock.charged('compile').calls).toBe(fan.length);
});

test('a scorer throw is one dropped candidate, under the first line of its message', async () => {
  const worker = (): CandidateScorer => ({
    compileAndScore: async (_targetObj, source) => {
      if (indexOf(source) === 1) {
        throw Object.assign(new Error("symbol 'clamp0' not found in candidate object\nand a second line"), {
          name: 'SymbolNotFoundError',
        });
      }
      return { score: scoreAt(indexOf(source)), scoreMs: 0 };
    },
  });
  const ranked = await decompileRankedParallel('clamp0', asm, ARMV4T_AGBCC, 'target.o', { jobs: 2, worker });
  expect(ranked.dropped).toEqual([
    { variations: fan[1].variations, error: "symbol 'clamp0' not found in candidate object" },
  ]);
  expect(ranked.candidates.length).toBe(fan.length - 1);
});

test('a dead engine in a worker ends the ranking with EngineFailedError, and no later candidate is sent', async () => {
  let sent = 0;
  const worker = (): CandidateScorer => ({
    compileAndScore: async () => {
      sent++;
      throw new EngineFailedError();
    },
  });
  await expect(decompileRankedParallel('clamp0', asm, ARMV4T_AGBCC, 'target.o', { jobs: 1, worker })).rejects.toThrow(
    EngineFailedError,
  );
  expect(sent).toBe(1);
});
