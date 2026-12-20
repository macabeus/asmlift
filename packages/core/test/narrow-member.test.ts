// `/narrow-member` (l3/offmember.ts `spellNarrowMembers`): a parameter's or frame array's narrow
// constant subscripts spelled as members of a struct cast at each access. On agbcc a narrow store
// through a struct member is a different object from the same store through a subscript (target.ts
// `narrowMemberStoreDiffers`: store_field expands it through store_bit_field), so the member
// spelling is a ranked candidate there (`pokeemerald:FrontierSquares_Init`, `sa3:sub_8060940`).
// Every asm fixture is agbcc's own output at `-mthumb-interwork -O2 -fhex-asm`, and each comment
// is the source it was compiled from. The IR in the gate block is written by hand.
import { describe, expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import type { SFn } from '../src/l3/ast';
import { without } from '../src/l3/gates';
import { NARROW_MEMBER_GATES, narrowMemberBases, spellNarrowMembers } from '../src/l3/offmember';
import { structureChecked } from '../src/pipeline';
import { enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC, MIPS_GCC, type TargetDescription } from '../src/target';

// `struct S { u16 a; u16 b; u16 c; u16 d; }; void f(struct S *p) { p->a = 1; p->b = 0; p->c = 0; p->d = 10; }`
const MEMBER_HALVES =
  'f:\n\tmov\tr2, #0x0\n\tmov\tr1, #0x1\n\tstrh\tr1, [r0]\n\tstrh\tr2, [r0, #0x2]\n' +
  '\tstrh\tr2, [r0, #0x4]\n\tmov\tr1, #0xa\n\tstrh\tr1, [r0, #0x6]\n\tbx\tlr\n';
// `void f(u16 *p) { p[0] = 1; p[1] = 0; p[2] = 0; p[3] = 10; }` — the same stores as subscripts
const SUBSCRIPT_HALVES =
  'f:\n\tmov\tr1, #0x1\n\tstrh\tr1, [r0]\n\tmov\tr1, #0x0\n\tstrh\tr1, [r0, #0x2]\n' +
  '\tstrh\tr1, [r0, #0x4]\n\tmov\tr1, #0xa\n\tstrh\tr1, [r0, #0x6]\n\tbx\tlr\n';
// `struct S { u8 a; u8 b; u8 c; u8 d; }; void f(struct S *p, u8 x) { p->a = x; p->b = 0; p->c = 0; p->d = x; }`
const MEMBER_BYTES =
  'f:\n\tlsl\tr1, r1, #0x18\n\tlsr\tr1, r1, #0x18\n\tmov\tr2, #0x0\n\tstrb\tr1, [r0]\n' +
  '\tstrb\tr2, [r0, #0x1]\n\tstrb\tr2, [r0, #0x2]\n\tstrb\tr1, [r0, #0x3]\n\tbx\tlr\n';
// `struct F { u8 _p[8]; u8 m8; u8 _q[3]; u16 m12; u16 m14; u32 w; }; struct In { u32 z; u16 x; u16 y; };
//  void f(struct In *a) { struct F fr; fr.w = 0; fr.m12 = a->x; fr.m14 = a->y; fr.m8 = 0; g(&fr); }`
// A frame struct: each narrow store copies `sp` first, and the lift spells them through views.
const FRAME =
  'f:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x14\n\tmov\tr1, #0x0\n\tstr\tr1, [sp, #0x10]\n\tmov\tr2, sp\n' +
  '\tldrh\tr1, [r0, #0x4]\n\tmov\tr3, #0x0\n\tstrh\tr1, [r2, #0xc]\n\tmov\tr1, sp\n\tldrh\tr0, [r0, #0x6]\n' +
  '\tstrh\tr0, [r1, #0xe]\n\tmov\tr0, sp\n\tstrb\tr3, [r0, #0x8]\n\tbl\tg\n\tadd\tsp, sp, #0x14\n' +
  '\tpop\t{r0}\n\tbx\tr0\n';
// `void f(s32 *p) { p[0] = 1; p[1] = 0; p[2] = 0; }` — word stores build one object either way
const WORDS =
  'f:\n\tmov\tr1, #0x1\n\tstr\tr1, [r0]\n\tmov\tr1, #0x0\n\tstr\tr1, [r0, #0x4]\n\tstr\tr1, [r0, #0x8]\n\tbx\tlr\n';
// `void f(u16 *p) { p[3] = 0; }` — one cell is no struct evidence
const ONE = 'f:\n\tmov\tr1, #0x0\n\tstrh\tr1, [r0, #0x6]\n\tbx\tlr\n';
// `u32 f(u16 *p) { return p[0] + p[1]; }` — loads build one object either way
const LOADS = 'f:\n\tadd\tr1, r0, #0\n\tldrh\tr0, [r1]\n\tldrh\tr1, [r1, #0x2]\n\tadd\tr0, r0, r1\n\tbx\tlr\n';

const candidates = (
  asm: string,
  target: TargetDescription = ARMV4T_AGBCC,
  returnsVoid = true,
  params: number | string[] = 1,
) =>
  enumerateCandidates('f', asm, target, {
    prototypes: { f: { params, returnsVoid }, g: { params: 1, returnsVoid: true } },
  });
const narrow = (asm: string, target?: TargetDescription, returnsVoid?: boolean, params?: number | string[]) =>
  candidates(asm, target, returnsVoid, params).filter((c) => c.variations.includes('narrow-member'));

describe('/narrow-member spells narrow subscripts as the members they were written through', () => {
  test('four halfword stores through a parameter: the default keeps the subscripts', () => {
    const plain = candidates(MEMBER_HALVES).find((c) => c.variations.join('/') === 'unsigned');
    expect(plain?.source).not.toContain('struct Off');
    const member = narrow(MEMBER_HALVES);
    expect(member.map((c) => c.variations.join('/'))).toEqual(['unsigned/narrow-member']);
    expect(member[0].source).toContain('struct Off0 { u16 m0; u16 m2; u16 m4; u16 m6; };');
    expect(member[0].source).toContain('((struct Off0 *)a0)->m2 = 0;');
    expect(member[0].source).not.toMatch(/a0\[\d\]/);
  });

  test('the parameter keeps the type its own declaration states', () => {
    const member = narrow(MEMBER_HALVES, ARMV4T_AGBCC, true, ['u16 *']);
    expect(member).toHaveLength(1);
    expect(member[0].source).toContain('void f(u16 *a0)');
    expect(member[0].source).toContain('((struct Off0 *)a0)->m6 = 10;');
  });

  test('four byte stores, one of a parameter', () => {
    const member = narrow(MEMBER_BYTES, ARMV4T_AGBCC, true, 2);
    expect(member.length).toBeGreaterThan(0);
    expect(member[0].source).toContain('struct Off0 { u8 m0; u8 m1; u8 m2; u8 m3; };');
    expect(member[0].source).toContain('((struct Off0 *)a0)->m3 = ');
  });

  test('a frame array reached through its views is one struct cast from the array', () => {
    const member = narrow(FRAME);
    expect(member.length).toBeGreaterThan(0);
    const src = member[0].source;
    expect(src).toContain('struct Off0 { u8 _pad0[8]; u8 m8; u8 _pad1[3]; u16 m12; u16 m14; s32 m16; };');
    expect(src).toContain('((struct Off0 *)sp0)->m12 = ');
    expect(src).toContain('((struct Off0 *)sp0)->m8 = 0;');
    // the view local the subscripts went through is read nowhere now, so it is gone
    expect(src).not.toMatch(/u16 \*p\d/);
  });

  test('the value stored does not decide it: distinct constants are offered too', () => {
    expect(narrow(SUBSCRIPT_HALVES)).toHaveLength(1);
  });

  test('NOT OFFERED where the compiler builds one object from both spellings', () => {
    const { narrowMemberStoreDiffers: _, ...rest } = ARMV4T_AGBCC.compilerBehaviors;
    expect(narrow(MEMBER_HALVES, { ...ARMV4T_AGBCC, compilerBehaviors: rest })).toEqual([]);
    expect(MIPS_GCC.compilerBehaviors.narrowMemberStoreDiffers).toBeUndefined();
  });

  test('NOT OFFERED: word stores, one offset, loads only', () => {
    expect(narrow(WORDS)).toEqual([]);
    expect(narrow(ONE)).toEqual([]);
    expect(narrow(LOADS, ARMV4T_AGBCC, false)).toEqual([]);
  });
});

describe('each gate names the base it refuses', () => {
  const tree = (stores: string): SFn =>
    structureChecked(parse(`fn f {\n^bb0(%0: unk32):\n  %9: s32 = const {value=0}\n${stores}  ret\n}\n`), {});
  const half = (base: string, off: number) => `  store ${base}, %9 {off=${off}, width=2}\n`;

  test('a parameter with two narrow stores is admitted; each gate refuses its own shape', () => {
    expect(narrowMemberBases(tree(half('%0', 0) + half('%0', 2)))).toHaveLength(1);
    expect(narrowMemberBases(tree(half('%0', 2)))).toEqual([]);
    const loaded = `  %1: s32 = load %0 {off=0, signed=false, width=4}\n${half('%1', 0)}${half('%1', 2)}`;
    expect(narrowMemberBases(tree(loaded))).toEqual([]);
    const anyBase = without(NARROW_MEMBER_GATES, 'not-parameter-or-frame');
    expect(narrowMemberBases(tree(loaded), { gates: anyBase })).toHaveLength(1);
    const words = '  store %0, %9 {off=0, width=4}\n  store %0, %9 {off=4, width=4}\n';
    expect(narrowMemberBases(tree(words))).toEqual([]);
    const anyStore = without(without(NARROW_MEMBER_GATES, 'no-narrow-store'), 'one-narrow-offset');
    expect(narrowMemberBases(tree(words), { gates: anyStore })).toHaveLength(1);
    // one narrow store beside word stores: the frame DMA-source scratch shape
    const oneNarrow = `${half('%0', 0)}  store %0, %9 {off=4, width=4}\n`;
    expect(narrowMemberBases(tree(oneNarrow))).toEqual([]);
    const anyCount = without(NARROW_MEMBER_GATES, 'one-narrow-offset');
    expect(narrowMemberBases(tree(oneNarrow), { gates: anyCount })).toHaveLength(1);
  });

  test('unspellable-layout: a base whose accesses no plain struct can seat is refused', () => {
    const two = `${half('%0', 0)}  store %0, %9 {off=0, width=1}\n${half('%0', 2)}`;
    expect(narrowMemberBases(tree(two))).toEqual([]);
    const anyLayout = without(NARROW_MEMBER_GATES, 'unspellable-layout');
    expect(narrowMemberBases(tree(two), { gates: anyLayout })).toHaveLength(1);
  });

  test('the respelled tree casts the parameter at each access and declares the struct', () => {
    const out = spellNarrowMembers(tree(half('%0', 0) + half('%0', 2)));
    expect(out).not.toBeNull();
    const c = cBackend.emit(out!);
    expect(c).toContain('struct Off0 { u16 m0; u16 m2; };');
    expect(c).toContain('((struct Off0 *)a0)->m2 = 0;');
  });
});
