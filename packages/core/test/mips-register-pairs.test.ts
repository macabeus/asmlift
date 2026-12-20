// O32 64-BIT VALUES IN REGISTER PAIRS (frontend/mips.ts, frontend/register-pair.ts): a widening
// product (`mult` whose `mflo` and `mfhi` are both read) is one 64-bit value, and a return whose
// v0 holds its high half and v1 its low half on every path returns that value. The high word is
// in the FIRST register of an O32 pair, so a pair read the other way round refuses. Shapes as
// gcc2.7.2kmc and ido7.1 compile them (the synthetic `llmulw`, `llmulwu` rows).
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { MIPS_GCC, MIPS_IDO, type TargetDescription } from '../src/target';
import { obj } from './helpers';

const src = (lines: string[], prototypes: Prototypes = {}, target: TargetDescription = MIPS_GCC) =>
  decompile('f', obj(lines), target, { prototypes }).source;

const WIDE = /may hand back the halves of a 64-bit pair in v0:v1/;

describe('a widening product returned in v0:v1', () => {
  test('`mult`: (long long)a * b', () => {
    const out = src(['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tv0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\tnop']);
    expect(out).toContain('s64 f(s32 a0, s32 a1)');
    expect(out).toContain('return (s64)a0 * (s64)a1;');
  });

  test('`multu` zero-extends both words', () => {
    const out = src(['0:\tnop', '4:\tmultu\ta0,a1', '8:\tmfhi\tv0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\tnop']);
    expect(out).toContain('return (s64)(u32)a0 * (s64)(u32)a1;');
  });

  test('IDO reads the low word first', () => {
    const out = src(['0:\tmult\ta0,a1', '4:\tmflo\tv1', '8:\tmfhi\tv0', 'c:\tjr\tra', '10:\tnop'], {}, MIPS_IDO);
    expect(out).toContain('return (s64)a0 * (s64)a1;');
  });

  test('the halves the other way round are no O32 pair, and refuse', () => {
    expect(() =>
      src(['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tv1', 'c:\tmflo\tv0', '10:\tjr\tra', '14:\tnop']),
    ).toThrow(WIDE);
  });

  test("a word return the function's own declaration states keeps the high word", () => {
    const out = src(['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tv0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\tnop'], {
      f: { params: ['s32', 's32'], returns: 's32' },
    });
    expect(out).toContain('return (s32)((s64)a0 * (s64)a1 >> 32);');
  });

  test('a v1 that holds the low half on one path only keeps the refusal', () => {
    expect(() =>
      src([
        '0:\tmult\ta0,a1',
        '4:\tmfhi\tv0',
        '8:\tbeqz\ta2,14 <f+0x14>',
        'c:\tmflo\tv1',
        '10:\tmove\tv1,a3',
        '14:\tjr\tra',
        '18:\tnop',
      ]),
    ).toThrow(WIDE);
  });

  test("a `mfhi` read alone stays a magic division's high word, not a pair", () => {
    expect(() => src(['0:\tmult\ta0,a1', '4:\tmfhi\tv0', '8:\tjr\tra', 'c:\tnop'])).toThrow(
      /no lowering for op 'mulh'/,
    );
  });
});
