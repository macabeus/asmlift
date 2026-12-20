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

  test('`llsub`: subfc on the low words, subfe on the high', () => {
    expect(src(['subfc   r4,r6,r4', 'subfe   r3,r5,r3'])).toContain('return a0 - a1;');
  });

  test('high words taken across the pairs are halves of no one value, and decline', () => {
    expect(() => src(['addc    r4,r4,r5', 'adde    r3,r3,r6'])).toThrow(/no lowering for op 'concat'/);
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

  test('one sign bit flipped is no compare of the pairs, and refuses at the reader', () => {
    expect(() =>
      src(['xoris   r7,r3,32768', 'subfc   r0,r6,r4', 'subfe   r3,r5,r7', 'subfe   r3,r7,r7', 'neg     r3,r3']),
    ).toThrow(/one sign bit flipped/);
  });

  test('low words of one pair against high words of another decline', () => {
    expect(() => src(['subfc   r0,r6,r4', 'subfe   r3,r3,r5', 'subfe   r3,r5,r5', 'neg     r3,r3'])).toThrow(
      /no lowering for op 'concat'/,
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

  test('the declared result returned with its halves swapped declines', () => {
    expect(() => callTo('OSGetTime', ['mr      r0,r3', 'mr      r3,r4', 'mr      r4,r0'])).toThrow(
      /r4 holds a value this function computed and nothing reads/,
    );
  });
});
