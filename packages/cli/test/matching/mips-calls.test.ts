// MIPS calls, compiled and recompiled on all three MIPS toolchains (frontend/mips.ts `lowerJal`):
// the callee comes off the object's R_MIPS_26 record, the delay slot runs before the call, argument
// 5 is the word at `16(sp)`, and a value kept in a callee-saved register across the call is the
// value, while the register's save and restore mint nothing. A callee declared void hands nothing
// back, so a function that ends on its call returns nothing. Each lift recompiles byte-exact.
import { decompile } from '@asmlift/core/pipeline';
import type { Prototypes } from '@asmlift/core/proto';
import { prototypesFromContext } from '@asmlift/core/proto-context';
import { MIPS_GCC, MIPS_IDO, TOOLCHAIN_TARGETS, type TargetDescription } from '@asmlift/core/target';
import {
  compileMipsGcc272Target,
  compileMipsGccTarget,
  compileMipsTarget,
  extractAsmData,
  gcc272Available,
  idoAvailable,
  scoreCMips,
  scoreCMipsGcc,
  scoreObjects,
} from '@asmlift/toolchains';
import { describe, expect, test } from 'vitest';

import { kmcGate } from './docker-gate';

interface Case {
  name: string;
  sym: string;
  c: string;
  prototypes: Prototypes;
  spelled: RegExp;
}

const CASES: Case[] = [
  {
    name: 'an argument set up in the delay slot',
    sym: 'incr',
    c: 'int g(int); int incr(int a) { return g(a + 1) + 1; }',
    prototypes: { g: { params: ['s32'], returns: 's32' } },
    spelled: /return g\(a0 \+ 1\) \+ 1;/,
  },
  {
    name: 'a declared fifth argument, stored to 16(sp)',
    sym: 'five',
    c: 'int g5(int, int, int, int, int); int five(int a, int b) { return g5(a, b, 1, 2, a + b); }',
    prototypes: { g5: { params: ['s32', 's32', 's32', 's32', 's32'], returns: 's32' } },
    spelled: /return g5\(a0, a1, 1, 2, a0 \+ a1\);/,
  },
  {
    // GCC keeps `x` in s0, saved and restored around the body; IDO spills it to a frame word.
    name: 'a value kept across a call',
    sym: 'keep',
    c: 'int h(int); int keep(int a) { int x = h(a); return h(x) + x; }',
    prototypes: { h: { params: ['s32'], returns: 's32' } },
    spelled: /^s32 keep\(s32 a0\) \{/,
  },
  {
    name: 'a void callee',
    sym: 'after',
    c: 'void v(int); int after(int a) { v(a); return a + 1; }',
    prototypes: { v: { params: ['s32'], returnsVoid: true } },
    spelled: /v\(a0\);\s+return a0 \+ 1;/,
  },
  {
    name: 'a function ending on a void call',
    sym: 'tail',
    c: 'void v(int); void tail(int x) { v(x + 1); }',
    prototypes: { v: { params: ['s32'], returnsVoid: true } },
    spelled: /^void tail\(s32 a0\) \{\n {4}v\(a0 \+ 1\);\n\}/,
  },
];

const lift = (sym: string, asm: string, obj: string, target: TargetDescription, prototypes: Prototypes) =>
  decompile(sym, asm, target, { asmData: extractAsmData(obj, target, sym), prototypes }).source;

describe('a MIPS call recompiles byte-exact', () => {
  test.runIf(idoAvailable()).each(CASES)('ido7.1: $name', ({ sym, c, prototypes, spelled }) => {
    const flags = TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags;
    const { obj, asm } = compileMipsTarget(c, sym, flags);
    const source = lift(sym, asm, obj, MIPS_IDO, prototypes);
    expect(source).toMatch(spelled);
    expect(scoreCMips(source, sym, obj, flags).score).toBe(0);
  });

  test.runIf(kmcGate('mips-calls-kmc')).each(CASES)(
    'gcc2.7.2kmc: $name',
    ({ sym, c, prototypes, spelled }) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags;
      const { obj, asm } = compileMipsGccTarget(c, sym, flags);
      const source = lift(sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toMatch(spelled);
      expect(scoreCMipsGcc(source, sym, obj, flags).score).toBe(0);
    },
    60_000,
  );

  test.runIf(gcc272Available()).each(CASES)(
    'gcc2.7.2: $name',
    ({ sym, c, prototypes, spelled }) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags;
      const { obj, asm } = compileMipsGcc272Target(c, sym, flags);
      const source = lift(sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toMatch(spelled);
      expect(scoreObjects(obj, compileMipsGcc272Target(source, sym, flags).obj, sym).score).toBe(0);
    },
    60_000,
  );
});

// A struct passed by value from a global (call-plan.ts `foldByValueArgs`): O32 passes it in
// consecutive argument words, kmc through a `lui`/`lw` pair per word and IDO with a store into each
// word's home slot. The candidate recompiles against the same header, which defines the structs.
// Each body is one statement per line, the way the lift prints it, since IDO schedules by line.
describe('a struct passed by value from a global recompiles byte-exact', () => {
  const HEADER =
    'struct W { u32 x; };\nstruct Q { u32 a, b; };\nstruct T { u32 a, b, c; };\n' +
    'void takeW(struct W w);\nvoid takeQ(s32 k, struct Q q);\nvoid takeT(struct T t);\n' +
    'extern struct W gW;\nextern struct Q gQ;\nextern struct T gT;\n';
  const BYVAL = [
    { sym: 'bvwg', body: 'void bvwg(void)\n{\n    takeW(gW);\n}\n', call: 'takeW(gW);' },
    { sym: 'bvqg', body: 'void bvqg(s32 k)\n{\n    takeQ(k, gQ);\n}\n', call: 'takeQ(a0, gQ);' },
    { sym: 'bvtg', body: 'void bvtg(void)\n{\n    takeT(gT);\n}\n', call: 'takeT(gT);' },
  ];
  const prototypes = prototypesFromContext(HEADER, 'c');

  test.runIf(idoAvailable()).each(BYVAL)('ido7.1: $sym', ({ sym, body, call }) => {
    const flags = TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags;
    const { obj, asm } = compileMipsTarget(HEADER + body, sym, flags);
    const source = lift(sym, asm, obj, MIPS_IDO, prototypes);
    expect(source).toContain(call);
    expect(scoreCMips(HEADER + source, sym, obj, flags).score).toBe(0);
  });

  test.runIf(kmcGate('mips-calls-kmc')).each(BYVAL)(
    'gcc2.7.2kmc: $sym',
    ({ sym, body, call }) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags;
      const { obj, asm } = compileMipsGccTarget(HEADER + body, sym, flags);
      const source = lift(sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toContain(call);
      expect(scoreCMipsGcc(HEADER + source, sym, obj, flags).score).toBe(0);
    },
    60_000,
  );

  test.runIf(gcc272Available()).each(BYVAL)(
    'gcc2.7.2: $sym',
    ({ sym, body, call }) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags;
      const { obj, asm } = compileMipsGcc272Target(HEADER + body, sym, flags);
      const source = lift(sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toContain(call);
      expect(scoreObjects(obj, compileMipsGcc272Target(HEADER + source, sym, flags).obj, sym).score).toBe(0);
    },
    60_000,
  );

  // words read through a pointer nothing else reads are its pointee, `*p`
  test.runIf(gcc272Available())(
    'gcc2.7.2: through a pointer it passes the pointee',
    () => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags;
      const body = 'void bvqp(s32 k, struct Q *p)\n{\n    takeQ(k, *p);\n}\n';
      const { obj, asm } = compileMipsGcc272Target(HEADER + body, 'bvqp', flags);
      const source = lift('bvqp', asm, obj, MIPS_GCC, prototypes);
      expect(source).toContain('    takeQ(a0, *a1);\n');
      expect(scoreObjects(obj, compileMipsGcc272Target(HEADER + source, 'bvqp', flags).obj, 'bvqp').score).toBe(0);
    },
    60_000,
  );

  // …and words past its byte 0, a member of an enclosing struct, are the struct at that byte, off
  // the pointer as bytes: `*(struct Q *)(a1 + k)` compiles to the member's own words
  const MEMBERS = [
    { sym: 'bvqpo', outer: 'struct O { u32 t; struct Q q; };', k: 4 },
    { sym: 'bvqpo8', outer: 'struct O8 { u32 t, u; struct Q q; };', k: 8 },
  ];
  const member = ({ sym, outer }: (typeof MEMBERS)[number]): string =>
    `${outer}\nvoid ${sym}(s32 k, ${outer.split(' {')[0]} *o)\n{\n    takeQ(k, o->q);\n}\n`;

  test.runIf(idoAvailable()).each(MEMBERS)('ido7.1: $sym passes the member', (m) => {
    const flags = TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags;
    const { obj, asm } = compileMipsTarget(HEADER + member(m), m.sym, flags);
    const source = lift(m.sym, asm, obj, MIPS_IDO, prototypes);
    expect(source).toContain(`    takeQ(a0, *(struct Q *)(a1 + ${m.k}));\n`);
    expect(scoreCMips(HEADER + source, m.sym, obj, flags).score).toBe(0);
  });

  test.runIf(gcc272Available()).each(MEMBERS)(
    'gcc2.7.2: $sym passes the member',
    (m) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags;
      const { obj, asm } = compileMipsGcc272Target(HEADER + member(m), m.sym, flags);
      const source = lift(m.sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toContain(`    takeQ(a0, *(struct Q *)(a1 + ${m.k}));\n`);
      expect(scoreObjects(obj, compileMipsGcc272Target(HEADER + source, m.sym, flags).obj, m.sym).score).toBe(0);
    },
    60_000,
  );

  // …and off a pointer that is not a parameter, a global one or a loaded one, off its own expression
  const LOADED = [
    { sym: 'bvqgp', c: 'void bvqgp(void)\n{\n    takeQ(0, gp->q);\n}\n', call: '((u8 *)gp + 4)' },
    { sym: 'bvqpp', c: 'void bvqpp(struct O **pp)\n{\n    takeQ(0, (*pp)->q);\n}\n', call: '((u8 *)*a0 + 4)' },
  ];
  const OUTER = 'struct O { u32 t; struct Q q; };\nextern struct O *gp;\n';

  test.runIf(idoAvailable()).each(LOADED)('ido7.1: $sym passes the member', ({ sym, c, call }) => {
    const flags = TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags;
    const { obj, asm } = compileMipsTarget(HEADER + OUTER + c, sym, flags);
    const source = lift(sym, asm, obj, MIPS_IDO, prototypes);
    expect(source).toContain(`    takeQ(0, *(struct Q *)${call});\n`);
    expect(scoreCMips(HEADER + OUTER + source, sym, obj, flags).score).toBe(0);
  });

  test.runIf(gcc272Available()).each(LOADED)(
    'gcc2.7.2: $sym passes the member',
    ({ sym, c, call }) => {
      const flags = TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags;
      const { obj, asm } = compileMipsGcc272Target(HEADER + OUTER + c, sym, flags);
      const source = lift(sym, asm, obj, MIPS_GCC, prototypes);
      expect(source).toContain(`    takeQ(0, *(struct Q *)${call});\n`);
      expect(scoreObjects(obj, compileMipsGcc272Target(HEADER + OUTER + source, sym, flags).obj, sym).score).toBe(0);
    },
    60_000,
  );
});

// A conversion between a 64-bit integer and a double is a runtime call on all three toolchains, and
// the double comes back in $f0. Lifted as an ordinary call it recompiles to the same `jal`.
describe('a 64-bit conversion declines, naming its helper', () => {
  const C = 'double tod(long long a) { return a; }';
  const declines = (asm: string, obj: string, target: TargetDescription, helper: string) =>
    expect(() => lift('tod', asm, obj, target, {})).toThrow(new RegExp(`no model for the runtime helper '${helper}'`));

  test.runIf(idoAvailable())('ido7.1: __ll_to_d', () => {
    const { obj, asm } = compileMipsTarget(C, 'tod', TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags);
    declines(asm, obj, MIPS_IDO, '__ll_to_d');
  });

  test.runIf(kmcGate('mips-calls-kmc'))(
    'gcc2.7.2kmc: __floatdidf',
    () => {
      const { obj, asm } = compileMipsGccTarget(C, 'tod', TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags);
      declines(asm, obj, MIPS_GCC, '__floatdidf');
    },
    60_000,
  );

  test.runIf(gcc272Available())(
    'gcc2.7.2: __floatdidf',
    () => {
      const { obj, asm } = compileMipsGcc272Target(C, 'tod', TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags);
      declines(asm, obj, MIPS_GCC, '__floatdidf');
    },
    60_000,
  );
});

// IDO reads a 64-bit bitfield through its runtime; KMC and gcc2.7.2 open-code it. Lifted as an
// ordinary call it recompiles to the same `jal`.
describe('a 64-bit bitfield read declines on IDO, naming its helper', () => {
  const BITFIELDS = [
    {
      helper: '__ll_bit_extract',
      sym: 'g3',
      c: 'struct S { long long a : 40; long long b : 24; }; long long g3(struct S *s) { return s[1].a; }',
    },
    {
      helper: '__ull_bit_extract',
      sym: 'gu',
      c:
        'struct S { unsigned long long a : 40; unsigned long long b : 24; }; ' +
        'unsigned long long gu(struct S *s) { return s[1].a; }',
    },
  ];

  test.runIf(idoAvailable()).each(BITFIELDS)('ido7.1: $helper', ({ helper, sym, c }) => {
    const { obj, asm } = compileMipsTarget(c, sym, TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags);
    expect(() => lift(sym, asm, obj, MIPS_IDO, {})).toThrow(new RegExp(`no model for the runtime helper '${helper}'`));
  });
});

// A float that crosses a call untouched in $f0 or $f12: the caller names no FPU register, and the
// callee's declaration is what shows the float is there. Declared, it crosses in its FPU home: an
// argument the function receives in $f12 is the call's, and a return in $f0 is the function's where
// its own declaration says it returns a float. Without that, its return home is undecided, and refuses.
describe('a callee declared with a float takes and returns it in the FPU', () => {
  const OWN_RET = { f: { params: ['s32'], returns: 'float' } };
  const LIFTS_RETURN = /^float f\((?:s32|int) a0\) \{\n {4}return g\(a0 \+ 1\);\n\}\n$/;
  const LIFTS_PARAM = /^void f\(float a0\) \{\n {4}g\(a0\);\n\}\n$/;
  const FLOATS = [
    {
      name: 'a float return',
      c: 'float g(int); float f(int a) { return g(a + 1); }',
      prototypes: { g: { params: ['s32'], returns: 'float' }, ...OWN_RET },
      lifts: LIFTS_RETURN,
    },
    {
      name: 'a float parameter',
      c: 'void g(float); void f(float x) { g(x); }',
      prototypes: { g: { params: ['float'], returnsVoid: true } },
      lifts: LIFTS_PARAM,
    },
    {
      name: 'an f32 return',
      c: 'float g(int); float f(int a) { return g(a + 1); }',
      prototypes: { g: { params: ['s32'], returns: 'f32' }, ...OWN_RET },
      lifts: LIFTS_RETURN,
    },
    {
      name: 'an f32 parameter',
      c: 'void g(float); void f(float x) { g(x); }',
      prototypes: { g: { params: ['f32'], returnsVoid: true } },
      lifts: LIFTS_PARAM,
    },
    {
      name: 'a float return its context declares',
      c: 'float g(int); float f(int a) { return g(a + 1); }',
      prototypes: prototypesFromContext('typedef float f32; f32 g(int); float f(int a);', 'c'),
      lifts: LIFTS_RETURN,
    },
    {
      name: 'a float return, with no declaration of its own',
      c: 'float g(int); float f(int a) { return g(a + 1); }',
      prototypes: { g: { params: ['s32'], returns: 'float' } },
      refuses: /whether it returns \$f0, v0 or nothing is not decided by the bytes/,
    },
  ];
  const check = (out: () => string, lifts?: RegExp, refuses?: RegExp) =>
    refuses === undefined ? expect(out()).toMatch(lifts ?? /^$/) : expect(out).toThrow(refuses);

  test.runIf(idoAvailable()).each(FLOATS)('ido7.1: $name', ({ c, prototypes, lifts, refuses }) => {
    const { obj, asm } = compileMipsTarget(c, 'f', TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags);
    check(() => lift('f', asm, obj, MIPS_IDO, prototypes), lifts, refuses);
  });

  test.runIf(kmcGate('mips-calls-kmc')).each(FLOATS)(
    'gcc2.7.2kmc: $name',
    ({ c, prototypes, lifts, refuses }) => {
      const { obj, asm } = compileMipsGccTarget(c, 'f', TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags);
      check(() => lift('f', asm, obj, MIPS_GCC, prototypes), lifts, refuses);
    },
    60_000,
  );

  test.runIf(gcc272Available()).each(FLOATS)(
    'gcc2.7.2: $name',
    ({ c, prototypes, lifts, refuses }) => {
      const { obj, asm } = compileMipsGcc272Target(c, 'f', TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags);
      check(() => lift('f', asm, obj, MIPS_GCC, prototypes), lifts, refuses);
    },
    60_000,
  );
});
