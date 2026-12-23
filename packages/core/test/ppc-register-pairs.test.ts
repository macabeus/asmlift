// POWERPC 64-BIT VALUES IN REGISTER PAIRS (frontend/ppc.ts, frontend/register-pair.ts): mwcc holds a
// `long long` in r3:r4, HIGH word in r3. A carry chain (`addc`/`adde`, `subfc`/`subfe`) over two
// pairs is their 64-bit sum or difference, `mullw` beside `mulhw` of the same words their widening
// product, a declared or runtime-helper call passes and returns pairs, and a return whose r3 holds a
// value's high half and r4 its low half on every path returns that value. Shapes as mwcc 2.4.2
// compiles the synthetic `lladd`, `llsub`, `llmulw`, `llmulwu`, `lldivs` rows.
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { PPC_MWCC } from '../src/target';
import { ppcFixture } from './helpers';

const src = (body: string[], prototypes: Prototypes = {}) =>
  decompile('f', ppcFixture('f', body), PPC_MWCC, { prototypes }).source;

const rel = (at: string, sym: string) => `\t\t\t${at}: R_PPC_REL24\t${sym}\n`;
// a framed call to `sym` at 0xc, then `after`, then the epilogue
const callTo = (sym: string, after: string[] = []) =>
  decompile(
    'f',
    '0 <f>:\n0:\tstwu    r1,-16(r1)\n4:\tmflr    r0\n8:\tstw     r0,20(r1)\nc:\tbl      c <f+0xc>\n' +
      rel('c', sym) +
      [...after, 'lwz     r0,20(r1)', 'mtlr    r0', 'addi    r1,r1,16', 'blr']
        .map((x, i) => `${(16 + 4 * i).toString(16)}:\t${x}\n`)
        .join(''),
    PPC_MWCC,
    { prototypes: { OSGetTime: { params: [], returns: 's64' } } },
  ).source;

describe('a carry chain over two r3:r4 pairs', () => {
  test('`lladd`: addc on the low words, adde on the high', () => {
    const out = src(['addc    r4,r4,r6', 'adde    r3,r3,r5']);
    expect(out).toContain('s64 f(s64 a0, s64 a1)');
    expect(out).toContain('return a0 + a1;');
  });

  // mwcc 2.4.2 `long long f(int x, long long a) { return a + x; }`: `a` is aligned to r5:r6, and r4
  // is the pad the ABI skips
  test('the pad below an aligned pair is no parameter where the own declaration lays it out', () => {
    const body = ['srawi   r0,r3,31', 'addc    r4,r6,r3', 'adde    r3,r5,r0'];
    expect(src(body, { f: { params: ['s32', 's64'], returns: 's64' } })).toContain('s64 f(s32 a0, s64 a1) {');
    expect(src(body)).toContain('s64 f(s32 a0, s32 a1, s64 a2) {');
  });

  test('`llsub`: subfc on the low words, subfe on the high', () => {
    expect(src(['subfc   r4,r6,r4', 'subfe   r3,r5,r3'])).toContain('return a0 - a1;');
  });

  // a parameter is one value however often the body reads it: mwcc 2.4.2 `long long f(long long a,
  // long long b) { long long s = a + b; return s + a; }` reads `a`'s words in both chains, and both
  // folds take the one `concat` of them the entry block holds (frontend/register-pair.ts)
  test('a parameter pair two chains read is one parameter', () => {
    const out = src(['addc    r6,r4,r6', 'adde    r0,r3,r5', 'addc    r4,r4,r6', 'adde    r3,r3,r0']);
    expect(out).toContain('s64 f(s64 a0, s64 a1)');
    expect(out).toContain('return a0 + (a0 + a1);');
    expect(src(['addc    r4,r4,r4', 'adde    r3,r3,r3'])).toContain('return a0 + a0;');
  });

  test('…read in two blocks, from the concat the entry block holds', () => {
    const out = src([
      'cmpwi   r7,0',
      'beq     14 <f+0x14>',
      'addc    r4,r4,r6',
      'adde    r3,r3,r5',
      'blr',
      'subfc   r4,r6,r4',
      'subfe   r3,r5,r3',
      'blr',
    ]);
    expect(out).toContain('s64 f(s64 a0, s64 a1, s32 a2)');
    expect(out).toContain('a0 + a1');
    expect(out).toContain('a0 - a1');
  });

  // high words taken across the pairs are halves of no one value, so the chain stays words; then r4
  // holds a low word only the carry read, which a word return would drop
  test('high words taken across the pairs stay words, and a word return declines', () => {
    expect(() => src(['addc    r4,r4,r5', 'adde    r3,r3,r6'])).toThrow(/r4 holds a value this function computed/);
  });

  test('words the own declaration types apart stay words', () => {
    const out = src(['addc    r4,r4,r6', 'adde    r3,r3,r5'], {
      f: { params: ['s32', 's32', 's32', 's32'], returns: 's32' },
    });
    expect(out).toContain('return a0 + a2 + (a1 + a3 < a3);');
  });

  // mwcc 2.4.2 -O4,p `long long acc(long long *p, long long *q) { return *p + *q; }`: four loaded
  // words are no value the lift names, so the chain is words, exactly — and r4 is its low word
  test('a chain over loaded words stays words', () => {
    const body = ['lwz     r6,4(r3)', 'lwz     r5,4(r4)', 'lwz     r0,0(r4)', 'lwz     r3,0(r3)'];
    expect(() => src([...body, 'addc    r4,r6,r5', 'adde    r3,r3,r0'])).toThrow(
      /r4 holds a value this function computed/,
    );
    const stored = src([...body, 'addc    r4,r6,r5', 'adde    r3,r3,r0', 'stw     r3,0(r7)', 'stw     r4,4(r7)'], {
      f: { params: ['s32 *', 's32 *', 's32', 's32', 's32 *'], returns: 'void' },
    });
    expect(stored).not.toContain('s64');
    expect(stored).toContain('(v0 + v1 < v1)');
    const borrowed = src([...body, 'subfc   r4,r5,r6', 'subfe   r3,r0,r3', 'stw     r3,0(r7)', 'stw     r4,4(r7)'], {
      f: { params: ['s32 *', 's32 *', 's32', 's32', 's32 *'], returns: 'void' },
    });
    expect(borrowed).toContain('(v0 >= v1)');
  });

  // mwcc 2.4.2 -O4,p `u64 f(u64 x, u32 y) { return x + y; }` adds the word into the pair through
  // `addze`, not `adde`: its carry reads r4's low word only to make the high one, so r4 is still a
  // word a word return would drop, whichever reader takes the carry
  test('`addze` or `subfe rD,rY,rY` over an addc carry leaves r4 a dropped low word, and declines', () => {
    expect(() => src(['addc    r4,r4,r5', 'addze   r3,r3'])).toThrow(/r4 holds a value this function computed/);
    expect(() => src(['addc    r4,r4,r5', 'subfe   r3,r0,r0'])).toThrow(/r4 holds a value this function computed/);
    // a low word stored is read as a word, and the carry chain lifts as words
    const stored = src(['addc    r4,r4,r5', 'addze   r3,r3', 'stw     r4,0(r6)']);
    expect(stored).toContain('return a0 + (a1 + a2 < a2);');
  });
});

describe('a 64-bit compare off the carry of a subtract', () => {
  // `llcmp`: mwcc flips both high words' sign bits, subtracts the pairs and reads the carry out
  // (`subfe r3,r7,r7; neg r3,r3` is `1 - CA`), which is the signed compare of the unflipped pairs
  test('both sign bits flipped: signed', () => {
    expect(
      src([
        'xoris   r7,r3,32768',
        'xoris   r3,r5,32768',
        'subfc   r0,r6,r4',
        'subfe   r3,r3,r7',
        'subfe   r3,r7,r7',
        'neg     r3,r3',
      ]),
    ).toContain('return a0 < a1;');
  });

  // a flipped word is no half of a parameter, so the subtract stays words, whose carry out is unmodelled
  test('one sign bit flipped is no compare of the pairs, and refuses at the reader', () => {
    expect(() =>
      src(['xoris   r7,r3,32768', 'subfc   r0,r6,r4', 'subfe   r3,r5,r7', 'subfe   r3,r7,r7', 'neg     r3,r3']),
    ).toThrow(/reads the carry bit \(XER\[CA\]\)/);
  });

  test('low words of one pair against high words of another decline', () => {
    expect(() => src(['subfc   r0,r6,r4', 'subfe   r3,r3,r5', 'subfe   r3,r5,r5', 'neg     r3,r3'])).toThrow(
      /reads the carry bit \(XER\[CA\]\)/,
    );
  });
});

describe('a widening product', () => {
  test('`llmulw`: mullw beside mulhw of the same words', () => {
    expect(src(['mullw   r0,r3,r4', 'mulhw   r3,r3,r4', 'mr      r4,r0'])).toContain('return (s64)a0 * (s64)a1;');
  });

  test('`llmulwu`: mulhwu zero-extends', () => {
    expect(src(['mullw   r0,r3,r4', 'mulhwu  r3,r3,r4', 'mr      r4,r0'])).toContain(
      'return (s64)(u32)a0 * (s64)(u32)a1;',
    );
  });

  test('the low word in r3 and the high in r4 is no r3:r4 pair', () => {
    expect(() => src(['mullw   r0,r3,r4', 'mulhw   r4,r3,r4', 'mr      r3,r0'])).toThrow(
      /r4 holds a value this function computed and nothing reads/,
    );
  });
});

describe('a 64-bit value across a call', () => {
  test('`lldivs`: `__div2i` over the two parameter pairs is their quotient', () => {
    expect(callTo('__div2i')).toContain('return a0 / a1;');
  });

  test('a declared 64-bit result: r3 its high word, r4 its low', () => {
    const out = callTo('OSGetTime', ['lis     r5,0', 'stw     r4,4(r5)', 'stw     r3,0(r5)']);
    expect(out).toContain('v0 = OSGetTime();');
    expect(out).toContain('p0[1] = (s32)v0;');
    expect(out).toContain('*p0 = (s32)(v0 >> 32);');
  });

  // the return twin of a context-declared word parameter: the header's own `int` keeps r3 a word
  // return, and the high half it holds is never read as the whole `long long` (`s64 f(void)` would
  // not compile against `int f(void)`)
  test("the context's own word return is not widened to the callee's 64-bit result", () => {
    const body = (opts: object) =>
      decompile(
        'f',
        '0 <f>:\n0:\tstwu    r1,-16(r1)\n4:\tmflr    r0\n8:\tstw     r0,20(r1)\nc:\tbl      c <f+0xc>\n' +
          rel('c', 'g') +
          ['lwz     r0,20(r1)', 'mtlr    r0', 'addi    r1,r1,16', 'blr']
            .map((x, i) => `${(16 + 4 * i).toString(16)}:\t${x}\n`)
            .join(''),
        PPC_MWCC,
        { prototypes: { g: { params: [], returns: 's64' } }, ...opts },
      ).source;
    expect(body({})).toContain('s64 f(void)');
    expect(() => body({ ownContextProto: { params: [], returns: 's32' } })).toThrow(
      /r4 holds a value this function computed and nothing reads/,
    );
  });

  test('the declared result returned with its halves swapped declines', () => {
    expect(() => callTo('OSGetTime', ['mr      r0,r3', 'mr      r3,r4', 'mr      r4,r0'])).toThrow(
      /r4 holds a value this function computed and nothing reads/,
    );
  });
});
