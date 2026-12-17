// A CALL THROUGH A REGISTER ON POWERPC: `mtctr rN; bctrl` and `mtlr rN; blrl` (frontend/ppc.ts
// `indirectCallee`). Where the address is a word loaded from an object the context declares as a
// function pointer, an array of them or a struct holding one, or a parameter the own declaration
// types as one (frontend/indirect-callee.ts `declaredPointerOf`), the call is planned as that type's
// prototype says (frontend/call-plan.ts `IndirectCallee.declared`) and printed through a cast to it.
// Otherwise its arity is guessed, and lifts only where it is proven (`CallLowering.provesIndirectArity`).
// A C++ virtual dispatch declines.
// Every listing is the compiler's own (mwcc, the row's flags), save those marked hand-edited.
// Toolchain-free.
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { globalsFromContext } from '../src/proto-context';
import { PPC_MWCC } from '../src/target';

// marioparty4 `fn_1_1F14` (mwcc 2.4.2): `for (;;) lbl_1_data_EC[p->unk_48](p);`
const TABLE = [
  '00000388 <fn_1_1F14>:',
  ' 388:\tstwu    r1,-16(r1)',
  ' 38c:\tmflr    r0',
  ' 390:\tstw     r0,20(r1)',
  ' 394:\tstw     r31,12(r1)',
  ' 398:\tbl      398 <fn_1_1F14+0x10>',
  '\t\t\t398: R_PPC_REL24\tHuPrcCurrentGet',
  ' 39c:\tlwz     r31,300(r3)',
  ' 3a0:\tmr      r3,r31',
  ' 3a4:\tlwz     r0,72(r31)',
  ' 3a8:\tslwi    r5,r0,2',
  ' 3ac:\tlis     r4,0',
  '\t\t\t3ae: R_PPC_ADDR16_HA\tlbl_1_data_EC',
  ' 3b0:\taddi    r0,r4,0',
  '\t\t\t3b2: R_PPC_ADDR16_LO\tlbl_1_data_EC',
  ' 3b4:\tadd     r4,r0,r5',
  ' 3b8:\tlwz     r12,0(r4)',
  ' 3bc:\tmtctr   r12',
  ' 3c0:\tbctrl',
  ' 3c4:\tb       3a0 <fn_1_1F14+0x18>',
  '',
].join('\n');
const TABLE_CTX = `
typedef struct M420DllPlayerStruct { char pad[72]; int unk_48; } M420DllPlayerStruct;
typedef void (*M420DllUnkFunc)(M420DllPlayerStruct *);
extern M420DllUnkFunc lbl_1_data_EC[0xC];
`;

// ac-decomp `aBALL_actor_move`'s call (mwcc 2.4.2), cut down: `ball->process_proc(actor, game)`
// right after a call that destroyed r5..r10 and f1..f8, through a member no declaration types.
const MEMBER = [
  '00000000 <mem>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,20(r1)',
  '   c:\tstw     r31,12(r1)',
  '  10:\tmr      r31,r3',
  '  14:\tstw     r30,8(r1)',
  '  18:\tmr      r30,r4',
  '  1c:\tbl      1c <mem+0x1c>',
  '\t\t\t1c: R_PPC_REL24\taBALL_position_move',
  '  20:\tlwz     r12,480(r31)',
  '  24:\tmr      r3,r31',
  '  28:\tmr      r4,r30',
  '  2c:\tmtctr   r12',
  '  30:\tbctrl',
  '  34:\tlwz     r0,20(r1)',
  '  38:\tlwz     r31,12(r1)',
  '  3c:\tlwz     r30,8(r1)',
  '  40:\tmtlr    r0',
  '  44:\taddi    r1,r1,16',
  '  48:\tblr',
  '',
].join('\n');

// mwcc 2.4.2 -O4,p: `extern float (*gFp)(int, float); float fpt(float x) { return gFp(3, x); }`
const FLOATS = [
  '00000000 <fpt>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tlis     r4,0',
  '\t\t\ta: R_PPC_ADDR16_HA\tgFp',
  '   c:\tli      r3,3',
  '  10:\tstw     r0,20(r1)',
  '  14:\tlwz     r12,0(r4)',
  '\t\t\t16: R_PPC_ADDR16_LO\tgFp',
  '  18:\tmtctr   r12',
  '  1c:\tbctrl',
  '  20:\tlwz     r0,20(r1)',
  '  24:\tmtlr    r0',
  '  28:\taddi    r1,r1,16',
  '  2c:\tblr',
  '',
].join('\n');

// pikmin `readByte__6StreamFv` (mwcc 2.3.3): `read(&b, 1)` through the vtable at 4(this).
const VIRTUAL = [
  '00000000 <readByte__6StreamFv>:',
  '   0:\tmflr    r0',
  '   4:\tli      r5,1',
  '   8:\tstw     r0,4(r1)',
  '   c:\tstwu    r1,-16(r1)',
  '  10:\tlwz     r12,4(r3)',
  '  14:\taddi    r4,r1,12',
  '  18:\tlwz     r12,60(r12)',
  '  1c:\tmtlr    r12',
  '  20:\tblrl',
  '  24:\tlbz     r3,12(r1)',
  '  28:\tlwz     r0,20(r1)',
  '  2c:\taddi    r1,r1,16',
  '  30:\tmtlr    r0',
  '  34:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `struct Q { void (*fn)(void); int y; }; extern struct Q *gQ; void qtop(int a) { gw(); gQ->fn(); }`
// loads gQ into r3 and its member through it: `gQ->fn()` and `gQ->fn(gQ)` are these bytes.
const TOP_BASE = [
  '00000000 <qtop>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,20(r1)',
  '   c:\tbl      c <qtop+0xc>',
  '\t\t\tc: R_PPC_REL24\tgw',
  '  10:\tlwz     r3,0(0)',
  '\t\t\t10: R_PPC_EMB_SDA21\tgQ',
  '  14:\tlwz     r12,0(r3)',
  '  18:\tmtctr   r12',
  '  1c:\tbctrl',
  '  20:\tlwz     r0,20(r1)',
  '  24:\tmtlr    r0',
  '  28:\taddi    r1,r1,16',
  '  2c:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `void q2(S *s, int x) { gw(); s->a = s->b * s->c + s->d; s->fn0(); }`, `fn0` taking nothing:
// the product's loads are left in r3/r4, and the guess would count both as arguments.
const AFTER_STORE = [
  '00000000 <q2>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,20(r1)',
  '   c:\tstw     r31,12(r1)',
  '  10:\tmr      r31,r3',
  '  14:\tbl      14 <q2+0x14>',
  '\t\t\t14: R_PPC_REL24\tgw',
  '  18:\tlwz     r3,4(r31)',
  '  1c:\tlwz     r0,8(r31)',
  '  20:\tlwz     r4,12(r31)',
  '  24:\tmullw   r0,r3,r0',
  '  28:\tadd     r0,r4,r0',
  '  2c:\tstw     r0,0(r31)',
  '  30:\tlwz     r12,20(r31)',
  '  34:\tmtctr   r12',
  '  38:\tbctrl',
  '  3c:\tlwz     r0,20(r1)',
  '  40:\tlwz     r31,12(r1)',
  '  44:\tmtlr    r0',
  '  48:\taddi    r1,r1,16',
  '  4c:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `void c3(void) { gfp(gi()); }`, the bytes of `gi(); gfp();` too.
const AFTER_RESULT = [
  '00000050 <c3>:',
  '  50:\tstwu    r1,-16(r1)',
  '  54:\tmflr    r0',
  '  58:\tstw     r0,20(r1)',
  '  5c:\tbl      5c <c3+0xc>',
  '\t\t\t5c: R_PPC_REL24\tgi',
  '  60:\tlwz     r12,0(0)',
  '\t\t\t60: R_PPC_EMB_SDA21\tgfp',
  '  64:\tmtctr   r12',
  '  68:\tbctrl',
  '  6c:\tlwz     r0,20(r1)',
  '  70:\tmtlr    r0',
  '  74:\taddi    r1,r1,16',
  '  78:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `void c6(int x) { gw(); gfp(x + 1, 7); }`: r4's 7 is written for the call alone.
const SET_UP = [
  '0000007c <c6>:',
  '  7c:\tstwu    r1,-16(r1)',
  '  80:\tmflr    r0',
  '  84:\tstw     r0,20(r1)',
  '  88:\tstw     r31,12(r1)',
  '  8c:\tmr      r31,r3',
  '  90:\tbl      90 <c6+0x14>',
  '\t\t\t90: R_PPC_REL24\tgw',
  '  94:\tlwz     r12,0(0)',
  '\t\t\t94: R_PPC_EMB_SDA21\tgfp',
  '  98:\taddi    r3,r31,1',
  '  9c:\tli      r4,7',
  '  a0:\tmtctr   r12',
  '  a4:\tbctrl',
  '  a8:\tlwz     r0,20(r1)',
  '  ac:\tlwz     r31,12(r1)',
  '  b0:\tmtlr    r0',
  '  b4:\taddi    r1,r1,16',
  '  b8:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `extern double (*gD)(double); void ki(float x) { gD(x); }`: x in f1, converted by nothing.
const DOUBLE_PTR = [
  '00000000 <ki>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,20(r1)',
  '   c:\tlwz     r12,0(0)',
  '\t\t\tc: R_PPC_EMB_SDA21\tgD',
  '  10:\tmtctr   r12',
  '  14:\tbctrl',
  '  18:\tlwz     r0,20(r1)',
  '  1c:\tmtlr    r0',
  '  20:\taddi    r1,r1,16',
  '  24:\tblr',
  '',
].join('\n');

// mwcc 2.4.2 -lang=c++: `struct Q { int pad; F fn; }; extern struct Q *gQ; void viaMember(void) { gQ->fn(7); }`:
// a word loaded from a word loaded from memory, which is no vtable slot (r3 holds 7, not the object).
const MEMBER_CXX = [
  '00000000 <viaMember__Fv>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tli      r3,7',
  '   c:\tstw     r0,20(r1)',
  '  10:\tlwz     r4,0(0)',
  '\t\t\t10: R_PPC_EMB_SDA21\tgQ',
  '  14:\tlwz     r12,4(r4)',
  '  18:\tmtctr   r12',
  '  1c:\tbctrl',
  '  20:\tlwz     r0,20(r1)',
  '  24:\tmtlr    r0',
  '  28:\taddi    r1,r1,16',
  '  2c:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `struct S { int pad; void (*fl)(int, long long); }; void e1(struct S *s, int a, long long b)
// { g(); s->fl(a, b); }`: r4 is the pair's hole, which g destroyed, and r5:r6 hold b, written for the call.
const PAIR_HOLE = [
  '00000000 <e1>:',
  '   0:\tstwu    r1,-32(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,36(r1)',
  '   c:\tstw     r31,28(r1)',
  '  10:\tmr      r31,r5',
  '  14:\tstw     r30,24(r1)',
  '  18:\tmr      r30,r6',
  '  1c:\tstw     r29,20(r1)',
  '  20:\tmr      r29,r4',
  '  24:\tstw     r28,16(r1)',
  '  28:\tmr      r28,r3',
  '  2c:\tbl      2c <e1+0x2c>',
  '\t\t\t2c: R_PPC_REL24\tg',
  '  30:\tlwz     r12,4(r28)',
  '  34:\tmr      r3,r29',
  '  38:\tmr      r6,r30',
  '  3c:\tmr      r5,r31',
  '  40:\tmtctr   r12',
  '  44:\tbctrl',
  '  48:\tlwz     r0,36(r1)',
  '  4c:\tlwz     r31,28(r1)',
  '  50:\tlwz     r30,24(r1)',
  '  54:\tlwz     r29,20(r1)',
  '  58:\tlwz     r28,16(r1)',
  '  5c:\tmtlr    r0',
  '  60:\taddi    r1,r1,32',
  '  64:\tblr',
  '',
].join('\n');

// mwcc 2.4.2: `extern int (*gKi)(); int k3(int a, int b, int c) { return gKi(b, a); }`: a K&R type.
const KR = [
  '00000050 <k3>:',
  '  50:\tstwu    r1,-16(r1)',
  '  54:\tmflr    r0',
  '  58:\tstw     r0,20(r1)',
  '  5c:\tmr      r0,r3',
  '  60:\tmr      r3,r4',
  '  64:\tlwz     r12,0(0)',
  '\t\t\t64: R_PPC_EMB_SDA21\tgKi',
  '  68:\tmr      r4,r0',
  '  6c:\tmtctr   r12',
  '  70:\tbctrl',
  '  74:\tlwz     r0,20(r1)',
  '  78:\tmtlr    r0',
  '  7c:\taddi    r1,r1,16',
  '  80:\tblr',
  '',
].join('\n');

// mwcc 2.4.2 -lang=c++: `extern void (*gfp)(int); extern int gi(int); void f(int a) { gi(a); gfp(a + 1); }`
const CXX_POINTER = [
  '00000000 <f__Fi>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tstw     r0,20(r1)',
  '   c:\tstw     r31,12(r1)',
  '  10:\tmr      r31,r3',
  '  14:\tbl      14 <f__Fi+0x14>',
  '\t\t\t14: R_PPC_REL24\tgi__Fi',
  '  18:\tlwz     r12,0(0)',
  '\t\t\t18: R_PPC_EMB_SDA21\tgfp',
  '  1c:\taddi    r3,r31,1',
  '  20:\tmtctr   r12',
  '  24:\tbctrl',
  '  28:\tlwz     r0,20(r1)',
  '  2c:\tlwz     r31,12(r1)',
  '  30:\tmtlr    r0',
  '  34:\taddi    r1,r1,16',
  '  38:\tblr',
  '',
].join('\n');

// mwcc 2.4.2 -lang=c++: `struct A { virtual void v(int); int x; }; extern A *mk(int);
// extern "C" void g(int k) { A *b = mk(k); b->v(k + 2); }`: a virtual dispatch under an unmangled name.
const VIRTUAL_EXTERN_C = [
  '00000068 <g>:',
  '  68:\tstwu    r1,-16(r1)',
  '  6c:\tmflr    r0',
  '  70:\tstw     r0,20(r1)',
  '  74:\tstw     r31,12(r1)',
  '  78:\tmr      r31,r3',
  '  7c:\tbl      7c <g+0x14>',
  '\t\t\t7c: R_PPC_REL24\tmk__Fi',
  '  80:\tlwz     r12,0(r3)',
  '  84:\taddi    r4,r31,2',
  '  88:\tlwz     r12,8(r12)',
  '  8c:\tmtctr   r12',
  '  90:\tbctrl',
  '  94:\tlwz     r0,20(r1)',
  '  98:\tlwz     r31,12(r1)',
  '  9c:\tmtlr    r0',
  '  a0:\taddi    r1,r1,16',
  '  a4:\tblr',
  '',
].join('\n');

// mwcc 2.4.2 -O4,p over `typedef void (*F)(int); typedef struct P { char pad[8]; F fn; } P;
// extern P gS; extern P gP[4];`: `void hs(int i) { gS.fn(i); }`, `void hp(int i) { gP[i].fn(i); }`,
// and `typedef void (*CB)(int); void f(CB cb, int x) { cb(x); }`.
const MEMBER_OF_GLOBAL = [
  '00000000 <hs>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tlis     r4,0',
  '\t\t\ta: R_PPC_ADDR16_HA\tgS',
  '   c:\tstw     r0,20(r1)',
  '  10:\taddi    r4,r4,0',
  '\t\t\t12: R_PPC_ADDR16_LO\tgS',
  '  14:\tlwz     r12,8(r4)',
  '  18:\tmtctr   r12',
  '  1c:\tbctrl',
  '  20:\tlwz     r0,20(r1)',
  '  24:\tmtlr    r0',
  '  28:\taddi    r1,r1,16',
  '  2c:\tblr',
  '',
].join('\n');
const MEMBER_OF_ELEMENT = [
  '00000030 <hp>:',
  '  30:\tstwu    r1,-16(r1)',
  '  34:\tmflr    r0',
  '  38:\tlis     r4,0',
  '\t\t\t3a: R_PPC_ADDR16_HA\tgP',
  '  3c:\tstw     r0,20(r1)',
  '  40:\tmulli   r0,r3,12',
  '  44:\taddi    r4,r4,0',
  '\t\t\t46: R_PPC_ADDR16_LO\tgP',
  '  48:\tadd     r4,r4,r0',
  '  4c:\tlwz     r12,8(r4)',
  '  50:\tmtctr   r12',
  '  54:\tbctrl',
  '  58:\tlwz     r0,20(r1)',
  '  5c:\tmtlr    r0',
  '  60:\taddi    r1,r1,16',
  '  64:\tblr',
  '',
].join('\n');
const OWN_PARAM = [
  '00000068 <f>:',
  '  68:\tstwu    r1,-16(r1)',
  '  6c:\tmflr    r0',
  '  70:\tmr      r12,r3',
  '  74:\tmr      r3,r4',
  '  78:\tstw     r0,20(r1)',
  '  7c:\tmtctr   r12',
  '  80:\tbctrl',
  '  84:\tlwz     r0,20(r1)',
  '  88:\tmtlr    r0',
  '  8c:\taddi    r1,r1,16',
  '  90:\tblr',
  '',
].join('\n');
// mwcc 2.4.2 -O4,p: `Pt f(FA a, FB b) { a(1, 2); gI = 5; }`, cut down to the call: the struct `Pt`
// comes back through a pointer in r3, so `a` arrives in r4, which the call moves to r12
const HIDDEN_FIRST = [
  '00000000 <SYM>:',
  '   0:\tstwu    r1,-16(r1)',
  '   4:\tmflr    r0',
  '   8:\tmr      r12,r4',
  '   c:\tli      r3,1',
  '  10:\tli      r4,2',
  '  14:\tstw     r0,20(r1)',
  '  18:\tmtctr   r12',
  '  1c:\tbctrl',
  '  20:\tlwz     r0,20(r1)',
  '  24:\tmtlr    r0',
  '  28:\taddi    r1,r1,16',
  '  2c:\tblr',
  '',
].join('\n');
const HIDDEN_CTX =
  'typedef void (*FA)(int, int); typedef void (*FB)(int); typedef struct Pt { int a, b, c; } Pt; ' +
  'Pt f(FA a, FB b); void m__1CFPFii_vPFi_v(FA a, FB b);';
const PAIR = ['void (*)(int, int)', 'void (*)(int)'];
const MEMBER_CTX = 'typedef void (*F)(int); typedef struct P { char pad[8]; F fn; } P; extern P gS; extern P gP[4];';
const OWN_CTX = 'typedef void (*CB)(int); void f(CB cb, int x);';
const OWN_F: Prototypes = { f: { returnsVoid: true, params: ['void (*)(int)', 'int'] } };

// Hand-written: a `bdnz` loop counted by the CTR a call through it destroyed. No compiler keeps CTR
// across a call, so its count is no value the source wrote.
const CTR_PAST_CALL = (call: 'bctrl' | 'blrl' | 'bl') =>
  [
    '00000000 <cl>:',
    '   0:\tstwu    r1,-16(r1)',
    '   4:\tmflr    r0',
    '   8:\tstw     r0,20(r1)',
    ...(call === 'bl'
      ? ['   c:\tli      r12,5', '  10:\tmtctr   r12', '  14:\tbl      14 <cl+0x14>', '\t\t\t14: R_PPC_REL24\tg']
      : [
          '   c:\tlwz     r12,0(0)',
          '\t\t\te: R_PPC_EMB_SDA21\tgfp',
          `  10:\t${call === 'bctrl' ? 'mtctr' : 'mtlr '}   r12`,
          `  14:\t${call}`,
        ]),
    '  18:\tlwz     r3,0(0)',
    '\t\t\t1a: R_PPC_EMB_SDA21\tgX',
    '  1c:\taddi    r3,r3,1',
    '  20:\tstw     r3,0(0)',
    '\t\t\t22: R_PPC_EMB_SDA21\tgX',
    '  24:\tbdnz    18 <cl+0x18>',
    '  28:\tlwz     r0,20(r1)',
    '  2c:\tmtlr    r0',
    '  30:\taddi    r1,r1,16',
    '  34:\tblr',
    '',
  ].join('\n');

const lift = (sym: string, asm: string, ctx?: string, prototypes?: Prototypes, cxx = false) =>
  decompile(sym, asm, cxx ? { ...PPC_MWCC, dialect: 'c++' } : PPC_MWCC, {
    ...(ctx === undefined ? {} : { contextGlobals: globalsFromContext(ctx, cxx ? 'c++' : 'c') }),
    ...(prototypes === undefined ? {} : { prototypes }),
  }).source;
/** `fpt`'s own declaration, which decides its float return home (frontend/fpu.ts) */
const FPT: Prototypes = { fpt: { returns: 'float', params: ['float'] } };

describe('a call through CTR or LR', () => {
  test('through an element of a declared table: one argument, as its type says, through a cast to it', () => {
    const src = lift('fn_1_1F14', TABLE, TABLE_CTX);
    expect(src).toMatch(/\(\(M420DllUnkFunc\)[^;]*\)\(\(void \*\)v0\);|\(\(M420DllUnkFunc\)[^;]*\)\(v0\);/);
    expect(src).not.toMatch(/<< 2\);/);
  });
  test('…and with nothing declaring the table, the guess would count the address steps in r4 and r5: declines', () => {
    expect(() => lift('fn_1_1F14', TABLE)).toThrow(
      /r4, which the arity guess counts, holds a step of the call's own address/,
    );
  });
  test('a single pointer declared over the table types no indexed load: declines the same way', () => {
    expect(() => lift('fn_1_1F14', TABLE, 'typedef void (*F)(void *); extern F lbl_1_data_EC;')).toThrow(
      /holds a step of the call's own address/,
    );
  });
  test('a declared float argument and return travel in f1, as the type says', () => {
    const src = lift('fpt', FLOATS, 'extern float (*gFp)(int, float);', FPT);
    expect(src).toMatch(/return \(\(float \(\*\)\(int, float\)\)gFp\)\(3, a0\);/);
  });
  test('…and without the declaration a float may be its argument: declines', () => {
    expect(() => lift('fpt', FLOATS, undefined, FPT)).toThrow(/f1 may hold|may hold an argument of it/);
  });
  test('through a member nothing types, where a call destroyed every register past the two it sets', () => {
    expect(lift('mem', MEMBER)).toMatch(/\(\(s32 \(\*\)\(\)\)a0->field_480\)\(a0, a1\);|\)\(a0, a1\);/);
  });
  test('…but where an incoming argument may still be passed (hand-edited: no call before), it declines', () => {
    const noCall = MEMBER.replace(/ {2}1c:\tbl[^\n]*\n[^\n]*\n/, '  1c:\tnop\n');
    expect(() => lift('mem', noCall)).toThrow(/r5 may hold an argument of it past the 2 the arity guess counts/);
  });
  test('…and where the last register the guess counts holds the pointer the address is loaded through, it declines', () => {
    expect(() => lift('qtop', TOP_BASE)).toThrow(
      /r3, which the arity guess counts, holds a step of the call's own address or, last, the pointer/,
    );
  });
  test('a C++ virtual dispatch declines with its own message', () => {
    expect(() => lift('readByte__6StreamFv', VIRTUAL)).toThrow(/is a C\+\+ virtual dispatch/);
  });
  test('…but a member reached through a loaded pointer that is not `this` in r3 is no vtable slot', () => {
    expect(() => lift('viaMember__Fv', MEMBER_CXX)).toThrow(/has no declared type/);
    expect(() => lift('viaMember__Fv', MEMBER_CXX)).not.toThrow(/virtual dispatch/);
  });
  test('a register the guess counts that holds a temp an earlier op read declines', () => {
    expect(() => lift('q2', AFTER_STORE)).toThrow(
      /r4, which the arity guess counts, holds no value written for this call/,
    );
  });
  test("…and one that holds an earlier call's result where that call left it declines", () => {
    expect(() => lift('c3', AFTER_RESULT)).toThrow(
      /r3, which the arity guess counts, holds no value written for this call/,
    );
  });
  test('…while registers the block wrote for the call alone lift at their count', () => {
    expect(lift('c6', SET_UP)).toMatch(/\(a0 \+ 1, 7\);/);
  });
  test("a table's declared type whose arguments take the address's own steps declines", () => {
    expect(() => lift('fn_1_1F14', TABLE, 'typedef void (*F)(void *, int, int); extern F lbl_1_data_EC[12];')).toThrow(
      /whose arguments take r4, and r4 holds the call's own address or a step of its computation/,
    );
  });
  test("a declared double argument decides the function's precision before the call is lowered", () => {
    const src = lift('ki', DOUBLE_PTR, 'extern double (*gD)(double);', { ki: { returns: 'void', params: ['float'] } });
    expect(src).toMatch(/\(\(double \(\*\)\(double\)\)gD\)\(\(double\)a0\);/);
  });
  test('a register the guess counts above one an earlier call destroyed, still holding a value, declines', () => {
    expect(() => lift('e1', PAIR_HOLE)).toThrow(/r5 holds a value above r4, which an earlier call destroyed/);
  });
  test('a K&R-declared pointer guesses its arity, and the refusal says it is declared', () => {
    expect(() => lift('k3', KR, 'extern int (*gKi)();')).toThrow(
      /has no declared type stating its parameters \(it is declared 'int \(\*\)\(\)'\), and r5 may hold/,
    );
  });
  test('in C++ an unprototyped call through a pointer handed arguments declines: `R (*)()` takes none there', () => {
    expect(lift('f__Fi', CXX_POINTER)).toMatch(/\(\(s32 \(\*\)\(\)\)gfp\)\(a0 \+ 1\);/);
    expect(() => lift('f__Fi', CXX_POINTER, undefined, undefined, true)).toThrow(
      /its 1 argument word\(s\) have no spelling in C\+\+/,
    );
  });
  test('in a C++ unit a virtual dispatch declines under an unmangled name too', () => {
    expect(() => lift('g', VIRTUAL_EXTERN_C, undefined, undefined, true)).toThrow(/is a C\+\+ virtual dispatch/);
  });
  test('an mtctr in another block, or with a call between, sets no address this reads', () => {
    const split = FLOATS.replace(
      '  18:\tmtctr   r12',
      '  18:\tmtctr   r12\n  19:\tbl      19 <fpt+0x19>\n\t\t\t19: R_PPC_REL24\tg',
    );
    expect(() => lift('fpt', split, 'extern float (*gFp)(int, float); void g(void);')).toThrow(
      /calls through CTR, which no 'mtctr' in its block set since the last call/,
    );
  });
  test('a `bdnz` counted by the CTR a call destroyed declines (hand-written: bctrl, blrl and bl alike)', () => {
    const ctx = 'extern void (*gfp)(void); extern int gX; void g(void);';
    for (const call of ['bctrl', 'blrl', 'bl'] as const) {
      expect(() => lift('cl', CTR_PAST_CALL(call), ctx)).toThrow(
        new RegExp(`'bdnz' at 0x24 counts down the CTR the '${call}' at 0x14 destroyed`),
      );
    }
  });
});

describe('a call through a pointer a declaration types other than as a whole object', () => {
  test("a declared global struct's function-pointer member, at its offset on the target", () => {
    expect(lift('hs', MEMBER_OF_GLOBAL, MEMBER_CTX)).toMatch(/\(\(F\)[^;]*\)\(a0\);/);
    expect(() => lift('hs', MEMBER_OF_GLOBAL)).toThrow(/has no declared type stating its parameters/);
  });
  test('…and of a whole element of an array of them, by an index scaled by the element size', () => {
    expect(lift('hp', MEMBER_OF_ELEMENT, MEMBER_CTX)).toMatch(/\(\(F\)[^;]*\)\(a0\);/);
  });
  test('a word the layout places no function pointer at, or two of different types share, types nothing', () => {
    const shifted = 'typedef void (*F)(int); typedef struct P { char pad[4]; F fn; int z; } P; extern P gP[4];';
    expect(() => lift('hp', MEMBER_OF_ELEMENT, shifted)).toThrow(/has no declared type stating its parameters/);
    const shared =
      'typedef void (*F)(int); typedef void (*G)(int, int); typedef struct P { char pad[8]; union { F f; G g; } u; } P; extern P gS;';
    expect(() => lift('hs', MEMBER_OF_GLOBAL, shared)).toThrow(/has no declared type stating its parameters/);
    // …and a word a union shares with a member that is no function pointer, which the source may
    // call through under a cast (`((void (*)(int, int))gS.u.p)(x, 2)`)
    const data = 'typedef void (*F)(int); typedef struct P { char pad[8]; union { F f; void *p; } u; } P; extern P gS;';
    expect(() => lift('hs', MEMBER_OF_GLOBAL, data)).toThrow(/has no declared type stating its parameters/);
    const alone = 'typedef void (*F)(int); typedef struct P { char pad[8]; union { F f; } u; } P; extern P gS;';
    expect(lift('hs', MEMBER_OF_GLOBAL, alone)).toMatch(/\(\(F\)[^;]*\)\(a0\);/);
  });
  test('a parameter the own declaration types as a function pointer, still held on entry', () => {
    expect(lift('f', OWN_PARAM, OWN_CTX, OWN_F)).toMatch(/\(\(void \(\*\)\(int\)\)a0\)\(a1\);/);
  });
  test('…but not where a word the declaration does not state may come first: a struct return, or `this`', () => {
    // r4 holds `a`, behind the struct-return pointer in r3: typing it as the second parameter called
    // `b` and dropped the 2
    const typedefReturn: Prototypes = { f: { returns: 'Pt', params: PAIR } };
    expect(() => lift('f', HIDDEN_FIRST.replace('SYM', 'f'), HIDDEN_CTX, typedefReturn)).toThrow(
      /has no declared type stating its parameters/,
    );
    const m = 'm__1CFPFii_vPFi_v';
    const asm = HIDDEN_FIRST.replace('SYM', m);
    expect(() => lift(m, asm, HIDDEN_CTX, { [m]: { returnsVoid: true, params: PAIR } })).toThrow(
      /has no declared type stating its parameters/,
    );
    // …and where the declaration says no `this` is passed, r4 is the second parameter
    expect(lift(m, asm, HIDDEN_CTX, { [m]: { returnsVoid: true, memberThis: false, params: PAIR } })).toMatch(
      /\(\(void \(\*\)\(int\)\)a1\)\(1\);/,
    );
  });
  test('…and with no own declaration, or one the context does not type, it is guessed and declines', () => {
    expect(() => lift('f', OWN_PARAM, OWN_CTX)).toThrow(/has no declared type stating its parameters/);
    expect(() => lift('f', OWN_PARAM, undefined, OWN_F)).toThrow(/has no declared type stating its parameters/);
  });
});
