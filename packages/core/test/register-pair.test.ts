// THE REGISTER ORDER OF A 64-BIT PAIR (frontend/register-pair.ts, raise/pairparams.ts): which word
// the first register of a pair holds is the target's (`TargetDescription.pairWords`), and pairing
// the halves the other way round names a different value.
import { describe, expect, test } from 'vitest';

import { halvesInRegisterOrder, inPairOrder, registerPairs } from '../src/frontend/register-pair';
import { mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import { declaredWordSlots } from '../src/proto';
import { isArgumentPair, pairAbiOf } from '../src/raise/pairparams';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC } from '../src/target';

describe('the pair ABI of each target', () => {
  test('agbcc puts the low word first; o32 and the PowerPC EABI the high word', () => {
    expect(inPairOrder(ARMV4T_AGBCC, 'r0', 'r1')).toEqual({ lo: 'r0', hi: 'r1' });
    expect(inPairOrder(MIPS_GCC, 'a0', 'a1')).toEqual({ lo: 'a1', hi: 'a0' });
    expect(inPairOrder(MIPS_IDO, 'v0', 'v1')).toEqual({ lo: 'v1', hi: 'v0' });
    expect(inPairOrder(PPC_MWCC, 'r3', 'r4')).toEqual({ lo: 'r4', hi: 'r3' });
    expect(halvesInRegisterOrder(MIPS_GCC)).toEqual(['hi', 'lo']);
    expect(MIPS_GCC.pairWords?.returnRegs).toEqual(['v0', 'v1']);
    expect(PPC_MWCC.pairWords?.returnRegs).toEqual(['r3', 'r4']);
  });
});

describe('two entry slots are one 64-bit parameter only in the ABI order', () => {
  const slots = () => [0, 1, 2, 3].map(() => mkValue(T.unk(32)));
  const concat = (lo: ReturnType<typeof mkValue>, hi: ReturnType<typeof mkValue>) =>
    mkOp('concat', { operands: [lo, hi], results: [mkValue(T.unk(64))] });
  const once = () => 1;

  test('agbcc: concat(r0, r1) is the pair, concat(r1, r0) is not', () => {
    const e = slots();
    expect(isArgumentPair(e, concat(e[0], e[1]), once, pairAbiOf(ARMV4T_AGBCC))).toBe(true);
    expect(isArgumentPair(e, concat(e[1], e[0]), once, pairAbiOf(ARMV4T_AGBCC))).toBe(false);
    // no alignment: r1:r2 is a pair on agbcc
    expect(isArgumentPair(e, concat(e[1], e[2]), once, pairAbiOf(ARMV4T_AGBCC))).toBe(true);
  });

  test('o32: concat(a1, a0) is the pair, the swapped halves are not', () => {
    const e = slots();
    expect(isArgumentPair(e, concat(e[1], e[0]), once, pairAbiOf(MIPS_GCC))).toBe(true);
    expect(isArgumentPair(e, concat(e[0], e[1]), once, pairAbiOf(MIPS_GCC))).toBe(false);
    expect(isArgumentPair(e, concat(e[3], e[2]), once, pairAbiOf(MIPS_GCC))).toBe(true);
  });

  test('o32: a1:a2 starts at an odd word, which no 64-bit argument does', () => {
    const e = slots();
    expect(isArgumentPair(e, concat(e[2], e[1]), once, pairAbiOf(MIPS_GCC))).toBe(false);
  });
});

describe('the shared pair record', () => {
  test('two projections of one value fuse back into it; any other two words concat', () => {
    const p = registerPairs<string>();
    const irb = { ops: [], params: [] } as unknown as Parameters<typeof p.projectHalf>[0];
    const w = mkValue(T.unk(64));
    const lo = p.projectHalf(irb, w, 'lo');
    const hi = p.projectHalf(irb, w, 'hi');
    expect(p.fuseHalves(irb, lo, hi)).toBe(w);
    expect(p.sameWhole(hi, lo)).toBeUndefined();
    expect(p.fuseHalves(irb, hi, lo)).not.toBe(w);
  });
});

describe('the argument words an own declaration types as words', () => {
  test('a 64-bit parameter takes two words, at an even word where the ABI aligns it', () => {
    expect([...declaredWordSlots({ params: ['s32', 's64', 's32'] }, MIPS_GCC)]).toEqual([0, 4]);
    expect([...declaredWordSlots({ params: ['s32', 's64', 's32'] }, ARMV4T_AGBCC)]).toEqual([0, 3]);
    expect([...declaredWordSlots({ params: ['int', 'unsigned', 'int', 'unsigned'] }, PPC_MWCC)]).toEqual([0, 1, 2, 3]);
  });

  test('a list that says nothing about words says none', () => {
    expect(declaredWordSlots({ params: 4 }, MIPS_GCC).size).toBe(0);
    expect(declaredWordSlots({ params: ['float', 's32'] }, MIPS_GCC).size).toBe(0);
    expect(declaredWordSlots({ params: ['s32'], returns: 'struct S' }, MIPS_GCC).size).toBe(0);
    expect(declaredWordSlots(undefined, MIPS_GCC).size).toBe(0);
  });
});
