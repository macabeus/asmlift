// A SCORED COMPILE LEAVES NO DIRECTORY BEHIND. Every pinned-toolchain compile writes into a fresh
// temp directory; the reader that scores the object releases it (cli scratch.ts), and a compile that
// throws removes its own. Before this, each candidate left its directory in the temp dir for good,
// and the host ran out of inodes. Runs agbcc, the toolchain every machine that runs the suite has.
import { decompileRanked } from '@asmlift/cli/rank';
import { scoreSource } from '@asmlift/cli/score';
import { processScratchDir } from '@asmlift/cli/scratch';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS } from '@asmlift/core/target';
import { readdirSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { agbccAvailable, assembleTarget, compileTargetAsm } from '../src/compile';
import { scoreC } from '../src/score';

const FLAGS = TOOLCHAIN_TARGETS.agbcc.canonicalFlags;
const REF = 'int pick(int a, int b){ if (a > b) return a - b; return b; }';

// The compiles make their directories under the OS temp dir, so each test points it at a directory
// of its own and reads what is left there: another process's directories cannot be counted.
let root: string;
let was: string | undefined;
beforeEach(() => {
  root = processScratchDir('scratch-cleanup-');
  was = process.env.TMPDIR;
  process.env.TMPDIR = root;
});
afterEach(() => {
  if (was === undefined) {
    delete process.env.TMPDIR;
  } else {
    process.env.TMPDIR = was;
  }
});

const left = (): string[] => readdirSync(root).filter((n) => n.startsWith('asmlift-'));

describe.skipIf(!agbccAvailable())('agbcc scoring leaves its temp dir behind on no path', () => {
  test('the reference build keeps nothing, and the target object only until the process ends', () => {
    const asm = compileTargetAsm(REF, FLAGS);
    expect(left()).toEqual([]);
    assembleTarget(asm);
    expect(left().map((n) => n.replace(/[A-Za-z0-9]{6}$/, ''))).toEqual(['asmlift-target-']);
  });

  test('a scored candidate, and one that does not compile', async () => {
    const asm = compileTargetAsm(REF, FLAGS);
    const target = assembleTarget(asm);
    const before = left();

    expect(scoreC(REF, 'pick', target, FLAGS).match).toBe(true);
    expect((await scoreSource(REF, 'pick', target, ARMV4T_AGBCC, 'c')).match).toBe(true);
    expect(left()).toEqual(before);

    expect(() => scoreC('int pick(int a, int b){ return a +; }', 'pick', target, FLAGS)).toThrow(/agbcc failed/);
    await expect(scoreSource('int pick(int a) { return q; }', 'pick', target, ARMV4T_AGBCC, 'c')).rejects.toThrow();
    expect(left()).toEqual(before);
  });

  test('a ranked lift scores every candidate and keeps none of their directories', async () => {
    const asm = compileTargetAsm(REF, FLAGS);
    const target = assembleTarget(asm);
    const before = left();
    const r = await decompileRanked('pick', asm, ARMV4T_AGBCC, target);
    expect(r.candidates.length).toBeGreaterThan(1);
    expect(left()).toEqual(before);
  });
});
