// A STRUCT PASSED BY VALUE FROM A MEMBER of the struct a parameter points at, end to end through the
// real agbcc (core frontend/call-plan.ts `foldByValueArgs`). The words come off the parameter past
// its byte 0, so the lift passes the struct at that byte off the parameter as bytes,
// `*(struct Q *)(a1 + k)`, which compiles to the member's own words. A parameter also read for
// anything else keeps the type those reads give it, and the bytes are cast off it; so does any
// pointer that is not a parameter, a loaded or a computed one, off its own expression. The O32
// toolchains are pinned in mips-calls.test.ts.
import { decompile } from '@asmlift/core/pipeline';
import { prototypesFromContext } from '@asmlift/core/proto-context';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS } from '@asmlift/core/target';
import { assembleTarget, compileTargetAsm, scoreC } from '@asmlift/toolchains';
import { describe, expect, test } from 'vitest';

const FLAGS = TOOLCHAIN_TARGETS.agbcc.canonicalFlags;
const H =
  'struct Q { u32 a, b; };\nstruct O { u32 t; struct Q q; };\nstruct O8 { u32 t, u; struct Q q; };\n' +
  'struct O2 { u32 t; struct Q q, r; };\nstruct OF { u32 t[64]; struct Q q; };\nextern struct O *gp;\n' +
  'void takeQ(s32 k, struct Q q);\nvoid takeQQ(struct Q q, struct Q r);\nvoid g(void *);\nvoid hi(u32 x);\n';
const prototypes = prototypesFromContext(H, 'c');

describe('a struct passed by value from a member of a pointed-at struct — real agbcc', () => {
  test.each([
    { sym: 'bvqpo', c: 'void bvqpo(s32 k, struct O *o) { takeQ(k, o->q); }', k: 4 },
    { sym: 'bvqpo8', c: 'void bvqpo8(s32 k, struct O8 *o) { takeQ(k, o->q); }', k: 8 },
  ])('$sym passes the struct at byte $k', ({ sym, c, k }) => {
    const asm = compileTargetAsm(H + c, FLAGS);
    const { source } = decompile(sym, asm, ARMV4T_AGBCC, { prototypes });
    expect(source).toContain(`    takeQ(a0, *(struct Q *)(a1 + ${k}));\n`);
    expect(scoreC(H + source, sym, assembleTarget(asm), FLAGS).score, source).toBe(0);
  });

  test.each([
    {
      sym: 'bvqpot',
      c: 'void bvqpot(struct O *o) { takeQ(o->t, o->q); }',
      call: 'takeQ(*a0, *(struct Q *)((u8 *)a0 + 4));',
    },
    {
      sym: 'bvqpo2',
      c: 'void bvqpo2(struct O2 *o) { takeQQ(o->q, o->r); }',
      call: 'takeQQ(*(struct Q *)((u8 *)a0 + 4), *(struct Q *)((u8 *)a0 + 12));',
    },
  ])('$sym reads the pointer for more than the struct, and casts the bytes off it', ({ sym, c, call }) => {
    const asm = compileTargetAsm(H + c, FLAGS);
    const { source } = decompile(sym, asm, ARMV4T_AGBCC, { prototypes });
    expect(source).toContain(`    ${call}\n`);
    expect(scoreC(H + source, sym, assembleTarget(asm), FLAGS).score, source).toBe(0);
  });

  // a pointer that is not a parameter prints as its own expression, and the bytes are cast off that:
  // a struct at byte 0 beside one past it, off a global pointer, off an element, off a loaded
  // pointer, and past the load-immediate range, where agbcc adds the offset first
  test.each([
    {
      sym: 'bvqp0o',
      c: 'void bvqp0o(struct O2 *o) { takeQQ(*(struct Q *)o, o->q); }',
      call: 'takeQQ(*(struct Q *)a0, *(struct Q *)((u8 *)a0 + 4));',
    },
    { sym: 'bvqgp', c: 'void bvqgp(void) { takeQ(0, gp->q); }', call: 'takeQ(0, *(struct Q *)((u8 *)gp + 4));' },
    {
      sym: 'bvqoi',
      c: 'void bvqoi(struct O *o, s32 i) { takeQ(0, o[i].q); }',
      call: 'takeQ(0, *(struct Q *)((u8 *)(a1 * 12 + a0) + 4));',
    },
    {
      sym: 'bvqpp',
      c: 'void bvqpp(struct O **pp) { takeQ(0, (*pp)->q); }',
      call: 'takeQ(0, *(struct Q *)((u8 *)*a0 + 4));',
    },
    {
      sym: 'bvqfar',
      c: 'void bvqfar(s32 k, struct OF *o) { takeQ(k, o->q); }',
      call: 'takeQ(a0, *(struct Q *)(a1 + (128 << 1)));',
    },
  ])('$sym casts the bytes off the pointer it is', ({ sym, c, call }) => {
    const asm = compileTargetAsm(H + c, FLAGS);
    const { source } = decompile(sym, asm, ARMV4T_AGBCC, { prototypes });
    expect(source).toContain(`    ${call}\n`);
    expect(scoreC(H + source, sym, assembleTarget(asm), FLAGS).score, source).toBe(0);
  });

  // the base is spelled by what it PRINTS as: a byte pointer merged into a variable declared
  // `s32 *` is cast to bytes again, and a constant base the sum folds into is cast whole. Neither is
  // matched (agbcc schedules the merge apart, and folds the offset into the literal), but each
  // compiles to the member's own words
  test.each([
    {
      sym: 'bvqmerge',
      c:
        'void bvqmerge(u32 *o, u32 *b, s32 c) { u8 *p; hi(o[2]); hi(b[1]); p = c ? (u8 *)o : (u8 *)b; hi(p[1]);' +
        ' takeQ(0, ((struct O *)p)->q); }',
      call: 'takeQ(0, *(struct Q *)((u8 *)a0 + 4));',
    },
    {
      sym: 'bvqabs',
      c: 'void bvqabs(s32 c) { struct O *p = (struct O *)0x03001230; if (c) g(0); takeQ(0, p->q); }',
      call: 'takeQ(0, *(struct Q *)50336308);',
    },
  ])('$sym casts the bytes off what the base prints as', ({ sym, c, call }) => {
    const asm = compileTargetAsm(H + c, FLAGS);
    const { source } = decompile(sym, asm, ARMV4T_AGBCC, { prototypes });
    expect(source).toContain(`    ${call}\n`);
    expect(scoreC(H + source, sym, assembleTarget(asm), FLAGS).score, source).toBeGreaterThanOrEqual(0);
  });
});
