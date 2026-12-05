// Pin tests for the runner's pure pieces: the shard child's `--shard` argument, the in-row
// progress line, the ONE meta builder, and the no-silent-row-loss build-fail contract.
import type { DecompilerResult, FunctionResult } from '@asmlift/bench-schema';
import { TOOLCHAIN_TARGETS, targetFor } from '@asmlift/core/target';
import { existsSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import type { Case } from '../src/cases/types';
import { evaluate } from '../src/eval/evaluate';
import { asmliftProvenance } from '../src/provenance';
import {
  type PartRecord,
  claimer,
  journalRows,
  partPath,
  readJournal,
  readPlan,
  releaseUnfinished,
  unaccounted,
  writePlan,
} from '../src/run/queue';
import { benchMeta, fmt, parseShard, rankProgress, rankProgressLine, runCases } from '../src/run/runner';

// No case below reaches a decompiler; the one that evaluates says what evaluation returns.
vi.mock('../src/eval/evaluate', () => ({ evaluate: vi.fn() }));

const CODEGEN: Case['codegen'] = targetFor('agbcc', TOOLCHAIN_TARGETS.agbcc.canonicalFlags);

describe('parseShard (pinned)', () => {
  test('parses i/N', () => {
    expect(parseShard('0/1')).toEqual({ idx: 0, n: 1 });
    expect(parseShard('3/8')).toEqual({ idx: 3, n: 8 });
  });

  test('rejects malformed input loudly', () => {
    for (const bad of ['8/8', '-1/4', '2', 'a/b', '1/0', '']) {
      expect(() => parseShard(bad), bad).toThrow(/bad --shard/);
    }
  });
});

describe('runCases toolchain availability (pinned)', () => {
  test('an unavailable toolchain skips its case — no row, no throw', async () => {
    const c: Case = {
      id: 'synthetic:ghost:agbcc',
      tier: 'synthetic',
      sym: 'ghost',
      project: 'synthetic',
      language: 'c',
      features: [],
      loc: 1,
      refSource: 'int ghost;',
      toolchain: { available: () => false } as Case['toolchain'],
      codegen: CODEGEN,
      build: () => {
        throw new Error('build must never run for an unavailable toolchain');
      },
    };
    const outPath = join(mkdtempSync(join(tmpdir(), 'bench-runner-test-')), 'part.json');
    const results = await runCases([c], outPath);
    expect(results).toEqual([]);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).results).toEqual([]);
  });

  test('writeEmpty: false leaves an EXISTING tier file byte-for-byte alone when every row SKIPs', async () => {
    // The default above is the shard CHILD's contract: a part file is always written and the
    // stitcher owns <tier>.json. The serial path writes <tier>.json DIRECTLY, and a row that is
    // SELECTED and then SKIPPED walks past cli.ts's `cases.length === 0` guard with cases.length
    // > 0 and 0 results — which replaced a 594-row synthetic.json with a 287-byte `results: []`
    // and exited 0, and the next `bench merge` published the other tier alone. The loss is
    // SILENT, so only a test that puts real content in the file first can see it.
    const c: Case = {
      id: 'synthetic:ghost:agbcc',
      tier: 'synthetic',
      sym: 'ghost',
      project: 'synthetic',
      language: 'c',
      features: [],
      loc: 1,
      refSource: 'int ghost;',
      toolchain: { available: () => false } as Case['toolchain'],
      codegen: CODEGEN,
      build: () => {
        throw new Error('build must never run for an unavailable toolchain');
      },
    };
    const outPath = join(mkdtempSync(join(tmpdir(), 'bench-runner-test-')), 'synthetic.json');
    const sentinel = JSON.stringify({ meta: { counts: { total: 1 } }, results: [{ id: 'synthetic:kept:agbcc' }] });
    writeFileSync(outPath, sentinel);

    expect(await runCases([c], outPath, { writeEmpty: false })).toEqual([]);
    expect(readFileSync(outPath, 'utf8'), 'the previous tier file survives a run that measured nothing').toBe(sentinel);

    // …and the DEFAULT still clobbers it, which is what makes `writeEmpty: false` the load-bearing
    // half rather than a flag that happens to agree with the behaviour either way.
    expect(await runCases([c], outPath)).toEqual([]);
    expect(JSON.parse(readFileSync(outPath, 'utf8')).results).toEqual([]);
  });
});

describe('runCases build failures (pinned)', () => {
  test('a target that cannot build fails the shard loudly, after flushing the other rows', async () => {
    const c: Case = {
      id: 'synthetic:ghost:mwcc_242_81',
      tier: 'synthetic',
      sym: 'ghost',
      project: 'synthetic',
      language: 'c++',
      features: ['c++'],
      loc: 1,
      refSource: 'int ghost;',
      toolchain: { available: () => true } as Case['toolchain'],
      codegen: CODEGEN,
      build: () => {
        throw new Error('mwcceppc (docker) failed: syntax error');
      },
    };
    const outPath = join(mkdtempSync(join(tmpdir(), 'bench-runner-test-')), 'part.json');
    await expect(runCases([c], outPath)).rejects.toThrow(
      /1 case\(s\) yielded no row .* synthetic:ghost:mwcc_242_81 \(target build failed\)/,
    );
    // the part file is still written, so surviving rows are never lost to the throw
    expect(JSON.parse(readFileSync(outPath, 'utf8')).results).toEqual([]);
  });

  // A throw out of evaluation — the fan tally meeting an unregistered variation is one — is a harness
  // defect, never an outcome. It must not end the shard early and lose the rows after it.
  test('an evaluation that throws fails the shard loudly, after the rows that follow it are written', async () => {
    const row = { id: 'synthetic:kept:agbcc', asmlift: {}, m2c: {} } as FunctionResult;
    vi.mocked(evaluate)
      .mockImplementationOnce(() => {
        throw new Error("'nosuch' names no registered variation");
      })
      .mockImplementationOnce(async () => row);
    const c = (sym: string): Case => ({
      id: `synthetic:${sym}:agbcc`,
      tier: 'synthetic',
      sym,
      project: 'synthetic',
      language: 'c',
      features: [],
      loc: 1,
      refSource: `int ${sym};`,
      toolchain: { available: () => true } as Case['toolchain'],
      codegen: CODEGEN,
      build: () => ({ obj: '/nonexistent.o', asm: '' }),
    });
    const outPath = join(mkdtempSync(join(tmpdir(), 'bench-runner-test-')), 'part.json');
    await expect(runCases([c('broken'), c('kept')], outPath)).rejects.toThrow(
      /1 case\(s\) yielded no row .* synthetic:broken:agbcc \(evaluation threw\)/,
    );
    expect(JSON.parse(readFileSync(outPath, 'utf8')).results.map((r: FunctionResult) => r.id)).toEqual([
      'synthetic:kept:agbcc',
    ]);
  });
});

// The shard child's side of the journal (src/run/queue.ts): one line appended per row, never the
// part rewritten. Evaluation is mocked, so the rows are whatever each case says they are.
describe('runCases off a queue appends to its part', () => {
  const ids = ['synthetic:a:agbcc', 'synthetic:gone:agbcc', 'synthetic:b:agbcc', 'synthetic:c:agbcc'];
  const cases = (): Case[] =>
    ids.map((id) => ({
      id,
      tier: 'synthetic',
      sym: id.split(':')[1],
      project: 'synthetic',
      language: 'c',
      features: [],
      loc: 1,
      refSource: 'int x;',
      toolchain: { id: 'agbcc', available: () => !id.includes('gone') } as Case['toolchain'],
      codegen: CODEGEN,
      build: () => ({ obj: '/nonexistent.o', asm: '' }),
    }));
  const row = (sym: string): FunctionResult =>
    ({ id: `synthetic:${sym}:agbcc`, sym, asmlift: { fanSize: 3 }, m2c: {} }) as unknown as FunctionResult;
  const evaluated = (): void => {
    vi.mocked(evaluate).mockImplementation(async (_tc, spec) => row(spec.sym));
  };
  const records = (path: string): PartRecord[] =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as PartRecord);
  const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  };
  const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bench-runner-test-'));
    writePlan(dir, { commit: 'c0ffee', ids });
    return dir;
  };

  test('one line per measured row and per skip, in order, each stamped, and a last line when it ends', async () => {
    evaluated();
    const dir = scratch();
    const out = partPath(dir, 0, 0);
    const results = await quiet(() => runCases(cases(), out, { claimer: claimer(dir, 's0') }));
    expect(results).toEqual([row('a'), row('b'), row('c')]);
    const stamp = asmliftProvenance();
    expect(records(out)).toEqual([
      { row: row('a'), asmlift: stamp },
      { skipped: ids[1], asmlift: stamp },
      { row: row('b'), asmlift: stamp },
      { row: row('c'), asmlift: stamp },
      { asmlift: stamp },
    ]);
    expect(existsSync(`${out}.tmp`), 'nothing is written whole and renamed').toBe(false);
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.results).toEqual(results);
    expect([...journal.skipped]).toEqual([ids[1]]);
    expect(journal.stamps).toEqual([stamp]);
    expect(unaccounted(readPlan(dir)!, journal)).toEqual([]);
  });

  test('a row is appended as soon as it is measured: the lines before it are the same bytes', async () => {
    const dir = scratch();
    const out = partPath(dir, 0, 0);
    const seen: string[] = [];
    vi.mocked(evaluate).mockImplementation(async (_tc, spec) => {
      seen.push(existsSync(out) ? readFileSync(out, 'utf8') : '');
      return row(spec.sym);
    });
    await quiet(() => runCases(cases(), out, { claimer: claimer(dir, 's0') }));
    seen.push(readFileSync(out, 'utf8'));
    expect(seen.map((text) => text.split('\n').length - 1)).toEqual([0, 2, 3, 5]);
    for (const [i, text] of seen.entries()) {
      expect(seen.at(-1)!.startsWith(text), `the part after row ${i}`).toBe(true);
    }
  });

  test('a shard that measures nothing still leaves a part, holding its stamp alone', async () => {
    const dir = scratch();
    const out = partPath(dir, 0, 0);
    const spent = { claim: () => undefined };
    expect(await runCases(cases(), out, { claimer: spent })).toEqual([]);
    expect(records(out)).toEqual([{ asmlift: asmliftProvenance() }]);
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.results).toEqual([]);
    expect(journal.stamps).toHaveLength(1);
  });

  test('a shard killed while it appended a row: --resume re-queues exactly that row and the skip', async () => {
    evaluated();
    const dir = scratch();
    const out = partPath(dir, 0, 0);
    await quiet(() => runCases(cases(), out, { claimer: claimer(dir, 's0') }));
    // cut the part inside its last ROW line, as a kill between two writes of one append leaves it
    const text = readFileSync(out, 'utf8');
    const lines = text.split('\n');
    truncateSync(out, Buffer.byteLength(lines.slice(0, 3).join('\n')) + 1 + 12);
    const plan = readPlan(dir)!;
    const journal = journalRows(readJournal(dir).parts);
    expect(journal.unreadable).toEqual([]);
    expect(journal.results).toEqual([row('a'), row('b')]);
    expect(unaccounted(plan, journal)).toEqual([ids[3]]);
    // the torn row, and the skipped one, which a resume attempts again
    expect(releaseUnfinished(dir, plan, new Set(journal.results.map((r) => r.id)))).toBe(2);

    const gen = readJournal(dir).nextGen;
    expect(gen).toBe(1);
    vi.mocked(evaluate).mockClear();
    const resumed = await quiet(() => runCases(cases(), partPath(dir, gen, 0), { claimer: claimer(dir, 's0') }));
    expect(resumed).toEqual([row('c')]);
    expect(vi.mocked(evaluate)).toHaveBeenCalledTimes(1);
    const all = journalRows(readJournal(dir).parts);
    expect(all.results).toEqual([row('a'), row('b'), row('c')]);
    expect(all.repeated).toBe(0);
    expect(unaccounted(plan, all)).toEqual([]);
  });
});

describe('benchMeta (pinned)', () => {
  test('counts tiers and dedupes toolchains', () => {
    const rows = [
      { tier: 'synthetic', toolchain: 'agbcc' },
      { tier: 'synthetic', toolchain: 'ido7.1' },
      { tier: 'real', toolchain: 'agbcc' },
    ] as FunctionResult[];
    const m = benchMeta(rows);
    expect(m.counts).toEqual({ total: 3, synthetic: 2, real: 1 });
    expect(m.toolchains).toEqual(['agbcc', 'ido7.1']);
    // no machine identity in published artifacts (meta must never carry a hostname)
    expect(m).not.toHaveProperty('host');
  });
});

// A gap's score is a numerator over a denominator that MOVES: `maxScore` is the objdiff row count
// of the winning candidate's alignment, so a better candidate changes it (404 → 387 on
// `kleod:CountCollectedGems:agbcc`). A line printing only the numerator reads as a subtraction on
// a fixed scale, and that reading sent an attribution round hunting for capability gaps to explain
// a denominator move.
describe('fmt renders a gap over its denominator', () => {
  const d = (over: Partial<DecompilerResult>): DecompilerResult =>
    ({ outcome: 'nonmatch', ...over }) as DecompilerResult;

  test('a scored gap prints score/maxScore', () => {
    expect(fmt(d({ score: 171, maxScore: 387 }))).toBe('diff:171/387');
    expect(fmt(d({ score: 290, maxScore: 404 }))).toBe('diff:290/404');
  });

  test('an unscored denominator degrades to the bare numerator rather than printing null', () => {
    expect(fmt(d({ score: 12, maxScore: null }))).toBe('diff:12');
  });

  // The artifact types it `number | null`, but this renderer also runs over hand-built and older
  // objects where the key is simply ABSENT, and `diff:12/undefined` is a worse answer than
  // `diff:12`.
  test('an ABSENT denominator degrades the same way a null one does', () => {
    expect(fmt(d({ score: 12, maxScore: undefined as unknown as null }))).toBe('diff:12');
  });

  test('the other outcomes are untouched', () => {
    expect(fmt(d({ outcome: 'match' }))).toBe('MATCH');
    expect(fmt(d({ outcome: 'noncompile', compileErrors: 3 }))).toBe('noncompile(3)');
    expect(fmt(d({ outcome: 'declined', errorMarkers: ['a', 'b'] }))).toBe('declined(2 gap(s))');
    expect(fmt(d({ outcome: 'failed' }))).toBe('failed');
  });
});

describe('the in-row progress line', () => {
  test('says nothing for a minute, then once a minute, with the best score so far', () => {
    let t = 1_000_000;
    const lines: string[] = [];
    const on = rankProgress(
      'mp4:getCardStatus:mwcc_233_163n',
      t,
      (l) => lines.push(l),
      () => t,
    );
    for (const [at, done] of [
      [30, 10],
      [59, 20],
      [61, 21],
      [90, 30],
      [125, 40],
    ] as const) {
      t = 1_000_000 + at * 1000;
      on(done, 1408, done > 25 ? ({ score: 12, rows: 300 } as never) : undefined);
    }
    expect(lines).toEqual([
      '  … mp4:getCardStatus:mwcc_233_163n still ranking: 21/1408 candidates (61s)',
      '  … mp4:getCardStatus:mwcc_233_163n still ranking: 40/1408 candidates, best diff:12/300 (125s)',
    ]);
    expect(rankProgressLine('x', 1, 2, undefined, 0.4)).toBe('  … x still ranking: 1/2 candidates (0s)');
  });
});
