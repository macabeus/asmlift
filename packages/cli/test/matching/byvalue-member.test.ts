// A STRUCT PASSED BY VALUE FROM A MEMBER of the struct a parameter points at, end to end through the
// real agbcc (core frontend/call-plan.ts `foldByValueArgs`). The words come off the parameter past
// its byte 0, so the lift passes the struct at that byte off the parameter as bytes,
// `*(struct Q *)(a1 + k)`, which compiles to the member's own words. A parameter also read for
// anything else keeps the type those reads give it, and the bytes are cast off it; only at byte 0,
// where the parameter is retyped the struct's pointer, does another read decline. The O32
// toolchains are pinned in mips-calls.test.ts.
import { decompile } from '@asmlift/core/pipeline';
import { prototypesFromContext } from '@asmlift/core/proto-context';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS } from '@asmlift/core/target';
import { assembleTarget, compileTargetAsm, scoreC } from '@asmlift/toolchains';
import { describe, expect, test } from 'vitest';

const FLAGS = TOOLCHAIN_TARGETS.agbcc.canonicalFlags;
const H =
  'struct Q { u32 a, b; };\nstruct O { u32 t; struct Q q; };\nstruct O8 { u32 t, u; struct Q q; };\n' +
  'struct O2 { u32 t; struct Q q, r; };\nvoid takeQ(s32 k, struct Q q);\nvoid takeQQ(struct Q q, struct Q r);\n';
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

  // the struct at byte 0 retypes the parameter as its own pointer, which the read past it for the
  // second struct contradicts
  test('a struct at byte 0 beside one past it declines', () => {
    const sym = 'bvqp0o';
    const asm = compileTargetAsm(H + `void ${sym}(struct O2 *o) { takeQQ(*(struct Q *)o, o->q); }`, FLAGS);
    expect(() => decompile(sym, asm, ARMV4T_AGBCC, { prototypes })).toThrow(
      /the call to `takeQQ` passes struct Q by value, and its words are not one frame object/,
    );
  });
});
