// A GAP IN A GUESSED CALL ARITY, DECIDED (frontend/call-plan.ts `decideGap`). An argument register
// left at its incoming value below one the call's own block set up is the function's own argument
// passed on — where the set one is surely an argument, and the ABI cannot leave the gap empty below
// it. Each fixture is the toolchain's own output (canonical flags, 2026-10-18); the Thumb shapes are
// in thumb-call-args.test.ts beside the refusals that still hold there.
import { describe, expect, test } from 'vitest';

import type { AsmData } from '../src/frontend/asmdata';
import { decompile } from '../src/pipeline';
import { type Prototypes, ownLeadingWordParams, ownLeadingWordRegisters } from '../src/proto';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, TOOLCHAIN_TARGETS, argRegisterHoles } from '../src/target';

describe('where an ABI can leave an argument register empty below a filled one', () => {
  test('an 8-byte argument skips an odd word on O32 and PowerPC, and a leading float shadows O32 words', () => {
    expect(argRegisterHoles(ARMV4T_AGBCC)).toEqual({
      skippable: new Set(),
      floatShadowed: new Set(),
    });
    for (const t of [MIPS_IDO, MIPS_GCC]) {
      // two leading slots, each a double's two words: IDO, `g(double, float, int)` leaves a2 empty under a3
      expect(argRegisterHoles(t)).toEqual({
        skippable: new Set(['a1', 'a3']),
        floatShadowed: new Set(['a0', 'a1', 'a2', 'a3']),
      });
    }
    expect(argRegisterHoles(PPC_MWCC)).toEqual({
      skippable: new Set(['r4', 'r6', 'r8', 'r10']),
      floatShadowed: new Set(),
    });
  });

  test('every toolchain states it through the facts that place its arguments', () => {
    const holes = Object.fromEntries(
      Object.entries(TOOLCHAIN_TARGETS).map(([id, r]) => {
        const h = argRegisterHoles(r.description);
        return [id, [[...h.skippable].join(','), [...h.floatShadowed].join(',')]];
      }),
    );
    expect(holes).toMatchObject({
      agbcc: ['', ''],
      'ido7.1': ['a1,a3', 'a0,a1,a2,a3'],
      'gcc2.7.2kmc': ['a1,a3', 'a0,a1,a2,a3'],
      'gcc2.7.2': ['a1,a3', 'a0,a1,a2,a3'],
      mwcc_242_81: ['r4,r6,r8,r10', ''],
      mwcc_233_163n: ['r4,r6,r8,r10', ''],
      mwcc_247_107: ['r4,r6,r8,r10', ''],
    });
  });
});

describe('the first argument registers that surely hold an own word parameter', () => {
  const n = (p: Parameters<typeof ownLeadingWordParams>[1], target = MIPS_IDO) => ownLeadingWordParams('f', p, target);
  test('counts leading integer words, and stops at anything else', () => {
    expect(n({ params: ['const char *', 's32'], returns: 's32' })).toBe(2);
    expect(n({ params: ['s32', 'float', 's32'], returns: 's32' })).toBe(1);
    expect(n({ params: ['float', 's32'], returns: 's32' })).toBe(0);
    expect(n({ params: ['s32', 'long long'], returns: 'void' })).toBe(1);
  });
  test('is none where a hidden word may come first, or nothing is laid out', () => {
    expect(n(undefined)).toBe(0);
    expect(n({ params: 2 })).toBe(0);
    // an unsized parameter anywhere lays nothing out
    expect(n({ params: ['s32', 'Foo'], returns: 's32' })).toBe(0);
    // a return the declaration does not show is a scalar may be a struct handed back through a0
    expect(n({ params: ['s32'] })).toBe(0);
    expect(n({ params: ['s32'], returns: 'struct Big' })).toBe(0);
  });
  // Asked whether a register holds a word whoever's, a hidden word ahead is one too, and a later
  // parameter nothing places does not move the ones before it.
  test("asked for words whoever's, a hidden word is one and a later unsized parameter is no bar", () => {
    const w = (p: Parameters<typeof ownLeadingWordRegisters>[1]) => ownLeadingWordRegisters('f', p);
    expect(w({ params: ['u32'], returns: 'u32' })).toBe(1);
    expect(w({ params: ['u32', 'u8 *'], returns: 'u32' })).toBe(2);
    expect(w({ params: ['float', 'u32'], returns: 'u32' })).toBe(0);
    expect(w({ params: ['u32', 'Foo'], returns: 'u32' })).toBe(1);
    expect(w({ params: ['u32'], returns: 'struct S' })).toBe(1);
    expect(w({ params: ['u32'] })).toBe(1);
    expect(w({ params: 1 })).toBe(0);
    expect(w(undefined)).toBe(0);
  });
});

/** Wrap objdump-shaped MIPS body lines (`addr:\tmnemonic\tops`) in a one-function listing. */
const mips = (lines: string[]) =>
  '\ncorpus.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n00000000 <f>:\n' +
  lines.map((l) => `   ${l}\n`).join('');
const jalTo = (offset: number, sym: string): AsmData => ({
  sections: new Map(),
  relocs: [{ section: '.text', offset, type: 'R_MIPS_26', sym, addend: 0 }],
  symbols: new Map(),
  symbolCount: 0,
  bigEndian: true,
});
const own = (params: string[]): Prototypes => ({ f: { params, returns: 's32' } });

describe('on O32 (gcc2.7.2kmc), a gap is decided where the own declaration rules out the holes', () => {
  // `int logv(); int f(const char *s){ return logv(s, 1) + 1; }`
  const passgap = [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,16(sp)',
    '8:\tjal\t0 <f>',
    'c:\tli\ta1,1',
    '10:\tlw\tra,16(sp)',
    '14:\taddiu\tv0,v0,1',
    '18:\tjr\tra',
    '1c:\taddiu\tsp,sp,24',
  ];
  const lift = (lines: string[], sym: string, prototypes: Prototypes = {}) =>
    decompile('f', mips(lines), MIPS_GCC, { asmData: jalTo(lines === passgap ? 8 : 0xc, sym), prototypes }).source;

  test('a0 below a set a1 is passed on where the own declaration puts an integer word there', () => {
    expect(lift(passgap, 'logv', own(['const char *']))).toContain('return logv(a0, 1) + 1;');
  });
  // `int gp(float, int); int f(float x){ return gp(x, 5) + 1; }` is the same object: the float
  // crosses in $f12 and leaves a0 holding nothing
  test('…and refuses where a leading float may have left a0 empty', () => {
    expect(() => lift(passgap, 'logv')).toThrow(/a1 holds a value and a0 holds none/);
    // …and with its own declaration's float, which may be the undeclared callee's argument in $f12
    expect(() => lift(passgap, 'logv', own(['float']))).toThrow(/\$f12 may hold a float argument of 'logv'/);
  });

  // `int g3(); int f(int a, int b){ return g3(1, b, 3) + 1; }`
  const passmid = [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,16(sp)',
    '8:\tli\ta0,1',
    'c:\tjal\t0 <f>',
    '10:\tli\ta2,3',
    '14:\tlw\tra,16(sp)',
    '18:\taddiu\tv0,v0,1',
    '1c:\tjr\tra',
    '20:\taddiu\tsp,sp,24',
  ];
  test('a1 below a set a2 is passed on where a3 holds nothing an 8-byte argument could own', () => {
    expect(lift(passmid, 'g3', own(['s32', 's32']))).toContain('return g3(1, a1, 3) + 1;');
  });
  // `g3(1, ((long long)3 << 32) | d)` of a fourth parameter `d` sets a0 and a2 alone as well, so a3
  // left at an incoming value may be the low word of a pair that skipped a1
  test('…and refuses where a3 may be an own parameter, or nothing says', () => {
    expect(() => lift(passmid, 'g3')).toThrow(/a2 holds a value and a1 holds none/);
    expect(() => lift(passmid, 'g3', own(['s32', 's32', 's32', 's32']))).toThrow(/a2 holds a value and a1 holds none/);
  });

  // `int g(); int f(int a, int b){ return g(1, 3LL) + 1; }`, the object `g(1, b, 0, 3)` compiles to
  test('a1 below a set a2:a3 pair is the hole an 8-byte argument skips, and refuses', () => {
    const fb = [
      '0:\taddiu\tsp,sp,-24',
      '4:\tsw\tra,16(sp)',
      '8:\tli\ta2,0',
      'c:\tli\ta3,3',
      '10:\tjal\t0 <f>',
      '14:\tli\ta0,1',
      '18:\tlw\tra,16(sp)',
      '1c:\taddiu\tv0,v0,1',
      '20:\tjr\tra',
      '24:\taddiu\tsp,sp,24',
    ];
    expect(() =>
      decompile('f', mips(fb), MIPS_GCC, { asmData: jalTo(0x10, 'g'), prototypes: own(['s32', 's32']) }),
    ).toThrow(/a2 holds a value and a1 holds none/);
  });
});

describe('on O32 (gcc2.7.2kmc), a decided gap refuses where the call may take more than it counts', () => {
  // `int g(); int f(int a, int b, int c, int d){ return g(a, 2, c, d, 5) + 1; }`: c and d stay in
  // a2/a3, and the fifth argument goes to 16(sp)
  const ll6 = [
    '0:\taddiu\tsp,sp,-32',
    '4:\tli\tv0,5',
    '8:\tli\ta1,2',
    'c:\tsw\tra,24(sp)',
    '10:\tjal\t0 <f>',
    '14:\tsw\tv0,16(sp)',
    '18:\tlw\tra,24(sp)',
    '1c:\taddiu\tv0,v0,1',
    '20:\tjr\tra',
    '24:\taddiu\tsp,sp,32',
  ];
  const lift = (prototypes: Prototypes) =>
    decompile('f', mips(ll6), MIPS_GCC, { asmData: jalTo(0x10, 'g'), prototypes }).source;
  // The word staged at 16(sp) reaches the call, which the a0..a3 guess weighs at every arity
  // (frontend/mips.ts, the guess `refuse` hook), so it refuses before the gap does: the 5 is
  // argument 5, whatever a0 holds.
  const staged = /fills a0\.\.a1, and the word stored to 16\(sp\) reaches it where an argument past/;
  test('an own parameter that may sit past the count refuses', () => {
    expect(() => lift(own(['s32', 's32', 's32', 's32']))).toThrow(staged);
  });
  test('an outgoing stack word that reaches the call refuses', () => {
    expect(() => lift(own(['s32', 's32']))).toThrow(staged);
  });
});

describe('on PowerPC (mwcc_242_81), a gap is decided where no 8-byte argument can own it', () => {
  const ppc = (body: string) => `0 <f>:\n${body}`;
  const call = (at: number, sym: string) =>
    `${at.toString(16)}:\tbl      ${at.toString(16)} <f+0x${at.toString(16)}>\n\t\t\t${at.toString(16)}: R_PPC_REL24\t${sym}\n`;
  const frame = (setup: string, at: number, sym: string) =>
    ppc(
      '0:\tstwu    r1,-16(r1)\n4:\tmflr    r0\n' +
        setup +
        call(at, sym) +
        `${(at + 4).toString(16)}:\tlwz     r0,20(r1)\n${(at + 8).toString(16)}:\taddi    r3,r3,1\n` +
        `${(at + 12).toString(16)}:\tmtlr    r0\n${(at + 16).toString(16)}:\taddi    r1,r1,16\n${(at + 20).toString(16)}:\tblr\n`,
    );

  // `int logv(); int f(const char *s){ return logv(s, 1) + 1; }`: r3 is even, and PowerPC's floats
  // take no general word, so no 8-byte argument can leave it empty. But a float passed on in f1
  // is invisible: `int g(); int f(int b, float x){ return g(b, x, 3) + 1; }` is this very object
  // (`li r4,3; bl g`), so only an own declaration with no floating parameter decides it.
  test('r3 below a set r4 is passed on where the own declaration rules out a float in f1', () => {
    const passgap = frame('8:\tli      r4,1\nc:\tstw     r0,20(r1)\n', 0x10, 'logv');
    expect(decompile('f', passgap, PPC_MWCC, { prototypes: own(['const char *']) }).source).toContain(
      'return logv(a0, 1) + 1;',
    );
    expect(() => decompile('f', passgap, PPC_MWCC)).toThrow(/r4 holds a value and r3 holds none/);
    // …and an own declared float may be the undeclared callee's argument in f1, which refuses first
    expect(() => decompile('f', passgap, PPC_MWCC, { prototypes: own(['s32', 'float']) })).toThrow(
      /f1 may hold a float argument of 'logv'/,
    );
    // …nor where the own declaration gives r3 no parameter
    expect(() => decompile('f', passgap, PPC_MWCC, { prototypes: own([]) })).toThrow(
      /r4 holds a value and r3 holds none/,
    );
    // …nor at flags that keep a computation nothing uses (mwcc -O0 keeps a dead `li r31,5`)
    const keeping = { ...PPC_MWCC, compilerBehaviors: { ...PPC_MWCC.compilerBehaviors, keepsUnusedReads: true } };
    expect(() => decompile('f', passgap, keeping, { prototypes: own(['const char *']) })).toThrow(
      /r4 holds a value and r3 holds none/,
    );
  });

  // `int g3(); int f(int a, int b){ return g3(1, b, 3) + 1; }`
  test('r4 below a set r5 is passed on where r6 holds nothing an 8-byte argument could own', () => {
    const passmid = frame('8:\tli      r3,1\nc:\tli      r5,3\n10:\tstw     r0,20(r1)\n', 0x14, 'g3');
    expect(decompile('f', passmid, PPC_MWCC, { prototypes: own(['s32', 's32']) }).source).toContain(
      'return g3(1, a1, 3) + 1;',
    );
    expect(() => decompile('f', passmid, PPC_MWCC)).toThrow(/r5 holds a value and r4 holds none/);
  });

  // `int g(); int f(int a, int b){ return g(1, 3LL) + 1; }`, the object `g(1, b, 0, 3)` compiles to
  test('r4 below a set r5:r6 pair is the hole an 8-byte argument skips, and refuses', () => {
    const fb = frame('8:\tli      r3,1\nc:\tli      r6,3\n10:\tstw     r0,20(r1)\n14:\tli      r5,0\n', 0x18, 'g');
    expect(() => decompile('f', fb, PPC_MWCC, { prototypes: own(['s32', 's32']) })).toThrow(
      /r5 holds a value and r4 holds none/,
    );
  });
});

describe('the compiler facts a decided gap reads, stated for every toolchain', () => {
  test('where a discarded read may land, and who forwards a struct destination', () => {
    const facts = Object.fromEntries(
      Object.entries(TOOLCHAIN_TARGETS).map(([id, r]) => {
        const b = r.description.compilerBehaviors;
        return [id, [b.discardedReadMayFillArgRegister, b.forwardsStructReturnDestination]];
      }),
    );
    expect(facts).toMatchObject({
      agbcc: [true, false],
      'ido7.1': [false, true],
      'gcc2.7.2kmc': [true, false],
      'gcc2.7.2': [true, false],
      mwcc_242_81: [true, false],
      mwcc_233_163n: [true, false],
      mwcc_247_107: [true, false],
    });
  });
});

// A LOAD ONLY THE CALL READS IS AN ARGUMENT only where no discarded read lands in an argument
// register (`compilerBehaviors.discardedReadMayFillArgRegister`): ido7.1 discards into $zero every
// time, so `int logv(); int f(const char *s, int *q){ return logv(s, *q) + 1; }` decides its gap
// there. KMC and GCC 2.7.2 discard into a1 and mwcc into r4 once v0/v1 or r0 are busy, the bytes of
// the twin that passes the read, so there it refuses, as agbcc's r1 does (thumb-call-args.test.ts,
// `fvol`).
describe('a value a load left above the gap', () => {
  const pld2 = [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,16(sp)',
    '8:\tjal\t0 <f>',
    'c:\tlw\ta1,0(a1)',
    '10:\tlw\tra,16(sp)',
    '14:\taddiu\tv0,v0,1',
    '18:\tjr\tra',
    '1c:\taddiu\tsp,sp,24',
  ];
  const lift = (target: typeof MIPS_GCC) =>
    decompile('f', mips(pld2), target, {
      asmData: jalTo(8, 'logv'),
      prototypes: own(['const char *', 's32 *']),
    }).source;
  test('decides it on O32 (ido7.1), where a discarded read goes to $zero', () => {
    expect(lift(MIPS_IDO)).toContain('return logv(a0, *a1) + 1;');
    // where the fact is unmeasured, a load decides nothing
    const unmeasured = {
      ...MIPS_IDO,
      compilerBehaviors: { ...MIPS_IDO.compilerBehaviors, discardedReadMayFillArgRegister: undefined },
    };
    expect(() => lift(unmeasured)).toThrow(/a1 holds a value and a0 holds none/);
  });
  test('refuses on O32 (gcc2.7.2kmc), where a discarded read may go to a1', () => {
    expect(() => lift(MIPS_GCC)).toThrow(/a1 holds a value and a0 holds none/);
  });
  test('refuses on PowerPC (mwcc_242_81), where a discarded read may go to r4', () => {
    const ppc =
      '0 <f>:\n0:\tstwu    r1,-16(r1)\n4:\tmflr    r0\n8:\tstw     r0,20(r1)\nc:\tlwz     r4,0(r4)\n' +
      '10:\tbl      10 <f+0x10>\n\t\t\t10: R_PPC_REL24\tlogv\n14:\tlwz     r0,20(r1)\n18:\taddi    r3,r3,1\n' +
      '1c:\tmtlr    r0\n20:\taddi    r1,r1,16\n24:\tblr\n';
    expect(() => decompile('f', ppc, PPC_MWCC, { prototypes: own(['const char *', 's32 *']) })).toThrow(
      /r4 holds a value and r3 holds none/,
    );
  });
});

// IDO HANDS ITS OWN DESTINATION ON AS A CALLEE'S HIDDEN POINTER
// (`compilerBehaviors.forwardsStructReturnDestination`): `struct S sg(); int f(struct S *p){ *p =
// sg(1); return 0; }` is `jal sg; li a1,1` with a0 never touched, so a gap at a0 is decided only
// where something other than a `ret` reads the call's result. ido7.1's own output for each source.
describe("on O32 (ido7.1), a gap at a0 needs the call's result read", () => {
  const body = (tail: string[]) => [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,20(sp)',
    '8:\tjal\t0 <f>',
    'c:\tli\ta1,1',
    '10:\tlw\tra,20(sp)',
    '14:\taddiu\tsp,sp,24',
    ...tail,
  ];
  const lift = (lines: string[], sym: string, prototypes: Prototypes) =>
    decompile('f', mips(lines), MIPS_IDO, { asmData: jalTo(8, sym), prototypes }).source;
  // `int logv(); int f(const char *s){ return logv(s, 1) + 1; }`
  test('a result the function computes with is a word, and the gap is passed on', () => {
    const passgap = body(['18:\taddiu\tv0,v0,1', '1c:\tjr\tra', '20:\tnop']);
    expect(lift(passgap, 'logv', own(['const char *']))).toContain('return logv(a0, 1) + 1;');
  });
  test('a forwarded struct return refuses, with the own declaration or without a result', () => {
    // `int f(struct S *p){ *p = sg(1); return 0; }`
    const b3 = body(['18:\tmove\tv0,zero', '1c:\tjr\tra', '20:\tnop']);
    expect(() => lift(b3, 'sg', own(['struct S *']))).toThrow(/a1 holds a value and a0 holds none/);
    // `void f(struct S *p){ *p = sg(1); }`: the `ret` reads v0, which is no reader
    const b7 = body(['18:\tjr\tra', '1c:\tnop']);
    expect(() =>
      decompile('f', mips(b7), MIPS_IDO, {
        asmData: jalTo(8, 'sg'),
        prototypes: { f: { params: ['struct S *'], returnsVoid: true } },
      }),
    ).toThrow(/a1 holds a value and a0 holds none/);
    // `int f(const char *s){ return logv(s, 1); }` is the same object, and declines with it
    expect(() => lift(b7, 'logv', own(['const char *']))).toThrow(/a1 holds a value and a0 holds none/);
  });
  // gcc2.7.2kmc copies a struct return through a frame temporary (`addiu a0,sp,16`), so there a
  // returned value only a `ret` reads still decides the gap
  test('…where the compiler copies through a temporary instead, a returned result decides it', () => {
    const pt = [
      '0:\taddiu\tsp,sp,-24',
      '4:\tsw\tra,16(sp)',
      '8:\tjal\t0 <f>',
      'c:\tli\ta1,1',
      '10:\tlw\tra,16(sp)',
      '14:\tjr\tra',
      '18:\taddiu\tsp,sp,24',
    ];
    expect(
      decompile('f', mips(pt), MIPS_GCC, { asmData: jalTo(8, 'logv'), prototypes: own(['const char *']) }).source,
    ).toContain('return logv(a0, 1);');
  });
});

describe('on Thumb (agbcc), a decided gap proves only the register above it', () => {
  const thumb = (name: string, body: string) =>
    `${name}:\n\tpush\t{lr}\n${body}\tadd\tr0, r0, #0x1\n\tpop\t{r1}\n\tbx\tr1\n`;
  // `int g(); int f(int a, int b, int c){ return g(a, 1, 2) + 1; }`
  test('every register counted past it that is proven the same way is an argument', () => {
    const ok3 = thumb('f', '\tmov\tr1, #0x1\n\tmov\tr2, #0x2\n\tbl\tg\n');
    expect(decompile('f', ok3, ARMV4T_AGBCC).source).toContain('return g(a0, 1, 2) + 1;');
  });
  // `int g(); int gp[4]; int gy; int f(int a, int b, int c){ gp[1] = 3; return g(a, -gy) + 1; }`:
  // r2 holds the store's address, which would lift `g(a0, -gy, &gp)`
  test('a store address above it refuses', () => {
    const fa =
      'f:\n\tpush\t{lr}\n\tldr\tr2, .L3\n\tmov\tr1, #0x3\n\tstr\tr1, [r2, #0x4]\n\tldr\tr1, .L3+0x4\n' +
      '\tldr\tr1, [r1]\n\tneg\tr1, r1\n\tbl\tg\n\tadd\tr0, r0, #0x1\n\tpop\t{r1}\n\tbx\tr1\n' +
      '.L4:\n.L3:\n\t.word\tgp\n\t.word\tgy\n';
    expect(() => decompile('f', fa, ARMV4T_AGBCC)).toThrow(/r1 holds a value and r0 holds none/);
  });
  // `int g(); int f(int a, int b, int c){ return g(a, c + 1) + 1; }`: r2 still holds c, read for
  // `c + 1`, which would lift `g(a0, a2 + 1, a2)`
  test('an incoming value read elsewhere above it refuses', () => {
    const fd = thumb('f', '\tadd\tr1, r2, #0x1\n\tbl\tg\n');
    expect(() => decompile('f', fd, ARMV4T_AGBCC)).toThrow(/passes on r0 unchanged under r1, and r2 holds a value/);
  });
  // `int logv(); int f(const char *s){ return logv(s, 1) + 1; }` with `int f(void);` in the context.
  // The entry refuses the gap, and the relift without the bound refuses on it too.
  test('a context entry that gives the gap no parameter refuses through the unbounded relift', () => {
    const pr = thumb('f', '\tmov\tr1, #0x1\n\tbl\tlogv\n');
    expect(decompile('f', pr, ARMV4T_AGBCC).source).toContain('return logv(a0, 1) + 1;');
    expect(() => decompile('f', pr, ARMV4T_AGBCC, { ownContextProto: { params: [], returns: 's32' } })).toThrow(
      /r1 holds a value and r0 holds none/,
    );
  });
});

// A PROOF HIGHER UP THE RUN DECIDES THE GAP (frontend/call-arity.ts `fallbackArgc`):
// argument registers fill in order, so a register proven an argument makes the set ones below it
// arguments too, whatever wrote them, and the gap below them is passed on unchanged.
describe('on Thumb (agbcc), a gap is decided by a proven register past the lowest set one', () => {
  const thumb = (body: string, pool: string[]) =>
    `f:\n\tpush\t{lr}\n${body}\tbl\tg4\n\tmov\tr0, #0x0\n\tpop\t{r1}\n\tbx\tr1\n` +
    `.L4:\n\t.align\t2, 0\n.L3:\n${pool.map((w) => `\t.word\t${w}\n`).join('')}`;
  const loads = '\tldr\tr1, .L3\n\tldr\tr1, [r1]\n\tldr\tr2, .L3+0x4\n\tldr\tr2, [r2]\n';
  const ownX = { ownContextProto: { params: ['u32'], returns: 'u32' } };
  // `void g4(); u32 f(u32 x){ g4(x, gB, gC, 3); return 0; }`, agbcc -O2: r1 and r2 are loads, which
  // prove nothing where a discarded read may land in them, and r3's 3, which only the call reads,
  // proves four words
  test("a constant only the call reads, above loads, passes the gap's own incoming value on", () => {
    const fk = thumb(`${loads}\tmov\tr3, #0x3\n`, ['gB', 'gC']);
    expect(decompile('f', fk, ARMV4T_AGBCC, ownX).source).toContain('g4(a0, gB, gC, 3);');
    expect(decompile('f', fk, ARMV4T_AGBCC).source).toContain('g4(a0, gB, gC, 3);');
  });
  // `g4(x, gB, gC, gZ)`: every register above the gap is a load, and none proves anything
  test('a load at the top refuses', () => {
    const frd = thumb(`${loads}\tldr\tr3, .L3+0x8\n\tldr\tr3, [r3]\n`, ['gB', 'gC', 'gZ']);
    expect(() => decompile('f', frd, ARMV4T_AGBCC, ownX)).toThrow(/r1 holds a value and r0 holds none/);
  });
  // a constant something else reads is not the call's alone: `gC[1] = 3; g4(x, gB, gC)` with
  // `u32 *gC` may leave the store's 3 in r3 (the sole-reader obligation the proof defers)
  test('a constant something else reads refuses', () => {
    const fst2 = thumb(`${loads}\tmov\tr3, #0x3\n\tstr\tr3, [r2, #0x4]\n`, ['gB', 'gC']);
    expect(() => decompile('f', fst2, ARMV4T_AGBCC, ownX)).toThrow(/r1 holds a value and r0 holds none/);
  });
  // `t = gB * 3; gZ = t; g4(x, t, gC, 3)`, agbcc -O2: the store also reads r1's t, so t proves
  // nothing on its own, but r3's 3 makes it an argument by in-order fill. Only the proof that decides
  // the gap owes a sole reader. `t = gB + 9` and `g4(x, t, t, 3)` compile and lift the same way.
  test('a value something else reads is covered by a constant above it', () => {
    const k4 = thumb(
      '\tldr\tr1, .L3\n\tldr\tr2, [r1]\n\tlsl\tr1, r2, #0x1\n\tadd\tr1, r1, r2\n\tldr\tr2, .L3+0x4\n' +
        '\tstr\tr1, [r2]\n\tldr\tr2, .L3+0x8\n\tldr\tr2, [r2]\n\tmov\tr3, #0x3\n',
      ['gB', 'gZ', 'gC'],
    );
    expect(decompile('f', k4, ARMV4T_AGBCC, ownX).source).toContain('g4(a0, v0 * 3, gC, 3);');
    expect(decompile('f', k4, ARMV4T_AGBCC).source).toContain('g4(a0, v0 * 3, gC, 3);');
  });
  // `g4(x, 5, gC, 3)`, agbcc -O2: r3's 3 decides the gap and covers r1's 5 and the load in r2
  test('a load between the gap and a constant above it is covered by the constant', () => {
    const f1 = thumb('\tldr\tr1, .L3\n\tldr\tr2, [r1]\n\tmov\tr1, #0x5\n\tmov\tr3, #0x3\n', ['gC']);
    expect(decompile('f', f1, ARMV4T_AGBCC, ownX).source).toContain('g4(a0, 5, gC, 3);');
    expect(decompile('f', f1, ARMV4T_AGBCC).source).toContain('g4(a0, 5, gC, 3);');
    // `g4(x, 5, gC, gZ)`: nothing above the load proves it, and its own refusal names it
    const f2 = thumb('\tldr\tr1, .L3\n\tldr\tr2, [r1]\n\tldr\tr3, .L3+0x4\n\tldr\tr3, [r3]\n\tmov\tr1, #0x5\n', [
      'gC',
      'gZ',
    ]);
    expect(() => decompile('f', f2, ARMV4T_AGBCC, ownX)).toThrow(
      /passes on r0 unchanged under r1, and r2 holds a value/,
    );
  });
});

// On O32 an 8-byte argument aligned to an even word skips the odd one, so `g(x, double d)` leaves a1
// empty under a2:a3, a hole a discarded read may fill. No set register in between is then an
// argument by in-order fill where a1 is one of them, and a gap that holds a1 is the skip's own case
// unless the proven register sits right above it, so a gap a higher proof decides on Thumb refuses.
describe('on O32 (gcc2.7.2kmc), a proof past the lowest set register decides nothing', () => {
  // `int g(); int f(int a, int *q, int *p){ return g(a, *q, *p, 3) + 1; }`
  test('a0 below loads in a1/a2 and a constant in a3 refuses', () => {
    const lines = [
      '0:\taddiu\tsp,sp,-24',
      '4:\tsw\tra,16(sp)',
      '8:\tlw\ta1,0(a1)',
      'c:\tlw\ta2,0(a2)',
      '10:\tjal\t0 <f>',
      '14:\tli\ta3,3',
      '18:\tlw\tra,16(sp)',
      '1c:\taddiu\tv0,v0,1',
      '20:\tjr\tra',
      '24:\taddiu\tsp,sp,24',
    ];
    expect(() =>
      decompile('f', mips(lines), MIPS_GCC, { asmData: jalTo(0x10, 'g'), prototypes: own(['s32', 's32 *', 's32 *']) }),
    ).toThrow(/a1 holds a value and a0 holds none/);
  });
  // `int g(); int f(int a, int b, int *p){ return g(a + 1, b, *p, 3) + 1; }`: a1 is also the odd
  // word an 8-byte argument skips, and a2 is not the register above it
  test('a1 below a load in a2 and a constant in a3 refuses', () => {
    const lines = [
      '0:\taddiu\tsp,sp,-24',
      '4:\tsw\tra,16(sp)',
      '8:\taddiu\ta0,a0,1',
      'c:\tlw\ta2,0(a2)',
      '10:\tjal\t0 <f>',
      '14:\tli\ta3,3',
      '18:\tlw\tra,16(sp)',
      '1c:\taddiu\tv0,v0,1',
      '20:\tjr\tra',
      '24:\taddiu\tsp,sp,24',
    ];
    expect(() =>
      decompile('f', mips(lines), MIPS_GCC, { asmData: jalTo(0x10, 'g'), prototypes: own(['s32', 's32', 's32 *']) }),
    ).toThrow(/a2 holds a value and a1 holds none/);
  });
});

// A CALLEE WHOSE BODY IS IN THE SAME INPUT BOUNDS WHAT IT READS (frontend/callee-body.ts), and so
// answers a question about a register at or past that bound, never one below it.
describe('on Thumb (agbcc), a callee body in the same input bounds the arity guess', () => {
  // `u8 rnd(); void jt_rndsame(s32 i){ switch (i) { case 0: gH = 5; gA = rnd(); break; … } }`, the
  // agbcc output of synthetic:jt_rndsame:agbcc: case 0 leaves its store's 5 in r0 at `bl rnd`
  const rnd = '\t.thumb_func\nrnd:\n\tldr\tr0, .L3\n\tldrb\tr0, [r0]\n\tbx\tlr\n\t.align\t2, 0\n.L3:\n\t.word\tgR\n';
  const caller =
    '\t.thumb_func\njt_rndsame:\n\tpush\t{r4, lr}\n\tcmp\tr0, #0x6\n\tbhi\t.L6\n\tlsl\tr0, r0, #0x2\n' +
    '\tldr\tr1, .L17\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n\t.align\t2, 0\n.L17:\n\t.word\t.L14\n' +
    '\t.align\t2, 0\n.L14:\n\t.word\t.L7\n\t.word\t.L8\n\t.word\t.L9\n\t.word\t.L10\n\t.word\t.L11\n\t.word\t.L12\n' +
    '\t.word\t.L13\n.L7:\n\tldr\tr1, .L19\n\tmov\tr0, #0x5\n\tstrh\tr0, [r1]\n\tbl\trnd\n\tldr\tr1, .L19+0x4\n' +
    '\tb\t.L16\n\t.align\t2, 0\n.L19:\n\t.word\tgH\n\t.word\tgA\n.L8:\n\tldr\tr1, .L21\n\tmov\tr0, #0x1\n\tb\t.L16\n' +
    '\t.align\t2, 0\n.L21:\n\t.word\tgB\n.L9:\n\tldr\tr4, .L23\n\tbl\trnd\n\tmov\tr1, #0x3\n\tand\tr1, r1, r0\n' +
    '\tstrb\tr1, [r4]\n\tb\t.L6\n\t.align\t2, 0\n.L23:\n\t.word\tgA\n.L10:\n\tldr\tr1, .L25\n\tmov\tr0, #0x7\n' +
    '\tb\t.L16\n\t.align\t2, 0\n.L25:\n\t.word\tgC\n.L11:\n\tbl\trnd\n\tldr\tr1, .L27\n\tb\t.L16\n\t.align\t2, 0\n' +
    '.L27:\n\t.word\tgB\n.L12:\n\tldr\tr1, .L29\n\tmov\tr0, #0x9\n\tstrh\tr0, [r1]\n\tb\t.L6\n\t.align\t2, 0\n' +
    '.L29:\n\t.word\tgH\n.L13:\n\tbl\trnd\n\tldr\tr1, .L31\n.L16:\n\tstrb\tr0, [r1]\n.L6:\n\tpop\t{r4}\n\tpop\t{r0}\n' +
    '\tbx\tr0\n\t.align\t2, 0\n.L31:\n\t.word\tgC\n';
  const prototypes: Prototypes = { jt_rndsame: { returnsVoid: true }, rnd: { returns: 'u8' } };
  test('a callee that reads no argument is called with none, in a dispatch the guess would refuse', () => {
    const src = decompile('jt_rndsame', `\t.code\t16\n\t.text\n${rnd}${caller}`, ARMV4T_AGBCC, { prototypes }).source;
    expect(src).toContain('rnd()');
    expect(src).not.toMatch(/rnd\([^)]/);
  });
  test('…and the same caller with no body for it still refuses (synthetic:jt_rndst:agbcc)', () => {
    expect(() => decompile('jt_rndsame', `\t.code\t16\n\t.text\n${caller}`, ARMV4T_AGBCC, { prototypes })).toThrow(
      /has no prototype, and r0, which the count takes, holds a value an effect of its block uses/,
    );
  });
  // a callee reading only r0 (`rd1`), one reading none (`rd0`), and one reading r0 and r1 (`rd2`)
  const rd1 = '\t.thumb_func\nrd1:\n\tadd\tr0, r0, #0x1\n\tbx\tlr\n';
  const rd0 = '\t.thumb_func\nrd0:\n\tmov\tr0, #0x1\n\tbx\tlr\n';
  const rd2 = '\t.thumb_func\nrd2:\n\tadd\tr0, r0, r1\n\tbx\tlr\n';
  const f = (body: string) => `\t.thumb_func\nf:\n\tpush\t{lr}\n${body}\tpop\t{r1}\n\tbx\tr1\n`;
  // `reg` holds a 3 that a store to gp, through `addr`, read first
  const stored = (reg: string, callee: string, addr = 'r2') =>
    f(`\tldr\t${addr}, .L3\n\tmov\t${reg}, #0x3\n\tstr\t${reg}, [${addr}]\n\tbl\t${callee}\n`) + '.L3:\n\t.word\tgp\n';
  // The bound is what the callee READS, never what the caller passes: an unused parameter and a
  // K&R call's extra arguments are set up all the same, and decide the gap below them
  test('a register the caller set up for the call alone stays an argument, past the bound too', () => {
    const three = f('\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tmov\tr2, #0x3\n\tbl\trd1\n');
    expect(decompile('f', `${rd1}${three}`, ARMV4T_AGBCC).source).toContain('rd1(1, 2, 3)');
    // `tick(5)` to a body that reads none
    expect(decompile('f', `${rd0}${f('\tmov\tr0, #0x5\n\tbl\trd0\n')}`, ARMV4T_AGBCC).source).toContain('rd0(5)');
    // r1's constant decides the gap below it, with the body as without
    const gap = f('\tmov\tr1, #0x2\n\tbl\trd0\n');
    expect(decompile('f', gap, ARMV4T_AGBCC).source).toContain('rd0(a0, 2)');
    expect(decompile('f', `${rd0}${gap}`, ARMV4T_AGBCC).source).toContain('rd0(a0, 2)');
    // `caller(a, b) { rd1(a, b, 7); }`: the 7 proves r0 and r1 the caller's own, and rd1 reads r0
    expect(decompile('f', `${rd1}${f('\tmov\tr2, #0x7\n\tbl\trd1\n')}`, ARMV4T_AGBCC).source).toContain(
      'rd1(a0, a1, 7)',
    );
  });
  test('past the bound, a value something else read first is no argument', () => {
    // `gp = 3; rd0();` leaves the store's 3 in r0
    expect(decompile('f', stored('r0', 'rd0', 'r1'), ARMV4T_AGBCC).source).toContain('rd0(3, &gp)');
    expect(decompile('f', `${rd0}${stored('r0', 'rd0', 'r1')}`, ARMV4T_AGBCC).source).toContain('rd0()');
    // …and a gap past the bound under one stops the count below the gap, where it refuses unbounded
    expect(() => decompile('f', stored('r1', 'rd0'), ARMV4T_AGBCC)).toThrow(/r1 holds a value and r0 holds none/);
    expect(decompile('f', `${rd0}${stored('r1', 'rd0')}`, ARMV4T_AGBCC).source).toContain('rd0()');
  });
  // `*p = 5; rd2(1, 2); return *p;` with p a frame object: the store leaves its 5 in r2 and the
  // frame address in r3. Past rd2's bound the leftover 5 stops the count, and r3 above it, which
  // may hold a frame address, is no argument of a callee that never reads r3, so it is not asked
  test('a frame address past the bound is not asked as one the count left out', () => {
    const fr =
      '\t.thumb_func\nf:\n\tpush\t{lr}\n\tsub\tsp, #0x4\n\tmov\tr3, sp\n\tmov\tr2, #0x5\n\tstr\tr2, [r3]\n' +
      '\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tbl\trd2\n\tldr\tr0, [sp]\n\tadd\tsp, #0x4\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(decompile('f', fr, ARMV4T_AGBCC).source).toContain('rd2(1, 2, 5, sp0)');
    expect(decompile('f', `${rd2}${fr}`, ARMV4T_AGBCC).source).toContain('    rd2(1, 2);\n');
  });
  // `int g4(int, int, int, int); int un(); int f(int a, int b, int c, int d) { g4(a, b, c, d); return
  // un(a, b, c, d); }`, un reading only a: agbcc copies the arguments back from their callee-saved
  // homes for the second call. The copy names the same values g4 read, and it is still a write made
  // for this call alone, so past the bound it stays an argument, as with no body
  test('a copy made for the call is an argument past the bound, though an earlier call read its value', () => {
    const fwd = (callee: string) =>
      '\t.thumb_func\nf:\n\tpush\t{r4, r5, r6, r7, lr}\n\tadd\tr4, r0, #0\n\tadd\tr5, r1, #0\n' +
      '\tadd\tr6, r2, #0\n\tadd\tr7, r3, #0\n\tbl\tg4\n\tadd\tr0, r4, #0\n\tadd\tr1, r5, #0\n' +
      `\tadd\tr2, r6, #0\n\tadd\tr3, r7, #0\n\tbl\t${callee}\n\tpop\t{r4, r5, r6, r7}\n\tpop\t{r1}\n\tbx\tr1\n`;
    const g4: Prototypes = { g4: { params: 4, returnsVoid: true } };
    for (const [callee, body] of [
      ['rd1', rd1],
      ['rd0', rd0],
    ]) {
      expect(decompile('f', fwd(callee), ARMV4T_AGBCC, { prototypes: g4 }).source).toContain(
        `${callee}(a0, a1, a2, a3)`,
      );
      expect(decompile('f', `${body}${fwd(callee)}`, ARMV4T_AGBCC, { prototypes: g4 }).source).toContain(
        `${callee}(a0, a1, a2, a3)`,
      );
    }
  });
  // `g2(a, b); if (r) rd0(a, b); else rd0(1, 2);` with the copies for the call in each arm: a write
  // made for the call in a predecessor, whose value an earlier call read, is still an argument
  test('a copy made for the call in a predecessor block stays an argument past the bound', () => {
    const arms =
      '\t.thumb_func\nf:\n\tpush\t{r4, r5, lr}\n\tadd\tr4, r0, #0\n\tadd\tr5, r1, #0\n\tbl\tg2\n\tcmp\tr0, #0\n' +
      '\tbeq\t.L2\n\tadd\tr0, r4, #0\n\tadd\tr1, r5, #0\n\tb\t.L3\n.L2:\n\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n.L3:\n' +
      '\tbl\trd0\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n';
    const g2: Prototypes = { g2: { params: 2, returns: 's32' }, f: { params: 2, returnsVoid: true } };
    for (const asm of [arms, `${rd0}${arms}`]) {
      expect(decompile('f', asm, ARMV4T_AGBCC, { prototypes: g2 }).source).toMatch(/rd0\(\w+, \w+\)/);
    }
  });
  // `int f(int a) { rd0(a); return g2(a); }`: agbcc saves the incoming a to r4 for g2 (`add r4, r0,
  // #0`), the same caller bytes as `rd0(); return g2(a);`. The save copy says nothing of the call,
  // so the incoming value stays an argument past the bound; an op reading it first (`a << 3`, kept
  // for g2) used it for something else
  test('an incoming value only a save copy read stays an argument past the bound', () => {
    const save = (between: string) =>
      `\t.thumb_func\nf:\n\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n${between}\tbl\trd0\n\tadd\tr0, r4, #0\n` +
      '\tbl\tg2\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n';
    const g2: Prototypes = { g2: { params: 1, returns: 's32' }, f: { params: 1, returns: 's32' } };
    expect(decompile('f', `${rd0}${save('')}`, ARMV4T_AGBCC, { prototypes: g2 }).source).toContain('rd0(a0);');
    expect(decompile('f', `${rd0}${save('\tlsl\tr4, r4, #0x3\n')}`, ARMV4T_AGBCC, { prototypes: g2 }).source).toContain(
      'rd0();',
    );
  });
  // `gp = 3; gq = rd1(a);` leaves the store's 3 in r1 above r0's a, which rd1 reads: dropping r0
  // would drop the a, so the gap refuses as it does with no body
  test('a gap below the bound refuses whatever lies above it', () => {
    for (const asm of [stored('r1', 'rd1'), `${rd1}${stored('r1', 'rd1')}`]) {
      expect(() => decompile('f', asm, ARMV4T_AGBCC)).toThrow(/r1 holds a value and r0 holds none/);
    }
    expect(() => decompile('f', `${rd2}${stored('r3', 'rd2')}`, ARMV4T_AGBCC)).toThrow(
      /holds a value and r0 holds none/,
    );
  });
  // `void f(int *a) { St *s = gets(); int i; for (i = 0; i < s->n; i++) if (s->list[i * 3] >= 61) {
  // a[0] = 5; a[1] = 7; rd1(cb); return; } }`, compiled: agbcc copies gets' result to r1 (`add r1, r0,
  // #0`) and the loop's loads read it there. The copy is a write this function made, read after,
  // whatever value it copies, so past rd1's bound r1 is what the loop left: `rd1(&cb)`, as the source
  test("a copy of an earlier call's result into another register is a write a read after makes a leftover", () => {
    const f =
      '\t.thumb_func\nf:\n\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tbl\tgets\n\tadd\tr1, r0, #0\n\tmov\tr2, #0x0\n' +
      '\tadd\tr0, r0, #0x5f\n\tldrb\tr0, [r0]\n\tcmp\tr2, r0\n\tbge\t.L6\n\tmov\tr3, #0x0\n.L10:\n' +
      '\tldr\tr0, [r1, #0x10]\n\tadd\tr0, r3, r0\n\tldr\tr0, [r0]\n\tcmp\tr0, #0x3c\n\tble\t.L9\n' +
      '\tmov\tr0, #0x5\n\tstr\tr0, [r4]\n\tmov\tr0, #0x7\n\tstr\tr0, [r4, #0x4]\n\tldr\tr0, .L13\n\tbl\trd1\n' +
      '\tb\t.L6\n\t.align\t2, 0\n.L13:\n\t.word\tcb\n.L9:\n\tadd\tr3, r3, #0xc\n\tadd\tr2, r2, #0x1\n' +
      '\tadd\tr0, r1, #0\n\tadd\tr0, r0, #0x5f\n\tldrb\tr0, [r0]\n\tcmp\tr2, r0\n\tblt\t.L10\n.L6:\n' +
      '\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';
    const rd1 = '\t.thumb_func\nrd1:\n\tldr\tr0, [r0]\n\tbx\tlr\n';
    const protos: Prototypes = { gets: { params: [], returns: 's32' }, f: { params: 1, returnsVoid: true } };
    const src = decompile('f', `${rd1}${f}`, ARMV4T_AGBCC, { prototypes: protos }).source;
    expect(src).toMatch(/rd1\([^,)]+\);/);
  });
  // synthetic:jt_rndjoin:agbcc, `u8 rnd(); void jt_rndjoin(u8 i) { u8 j = i + 0xde; switch
  // (gE[i].kind) { … case 4: switch (j) { case 0: gE[i].x = 0x44; break; … } gE[i].y = rnd() * 10;
  // break; } }`: agbcc's case CSE moves each inner case's `i << 3` from r0 to r5 at the cases' join
  // (`add r5, r0, #0`), and the inner switch's default edge brings the outer dispatch's marker in r0
  // to `bl rnd`. The copy read the r0 the cases wrote, so past rnd's bound it is no argument
  test('a write a copy read before the call is a leftover, though the copy lowers to no op', () => {
    const join =
      'jt_rndjoin:\n\tpush\t{r4, r5, lr}\n\tlsl\tr0, r0, #0x18\n\tlsr\tr4, r0, #0x18\n\tmov\tr1, #0xde\n' +
      '\tlsl\tr1, r1, #0x18\n\tadd\tr0, r0, r1\n\tlsr\tr3, r0, #0x18\n\tldr\tr1, .L23\n' +
      '\tlsl\tr0, r4, #0x3\n\tsub\tr0, r0, r4\n\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r1\n' +
      '\tldrb\tr0, [r0, #0xf]\n\tadd\tr2, r1, #0\n\tcmp\tr0, #0x4\n\tbhi\t.L6\t@cond_branch\n' +
      '\tlsl\tr0, r0, #0x2\n\tldr\tr1, .L23+0x4\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n' +
      '\t.align\t2, 0\n.L23:\n\t.word\tgE\n\t.word\t.L20\n\t.align\t2, 0\n\t.align\t2, 0\n.L20:\n' +
      '\t.word\t.L7\n\t.word\t.L8\n\t.word\t.L9\n\t.word\t.L10\n\t.word\t.L11\n.L7:\n\tlsl\tr0, r4, #0x3\n' +
      '\tsub\tr0, r0, r4\n\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r2\n\tmov\tr1, #0x2\n\tstrb\tr1, [r0, #0xf]\n' +
      '\tb\t.L6\n.L8:\n\tlsl\tr0, r4, #0x3\n\tsub\tr0, r0, r4\n\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r2\n' +
      '\tmov\tr1, #0x7\n\tstrb\tr1, [r0, #0xf]\n\tb\t.L6\n.L9:\n\tlsl\tr0, r4, #0x3\n\tsub\tr0, r0, r4\n' +
      '\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r2\n\tmov\tr1, #0x9\n\tstrb\tr1, [r0, #0xf]\n\tb\t.L6\n.L10:\n' +
      '\tlsl\tr0, r4, #0x3\n\tsub\tr0, r0, r4\n\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r2\n\tmov\tr1, #0x7\n' +
      '\tstrh\tr1, [r0]\n\tb\t.L6\n.L11:\n\tlsl\tr5, r4, #0x3\n\tcmp\tr3, #0x4\n\tbhi\t.L12\t@cond_branch\n' +
      '\tlsl\tr0, r3, #0x2\n\tldr\tr1, .L25\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n' +
      '\t.align\t2, 0\n.L25:\n\t.word\t.L18\n\t.align\t2, 0\n\t.align\t2, 0\n.L18:\n\t.word\t.L13\n' +
      '\t.word\t.L14\n\t.word\t.L15\n\t.word\t.L16\n\t.word\t.L17\n.L13:\n\tlsl\tr0, r4, #0x3\n' +
      '\tsub\tr1, r0, r4\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tmov\tr2, #0x44\n\tb\t.L22\n.L14:\n' +
      '\tlsl\tr0, r4, #0x3\n\tsub\tr1, r0, r4\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tmov\tr2, #0x88\n' +
      '\tlsl\tr2, r2, #0x1\n\tb\t.L22\n.L15:\n\tlsl\tr0, r4, #0x3\n\tsub\tr1, r0, r4\n\tlsl\tr1, r1, #0x2\n' +
      '\tadd\tr1, r1, r2\n\tmov\tr2, #0xcc\n\tb\t.L22\n.L16:\n\tlsl\tr0, r4, #0x3\n\tsub\tr1, r0, r4\n' +
      '\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tmov\tr2, #0xaa\n\tlsl\tr2, r2, #0x1\n\tb\t.L22\n.L17:\n' +
      '\tlsl\tr0, r4, #0x3\n\tsub\tr1, r0, r4\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tmov\tr2, #0x88\n' +
      '.L22:\n\tstrh\tr2, [r1]\n\tadd\tr5, r0, #0\n.L12:\n\tbl\trnd\n\tldr\tr1, .L27\n\tsub\tr2, r5, r4\n' +
      '\tlsl\tr2, r2, #0x2\n\tadd\tr2, r2, r1\n\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n' +
      '\tlsl\tr1, r0, #0x2\n\tadd\tr1, r1, r0\n\tlsl\tr1, r1, #0x1\n\tstrh\tr1, [r2, #0x2]\n.L6:\n' +
      '\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n\t.align\t2, 0\n.L27:\n\t.word\tgE\n';
    const protos: Prototypes = { jt_rndjoin: { params: ['u8'], returnsVoid: true }, rnd: { returns: 'u8' } };
    const src = decompile('jt_rndjoin', `\t.code\t16\n\t.text\n${rnd}\t.thumb_func\n${join}`, ARMV4T_AGBCC, {
      prototypes: protos,
    }).source;
    expect(src).toContain('rnd()');
    expect(src).not.toMatch(/rnd\([^)]/);
    // synthetic:jt_rndjoinst:agbcc: with no body, the marker the default edge brings in r0 is a
    // ceiling (frontend/call-plan.ts `CallSite.marker`), and the call takes none there either
    const bare = decompile('jt_rndjoin', `\t.code\t16\n\t.text\n\t.thumb_func\n${join}`, ARMV4T_AGBCC, {
      prototypes: protos,
    }).source;
    expect(bare).toContain('rnd()');
    expect(bare).not.toMatch(/rnd\([^)]/);
  });
});

// A DISPATCH'S MARKER IS A CEILING ON A GUESSED ARITY where argument words fill in order (frontend/
// call-plan.ts `CallSite.marker`). synthetic:jt_mark:agbcc, `void cb(); void jt_mark(int i) { switch
// (i) { case 0: gx = 5; cb(); break; … case 2: cb(); break; case 4: gB = 2; cb(); break; … } }`: agbcc
// cross-jumps cases 0, 2 and 4 into one `bl cb` that case 2's dispatch edge enters directly, so on
// that path r0 holds the case's code address and r1 the table's, and no argument of the one call is
// there. With no ceiling the guess reads the marker; the store's 5 that case 0 leaves in r0 is the
// same bytes as `cb(5)` only where nothing proves otherwise.
describe("on Thumb (agbcc), a dispatch's marker in an argument register caps the arity guess", () => {
  const jtMark =
    '\t.code\t16\n\t.text\n\t.thumb_func\n' +
    'jt_mark:\n\tpush\t{lr}\n\tcmp\tr0, #6\n\tbhi\t.L3\t@cond_branch\n\tlsl\tr0, r0, #2\n' +
    '\tldr\tr1, .L15\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n.L16:\n\t.align\t2, 0\n' +
    '.L15:\n\t.word\t.L11\n\t.align\t2, 0\n\t.align\t2, 0\n.L11:\n\t.word\t.L4\n\t.word\t.L5\n' +
    '\t.word\t.L14\n\t.word\t.L7\n\t.word\t.L8\n\t.word\t.L9\n\t.word\t.L10\n.L4:\n\tldr\tr1, .L17\n' +
    '\tmov\tr0, #5\n\tstr\tr0, [r1]\n.L14:\n\tbl\tcb\n\tb\t.L3\n.L18:\n\t.align\t2, 0\n.L17:\n' +
    '\t.word\tgx\n.L5:\n\tldr\tr1, .L19\n\tmov\tr0, #1\n\tstrb\tr0, [r1]\n\tb\t.L3\n.L20:\n' +
    '\t.align\t2, 0\n.L19:\n\t.word\tgB\n.L7:\n\tldr\tr1, .L21\n\tmov\tr0, #7\n\tstrb\tr0, [r1]\n' +
    '\tb\t.L3\n.L22:\n\t.align\t2, 0\n.L21:\n\t.word\tgC\n.L8:\n\tldr\tr1, .L23\n\tmov\tr0, #2\n' +
    '\tstrb\tr0, [r1]\n\tb\t.L14\n.L24:\n\t.align\t2, 0\n.L23:\n\t.word\tgB\n.L9:\n\tldr\tr1, .L25\n' +
    '\tmov\tr0, #9\n\tstrh\tr0, [r1]\n\tb\t.L3\n.L26:\n\t.align\t2, 0\n.L25:\n\t.word\tgH\n.L10:\n' +
    '\tbl\tcb\n.L3:\n\tpop\t{r0}\n\tbx\tr0\n';
  const prototypes: Prototypes = { jt_mark: { params: ['s32'], returnsVoid: true }, cb: { returnsVoid: true } };
  test('a cross-jumped call the dispatch enters takes no argument at or above the marker', () => {
    const src = decompile('jt_mark', jtMark, ARMV4T_AGBCC, { prototypes }).source;
    expect(src).toContain('cb()');
    expect(src).not.toMatch(/cb\([^)]/);
  });
  test('…on an ABI with holes, the marker caps the guess in a register the ABI never skips', () => {
    // an aligned pair skips only odd words (O32 a1, PowerPC r4): r0 is filled under any filled register
    const src = decompile('jt_mark', jtMark, { ...ARMV4T_AGBCC, evenWordAlignedArgs: true }, { prototypes }).source;
    expect(src).toContain('cb()');
    expect(src).not.toMatch(/cb\([^)]/);
  });
  test('…and in one a leading float may leave empty, it caps nothing, so the marker is read and refuses', () => {
    const fpu = { argRegs: ['f0'], returnReg: 'f0', slots: 'leading' as const, calleeSaved: [], callerSaved: ['f0'] };
    expect(() => decompile('jt_mark', jtMark, { ...ARMV4T_AGBCC, fpu }, { prototypes })).toThrow(
      /a case of the elided jump table reads r0/,
    );
  });
  // the call block sets r0 up on every path, so only r1's table address is a marker. A leading float
  // slot may take a double, shadowing r0 AND r1 under an integer in r2 (`floatShadowed`): r1 may be
  // that hole, so it caps nothing, where capping it would drop every word above it
  const set3 = jtMark.replace('.L14:\n\tbl\tcb\n', '.L14:\n\tmov\tr0, #3\n\tbl\tcb\n');
  test('…a register a leading double shadows past the first word caps nothing either', () => {
    expect(decompile('jt_mark', set3, ARMV4T_AGBCC, { prototypes }).source).toContain('cb(3)');
    const fpu = { argRegs: ['f0'], returnReg: 'f0', slots: 'leading' as const, calleeSaved: [], callerSaved: ['f0'] };
    expect(() => decompile('jt_mark', set3, { ...ARMV4T_AGBCC, fpu }, { prototypes })).toThrow(
      /a case of the elided jump table reads r1/,
    );
  });
});

// A MARKER ONLY A PATH THROUGH A BLOCK NOT FILLED YET BRINGS caps nothing: the block may write the
// register on its way to the call (frontend/ssa.ts `holdsValueOnFilledPaths`). agbcc, `void m6(int i,
// int a) { int n; switch (i) { case 0: gx = a; goto M; case 1: n = a; L: g(7, n); gy = a; break; case 2:
// M: n = a + 3; goto L; case 3: … } }`: case 2's block, which writes r1 with a + 3 and branches to the
// call, is laid out after it, and case 0 (r1 still the table base) branches into case 2. Every path into
// `bl g` writes r1, so the marker is no value any path brings, and `g(7)` would drop n. m7 is the same
// source with case 2's block laid out before the call's.
describe('on Thumb (agbcc), a marker ceiling asks only the blocks filled so far', () => {
  const head = '\t.code\t16\n\t.text\n\t.thumb_func\n';
  const m6 =
    'm6:\n\tpush\t{r4, lr}\n\tadd\tr4, r1, #0\n\tcmp\tr0, #0x5\n\tbhi\t.L3\t@cond_branch\n' +
    '\tlsl\tr0, r0, #0x2\n\tldr\tr1, .L15\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n' +
    '.L16:\n\t.align\t2, 0\n.L15:\n\t.word\t.L12\n\t.align\t2, 0\n\t.align\t2, 0\n.L12:\n' +
    '\t.word\t.L4\n\t.word\t.L6\n\t.word\t.L5\n\t.word\t.L9\n\t.word\t.L10\n\t.word\t.L11\n.L4:\n' +
    '\tldr\tr0, .L17\n\tstr\tr4, [r0]\n\tb\t.L5\n.L18:\n\t.align\t2, 0\n.L17:\n\t.word\tgx\n' +
    '.L6:\n\tadd\tr1, r4, #0\n.L7:\n\tmov\tr0, #0x7\n\tbl\tg\n\tldr\tr0, .L19\n\tstr\tr4, [r0]\n' +
    '\tb\t.L3\n.L20:\n\t.align\t2, 0\n.L19:\n\t.word\tgy\n.L5:\n\tadd\tr1, r4, #0x3\n\tb\t.L7\n' +
    '.L9:\n\tldr\tr1, .L21\n\tmov\tr0, #0x3\n\tb\t.L14\n.L22:\n\t.align\t2, 0\n.L21:\n' +
    '\t.word\tgy\n.L10:\n\tldr\tr1, .L23\n\tmov\tr0, #0x4\n\tb\t.L14\n.L24:\n\t.align\t2, 0\n' +
    '.L23:\n\t.word\tgz\n.L11:\n\tldr\tr1, .L25\n\tmov\tr0, #0x9\n.L14:\n\tstr\tr0, [r1]\n.L3:\n' +
    '\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n.L26:\n\t.align\t2, 0\n.L25:\n\t.word\tgx\n\n';
  const m7 =
    'm7:\n\tpush\t{r4, lr}\n\tadd\tr4, r1, #0\n\tcmp\tr0, #0x5\n\tbhi\t.L3\t@cond_branch\n' +
    '\tlsl\tr0, r0, #0x2\n\tldr\tr1, .L15\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n' +
    '.L16:\n\t.align\t2, 0\n.L15:\n\t.word\t.L12\n\t.align\t2, 0\n\t.align\t2, 0\n.L12:\n' +
    '\t.word\t.L4\n\t.word\t.L5\n\t.word\t.L8\n\t.word\t.L9\n\t.word\t.L10\n\t.word\t.L11\n.L4:\n' +
    '\tldr\tr0, .L17\n\tstr\tr4, [r0]\n.L5:\n\tadd\tr1, r4, #0x3\n\tb\t.L7\n.L18:\n' +
    '\t.align\t2, 0\n.L17:\n\t.word\tgx\n.L8:\n\tadd\tr1, r4, #0\n.L7:\n\tmov\tr0, #0x7\n' +
    '\tbl\tg\n\tldr\tr0, .L19\n\tstr\tr4, [r0]\n\tb\t.L3\n.L20:\n\t.align\t2, 0\n.L19:\n' +
    '\t.word\tgy\n.L9:\n\tldr\tr1, .L21\n\tmov\tr0, #0x3\n\tb\t.L14\n.L22:\n\t.align\t2, 0\n' +
    '.L21:\n\t.word\tgy\n.L10:\n\tldr\tr1, .L23\n\tmov\tr0, #0x4\n\tb\t.L14\n.L24:\n' +
    '\t.align\t2, 0\n.L23:\n\t.word\tgz\n.L11:\n\tldr\tr1, .L25\n\tmov\tr0, #0x9\n.L14:\n' +
    '\tstr\tr0, [r1]\n.L3:\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n.L26:\n\t.align\t2, 0\n.L25:\n' +
    '\t.word\tgx\n\n';
  const protos = (name: string): Prototypes => ({ [name]: { params: ['s32', 's32'], returnsVoid: true } });
  test('a case target laid out after the call writes r1: no ceiling, and the read declines as before', () => {
    expect(() => decompile('m6', head + m6, ARMV4T_AGBCC, { prototypes: protos('m6') })).toThrow(
      /'bl g' in block '\.L7' has no prototype, and r1/,
    );
  });
  test('…and laid out before it, the call keeps n', () => {
    const src = decompile('m7', head + m7, ARMV4T_AGBCC, { prototypes: protos('m7') }).source;
    expect(src).toMatch(/g\(7, v\d+\)/);
    expect(src).not.toMatch(/g\(7\)/);
  });
});

// A KEPT DISPATCH'S DEFAULT EDGE IS NO PATH: its switch is `exhaustive`, and the bounds test's `bhi` is
// the only way into the default (frontend/ssa.ts `holdsValueOnFilledPaths`). agbcc, `void kd(s32 *p,
// s32 x, s32 d, s32 c) { s32 y = x - d; if (c) gOut = d - 37; else switch (d) { case 1: p[0] = 1; break;
// … case 8: p[7] = 8; break; default: g(7, y); break; } switch (d - 37) { … } }`: PRE puts `d - 37` in
// the first dispatch, so it is kept, and its block writes the table's base to r1. `y` is in r1 on the
// bounds test's path into `.L14: mov r0, #7; bl g`, so a ceiling at r1 would lift `g(7)` and drop it.
describe("on Thumb (agbcc), a kept dispatch's never-taken default edge brings no marker", () => {
  const kd =
    '\t.code\t16\n.text\n\t.align\t2, 0\n\t.thumb_func\nkd:\n\tpush\t{r4, r5, lr}\n' +
    '\tadd\tr5, r0, #0\n\tadd\tr4, r2, #0\n\tsub\tr1, r1, r4\n\tcmp\tr3, #0\n' +
    '\tbeq\t.L3\t@cond_branch\n\tldr\tr1, .L28\n\tadd\tr0, r4, #0\n\tsub\tr0, r0, #0x25\n' +
    '\tstr\tr0, [r1]\n\tadd\tr2, r0, #0\n\tb\t.L4\n.L29:\n\t.align\t2, 0\n.L28:\n\t.word\tgOut\n' +
    '.L3:\n\tsub\tr0, r4, #0x1\n\tcmp\tr0, #0x7\n\tbhi\t.L14\t@cond_branch\n\tlsl\tr0, r0, #0x2\n' +
    '\tldr\tr1, .L30\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tadd\tr2, r4, #0\n' +
    '\tsub\tr2, r2, #0x25\n\tmov\tpc, r0\n.L31:\n\t.align\t2, 0\n.L30:\n\t.word\t.L15\n' +
    '\t.align\t2, 0\n\t.align\t2, 0\n.L15:\n\t.word\t.L6\n\t.word\t.L7\n\t.word\t.L8\n' +
    '\t.word\t.L4\n\t.word\t.L10\n\t.word\t.L11\n\t.word\t.L12\n\t.word\t.L13\n.L6:\n' +
    '\tmov\tr0, #0x1\n\tstr\tr0, [r5]\n\tb\t.L27\n.L7:\n\tmov\tr0, #0x2\n\tstr\tr0, [r5, #0x4]\n' +
    '\tb\t.L27\n.L8:\n\tmov\tr0, #0x3\n\tstr\tr0, [r5, #0x8]\n\tb\t.L27\n.L10:\n\tmov\tr0, #0x5\n' +
    '\tstr\tr0, [r5, #0x10]\n\tb\t.L27\n.L11:\n\tmov\tr0, #0x6\n\tstr\tr0, [r5, #0x14]\n' +
    '\tb\t.L27\n.L12:\n\tmov\tr0, #0x7\n\tstr\tr0, [r5, #0x18]\n\tb\t.L27\n.L13:\n' +
    '\tmov\tr0, #0x8\n\tstr\tr0, [r5, #0x1c]\n\tb\t.L27\n.L14:\n\tmov\tr0, #0x7\n\tbl\tg\n.L27:\n' +
    '\tadd\tr2, r4, #0\n\tsub\tr2, r2, #0x25\n.L4:\n\tcmp\tr2, #0x7\n\tbhi\t.L16\t@cond_branch\n' +
    '\tlsl\tr0, r2, #0x2\n\tldr\tr1, .L32\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n\tmov\tpc, r0\n' +
    '.L33:\n\t.align\t2, 0\n.L32:\n\t.word\t.L25\n\t.align\t2, 0\n\t.align\t2, 0\n.L25:\n' +
    '\t.word\t.L17\n\t.word\t.L18\n\t.word\t.L19\n\t.word\t.L20\n\t.word\t.L21\n\t.word\t.L22\n' +
    '\t.word\t.L23\n\t.word\t.L24\n.L17:\n\tmov\tr0, #0x1\n\tstr\tr0, [r5, #0x24]\n\tb\t.L16\n' +
    '.L18:\n\tmov\tr0, #0x2\n\tstr\tr0, [r5, #0x28]\n\tb\t.L16\n.L19:\n\tmov\tr0, #0x3\n' +
    '\tstr\tr0, [r5, #0x2c]\n\tb\t.L16\n.L20:\n\tmov\tr0, #0x4\n\tstr\tr0, [r5, #0x30]\n' +
    '\tb\t.L16\n.L21:\n\tmov\tr0, #0x5\n\tstr\tr0, [r5, #0x34]\n\tb\t.L16\n.L22:\n' +
    '\tmov\tr0, #0x6\n\tstr\tr0, [r5, #0x38]\n\tb\t.L16\n.L23:\n\tmov\tr0, #0x7\n' +
    '\tstr\tr0, [r5, #0x3c]\n\tb\t.L16\n.L24:\n\tmov\tr0, #0x8\n\tstr\tr0, [r5, #0x40]\n.L16:\n' +
    '\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n.Lfe1:\n\t.size\t f,.Lfe1-f\n\n';
  test("the default arm's call is not capped at the table base the dispatch block left in r1", () => {
    const prototypes: Prototypes = { kd: { params: ['s32 *', 's32', 's32', 's32'], returnsVoid: true } };
    expect(() => decompile('kd', kd, ARMV4T_AGBCC, { prototypes })).toThrow(/a case of the kept jump table reads r1/);
  });
});

// A WRITE ANOTHER BLOCK MADE, ASKED ON O32: whether an instruction read it is asked on every path out
// of it, and the call's own block is not asked (frontend/call-plan.ts `leftover`)
describe('on O32, a write another block made is a leftover where an instruction read it', () => {
  const listing = (body: string) =>
    '\ncorpus.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n' +
    '00000000 <rnd>:\n   0:\tlui\tv0,0x0\n   4:\tjr\tra\n   8:\tlw\tv0,0(v0)\n\n' +
    body;
  const data = (relocs: Array<[number, string, string]>): AsmData => ({
    sections: new Map(),
    relocs: relocs.map(([offset, type, sym]) => ({ section: '.text', offset, type, sym, addend: 0 })),
    symbols: new Map(),
    symbolCount: 0,
    bigEndian: true,
  });
  // `int f(int c, int d) { int t; if (c) t = d + 3; else t = d - 9; rnd(t); return t; }` at ido7.1
  // -O2: each arm computes t into a0, and IDO saves the argument it hands rnd in the jal's delay slot
  // (`sw a0, 28(sp)`). Handed nothing, IDO computes t into v1 instead, so a0 is rnd's argument
  test("ido7.1: a delay-slot save in the call's own block does not make an arm's write a leftover", () => {
    const f =
      '00000018 <f>:\n  18:\taddiu\tsp,sp,-32\n  1c:\tbeqz\ta0,2c <f+0x14>\n  20:\tsw\tra,20(sp)\n' +
      '  24:\tb\t30 <f+0x18>\n  28:\taddiu\ta0,a1,3\n  2c:\taddiu\ta0,a1,-9\n  30:\tjal\t0 <rnd>\n' +
      '  34:\tsw\ta0,28(sp)\n  38:\tlw\tra,20(sp)\n  3c:\tlw\tv0,28(sp)\n  40:\taddiu\tsp,sp,32\n' +
      '  44:\tjr\tra\n  48:\tnop\n';
    const asmData = data([
      [0, 'R_MIPS_HI16', 'gq'],
      [8, 'R_MIPS_LO16', 'gq'],
      [0x30, 'R_MIPS_26', 'rnd'],
    ]);
    const src = decompile('f', listing(f), MIPS_IDO, { asmData, prototypes: own(['s32', 's32']) }).source;
    expect(src).toMatch(/rnd\(\w+\);/);
  });
  // `void f(void) { if (gr == 0) { cr(0, 20); gr = 1; } else if (rnd() == 0) gq = 1; }` at gcc2.7.2
  // -O2: the branch's delay slot sets a0 for cr (`bnez v0, L; move a0, zero`), so on the path to rnd
  // the 0 reaches it unread, while the other path's call read it
  test("gcc2.7.2: a write a sibling path's call read is a leftover", () => {
    const f =
      '00000018 <f>:\n  18:\taddiu\tsp,sp,-24\n  1c:\tsw\tra,16(sp)\n  20:\tlui\tv0,0x0\n' +
      '  24:\tlw\tv0,0(v0)\n  28:\tbnez\tv0,48 <f+0x30>\n  2c:\tmove\ta0,zero\n  30:\tjal\t0 <rnd>\n' +
      '  34:\tli\ta1,20\n  38:\tli\tv0,1\n  3c:\tlui\tat,0x0\n  40:\tj\t60 <f+0x48>\n  44:\tsw\tv0,0(at)\n' +
      '  48:\tjal\t0 <rnd>\n  4c:\tnop\n  50:\tbnez\tv0,60 <f+0x48>\n  54:\tli\tv0,1\n  58:\tlui\tat,0x0\n' +
      '  5c:\tsw\tv0,0(at)\n  60:\tlw\tra,16(sp)\n  64:\tjr\tra\n  68:\taddiu\tsp,sp,24\n';
    const asmData = data([
      [0, 'R_MIPS_HI16', 'gq'],
      [8, 'R_MIPS_LO16', 'gq'],
      [0x20, 'R_MIPS_HI16', 'gr'],
      [0x24, 'R_MIPS_LO16', 'gr'],
      [0x30, 'R_MIPS_26', 'cr'],
      [0x3c, 'R_MIPS_HI16', 'gr'],
      [0x44, 'R_MIPS_LO16', 'gr'],
      [0x48, 'R_MIPS_26', 'rnd'],
      [0x58, 'R_MIPS_HI16', 'gq'],
      [0x5c, 'R_MIPS_LO16', 'gq'],
    ]);
    const prototypes: Prototypes = { f: { params: [], returnsVoid: true } };
    const src = decompile('f', listing(f), MIPS_GCC, { asmData, prototypes }).source;
    expect(src).toContain('cr(0, 20)');
    expect(src).toContain('rnd()');
  });
  // af mCPk_PakPrivateLoad at ido7.1, the real function: `move a3, v0` keeps ld's result r, saved
  // across chk's call and reloaded (`lw a3, 28(sp)`) on the path to mem_copy, which reads three words.
  // The result was the callee's, not written for mem_copy, and the function read it (`bne v0, v1`):
  // past the bound a3 is no argument, `mem_copy(d, s, 3024)` as the source
  test('ido7.1: a result kept across a call and reloaded is no argument past the bound', () => {
    const bodies =
      '00000010 <mem_copy>:\n  10:\tlbu\tt0,0(a1)\n  14:\tsb\tt0,0(a0)\n  18:\taddiu\ta2,a2,-1\n' +
      '  1c:\tjr\tra\n  20:\tnop\n\n00000024 <mPr_CheckPrivate>:\n  24:\tlw\tv0,0(a0)\n  28:\tjr\tra\n' +
      '  2c:\tnop\n\n';
    const f =
      '00000040 <f>:\n  40:\taddiu\tsp,sp,-32\n  44:\tsw\tra,20(sp)\n  48:\tsw\ta0,32(sp)\n' +
      '  4c:\tsw\ta1,36(sp)\n  50:\tsw\ta2,40(sp)\n  54:\tlw\ta0,40(sp)\n  58:\tjal\t0 <rnd>\n' +
      '  5c:\tmove\ta1,zero\n  60:\tlui\ta1,0x0\n  64:\taddiu\ta1,a1,0\n  68:\tjal\t0 <rnd>\n' +
      '  6c:\tlw\ta0,40(sp)\n  70:\tli\tv1,1\n  74:\tbne\tv0,v1,84 <f+0x44>\n' +
      '  78:\tmove\ta3,v0\n  7c:\tlui\tat,0x0\n  80:\tsw\tv1,4612(at)\n' +
      '  84:\tbne\tv0,v1,e0 <f+0xa0>\n  88:\tlui\ta0,0x0\n  8c:\taddiu\ta0,a0,8\n' +
      '  90:\tjal\t0 <rnd>\n  94:\tsw\ta3,28(sp)\n  98:\tli\tv1,1\n' +
      '  9c:\tbne\tv0,v1,d8 <f+0x98>\n  a0:\tlw\ta3,28(sp)\n  a4:\tlui\ta1,0x0\n' +
      '  a8:\taddiu\ta1,a1,8\n  ac:\tlw\ta0,32(sp)\n  b0:\tli\ta2,3024\n  b4:\tjal\t0 <rnd>\n' +
      '  b8:\tsw\ta3,28(sp)\n  bc:\tlui\ta1,0x0\n  c0:\taddiu\ta1,a1,3032\n' +
      '  c4:\tlw\ta0,36(sp)\n  c8:\tjal\t0 <rnd>\n  cc:\tli\ta2,1320\n  d0:\tb\te4 <f+0xa4>\n' +
      '  d4:\tlw\ta3,28(sp)\n  d8:\tb\te4 <f+0xa4>\n  dc:\tmove\ta3,zero\n' +
      '  e0:\tmove\ta3,zero\n  e4:\tmove\tv0,a3\n  e8:\tlw\tra,20(sp)\n  ec:\taddiu\tsp,sp,32\n' +
      '  f0:\tjr\tra\n  f4:\tnop\n';
    const asmData = data([
      [0x58, 'R_MIPS_26', 'mCPk_SetForestPakState'],
      [0x60, 'R_MIPS_HI16', 'l_pak_ctrl'],
      [0x64, 'R_MIPS_LO16', 'l_pak_ctrl'],
      [0x68, 'R_MIPS_26', 'func_800792FC_jp'],
      [0x7c, 'R_MIPS_HI16', 'l_pak_ctrl'],
      [0x80, 'R_MIPS_LO16', 'l_pak_ctrl'],
      [0x88, 'R_MIPS_HI16', 'l_pak_ctrl'],
      [0x8c, 'R_MIPS_LO16', 'l_pak_ctrl'],
      [0x90, 'R_MIPS_26', 'mPr_CheckPrivate'],
      [0xa4, 'R_MIPS_HI16', 'l_pak_ctrl'],
      [0xa8, 'R_MIPS_LO16', 'l_pak_ctrl'],
      [0xb4, 'R_MIPS_26', 'mem_copy'],
      [0xbc, 'R_MIPS_HI16', 'l_pak_ctrl'],
      [0xc0, 'R_MIPS_LO16', 'l_pak_ctrl'],
      [0xc8, 'R_MIPS_26', 'mem_copy'],
    ]);
    const src = decompile('f', listing(`${bodies}${f}`), MIPS_IDO, {
      asmData,
      prototypes: own(['s32', 's32', 's32']),
    }).source;
    expect(src).toMatch(/mem_copy\([^,]+, [^,]+, 3024\);/);
  });
});
