// `/narrow-member` (raise/structs.ts `narrowMemberSet`): a pointer whose accesses are one narrow
// width at aligned offsets reads as an array, and the subscript is the default spelling. On agbcc a
// narrow store through a struct member is a different object from the same store through a
// subscript (target.ts `narrowMemberStoreDiffers`: store_field expands it through store_bit_field),
// so the lift that declares the struct is a ranked candidate there (`pokeemerald:FrontierSquares_Init`).
// Every asm fixture is agbcc's own output at `-mthumb-interwork -O2 -fhex-asm`. The IR in the
// `recognizeStructs` block is written by hand.
import { describe, expect, test } from 'vitest';

import { defOpMap } from '../src/ir/core';
import { parse } from '../src/ir/parse';
import { firstRejection } from '../src/l3/gates';
import {
  NARROW_MEMBER_GATES,
  constOffsetAccesses,
  declaredIntegerPointerWords,
  recognizeStructs,
  specialConstantStores,
} from '../src/raise/structs';
import { enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC, MIPS_GCC, type TargetDescription } from '../src/target';

// `struct S { u16 a; u16 b; u16 c; u16 d; }; void f(struct S *p) { p->a = 1; p->b = 0; p->c = 0; p->d = 10; }`
const MEMBER_HALVES =
  'f:\n\tmov\tr2, #0x0\n\tmov\tr1, #0x1\n\tstrh\tr1, [r0]\n\tstrh\tr2, [r0, #0x2]\n' +
  '\tstrh\tr2, [r0, #0x4]\n\tmov\tr1, #0xa\n\tstrh\tr1, [r0, #0x6]\n\tbx\tlr\n';
// `struct S { u8 a; u8 b; u8 c; u8 d; }; void f(struct S *p, u8 x) { p->a = x; p->b = 0; p->c = 0; p->d = x; }`
const MEMBER_BYTES =
  'f:\n\tlsl\tr1, r1, #0x18\n\tlsr\tr1, r1, #0x18\n\tmov\tr2, #0x0\n\tstrb\tr1, [r0]\n' +
  '\tstrb\tr2, [r0, #0x1]\n\tstrb\tr2, [r0, #0x2]\n\tstrb\tr1, [r0, #0x3]\n\tbx\tlr\n';
// `void f(s32 *p) { p[0] = 1; p[1] = 0; p[2] = 0; }` — word stores build one object either way
const WORDS =
  'f:\n\tmov\tr1, #0x1\n\tstr\tr1, [r0]\n\tmov\tr1, #0x0\n\tstr\tr1, [r0, #0x4]\n\tstr\tr1, [r0, #0x8]\n\tbx\tlr\n';
// `void f(u16 *p) { p[3] = 0; }` — one cell is no struct evidence
const ONE = 'f:\n\tmov\tr1, #0x0\n\tstrh\tr1, [r0, #0x6]\n\tbx\tlr\n';
// `u32 f(u16 *p) { return p[0] + p[1]; }` — loads build one object either way
const LOADS = 'f:\n\tadd\tr1, r0, #0\n\tldrh\tr0, [r1]\n\tldrh\tr1, [r1, #0x2]\n\tadd\tr0, r0, r1\n\tbx\tlr\n';
// `void f(u16 *p) { p[0] = 1; p[1] = 2; p[2] = 3; }` — no store of 0 or all ones: one object either way
const DISTINCT =
  'f:\n\tmov\tr1, #0x1\n\tstrh\tr1, [r0]\n\tmov\tr1, #0x2\n\tstrh\tr1, [r0, #0x2]\n' +
  '\tmov\tr1, #0x3\n\tstrh\tr1, [r0, #0x4]\n\tbx\tlr\n';

const candidates = (
  asm: string,
  target: TargetDescription = ARMV4T_AGBCC,
  returnsVoid = true,
  params: number | string[] = 1,
) => enumerateCandidates('f', asm, target, { prototypes: { f: { params, returnsVoid } } });
const narrow = (asm: string, target?: TargetDescription, returnsVoid?: boolean, params?: number | string[]) =>
  candidates(asm, target, returnsVoid, params).filter((c) => c.variations.includes('narrow-member'));

describe('/narrow-member declares a narrow array-shaped set as the struct its stores were written through', () => {
  test('four halfword stores: the default keeps the subscripts, the lift spells members', () => {
    const all = candidates(MEMBER_HALVES);
    const plain = all.find((c) => c.variations.join('/') === 'unsigned');
    expect(plain?.source).not.toContain('struct Struct');
    const member = narrow(MEMBER_HALVES);
    expect(member.length).toBeGreaterThan(0);
    expect(member[0].source).toContain('struct Struct0 { u16 field_0; u16 field_2; u16 field_4; u16 field_6; };');
    expect(member[0].source).toContain('a0->field_2 = 0;');
    expect(member[0].source).not.toMatch(/a0\[\d\]/);
  });

  test('four byte stores, one of a parameter', () => {
    const member = narrow(MEMBER_BYTES, ARMV4T_AGBCC, true, 2);
    expect(member.length).toBeGreaterThan(0);
    expect(member[0].source).toContain('struct Struct0 { u8 field_0; u8 field_1; u8 field_2; u8 field_3; };');
    expect(member[0].source).toContain('a0->field_3 = ');
  });

  test('NOT OFFERED where the compiler builds one object from both spellings', () => {
    const { narrowMemberStoreDiffers: _, ...rest } = ARMV4T_AGBCC.compilerBehaviors;
    expect(narrow(MEMBER_HALVES, { ...ARMV4T_AGBCC, compilerBehaviors: rest })).toEqual([]);
    expect(MIPS_GCC.compilerBehaviors.narrowMemberStoreDiffers).toBeUndefined();
  });

  test('NOT OFFERED: word stores, one offset, loads only, no store of 0 or all ones', () => {
    expect(narrow(WORDS)).toEqual([]);
    expect(narrow(ONE)).toEqual([]);
    expect(narrow(LOADS, ARMV4T_AGBCC, false)).toEqual([]);
    expect(narrow(DISTINCT)).toEqual([]);
  });

  test('NOT OFFERED where the own declaration types the parameter as a pointer to an integer', () => {
    expect(narrow(MEMBER_HALVES, ARMV4T_AGBCC, true, ['u16 *'])).toEqual([]);
    expect(narrow(MEMBER_HALVES, ARMV4T_AGBCC, true, ['struct S *']).length).toBeGreaterThan(0);
  });
});

describe('recognizeStructs reports a base the lift would declare, and declares it only when asked', () => {
  const ir = (): ReturnType<typeof parse> =>
    parse(`fn f {
^bb0(%0: unk32):
  %1: s32 = const {value=1}
  store %0, %1 {off=0, width=2}
  %2: s32 = const {value=0}
  store %0, %2 {off=2, width=2}
  ret
}
`);
  test('the default leaves the array and reports it; the lift types the base', () => {
    let reported = 0;
    const a = ir();
    expect(recognizeStructs(a, 4, [], { onNarrowMembers: () => reported++ })).toBe(0);
    expect(reported).toBe(1);
    expect(a.blocks[0].params[0].type.kind).toBe('unknown');
    const b = ir();
    expect(recognizeStructs(b, 4, [], { narrowMembers: true })).toBe(1);
    expect(b.blocks[0].params[0].type.kind).toBe('ptr');
  });

  test('each gate names the shape it refuses', () => {
    const why = (body: string, parameter = true, declaredIntegerPointer = false) => {
      const fn = parse(`fn f {\n^bb0(%0: unk32):\n  %1: s32 = const {value=0}\n${body}  ret\n}\n`);
      const set = [...constOffsetAccesses(fn).accessesOf.values()][0];
      const specialStores = specialConstantStores(set, defOpMap(fn));
      return firstRejection(NARROW_MEMBER_GATES, { accesses: set, parameter, declaredIntegerPointer, specialStores });
    };
    const two = '  store %0, %1 {off=0, width=2}\n  store %0, %1 {off=2, width=2}\n';
    expect(why(two)).toBeNull();
    expect(why(two, false)).toBe('not-parameter');
    expect(why(two, true, true)).toBe('declared-integer-pointer');
    expect(why('  store %0, %1 {off=0, width=4}\n  store %0, %1 {off=4, width=4}\n')).toBe('no-special-constant-store');
    expect(why('  store %0, %1 {off=2, width=2}\n')).toBe('one-offset');
    expect(why('  store %0, %1 {off=-2, width=2}\n  store %0, %1 {off=2, width=2}\n')).toBe('negative-offset');
  });
});

describe('what the gates read', () => {
  test('a store of 0 or all ones at its own width is special; other constants and variables are not', () => {
    const count = (stores: string) => {
      const fn = parse(`fn f {\n^bb0(%0: unk32, %9: unk32):\n${stores}  ret\n}\n`);
      return specialConstantStores([...constOffsetAccesses(fn).accessesOf.values()][0], defOpMap(fn));
    };
    const store = (v: string, off: number, width: number) =>
      `  %${off + 1}: s32 = const {value=${v}}\n  store %0, %${off + 1} {off=${off}, width=${width}}\n`;
    expect(count(store('1', 0, 2) + store('10', 2, 2))).toBe(0);
    expect(count(store('0', 0, 2) + store('65535', 2, 2) + store('-1', 4, 2))).toBe(3);
    expect(count(store('255', 0, 1) + store('65280', 2, 2))).toBe(1);
    expect(count(store('0', 0, 4) + '  store %0, %9 {off=4, width=2}\n')).toBe(0);
  });

  test('the own declaration names the words it types as a pointer to an integer', () => {
    const words = (params: string[]) => [...declaredIntegerPointerWords({ params }, ARMV4T_AGBCC)];
    expect(words(['u16 *', 'struct S *', 'const u8 *', 'void *', 'u16 **', 'unsigned short *'])).toEqual([0, 2, 5]);
    expect(words(['long long', 'u8 *'])).toEqual([2]);
    expect([...declaredIntegerPointerWords({ params: 2 }, ARMV4T_AGBCC)]).toEqual([]);
  });
});
