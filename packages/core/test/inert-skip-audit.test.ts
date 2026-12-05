// THE READ-SET SKIP (rank.ts) and its audit. The enumeration leaves a structure setting
// unstructured where its OFF sibling structured without reading the tracked option the two differ
// in (structure/tracked-settings.ts). That is sound only while every read of a tracked option is
// recorded, so `auditInertSkips` structures each such setting anyway and compares it with the
// sibling. This runs that audit over a handful of committed fixtures, and shows it has teeth: with
// one option's reads dropped on purpose, it ends the enumeration.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { type Candidate, InertSkipAuditMisuse, enumerateCandidates } from '../src/rank';
import { type TrackedOption, TrackedSettings, type TrackedValues } from '../src/structure/structure';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';

/** One fixture per tracked option, each a function where that option decides a tree: with its
 *  reads dropped, the skip stands on a sibling that did consult it. Found by dropping each option's
 *  reads over the whole committed corpus; the two branch senses and the edge-copy order have many
 *  more, the fold evidence three and the name coalescing two. */
const DECIDED_BY: [option: TrackedOption, file: string, target: TargetDescription][] = [
  ['preserveDivergentBranchSense', 'ppc-maxab.asm', PPC_MWCC],
  ['negateJoinedBranchSense', 'agbcc-swfrontload.s', ARMV4T_AGBCC],
  ['senseFromFoldEvidence', 'agbcc-rettail-pg-copies.s', ARMV4T_AGBCC],
  ['preferDefPosCopyOrder', 'agbcc-gcd.s', ARMV4T_AGBCC],
  ['coalesceMergeNames', 'agbcc-rettail-pe-join.s', ARMV4T_AGBCC],
];
const MORE: [file: string, target: TargetDescription][] = [
  ['ido-clamp0.asm', MIPS_IDO],
  ['gcc272kmc-swfrontload.asm', MIPS_GCC],
  ['mwcc-swladder.asm', PPC_MWCC],
];

const fixture = (file: string): { name: string; asm: string } => {
  const asm = readFileSync(join(import.meta.dirname, 'corpus', file), 'utf8');
  const name = (file.endsWith('.s') ? /\.globl\s+(\w+)/ : /^[0-9a-f]+ <(\w+)>:/m).exec(asm)?.[1];
  if (name === undefined) {
    throw new Error(`${file} names no function`);
  }
  return { name, asm };
};
const listed = (cands: readonly Candidate[]): string[] => cands.map((c) => `${c.variations.join('/')}\n${c.source}`);

/** Tracked settings that record every read but `dropped`'s: the defect the audit exists to catch. */
const dropping = (dropped: TrackedOption) =>
  class extends TrackedSettings {
    constructor(values: TrackedValues) {
      super(values, new Set());
    }

    protected override record(option: TrackedOption): void {
      if (option !== dropped) {
        super.record(option);
      }
    }
  };

describe('the read-set skip', () => {
  test('audited, every skipped setting is its sibling again and the fan is the one the skip gives', () => {
    let skipped = 0;
    for (const [file, target] of [...DECIDED_BY.map(([, f, t]) => [f, t] as const), ...MORE]) {
      const { name, asm } = fixture(file);
      let skips = 0;
      let deduped = 0;
      const fan = enumerateCandidates(name, asm, target, {
        onInertSkip: () => skips++,
        onTreeDeduped: () => deduped++,
      });
      let auditedSkips = 0;
      let auditedDeduped = 0;
      const audited = enumerateCandidates(name, asm, target, {
        auditInertSkips: true,
        onInertSkip: () => auditedSkips++,
        onTreeDeduped: () => auditedDeduped++,
      });
      expect(listed(audited), file).toEqual(listed(fan));
      expect(auditedSkips, file).toBe(skips);
      // a skipped setting is reported as the tree dedup it would have been, once
      expect(auditedDeduped, file).toBe(deduped);
      skipped += skips;
    }
    // not vacuous — measured: 516 settings over these eight fixtures
    expect(skipped).toBeGreaterThan(300);
  }, 60_000); // sixteen enumerations: 3.9 s on a quiet 4C/8T host, over the 5 s default on a CI runner

  test.each(DECIDED_BY)('the audit catches a dropped read of %s (%s)', (option, file, target) => {
    const { name, asm } = fixture(file);
    const Dropping = dropping(option);
    expect(() =>
      enumerateCandidates(name, asm, target, {
        auditInertSkips: true,
        trackedSettings: (values) => new Dropping(values),
      }),
    ).toThrow(InertSkipAuditMisuse);
  });

  test('…which unaudited deletes candidates without a word', () => {
    const { name, asm } = fixture('ppc-maxab.asm');
    const Dropping = dropping('preserveDivergentBranchSense');
    const fan = enumerateCandidates(name, asm, PPC_MWCC);
    const short = enumerateCandidates(name, asm, PPC_MWCC, { trackedSettings: (values) => new Dropping(values) });
    expect(short.length).toBeLessThan(fan.length);
  });
});

describe('TrackedSettings', () => {
  test('recording settings record a read, and not one its reader says decides nothing', () => {
    const s = TrackedSettings.recording({ senseFromFoldEvidence: true });
    expect(s.read('senseFromFoldEvidence')).toBe(true);
    expect(s.read('coalesceMergeNames', () => false)).toBe(false);
    expect(s.read('preferDefPosCopyOrder', () => true)).toBe(false);
    expect([...s.reads()].sort()).toEqual(['preferDefPosCopyOrder', 'senseFromFoldEvidence']);
  });

  test('the joined sense defaults to the divergent one', () => {
    expect(TrackedSettings.fixed().read('negateJoinedBranchSense')).toBe(true);
    expect(TrackedSettings.fixed({ preserveDivergentBranchSense: false }).read('negateJoinedBranchSense')).toBe(false);
  });

  test('fixed settings record nothing and never ask whether a read decides', () => {
    const s = TrackedSettings.fixed({ coalesceMergeNames: true });
    let asked = 0;
    expect(s.read('coalesceMergeNames', () => asked++ > 0)).toBe(true);
    expect(asked).toBe(0);
    expect(s.reads().size).toBe(0);
  });

  test('a pinned option reads its constant unrecorded, and every other read reaches both', () => {
    const outer = TrackedSettings.recording({ coalesceMergeNames: true });
    const reset = outer.pinning({ coalesceMergeNames: false });
    expect(reset.read('coalesceMergeNames')).toBe(false);
    expect(outer.reads().size).toBe(0);
    reset.read('negateJoinedBranchSense');
    expect([...reset.reads()]).toEqual(['negateJoinedBranchSense']);
    expect([...outer.reads()]).toEqual(['negateJoinedBranchSense']);
    reset.replay(['coalesceMergeNames', 'senseFromFoldEvidence']);
    expect([...outer.reads()].sort()).toEqual(['negateJoinedBranchSense', 'senseFromFoldEvidence']);
  });

  test('the memo key tells values apart, and pinned settings from unpinned', () => {
    const keys = [
      TrackedSettings.recording(),
      TrackedSettings.recording({ preserveDivergentBranchSense: false }),
      TrackedSettings.recording({ negateJoinedBranchSense: false }),
      TrackedSettings.recording({ senseFromFoldEvidence: true }),
      TrackedSettings.recording({ preferDefPosCopyOrder: true }),
      TrackedSettings.recording({ coalesceMergeNames: true }),
      TrackedSettings.recording().pinning({ coalesceMergeNames: false }),
      TrackedSettings.fixed(),
    ].map((s) => s.memoKey());
    expect(new Set(keys).size).toBe(keys.length);
    expect(
      TrackedSettings.recording({ coalesceMergeNames: true }).pinning({ coalesceMergeNames: false }).memoKey(),
    ).toBe(TrackedSettings.recording().pinning({ coalesceMergeNames: false }).memoKey());
  });
});
