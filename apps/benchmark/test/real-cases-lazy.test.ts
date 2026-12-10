// A real row's heavy inputs — its gunzipped context, prototypes, symbol map, scorer and compile —
// are built when the row is first read, not when the tier is listed (cases/real.ts): listing all
// 421 rows eagerly cost a bench process 22 s and 727 MB before it measured anything, and the
// orchestrator paid that to read the ids. Pinned here: listing reads no vendored blob, a row reads
// its blobs once, `release` gives them back, and a read after it yields the same values.
import { processScratchDir } from '@asmlift/cli/scratch';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { Case } from '../src/cases/types';

const reads: string[] = [];
const maps: string[] = [];

vi.mock('../src/cases/manifests', async (actual) => {
  const real = await actual<typeof import('../src/cases/manifests')>();
  return {
    ...real,
    loadManifests: () =>
      real.loadManifests().map((man) => ({
        ...man,
        vendored: (sym: string) => {
          reads.push(`${man.project}:${sym}`);
          return man.vendored(sym);
        },
        symbolsFor: (module: string | undefined) => {
          maps.push(man.project);
          return man.symbolsFor(module);
        },
      })),
  };
});

const { realCases } = await import('../src/cases/real');
const { caseIdentity } = await import('../src/cases/types');
const { runCases } = await import('../src/run/runner');

const LAZY = ['ctx', 'ctxProto', 'proto', 'contextGlobals', 'symbols', 'scorer', 'compile', 'scoringContext'] as const;
/** the data a row's lazy fields hold; the two closures by identity */
const heavy = (c: Case) => ({
  ctx: c.ctx,
  ctxProto: c.ctxProto,
  proto: c.proto,
  contextGlobals: c.contextGlobals,
  symbols: c.symbols,
  scoringContext: c.scoringContext,
});

describe("a real row's heavy inputs", () => {
  const cases = realCases();
  /** one row of each project: every toolchain and both languages */
  const sample = [...new Map(cases.map((c) => [c.project, c])).values()];

  it('are not read by listing the tier, by its ids, or by its identity fields', () => {
    expect(cases.length).toBeGreaterThan(400);
    expect(sample.length).toBeGreaterThan(5);
    cases.map((c) => c.id);
    cases.map(caseIdentity);
    cases.filter((c) => c.toolchain.id === 'agbcc' && c.codegen.cflags.length > 0 && c.ctxRef !== undefined);
    expect(reads).toEqual([]);
    expect(maps).toEqual([]);
  });

  it('are fields of the row like any other, and `release` is not one', () => {
    for (const c of sample) {
      const keys = Object.keys(c);
      for (const k of LAZY) {
        expect(keys).toContain(k);
      }
      expect(keys).not.toContain('release');
      expect(typeof c.release).toBe('function');
      expect('release' in { ...c }).toBe(false);
    }
  });

  it('are read once a row, and the scorer and compile stay one instance until the row is released', () => {
    for (const c of sample) {
      c.release!(); // whatever an earlier test read
      const key = `${c.project}:${c.sym}`;
      const before = reads.filter((r) => r === key).length;
      const first = heavy(c);
      const { scorer, compile } = c;
      expect(typeof scorer).toBe('function');
      expect(typeof compile).toBe('function');
      expect(first.scoringContext).toMatch(/^[0-9a-f]{64}$/);
      // a second read, and a spread, are served from the same cell
      expect(c.scorer).toBe(scorer);
      expect(c.compile).toBe(compile);
      expect({ ...c }.proto).toBe(first.proto);
      expect(reads.filter((r) => r === key).length).toBe(before + 1);

      c.release!();
      const again = heavy(c);
      expect(again).toEqual(first);
      expect(reads.filter((r) => r === key).length).toBe(before + 2);
      // rebuilt, not kept: the released cell is what the row no longer holds
      expect(c.scorer).not.toBe(scorer);
      c.release!();
    }
  });

  it('are released by the runner on a row it skips and on a row whose target does not build', async () => {
    const dir = processScratchDir('asmlift-lazy-');
    try {
      const released: string[] = [];
      const fake = (id: string, available: boolean): Case =>
        ({
          ...sample[0],
          id,
          toolchain: { ...sample[0].toolchain, available: () => available },
          build: () => {
            throw new Error('no target');
          },
          release: () => released.push(id),
        }) as Case;
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(
          runCases([fake('p:skipped:agbcc', false), fake('p:unbuilt:agbcc', true)], join(dir, 'out.json'), {
            writeEmpty: false,
          }),
        ).rejects.toThrow(/p:unbuilt:agbcc \(target build failed\)/);
      } finally {
        log.mockRestore();
      }
      expect(released).toEqual(['p:skipped:agbcc', 'p:unbuilt:agbcc']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
