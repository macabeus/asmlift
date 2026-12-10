// The fanned run's row queue (src/run/queue.ts): the claim order, the exclusive claims every shard
// takes rows through, and the journal a `--resume` continues from. Everything here is files in a
// scratch directory — the same files the shard children write, without a child.
import type { FunctionResult } from '@asmlift/bench-schema';
import { processScratchDir } from '@asmlift/cli/scratch';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  BIG_FAN,
  type PartRecord,
  type Plan,
  appendPart,
  claimOrder,
  claimer,
  clearHeavyToken,
  heavyIndices,
  heavyTokenPath,
  journalRows,
  liveClaimers,
  partPath,
  readJournal,
  readPlan,
  recordedBigFans,
  recordedRankSeconds,
  releaseUnfinished,
  resumeRefusal,
  selectionHoldsBigFan,
  unaccounted,
  writePlan,
} from '../src/run/queue';

const scratch = (): string => processScratchDir('bench-queue-test-');
const row = (id: string): FunctionResult => ({ id, asmlift: {}, m2c: {} }) as FunctionResult;
const stamp = (commit = 'c0ffee', dirty = false): PartRecord['asmlift'] => ({ commit, dirty }) as PartRecord['asmlift'];
const part = (dir: string, gen: number, shard: number, ids: string[], commit = 'c0ffee'): void => {
  for (const id of ids) {
    appendPart(partPath(dir, gen, shard), { row: row(id), asmlift: stamp(commit) });
  }
};
/** a part as a shard wrote it before parts were appended to: one document, rewritten whole */
const wholePartPath = (dir: string, gen: number, shard: number): string => join(dir, `part-${gen}-${shard}.json`);
const wholePart = (
  dir: string,
  gen: number,
  shard: number,
  ids: string[],
  skipped: string[] = [],
  asmlift = stamp(),
): void =>
  writeFileSync(
    wholePartPath(dir, gen, shard),
    JSON.stringify({ meta: { asmlift }, results: ids.map(row), skipped }, null, 2),
  );

describe('the claim order', () => {
  it('puts the rows the artifact never priced first, then the dearest, and keeps dataset order on ties', () => {
    const secs = recordedRankSeconds([
      { id: 'cheap', asmlift: { rankSeconds: 1 } },
      { id: 'dear', asmlift: { rankSeconds: 900 } },
      { id: 'declined', asmlift: {} },
      { id: 'mid', asmlift: { rankSeconds: 30 } },
    ] as FunctionResult[]);
    expect(claimOrder(['cheap', 'new1', 'dear', 'declined', 'mid', 'new2'], secs)).toEqual([
      'new1',
      'declined',
      'new2',
      'dear',
      'mid',
      'cheap',
    ]);
  });
});

describe('the claims', () => {
  it('hand every row to exactly one of several claimers, whichever asks first', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ['a', 'b', 'c', 'd', 'e'] });
    const one = claimer(dir, 'one');
    const two = claimer(dir, 'two');
    const got: [string, number][] = [];
    // interleaved unevenly, as a slow shard and a fast one would ask
    for (const who of [one, one, two, one, two, two, one, two]) {
      const k = who.claim();
      if (k !== undefined) {
        got.push([who === one ? 'one' : 'two', k]);
      }
    }
    expect(got.map(([, k]) => k).sort()).toEqual([0, 1, 2, 3, 4]);
    expect(got).toEqual([
      ['one', 0],
      ['one', 1],
      ['two', 2],
      ['one', 3],
      ['two', 4],
    ]);
    expect(one.claim()).toBeUndefined();
  });

  it('stop once the orchestrator is gone, so an orphaned shard cannot race a resume', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ['a', 'b'] });
    const gone = spawnSync('true').pid!;
    expect(claimer(dir, 'orphan', gone).claim()).toBeUndefined();
    expect(claimer(dir, 'live', process.pid).claim()).toBe(0);
  });
});

describe('the rows with a big fan', () => {
  const fans = recordedBigFans([
    { id: 'synthetic:big', tier: 'synthetic', asmlift: { fanSize: BIG_FAN } },
    { id: 'synthetic:under', tier: 'synthetic', asmlift: { fanSize: BIG_FAN - 1 } },
    { id: 'synthetic:declined', tier: 'synthetic', asmlift: {} },
    { id: 'synthetic:huge', tier: 'synthetic', asmlift: { fanSize: 64_320 } },
  ] as FunctionResult[]);

  it('are the rows whose recorded fan is BIG_FAN or more, never a row nobody counted', () => {
    expect([...fans.keys()]).toEqual(['synthetic:big', 'synthetic:huge']);
  });

  it('are named in the plan by index, in plan order', () => {
    expect(heavyIndices(['synthetic:under', 'synthetic:huge', 'new', 'synthetic:big'], fans)).toEqual([1, 3]);
    expect(heavyIndices(['synthetic:under', 'new'], fans)).toEqual([]);
  });

  it('are held by a whole run of their tier, and by a scoped run only when it selects one', () => {
    expect(selectionHoldsBigFan(['synthetic'], undefined, fans)).toBe(true);
    expect(selectionHoldsBigFan(['real'], undefined, fans)).toBe(false);
    expect(selectionHoldsBigFan(['real', 'synthetic'], undefined, fans)).toBe(true);
    expect(selectionHoldsBigFan(['synthetic'], ['synthetic:under', 'synthetic:big'], fans)).toBe(true);
    expect(selectionHoldsBigFan(['synthetic'], ['synthetic:under'], fans)).toBe(false);
    expect(selectionHoldsBigFan(['synthetic'], [], fans)).toBe(false);
  });
});

describe('one big fan at a time', () => {
  const ids = (n: number): string[] => Array.from({ length: n }, (_, k) => `r${k}`);
  const token = (dir: string): string | undefined =>
    existsSync(heavyTokenPath(dir)) ? readFileSync(heavyTokenPath(dir), 'utf8') : undefined;

  it('hands a heavy row only to the token holder, who gives the token back at its next claim', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ids(8), heavy: [0, 1, 4] });
    const one = claimer(dir, 'one');
    const two = claimer(dir, 'two');
    expect(one.claim()).toBe(0);
    expect(token(dir)).toBe('one');
    // `two` passes over 1 and 4 while `one` ranks 0, and drains every other row
    expect([two.claim(), two.claim(), two.claim(), two.claim(), two.claim()]).toEqual([2, 3, 5, 6, 7]);
    expect(token(dir)).toBe('one');
    // only heavy rows are left and the token is held elsewhere: `two` is done
    expect(two.claim()).toBeUndefined();
    expect(readdirSync(join(dir, 'claims')).sort()).toEqual(['0', '2', '3', '5', '6', '7']);
    // the holder takes them in sequence
    expect(one.claim()).toBe(1);
    expect(token(dir)).toBe('one');
    expect(one.claim()).toBe(4);
    expect(one.claim()).toBeUndefined();
    expect(token(dir)).toBeUndefined();
    expect(readdirSync(join(dir, 'claims'))).toHaveLength(8);
  });

  it('lets another claimer take the next heavy row once the holder has moved to a light one', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ids(5), heavy: [0, 3] });
    const one = claimer(dir, 'one');
    const two = claimer(dir, 'two');
    expect([one.claim(), two.claim(), one.claim()]).toEqual([0, 1, 2]);
    expect(token(dir)).toBeUndefined();
    expect(two.claim()).toBe(3);
    expect(token(dir)).toBe('two');
    expect(one.claim()).toBe(4);
    expect(one.claim()).toBeUndefined();
    expect(token(dir)).toBe('two');
    expect(two.claim()).toBeUndefined();
    expect(token(dir)).toBeUndefined();
  });

  it('retries a passed-over heavy row before any later row', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ids(6), heavy: [0, 1] });
    const one = claimer(dir, 'one');
    const two = claimer(dir, 'two');
    expect([one.claim(), two.claim()]).toEqual([0, 2]);
    // `one` moves on to heavy row 1 itself, so `two` finds it gone and takes the next light row
    expect([one.claim(), two.claim()]).toEqual([1, 3]);
    // …and with the token free again, a row `two` passed over comes first
    const dir2 = scratch();
    writePlan(dir2, { commit: 'c', ids: ids(6), heavy: [0, 1] });
    const a = claimer(dir2, 'a');
    const b = claimer(dir2, 'b');
    expect([a.claim(), b.claim()]).toEqual([0, 2]);
    clearHeavyToken(dir2); // as if `a` had finished row 0 and not asked again yet
    expect(b.claim()).toBe(1);
  });

  it('never has two claimers on a heavy row at once, and claims every row exactly once, however they interleave', () => {
    let seed = 12345;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let round = 0; round < 60; round++) {
      const dir = scratch();
      const n = 1 + rand(14);
      const heavy = [...Array(n).keys()].filter(() => rand(3) === 0);
      writePlan(dir, { commit: 'c', ids: ids(n), heavy });
      const isHeavy = new Set(heavy);
      const shards = Array.from({ length: 1 + rand(4) }, (_, i) => ({ c: claimer(dir, `s${i}`), on: -1, done: false }));
      const got: number[] = [];
      while (shards.some((s) => !s.done)) {
        const live = shards.filter((s) => !s.done);
        const s = live[rand(live.length)];
        const k = s.c.claim();
        s.on = k ?? -1;
        s.done = k === undefined;
        if (k !== undefined) {
          got.push(k);
        }
        expect(shards.filter((x) => isHeavy.has(x.on)).length).toBeLessThanOrEqual(1);
      }
      expect(got.sort((a, b) => a - b)).toEqual([...Array(n).keys()]);
      expect(token(dir)).toBeUndefined();
    }
  });

  it('claims a plan written before the field existed as it always was, with no token', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ids(3) });
    const one = claimer(dir, 'one');
    const two = claimer(dir, 'two');
    expect([one.claim(), two.claim(), one.claim(), two.claim()]).toEqual([0, 1, 2, undefined]);
    expect(token(dir)).toBeUndefined();
    expect(readdirSync(dir).sort()).toEqual(['claims', 'plan.json']);
  });

  it('is never broken by a shard: a token a killed shard left stays until the orchestrator clears it', () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ids(3), heavy: [1] });
    writeFileSync(heavyTokenPath(dir), 'pid 1 shard 0');
    const shard = claimer(dir, 'live');
    expect([shard.claim(), shard.claim(), shard.claim()]).toEqual([0, 2, undefined]);
    expect(token(dir)).toBe('pid 1 shard 0');
    expect(unaccounted(readPlan(dir)!, { results: [row('r0'), row('r2')], skipped: new Set() })).toEqual(['r1']);
    // what the orchestrator does before it spawns a shard, on a fresh run and on a resume
    clearHeavyToken(dir);
    clearHeavyToken(dir);
    const resumed = claimer(dir, 'resumed');
    expect([resumed.claim(), resumed.claim()]).toEqual([1, undefined]);
    expect(token(dir)).toBeUndefined();
  });
});

describe('the journal and --resume', () => {
  const plan: Plan = { commit: 'c0ffee', only: 'x', ids: ['a', 'b', 'c', 'd'] };

  it('refuses a resume on another commit or another selection, and one with nothing to resume', () => {
    expect(resumeRefusal(plan, { commit: 'c0ffee', only: 'x' })).toBeUndefined();
    expect(resumeRefusal(plan, { commit: 'deadbeef', only: 'x' })).toMatch(/measured c0ffee and HEAD is deadbeef/);
    expect(resumeRefusal(plan, { commit: 'c0ffee' })).toMatch(/--only x .* --only \(none\)/);
    expect(resumeRefusal(undefined, { commit: 'c0ffee' })).toMatch(/no unfinished run/);
    expect(resumeRefusal({ ...plan, commit: 'unknown' }, { commit: 'unknown', only: 'x' })).toMatch(
      /cannot say which commit/,
    );
  });

  it('re-queues exactly the claims no part file finished, and the next generation keeps the old rows', () => {
    const dir = scratch();
    writePlan(dir, plan);
    const c = claimer(dir, 'dead run');
    [0, 1, 2].forEach(() => c.claim());
    part(dir, 0, 0, ['a']);
    part(dir, 0, 1, ['c']);
    // `b` (claim 1) was in flight when the run died; `d` was never claimed
    const journal = readJournal(dir);
    expect(journal.nextGen).toBe(1);
    const done = new Set(journalRows(journal.parts).results.map((r) => r.id));
    expect(releaseUnfinished(dir, readPlan(dir)!, done)).toBe(1);
    expect(readdirSync(join(dir, 'claims')).sort()).toEqual(['0', '2']);

    const resumed = claimer(dir, 'resumed');
    expect([resumed.claim(), resumed.claim(), resumed.claim()]).toEqual([1, 3, undefined]);
    part(dir, 1, 0, ['b', 'd']);
    const all = journalRows(readJournal(dir).parts);
    expect(all.results.map((r) => r.id).sort()).toEqual(['a', 'b', 'c', 'd']);
    expect(all.stamps).toHaveLength(3);
    expect(all.repeated).toBe(0);
  });

  it('blocks a run only on an unfinished claim held by a live shard child, never on a recycled pid', async () => {
    const dir = scratch();
    writePlan(dir, { commit: 'c', ids: ['a', 'b', 'c', 'd'] });
    const idle = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const shard = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'cli.ts', 'run', '--claim', '0']);
    try {
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, 'claims', '0'), 'pid 1 shard 0');
      writeFileSync(join(dir, 'claims', '1'), `pid ${idle.pid} shard 1`);
      writeFileSync(join(dir, 'claims', '2'), `pid ${shard.pid} shard 2`);
      writeFileSync(join(dir, 'claims', '3'), `pid ${shard.pid} shard 2`);
      part(dir, 0, 2, ['c']);
      expect(liveClaimers(dir)).toEqual([`${shard.pid} (pid ${shard.pid} shard 2)`]);
      part(dir, 1, 2, ['d']);
      expect(liveClaimers(dir)).toEqual([]);
    } finally {
      idle.kill();
      shard.kill();
    }
  });

  it('accounts a skipped row as accounted, and a claimed-but-unwritten one as not', () => {
    const dir = scratch();
    appendPart(partPath(dir, 0, 0), { row: row('a') });
    appendPart(partPath(dir, 0, 0), { skipped: 'b' });
    const plan: Plan = { commit: 'c', ids: ['a', 'b', 'c'] };
    const journal = journalRows(readJournal(dir).parts);
    expect(unaccounted(plan, journal)).toEqual(['c']);
    // a part whose last line carries no stamp contributes none
    expect(journal.stamps).toEqual([]);
  });

  it('counts a row two generations both measured, and keeps the later one', () => {
    const dir = scratch();
    part(dir, 0, 0, ['a', 'b']);
    appendPart(partPath(dir, 1, 0), { row: { ...row('a'), loc: 7 }, asmlift: stamp() });
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.repeated).toBe(1);
    expect(journal.results).toEqual([{ ...row('a'), loc: 7 }, row('b')]);
  });

  it('reads an appended part as the rows, skipped set and stamp of the same part written whole', () => {
    const whole = scratch();
    const appended = scratch();
    wholePart(whole, 0, 0, ['a', 'b', 'c'], ['x', 'y'], stamp('c0ffee', true));
    const path = partPath(appended, 0, 0);
    // every line stamped as it was written; only the last one is the part's stamp
    appendPart(path, { row: row('a'), asmlift: stamp('0ld', false) });
    appendPart(path, { skipped: 'x', asmlift: stamp('0ld', false) });
    appendPart(path, { row: row('b'), asmlift: stamp('c0ffee', false) });
    appendPart(path, { skipped: 'y', asmlift: stamp('c0ffee', false) });
    appendPart(path, { row: row('c'), asmlift: stamp('c0ffee', false) });
    appendPart(path, { asmlift: stamp('c0ffee', true) });
    expect(readFileSync(path, 'utf8').split('\n')).toHaveLength(7);
    const want = journalRows(readJournal(whole).parts);
    expect(journalRows(readJournal(appended).parts)).toEqual(want);
    expect(want.stamps).toEqual([{ commit: 'c0ffee', dirty: true }]);
    expect([...want.skipped]).toEqual(['x', 'y']);
  });

  it('keeps a row the same bytes through an appended line, key order and all', () => {
    const dir = scratch();
    const r = { id: 'a', 2: 'two', z: { b: 1, a: [1.5, -0, null] }, asmlift: { fanSize: 3 }, m2c: {} };
    appendPart(partPath(dir, 0, 0), { row: r as unknown as FunctionResult });
    const [back] = journalRows(readJournal(dir).parts).results;
    expect(JSON.stringify(back, null, 2)).toBe(JSON.stringify(r, null, 2));
  });

  it('ignores a torn last line, so the row a killed shard was writing reads as unfinished', () => {
    const dir = scratch();
    const path = partPath(dir, 0, 0);
    part(dir, 0, 0, ['a', 'b']);
    const whole = JSON.stringify({ row: row('c'), asmlift: stamp('dead') });
    appendFileSync(path, whole.slice(0, whole.length - 9));
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.results.map((r) => r.id)).toEqual(['a', 'b']);
    expect(journal.unreadable).toEqual([]);
    // the stamp is the last WHOLE line's
    expect(journal.stamps).toEqual([{ commit: 'c0ffee', dirty: false }]);
    const plan: Plan = { commit: 'c', ids: ['a', 'b', 'c'] };
    expect(unaccounted(plan, journal)).toEqual(['c']);
    // a part that is nothing but a torn line holds nothing, and is not unreadable either
    writeFileSync(partPath(dir, 0, 1), whole.slice(0, 20));
    expect(journalRows(readJournal(dir).parts)).toEqual(journal);
  });

  it('reads a part with an unparsable line that is not its last as unreadable, whole', () => {
    const dir = scratch();
    const path = partPath(dir, 0, 0);
    part(dir, 0, 0, ['a']);
    appendFileSync(path, '{"row": {"id": "b"\n');
    part(dir, 0, 0, ['c']);
    part(dir, 0, 1, ['d']);
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.unreadable).toEqual([path]);
    expect(journal.results.map((r) => r.id)).toEqual(['d']);
    expect(journal.stamps).toHaveLength(1);
    // a line that parses to something that is no record is as unreadable
    writeFileSync(partPath(dir, 0, 1), `null\n${JSON.stringify({ row: row('d') })}\n`);
    expect(journalRows(readJournal(dir).parts).unreadable).toEqual([path, partPath(dir, 0, 1)]);
  });

  it('reads parts written whole and appended parts from one directory, so an older run can be resumed', () => {
    const dir = scratch();
    writePlan(dir, plan);
    const c = claimer(dir, 'dead run');
    [0, 1, 2].forEach(() => c.claim());
    wholePart(dir, 0, 0, ['a'], ['b']);
    wholePart(dir, 0, 1, ['c']);
    const journal = readJournal(dir);
    expect(journal.parts.map((p) => p.path)).toEqual([wholePartPath(dir, 0, 0), wholePartPath(dir, 0, 1)]);
    expect(journal.nextGen).toBe(1);
    const before = journalRows(journal.parts);
    expect([...before.skipped]).toEqual(['b']);
    // a skipped row is re-attempted, like one in flight
    expect(releaseUnfinished(dir, readPlan(dir)!, new Set(before.results.map((r) => r.id)))).toBe(1);
    const resumed = claimer(dir, 'resumed');
    expect([resumed.claim(), resumed.claim(), resumed.claim()]).toEqual([1, 3, undefined]);
    // the resume's shards append; `c` again in the later generation wins over the whole part's
    part(dir, 1, 0, ['b', 'd']);
    appendPart(partPath(dir, 1, 1), { row: { ...row('c'), loc: 9 }, asmlift: stamp() });
    const after = readJournal(dir);
    expect(after.parts.map((p) => [p.gen, p.shard])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
    expect(after.nextGen).toBe(2);
    const all = journalRows(after.parts);
    expect(all.results).toEqual([row('a'), { ...row('c'), loc: 9 }, row('b'), row('d')]);
    expect(all.repeated).toBe(1);
    expect(all.stamps).toHaveLength(4);
    expect(unaccounted(readPlan(dir)!, all)).toEqual([]);
  });

  it('lists nothing but parts: not the plan, a half-written whole part, or the token', () => {
    const dir = scratch();
    writePlan(dir, plan);
    part(dir, 0, 3, ['a']);
    writeFileSync(`${wholePartPath(dir, 0, 0)}.tmp`, '{');
    writeFileSync(heavyTokenPath(dir), 'pid 1 shard 0');
    expect(readJournal(dir).parts).toEqual([{ gen: 0, shard: 3, path: partPath(dir, 0, 3) }]);
  });

  it('reads an absent run directory as an empty journal', () => {
    const dir = join(scratch(), 'nope');
    expect(readJournal(dir)).toEqual({ parts: [], nextGen: 0 });
    expect(existsSync(dir)).toBe(false);
  });
});
