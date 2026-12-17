// mwcc's int->float conversion through the frame, and its double constant pool literal
// (frontend/ppc.ts `biasedLoad`, `convertBiased`, `proveBiases`; frontend/fpu.ts
// `constantLiteral`). PowerPC has no instruction that converts an integer to a float: mwcc stores
// the bias word 0x43300000 and the integer (its sign bit flipped by `xoris` where it is signed) to
// two frame words, reads them back as one double with `lfd`, and subtracts the pooled double
// 0x4330000080000000 (signed) or 0x4330000000000000 (unsigned). Each listing below is mwcc_242_81's
// at its canonical flags (`-O4,p`, small data on), read with `objdump -d -r`, unless it says it is
// edited from one.
import { describe, expect, test } from 'vitest';

import { parseAsmData } from '../src/frontend/asmdata';
import { decompile } from '../src/pipeline';
import { globalsFromContext, prototypesFromContext } from '../src/proto-context';
import { PPC_MWCC } from '../src/target';
import { run } from './float-interp';

const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;

/** An object's `.sdata2` as `objdump -t -s` prints it: each entry its symbol, of its words' size,
 *  laid out in order. */
const sdata2 = (entries: readonly (readonly [string, readonly string[]])[], section = '.sdata2') => {
  let at = 0;
  const words: string[] = [];
  const syms = entries.map(([sym, w]) => {
    const line = `${at.toString(16).padStart(8, '0')} l     O ${section}\t${(w.length * 4).toString(16).padStart(8, '0')} ${sym}\n`;
    at += w.length * 4;
    words.push(...w);
    return line;
  });
  const rows: string[] = [];
  for (let i = 0; i < words.length; i += 4) {
    rows.push(` ${(i * 4).toString(16).padStart(4, '0')} ${words.slice(i, i + 4).join(' ')}  ................\n`);
  }
  const text = `SYMBOL TABLE:\n${syms.join('')}\nContents of section ${section}:\n${rows.join('')}`;
  return parseAsmData(text, text, text, true);
};

const SIGNED = ['43300000', '80000000'];
const UNSIGNED = ['43300000', '00000000'];
const lift = (sym: string, body: string, entries: readonly (readonly [string, readonly string[]])[]) =>
  decompile(sym, objdump(sym, body), PPC_MWCC, { asmData: sdata2(entries) });

// float i2f(int x){ return (float)x; }    float u2f(unsigned x){ return (float)x; }
// double i2d(int x){ return (double)x; }  double u2d(unsigned x){ return (double)x; }
// The double ones are the same listings with `fsub` for `fsubs`.
const I2F =
  '   0:\tstwu    r1,-16(r1)\n   4:\txoris   r3,r3,32768\n   8:\tlis     r0,17200\n' +
  '   c:\tlfd     f1,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\t@6\n  10:\tstw     r3,12(r1)\n  14:\tstw     r0,8(r1)\n' +
  '  18:\tlfd     f0,8(r1)\n  1c:\tfsubs   f1,f0,f1\n  20:\taddi    r1,r1,16\n  24:\tblr\n';
const U2F =
  '   0:\tstwu    r1,-16(r1)\n   4:\tlis     r0,17200\n   8:\tlfd     f1,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\t@6\n' +
  '   c:\tstw     r3,12(r1)\n  10:\tstw     r0,8(r1)\n  14:\tlfd     f0,8(r1)\n  18:\tfsubs   f1,f0,f1\n' +
  '  1c:\taddi    r1,r1,16\n  20:\tblr\n';
const double = (body: string) => body.replace('fsubs   f1', 'fsub    f1');

const f = Math.fround;
const INTS = [0, 1, -1, 7, -7, 16777217, -16777217, 2147483647, -2147483648, 0x7fffffc0, 123456789];

describe('PowerPC: an integer converted to a float through the frame', () => {
  test.each([
    ['i2f', I2F, SIGNED, 'float i2f(s32 a0) {\n    return (float)a0;\n}\n', (x: number) => f(x | 0)],
    ['u2f', U2F, UNSIGNED, 'float u2f(s32 a0) {\n    return (float)(u32)a0;\n}\n', (x: number) => f(x >>> 0)],
  ] as const)('%s is the C conversion, rounded once', (sym, body, bias, source, want) => {
    const { source: got, sfn } = lift(sym, body, [['@6', bias]]);
    expect(got).toBe(source);
    // RUN: a single rounding of the exact integer, which is what 2^52 + i - 2^52 rounded to a single is
    for (const x of INTS) {
      expect(run(sfn, [x]), `${sym}(${x})`).toBe(want(x));
    }
  });

  test.each([
    ['i2d', I2F, SIGNED, 'double i2d(s32 a0) {\n    return (double)a0;\n}\n'],
    ['u2d', U2F, UNSIGNED, 'double u2d(s32 a0) {\n    return (double)(u32)a0;\n}\n'],
  ] as const)('%s converts to a double with fsub', (sym, body, bias, source) => {
    expect(lift(sym, double(body), [['@6', bias]]).source).toBe(source);
  });

  test('two conversions share the bias word, its register and the pooled bias', () => {
    // float two(int a, int b){ return (float)a + (float)b; }
    const body =
      '   0:\tstwu    r1,-32(r1)\n   4:\tlis     r5,17200\n   8:\txoris   r3,r3,32768\n   c:\txoris   r0,r4,32768\n' +
      '  10:\tstw     r3,12(r1)\n  14:\tlfd     f2,0(0)\n\t\t\t14: R_PPC_EMB_SDA21\t@6\n  18:\tstw     r5,8(r1)\n' +
      '  1c:\tlfd     f0,8(r1)\n  20:\tstw     r0,20(r1)\n  24:\tfsubs   f1,f0,f2\n  28:\tstw     r5,16(r1)\n' +
      '  2c:\tlfd     f0,16(r1)\n  30:\tfsubs   f0,f0,f2\n  34:\tfadds   f1,f1,f0\n  38:\taddi    r1,r1,32\n  3c:\tblr\n';
    const { source, sfn } = lift('two', body, [['@6', SIGNED]]);
    expect(source).toBe('float two(s32 a0, s32 a1) {\n    return (float)a0 + (float)a1;\n}\n');
    for (const [a, b] of [
      [16777217, 1],
      [-5, 3],
      [2147483647, -2147483648],
    ]) {
      expect(run(sfn, [a, b])).toBe(f(f(a) + f(b)));
    }
  });

  test('a conversion beside a single literal and a float argument', () => {
    // float mix(int i, float f){ return f * i + 0.25f; }
    const body =
      '   0:\tstwu    r1,-16(r1)\n   4:\txoris   r3,r3,32768\n   8:\tlis     r0,17200\n' +
      '   c:\tlfd     f2,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\t@7\n  10:\tstw     r3,12(r1)\n' +
      '  14:\tlfs     f3,0(0)\n\t\t\t14: R_PPC_EMB_SDA21\t@5\n  18:\tstw     r0,8(r1)\n  1c:\tlfd     f0,8(r1)\n' +
      '  20:\tfsubs   f0,f0,f2\n  24:\tfmuls   f0,f1,f0\n  28:\tfadds   f1,f3,f0\n  2c:\taddi    r1,r1,16\n  30:\tblr\n';
    const { source, sfn } = lift('mix', body, [
      ['@5', ['3e800000']],
      ['@7', SIGNED],
    ]);
    expect(source).toContain('a1 * (float)a0');
    expect(source).toContain('0.25f');
    for (const [i, x] of [
      [3, 1.5],
      [-16777217, 0.1],
      [0, -2],
    ]) {
      expect(run(sfn, [i, f(x)])).toBe(f(f(f(x) * f(i)) + 0.25));
    }
  });

  // EDITED from mwcc_242_81's `for (i = 0; i < n; i++) s += (float)i;`, whose remainder loop this is:
  // the `lis` of the bias word and the pool load hoisted above the loop, so each reaches the
  // conversion through a join.
  const LOOP =
    '   0:\tcmpwi   r3,0\n   4:\tstwu    r1,-16(r1)\n   8:\tlfs     f1,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\t@10\n' +
    '   c:\tli      r5,0\n  10:\tlfd     f2,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\t@12\n  14:\tlis     r4,17200\n' +
    '  18:\tble-    40 <lp+0x40>\n  1c:\tmtctr   r3\n  20:\txoris   r0,r5,32768\n  24:\tstw     r4,8(r1)\n' +
    '  28:\taddi    r5,r5,1\n  2c:\tstw     r0,12(r1)\n  30:\tlfd     f0,8(r1)\n  34:\tfsubs   f0,f0,f2\n' +
    '  38:\tfadds   f1,f1,f0\n  3c:\tbdnz+   20 <lp+0x20>\n  40:\taddi    r1,r1,16\n  44:\tblr\n';
  test('the bias word and the pooled bias hoisted above a loop', () => {
    const { source, sfn } = lift('lp', LOOP, [
      ['@10', ['00000000']],
      ['@12', SIGNED],
    ]);
    expect(source).toContain('(float)');
    for (const n of [0, 1, 5, 40]) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        s = f(s + f(i));
      }
      expect(run(sfn, [n]), `lp(${n})`).toBe(s);
    }
  });

  // `float x2(int a){ return (float)(unsigned)(a ^ 0x80000000); }` is I2F's listing with the
  // unsigned bias (every build, COMPILED): the bias, not the `xoris`, says how the word is read
  test('a word flipped by xoris against the unsigned bias is that word read unsigned', () => {
    const { source, sfn } = lift('x2', I2F, [['@6', UNSIGNED]]);
    expect(source).toBe('float x2(s32 a0) {\n    return (float)(u32)(a0 ^ -2147483648);\n}\n');
    for (const x of INTS) {
      expect(run(sfn, [x]), `x2(${x})`).toBe(f((x ^ 0x80000000) >>> 0));
    }
  });

  test.each([
    // the bias word is not 0x43300000: 2^52 + i is not what the two words hold
    [
      'a high word that is not the bias',
      I2F.replace('lis     r0,17200', 'lis     r0,17201'),
      SIGNED,
      /high word is not the bias 0x43300000/,
    ],
    // an integer as it is against the signed bias: 2^52 + lo - (2^52 + 2^31) is `(double)(s32)(lo ^
    // 0x80000000)`, which a source builds only through a union and no `xoris` spells
    [
      'an integer stored as it is against the signed bias',
      U2F,
      SIGNED,
      /subtracts the signed bias 0x4330000080000000 from a word no exclusive or of the sign bit/,
    ],
    // a pooled double that is neither bias
    [
      'a double that is no bias',
      I2F,
      ['43300000', '00000001'],
      /a double that is not one int->float bias \(0x4330000080000000 or 0x4330000000000000\) on every path/,
    ],
    // the double read back is no C value: any other use of it refuses
    [
      'the biased double added',
      I2F.replace('fsubs   f1,f0,f1', 'fadds   f1,f0,f1'),
      SIGNED,
      /used other than by the one subtraction of the bias/,
    ],
    // (the single op reads the double bias first, and refuses it as an operand it would round once)
    [
      'the bias minus the biased double',
      I2F.replace('fsubs   f1,f0,f1', 'fsubs   f1,f1,f0'),
      SIGNED,
      /'fsubs' at 0x1c computes in single precision on a f64/,
    ],
    [
      'the biased double returned',
      I2F.replace('fsubs   f1,f0,f1', 'fmr     f1,f0'),
      SIGNED,
      /used other than by the one subtraction of the bias/,
    ],
    // one of the two words never stored: no conversion, a float through a frame slot
    [
      'a slot of which only the integer word is stored',
      I2F.replace('  14:\tstw     r0,8(r1)\n', ''),
      SIGNED,
      /a float in a frame slot is not modelled/,
    ],
  ] as const)('%s refuses', (_what, body, bias, why) => {
    expect(() => lift('p', body, [['@6', bias]])).toThrow(why);
  });
});

describe('PowerPC: the bias by its bytes, and a bias no conversion reads', () => {
  // EDITED from marioparty4's `GetStickX` (mwcc_242_81, a dtk object): the bias is the 8-byte
  // `.rodata` object `lbl_C0`, loaded by `lis;addi;lfd`
  const NAMED =
    '   0:\tstwu    r1,-16(r1)\n   4:\tlis     r4,0\n\t\t\t6: R_PPC_ADDR16_HA\tlbl_C0\n' +
    '   8:\taddi    r4,r4,0\n\t\t\ta: R_PPC_ADDR16_LO\tlbl_C0\n   c:\tlfd     f1,0(r4)\n' +
    '  10:\txoris   r3,r3,32768\n  14:\tstw     r3,12(r1)\n  18:\tlis     r0,17200\n  1c:\tstw     r0,8(r1)\n' +
    '  20:\tlfd     f0,8(r1)\n  24:\tfsubs   f1,f0,f1\n  28:\taddi    r1,r1,16\n  2c:\tblr\n';
  // double addk(double x){ return x + k; } with `k` the named double
  const ADDED =
    '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\tlbl_C0\n   4:\tlfd     f0,0(r4)\n\t\t\t6: R_PPC_ADDR16_LO\tlbl_C0\n' +
    '   8:\tfadd    f1,f1,f0\n   c:\tblr\n';
  const named = (sym: string, body: string, words: readonly string[]) =>
    decompile(sym, objdump(sym, body), PPC_MWCC, { asmData: sdata2([['lbl_C0', words]], '.rodata') });

  test('a named read-only double whose bytes are the bias is the bias', () => {
    const { source, sfn } = named('gsx', NAMED, SIGNED);
    expect(source).toBe('float gsx(s32 a0) {\n    return (float)a0;\n}\n');
    for (const x of INTS) {
      expect(run(sfn, [x]), `gsx(${x})`).toBe(f(x | 0));
    }
  });

  test.each([
    // a named double that is no bias is no bias to take away…
    [
      'a named double that is no bias, subtracted',
      NAMED,
      ['3ff80000', '00000000'],
      /a double that is not one int->float bias/,
    ],
    // …and, added, a named read-only float, which no C name spells apart from a literal
    [
      'a named double that is no bias, added',
      ADDED,
      ['3ff80000', '00000000'],
      /a literal read from memory is not modelled/,
    ],
    // the bias read as a value, not taken away by a conversion
    [
      'the named bias added',
      ADDED,
      SIGNED,
      /reads 'lbl_C0', a named read-only double, and it is used other than as the bias/,
    ],
  ] as const)('%s refuses', (_what, body, words, why) => {
    expect(() => named('p', body, words)).toThrow(why);
  });

  // EDITED from pikmin's `GeneratorCache::dump` (mwcc_233_163n, `void`): its `PRINT`s compile to
  // nothing, and mwcc keeps the bias it hoisted above the loop loaded in f1, with the bias word's
  // stores in the loop and no conversion left to read either
  const DEAD =
    '   0:\tstwu    r1,-24(r1)\n   4:\tlis     r0,17200\n   8:\tlwz     r5,16(r3)\n' +
    '   c:\tlfd     f1,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\t@6\n  10:\tb       24 <dump+0x24>\n' +
    '  14:\tlwz     r4,28(r5)\n  18:\tlwz     r5,12(r5)\n  1c:\tstw     r4,20(r1)\n  20:\tstw     r0,16(r1)\n' +
    '  24:\tcmplwi  r5,0\n  28:\tbne+    14 <dump+0x14>\n  2c:\taddi    r1,r1,24\n  30:\tblr\n';
  test('a bias left loaded in f1 is no float return', () => {
    expect(() => lift('dump', DEAD, [['@6', UNSIGNED]])).toThrow(
      /f1, the float return register, holds at a return a value that may be an int->float bias left loaded/,
    );
    const asmData = sdata2([['@6', UNSIGNED]]);
    const prototypes = prototypesFromContext('void dump(void *p);', 'c');
    expect(decompile('dump', objdump('dump', DEAD), PPC_MWCC, { asmData, prototypes }).source).toMatch(/^void dump\(/);
  });

  // COMPILED (mwcc_242_81): `double kb(void){ return 4503599627370496.0; }` is the same bias in f1,
  // here a literal the source wrote, so the refusal says only that it MAY be a bias, and the
  // function's own declaration decides it
  const KB = '   0:\tlfd     f1,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tblr\n';
  test('a literal with a bias’s bits in f1 refuses as a possible bias, and its declaration decides it', () => {
    expect(() => lift('kb', KB, [['@5', UNSIGNED]])).toThrow(
      /holds at a return a value that may be an int->float bias left loaded \(a literal with its bits is one too\)/,
    );
    const asmData = sdata2([['@5', UNSIGNED]]);
    const prototypes = prototypesFromContext('double kb(void);', 'c');
    expect(decompile('kb', objdump('kb', KB), PPC_MWCC, { asmData, prototypes }).source).toMatch(
      /return 4503599627370496\.0;/,
    );
  });
});

describe('PowerPC: a double literal read out of the constant pool', () => {
  // double dlit(double x){ return x + 1.5; }
  const DLIT = '   0:\tlfd     f0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tfadd    f1,f0,f1\n   8:\tblr\n';
  test('an `lfd` of a whole 8-byte entry is the double literal it spells', () => {
    expect(lift('dlit', DLIT, [['@5', ['3ff80000', '00000000']]]).source).toBe(
      'double dlit(double a0) {\n    return 1.5 + a0;\n}\n',
    );
    // 0.1 is no single: its 53 bits are printed so the compiler reads them back
    expect(lift('dlit', DLIT, [['@5', ['3fb99999', '9999999a']]]).source).toContain('0.1 + a0');
  });

  test('…through the `@l` half of a `lis` too', () => {
    const body =
      '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@5\n   4:\tlfd     f0,0(r3)\n\t\t\t6: R_PPC_ADDR16_LO\t@5\n' +
      '   8:\tfadd    f1,f0,f1\n   c:\tblr\n';
    const asmData = sdata2([['@5', ['3ff80000', '00000000']]], '.rodata');
    expect(decompile('dlit', objdump('dlit', body), PPC_MWCC, { asmData }).source).toBe(
      'double dlit(double a0) {\n    return 1.5 + a0;\n}\n',
    );
  });

  test.each([
    // mwcc reads no denormal literal back: 2.4.2 and 2.4.7 make it +0.0, 2.3.3 rejects it
    [
      'a denormal entry',
      [['@5', ['00000000', '00000001']]],
      /bits 0x0000000000000001 are a double no C literal this compiler reads back spells/,
    ],
    ['a NaN entry', [['@5', ['7ff80000', '00000000']]], /bits 0x7ff8000000000000 are a double no C literal/],
    ['an entry of 4 bytes', [['@5', ['3fc00000']]], /'@5', which is 4 bytes, and the access reads 8/],
  ] as const)('%s refuses', (_what, entries, why) => {
    expect(() => lift('dlit', DLIT, entries)).toThrow(why);
  });

  test('an entry holding a relocation refuses: its bytes are an address the linker writes', () => {
    const text =
      'SYMBOL TABLE:\n00000000 l     O .sdata2\t00000008 @5\n\nContents of section .sdata2:\n' +
      ' 0000 3ff80000 00000000  ................\n\nRELOCATION RECORDS FOR [.sdata2]:\n' +
      'OFFSET   TYPE              VALUE\n00000004 R_PPC_ADDR32      gX\n';
    expect(() =>
      decompile('dlit', objdump('dlit', DLIT), PPC_MWCC, { asmData: parseAsmData(text, text, text, true) }),
    ).toThrow(/holds a relocation against 'gX'/);
  });
});

test("PowerPC: 'xoris' is the exclusive or of the immediate's high half", () => {
  // int fx(int x){ return x ^ 0x12340000; }
  const body = '   0:\txoris   r3,r3,4660\n   4:\tblr\n';
  expect(decompile('fx', objdump('fx', body), PPC_MWCC).source).toBe(
    's32 fx(s32 a0) {\n    return a0 ^ 305397760;\n}\n',
  );
});

// `double pun6(unsigned lo){ union { double d; short s[4]; } u; u.s[0] = 0x4330; u.s[1] = 0;
// u.s[2] = lo; u.s[3] = lo >> 16; return u.d - 4503599627370496.0; }` (mwcc_242_81): the double is
// read back from halfword stores, an 8-byte access no view of a frame union names
test('PowerPC: a double read back from halfword stores refuses as a union no view spells', () => {
  const body =
    '   0:\tstwu    r1,-16(r1)\n   4:\tsrwi    r0,r3,16\n   8:\tli      r5,17200\n   c:\tli      r4,0\n' +
    '  10:\tsth     r5,8(r1)\n  14:\tlfd     f0,0(0)\n\t\t\t14: R_PPC_EMB_SDA21\t@5\n  18:\tsth     r4,10(r1)\n' +
    '  1c:\tsth     r3,12(r1)\n  20:\tsth     r0,14(r1)\n  24:\tlfd     f1,8(r1)\n  28:\tfsub    f1,f1,f0\n' +
    '  2c:\taddi    r1,r1,16\n  30:\tblr\n';
  expect(() => lift('pun6', body, [['@5', UNSIGNED]])).toThrow(
    /the 8-byte access at \[sp,#8\) is wider than a word, and no view of a union is spelled for one/,
  );
});

describe('PowerPC: a conversion pair inside the local area', () => {
  // typedef struct { unsigned char a, b, c, d; unsigned char e, f, g, h; } T; extern T gt;
  // float e4(float x){ T t = gt; return x * (float)(int)(t.c - 18); }
  // The byte read of `t` draws the local area over the whole frame, and mwcc puts the conversion's
  // pair at 16(r1), inside it, beside the object at 8(r1).
  const E4 =
    '   0:\tstwu    r1,-32(r1)\n   4:\tlis     r0,17200\n   8:\tlfd     f2,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\t@6\n' +
    '   c:\tlwz     r3,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\tgt\n  10:\tlwz     r4,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgt+0x4\n' +
    '  14:\tstw     r3,8(r1)\n  18:\tlbz     r3,10(r1)\n  1c:\tstw     r0,16(r1)\n  20:\taddi    r0,r3,-18\n' +
    '  24:\txoris   r0,r0,32768\n  28:\tstw     r4,12(r1)\n  2c:\tstw     r0,20(r1)\n  30:\tlfd     f0,16(r1)\n' +
    '  34:\tfsubs   f0,f0,f2\n  38:\tfmuls   f1,f1,f0\n  3c:\taddi    r1,r1,32\n  40:\tblr\n';

  test('is read as the conversion where only its own stores and load touch it', () => {
    const { source } = lift('e4', E4, [['@6', SIGNED]]);
    expect(source).toContain('(float)(((u8 *)sp8)[2] + -18)');
  });

  // EDITED: a byte of the pair read as well, so the pair is the area's memory and no conversion
  test('stays in the area where another access touches its bytes', () => {
    const body = E4.replace('lbz     r3,10(r1)', 'lbz     r3,17(r1)');
    expect(() => lift('e4', body, [['@6', SIGNED]])).toThrow(
      /reads out of the local area at \[sp,#16\), which is read as an int->float conversion only where/,
    );
  });

  // EDITED: a halfword of the pair read after the lfd, in a block the fsubs reaches through a join,
  // so the double the fsubs takes is the area's load on every path into it
  test('says the area kept the pair where its load reaches the fsubs through a join', () => {
    const body = E4.replace(
      '  34:\tfsubs   f0,f0,f2\n  38:\tfmuls   f1,f1,f0\n  3c:\taddi    r1,r1,32\n  40:\tblr\n',
      '  34:\tcmpwi   r3,0\n  38:\tbeq-    40 <e4+0x40>\n  3c:\tlha     r3,18(r1)\n' +
        '  40:\tfsubs   f0,f0,f2\n  44:\tfmuls   f1,f1,f0\n  48:\taddi    r1,r1,32\n  4c:\tblr\n',
    );
    expect(() => lift('e4', body, [['@6', SIGNED]])).toThrow(
      /reads out of the local area at \[sp,#16\), which is read as an int->float conversion only where/,
    );
  });

  // extern void usei(int *p); float loc2(int i){ int k; usei(&k); return (float)i; }
  // `usei` may reach any byte of the frame from `&k`, so the pair at 16(r1) is the one object's
  test('stays memory of the one object where a frame address escapes', () => {
    const body =
      '   0:\tstwu    r1,-32(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,36(r1)\n   c:\tstw     r31,28(r1)\n' +
      '  10:\tmr      r31,r3\n  14:\taddi    r3,r1,8\n  18:\tbl      18 <loc2+0x18>\n\t\t\t18: R_PPC_REL24\tusei\n' +
      '  1c:\txoris   r3,r31,32768\n  20:\tlis     r0,17200\n  24:\tstw     r3,20(r1)\n' +
      '  28:\tlfd     f1,0(0)\n\t\t\t28: R_PPC_EMB_SDA21\t@6\n  2c:\tstw     r0,16(r1)\n  30:\tlfd     f0,16(r1)\n' +
      '  34:\tfsubs   f1,f0,f1\n  38:\tlwz     r31,28(r1)\n  3c:\tlwz     r0,36(r1)\n  40:\tmtlr    r0\n' +
      '  44:\taddi    r1,r1,32\n  48:\tblr\n';
    const prototypes = prototypesFromContext('void usei(int *p);', 'c');
    expect(() =>
      decompile('loc2', objdump('loc2', body), PPC_MWCC, { prototypes, asmData: sdata2([['@6', SIGNED]]) }),
    ).toThrow(/the SSA slot at \[sp,#20\] lies inside the bytes \[sp,#8\) to \[sp,#28\) kept as one object/);
  });
});

// EDITED: no compiler keeps a value below r1, or in the word 4 bytes above it, across a call. The
// callee's `stwu` pushes its frame over the first and its `stw r0,4(r1)` saves the link register to
// the second.
describe('PowerPC: a frame word a call clobbers', () => {
  const across = (store: string, load: string) =>
    '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n' +
    `   c:\t${store}\n  10:\tbl      10 <f+0x10>\n\t\t\t10: R_PPC_REL24\tg\n  14:\t${load}\n` +
    '  18:\tlwz     r0,20(r1)\n  1c:\tmtlr    r0\n  20:\taddi    r1,r1,16\n  24:\tblr\n';
  const ctx = { prototypes: prototypesFromContext('void g(void);', 'c') };
  test.each([
    ['below r1', 'stw     r3,-8(r1)', 'lwz     r3,-8(r1)'],
    ['the link register save word above it', 'stw     r3,4(r1)', 'lwz     r3,4(r1)'],
  ])('%s refuses at its reload past the call', (_, store, load) => {
    expect(() => decompile('f', objdump('f', across(store, load)), PPC_MWCC, ctx)).toThrow(
      /is reloaded past the 'bl' at 0x10, whose callee pushes its frame and saves its return address/,
    );
  });

  test('a call through CTR clobbers them as a `bl` does', () => {
    const body =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\tstw     r3,-8(r1)\n' +
      '  10:\tlwz     r12,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgfp\n  14:\tmtctr   r12\n  18:\tbctrl\n' +
      '  1c:\tlwz     r3,-8(r1)\n  20:\tlwz     r0,20(r1)\n  24:\tmtlr    r0\n  28:\taddi    r1,r1,16\n  2c:\tblr\n';
    const decl = 'extern void (*gfp)(void);';
    const options = { prototypes: prototypesFromContext(decl, 'c'), contextGlobals: globalsFromContext(decl, 'c') };
    expect(() => decompile('f', objdump('f', body), PPC_MWCC, options)).toThrow(
      /is reloaded past the 'bctrl' at 0x18, whose callee pushes its frame/,
    );
  });

  test('the int->float pair below r1 refuses too', () => {
    const body =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\txoris   r3,r3,32768\n' +
      '  10:\tlis     r0,17200\n  14:\tstw     r3,-4(r1)\n  18:\tstw     r0,-8(r1)\n' +
      '  1c:\tbl      1c <f+0x1c>\n\t\t\t1c: R_PPC_REL24\tg\n  20:\tlfd     f1,0(0)\n\t\t\t20: R_PPC_EMB_SDA21\t@6\n' +
      '  24:\tlfd     f0,-8(r1)\n  28:\tfsub    f1,f0,f1\n  2c:\tlwz     r0,20(r1)\n  30:\tmtlr    r0\n' +
      '  34:\taddi    r1,r1,16\n  38:\tblr\n';
    expect(() => decompile('f', objdump('f', body), PPC_MWCC, { ...ctx, asmData: sdata2([['@6', SIGNED]]) })).toThrow(
      /is reloaded past the 'bl' at 0x1c/,
    );
  });

  test('a word stored below r1 after the call is no value the call clobbered', () => {
    const body = across('nop', 'stw     r3,-8(r1)').replace(
      '  18:\tlwz     r0,20(r1)\n',
      '  16:\tlwz     r3,-8(r1)\n  18:\tlwz     r0,20(r1)\n',
    );
    expect(() => decompile('f', objdump('f', body), PPC_MWCC, ctx)).not.toThrow(/reloaded past the 'bl'/);
  });
});
