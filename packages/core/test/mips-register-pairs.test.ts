// O32 64-BIT VALUES IN REGISTER PAIRS (frontend/mips.ts, frontend/register-pair.ts): a widening
// product (`mult` whose `mflo` and `mfhi` are both read) is one 64-bit value, and a return whose
// v0 holds its high half and v1 its low half on every path returns that value. The high word is
// in the FIRST register of an O32 pair, so a pair read the other way round refuses. Shapes as
// gcc2.7.2kmc and ido7.1 compile them (the synthetic `llmulw`, `llmulwu` rows).
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { MIPS_GCC, MIPS_IDO, type TargetDescription } from '../src/target';
import { obj, relocs } from './helpers';

const src = (
  lines: string[],
  prototypes: Prototypes = {},
  target: TargetDescription = MIPS_GCC,
  rs: [number, string, string][] = [],
) => decompile('f', obj(lines), target, { prototypes, asmData: relocs(rs) }).source;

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

  // sbk2's collision code: GCC fills a branch's delay slot with the `mult`, and reads both words in
  // the fall-through, which only that branch enters.
  test('a `mult` in a delay slot, read in the fall-through', () => {
    const out = src([
      '0:\tbeqz\ta2,18 <f+0x18>',
      '4:\tmult\ta0,a1',
      '8:\tmfhi\tt0',
      'c:\tmflo\tt1',
      '10:\tsw\tt0,0(a3)',
      '14:\tsw\tt1,4(a3)',
      '18:\tjr\tra',
      '1c:\tnop',
    ]);
    expect(out).toContain('(s64)a0 * (s64)a1');
  });

  test('a fall-through another edge also enters is not handed the product', () => {
    expect(() =>
      src([
        '0:\tbeqz\ta2,18 <f+0x18>',
        '4:\tmult\ta0,a1',
        '8:\tmfhi\tt0',
        'c:\tmflo\tt1',
        '10:\tsw\tt0,0(a3)',
        '14:\tsw\tt1,4(a3)',
        '18:\tbnez\ta3,8 <f+0x8>',
        '1c:\tnop',
        '20:\tjr\tra',
        '24:\tnop',
      ]),
    ).toThrow(/unmodelled instruction 'mf(hi|lo)'/);
  });

  test("a word return the function's own declaration states keeps the high word", () => {
    const out = src(['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tv0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\tnop'], {
      f: { params: ['s32', 's32'], returns: 's32' },
    });
    expect(out).toContain('return (s32)((s64)a0 * (s64)a1 >> 32);');
  });

  // the context's own entry, which the candidate is compiled against, keeps the word reading too;
  // only a stated entry clears the asm rule, so the low word v1 holds still refuses
  test("the context's own word return is not widened, and keeps the refusal", () => {
    const body = ['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tv0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\tnop'];
    expect(() =>
      decompile('f', obj(body), MIPS_GCC, { ownContextProto: { params: ['s32', 's32'], returns: 's32' } }),
    ).toThrow(WIDE);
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

  // No 64-bit op is folded over the words, so v0 holds no high half and the return is read as a
  // word; v1 still holds the result's low word for the caller, though something reads it on the way
  // (the negate's borrow, IDO's compare against the sum), which the asm rule calls scratch.
  const NEGATED = [
    '0:\tnop',
    '4:\tmult\ta0,a1',
    '8:\tmfhi\ta2',
    'c:\tmflo\ta3',
    '10:\tnegu\tv1,a3',
    '14:\tnegu\tv0,a2',
    '18:\tsltu\ta0,zero,v1',
    '1c:\tjr\tra',
    '20:\tsubu\tv0,v0,a0',
  ];

  test('gcc2.7.2kmc `-((long long)a * b)`: a low word its borrow reads still refuses', () => {
    expect(() => src(NEGATED)).toThrow(WIDE);
  });

  test("ido7.1 doubling: `sltu at,v1,v1` compares the sum, and v1's low word still refuses", () => {
    expect(() =>
      src(
        [
          '0:\tmult\ta0,a1',
          '4:\tmflo\tv1',
          '8:\tmfhi\tv0',
          'c:\taddu\tv1,v1,v1',
          '10:\tsltu\tat,v1,v1',
          '14:\taddu\tv0,at,v0',
          '18:\taddu\tv0,v0,v0',
          '1c:\tjr\tra',
          '20:\tnop',
        ],
        {},
        MIPS_IDO,
      ),
    ).toThrow(WIDE);
  });

  test('a stated word return clears it, as it clears the asm rule', () => {
    const out = src(NEGATED, { f: { params: ['s32', 's32'], returns: 's32' } });
    expect(out).toContain('s32 f(s32 a0, s32 a1)');
  });

  // kmc's `int lomul(long long a, long long b) { return (int)(a * b); }` ends `jr ra; move v0,v1`:
  // v1 holds the product's low word, and that is the very value the word return hands back, so no
  // word of it is dropped (the `lomul` row).
  test('a low word the return itself hands back stays a word return', () => {
    const out = src([
      '0:\tnop',
      '4:\tmultu\ta1,a3',
      '8:\tmfhi\tv0',
      'c:\tmflo\tv1',
      '10:\tnop',
      '14:\tnop',
      '18:\tmult\ta1,a2',
      '1c:\tmflo\tt0',
      '20:\tnop',
      '24:\tnop',
      '28:\tmult\ta3,a0',
      '2c:\tmflo\ta0',
      '30:\taddu\tv0,v0,t0',
      '34:\taddu\tv0,v0,a0',
      '38:\tjr\tra',
      '3c:\tmove\tv0,v1',
    ]);
    expect(out).toContain('s32 f(s32 a0, s32 a1, s32 a2, s32 a3)');
    expect(out).toContain('return (s32)((s64)(u32)a1 * (s64)(u32)a3);');
  });

  // The callee's low word a call left in v1 is not this function's write: a caller that reads only the
  // high word of a declared 64-bit result (`return (int)(g(a + 1) >> 32) + 1;`, as ido7.1 leaves it)
  // returns a word, and the low-word return check does not count v1 there.
  test('a declared 64-bit callee whose high word alone is read stays a word return', () => {
    const out = src(
      [
        '0:\taddiu\tsp,sp,-24',
        '4:\tsw\tra,20(sp)',
        '8:\tjal\t0 <f>',
        'c:\taddiu\ta0,a0,1',
        '10:\tlw\tra,20(sp)',
        '14:\taddiu\tsp,sp,24',
        '18:\taddiu\tv0,v0,1',
        '1c:\tjr\tra',
        '20:\tnop',
      ],
      { g: { params: ['s32'], returns: 's64' } },
      MIPS_IDO,
      [[8, 'R_MIPS_26', 'g']],
    );
    expect(out).toContain('s32 f(s32 a0)');
    expect(out).toContain('>> 32');
  });

  // But the word that widens the callee's low word in v1 drops it: ido7.1's `(s64)(int)g(a + 1)`
  // returns `sra v0,v1,31`, the sign word of the pair v0:v1.
  test('a sign word of the low word a declared 64-bit callee left in v1 still refuses', () => {
    const body = ['0:\taddiu\tsp,sp,-24', '4:\tsw\tra,20(sp)', '8:\tjal\t0 <f>', 'c:\taddiu\ta0,a0,1'];
    const tail = ['10:\tlw\tra,20(sp)', '14:\taddiu\tsp,sp,24', '18:\tsra\tv0,v1,0x1f', '1c:\tjr\tra', '20:\tnop'];
    expect(() =>
      src([...body, ...tail], { g: { params: ['s32'], returns: 's64' } }, MIPS_IDO, [[8, 'R_MIPS_26', 'g']]),
    ).toThrow(WIDE);
  });

  // The same over a low word narrowed in v1 first, `(s64)(short)g(a + 1)`: v1 is this function's
  // write, and its sign word in v0 widens it all the same.
  test('a sign word of a narrowed low word in v1 still refuses', () => {
    const body = ['0:\taddiu\tsp,sp,-24', '4:\tsw\tra,20(sp)', '8:\tjal\t0 <f>', 'c:\taddiu\ta0,a0,1'];
    const narrow = ['10:\tsll\tt9,v1,0x10', '14:\tsra\tv1,t9,0x10', '18:\tlw\tra,20(sp)', '1c:\taddiu\tsp,sp,24'];
    const tail = ['20:\tjr\tra', '24:\tsra\tv0,v1,0x1f'];
    const g: Prototypes = { g: { params: ['s32'], returns: 's64' } };
    expect(() => src([...body, ...narrow, ...tail], g, MIPS_IDO, [[8, 'R_MIPS_26', 'g']])).toThrow(WIDE);
  });

  // kmc's fixed point `(int)(((long long)a * b) >> 16)`: the 64-bit shift leaves its low word in v1,
  // and the word the function returns is built from v1 (`+ c`, a compare of it alone) or hands back
  // nothing of the product (`*p = ...; return 0;`). No 64-bit result's high word is returned, so
  // nothing is dropped.
  const FIXED_POINT = [
    '0:\tnop',
    '4:\tmult\ta0,a1',
    '8:\tmfhi\tt0',
    'c:\tmflo\tt1',
    '10:\tsrl\tv1,t1,0x10',
    '14:\tsll\ta0,t0,0x10',
    '18:\tor\tv1,v1,a0',
    '1c:\tsra\tv0,t0,0x10',
  ];

  test('a word return built from the low word v1 holds stays a word return', () => {
    const out = src([...FIXED_POINT, '20:\tjr\tra', '24:\taddu\tv0,v1,a2']);
    expect(out).toContain('s32 f(s32 a0, s32 a1, s32 a2)');
    expect(out).toContain('+ a2;');
  });

  test('a low word only stored under a constant return stays a word return', () => {
    const out = src([...FIXED_POINT, '20:\tsw\tv1,0(a2)', '24:\tjr\tra', '28:\tmove\tv0,zero']);
    expect(out).toContain('return 0;');
  });

  test('a compare of the low word alone is no borrow into a high word', () => {
    const out = src([...FIXED_POINT, '20:\tjr\tra', '24:\tsltiu\tv0,v1,7']);
    expect(out).toContain('< 7;');
  });

  // `t + (t << 32)` adds the low word into the high one: the return reads v1 as a word, but it is
  // a high word in its own right, so v1 is the result's low word and still refuses.
  test('a high word that adds the low word v1 holds still refuses', () => {
    expect(() =>
      src(['0:\tnop', '4:\tmult\ta0,a1', '8:\tmfhi\tt0', 'c:\tmflo\tv1', '10:\tjr\tra', '14:\taddu\tv0,t0,v1']),
    ).toThrow(WIDE);
  });

  // A negate of an extended low word, `-(s64)(int)(a * b)`: the high word is the sign word negated
  // less the borrow `sltu a0,zero,v1`, and reaches no `hi32`, only the borrow out of v1.
  test('a high word that subtracts the borrow out of v1 still refuses', () => {
    expect(() =>
      src([
        '0:\tmult\ta0,a1',
        '4:\tmfhi\ta0',
        '8:\tmflo\ta1',
        'c:\tmove\tv1,a1',
        '10:\tsra\tv0,a1,0x1f',
        '14:\tnegu\tv1,v1',
        '18:\tnegu\tv0,v0',
        '1c:\tsltu\ta0,zero,v1',
        '20:\tjr\tra',
        '24:\tsubu\tv0,v0,a0',
      ]),
    ).toThrow(WIDE);
  });

  // The same over a zero-extended low word, `-(u64)(u32)(t >> 16)`: the high word is `0 - borrow`.
  test('a borrow out of v1 under a constant high word still refuses', () => {
    const negate = ['20:\tmove\ta0,zero', '24:\tnegu\tv1,v1', '28:\tnegu\tv0,a0', '2c:\tsltu\ta2,zero,v1'];
    expect(() => src([...FIXED_POINT, ...negate, '30:\tjr\tra', '34:\tsubu\tv0,v0,a2'])).toThrow(WIDE);
  });

  test("a `mfhi` read alone stays a magic division's high word, not a pair", () => {
    expect(() => src(['0:\tmult\ta0,a1', '4:\tmfhi\tv0', '8:\tjr\tra', 'c:\tnop'])).toThrow(
      /no lowering for op 'mulh'/,
    );
  });
});

// THE CARRY CHAIN: O32 adds two pairs in words, the carry out of the low words compared back
// (`sltu C,L,B`) and added into the high ones; a subtract takes the borrow `sltu C,A,B` first.
describe('a 64-bit add or subtract over two register pairs', () => {
  test('gcc2.7.2kmc `lladd`: the carry added last', () => {
    const out = src([
      '0:\taddu\tv1,a1,a3',
      '4:\tsltu\tt0,v1,a3',
      '8:\taddu\tv0,a0,a2',
      'c:\tjr\tra',
      '10:\taddu\tv0,v0,t0',
    ]);
    expect(out).toContain('s64 f(s64 a0, s64 a1)');
    expect(out).toContain('return a0 + a1;');
  });

  // gcc2.7.2kmc `long long f(long long a, long long b) { long long s = a + b; return s + a; }`: both
  // chains read `a`'s words, and fold over the one `concat` of them the entry block holds
  test('a parameter pair two chains read is one parameter', () => {
    const out = src([
      '0:\taddu\tv1,a1,a3',
      '4:\tsltu\tt0,v1,a3',
      '8:\taddu\tv0,a0,a2',
      'c:\taddu\tv0,v0,t0',
      '10:\taddu\tv1,v1,a1',
      '14:\tsltu\ta2,v1,a1',
      '18:\taddu\tv0,v0,a0',
      '1c:\tjr\tra',
      '20:\taddu\tv0,v0,a2',
    ]);
    expect(out).toContain('s64 f(s64 a0, s64 a1)');
    expect(out).toContain('return a0 + a1 + a0;');
  });

  test('ido7.1 `lladd`: the carry added first', () => {
    const out = src(
      [
        '0:\taddu\tv1,a1,a3',
        '4:\tsltu\tat,v1,a3',
        '8:\taddu\tv0,at,a0',
        'c:\taddu\tv0,v0,a2',
        '10:\tjr\tra',
        '14:\tnop',
      ],
      {},
      MIPS_IDO,
    );
    expect(out).toContain('return a0 + a1;');
  });

  test('gcc2.7.2kmc `llsub`: the borrow before the low word', () => {
    const out = src([
      '0:\tsltu\tt0,a1,a3',
      '4:\tsubu\tv1,a1,a3',
      '8:\tsubu\tv0,a0,a2',
      'c:\tjr\tra',
      '10:\tsubu\tv0,v0,t0',
    ]);
    expect(out).toContain('return a0 - a1;');
  });

  test('ido7.1 `llsub`: the low word last, in the delay slot', () => {
    const out = src(
      ['0:\tsltu\tat,a1,a3', '4:\tsubu\tv0,a0,a2', '8:\tsubu\tv0,v0,at', 'c:\tjr\tra', '10:\tsubu\tv1,a1,a3'],
      {},
      MIPS_IDO,
    );
    expect(out).toContain('return a0 - a1;');
  });

  test('halves of no one pair (`b:a - d:c` spelled across the slots) stay words, and v1 keeps its refusal', () => {
    // `(a2 - a0) - (a1 <u a3)` is exactly the high word of `concat(a1, a2) - concat(a3, a0)`, a value
    // no parameter pair holds (`a2:a1` is no O32 pair): the chain stays words, and the v1 it writes
    // for nothing is the low word of a return this does not decide
    expect(() =>
      src(['0:\tsltu\tt0,a1,a3', '4:\tsubu\tv1,a1,a3', '8:\tsubu\tv0,a2,a0', 'c:\tjr\tra', '10:\tsubu\tv0,v0,t0']),
    ).toThrow(WIDE);
  });

  test('a word added to a pair: `x + (long long)a`', () => {
    const out = src([
      '0:\tsra\tv0,a0,0x1f',
      '4:\taddu\tv1,a3,a0',
      '8:\tsltu\tt6,v1,a0',
      'c:\taddu\tv0,a2,v0',
      '10:\tjr\tra',
      '14:\taddu\tv0,v0,t6',
    ]);
    expect(out).toContain('return a2 + (s64)a0;');
  });

  test('a sum of two widened squares (KMC fixed-point distance)', () => {
    const out = src([
      '0:\tmult\ta0,a0',
      '4:\tmfhi\tt0',
      '8:\tmflo\tt1',
      'c:\tmult\ta1,a1',
      '10:\tmfhi\tv0',
      '14:\tmflo\tv1',
      '18:\taddu\tv1,v1,t1',
      '1c:\tsltu\tt2,v1,t1',
      '20:\taddu\tv0,v0,t0',
      '24:\tjr\tra',
      '28:\taddu\tv0,v0,t2',
    ]);
    expect(out).toContain('return (s64)a1 * (s64)a1 + (s64)a0 * (s64)a0;');
  });

  test('a sum compared against something else is no carry, and v1 is scratch', () => {
    const out = src([
      '0:\taddu\tv1,a1,a3',
      '4:\tsltu\tt0,v1,a2',
      '8:\taddu\tv0,a0,a2',
      'c:\tjr\tra',
      '10:\taddu\tv0,v0,t0',
    ]);
    expect(out).not.toMatch(/s64/);
  });
});

// A 64-BIT VALUE ACROSS A CALL: an argument a declaration or the runtime's table sizes travels in an
// even pair, high word first (a0:a1, a2:a3), and a 64-bit result comes back in v0:v1, high word in
// v0. The synthetic `llmul`, `llmulw`, `llpass` rows at ido7.1.
describe('a 64-bit value crosses a call in O32 register pairs', () => {
  // IDO homes the four argument words and calls the helper with them still in a0..a3
  const HOMED = [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,20(sp)',
    '8:\tsw\ta0,24(sp)',
    'c:\tsw\ta1,28(sp)',
    '10:\tsw\ta2,32(sp)',
    '14:\tjal\t0 <f>',
    '18:\tsw\ta3,36(sp)',
    '1c:\tlw\tra,20(sp)',
    '20:\taddiu\tsp,sp,24',
    '24:\tjr\tra',
    '28:\tnop',
  ];

  test('ido7.1 `llmul`: `__ll_mul` over two parameter pairs is their product', () => {
    const out = src(HOMED, {}, MIPS_IDO, [[0x14, 'R_MIPS_26', '__ll_mul']]);
    expect(out).toContain('s64 f(s64 a0, s64 a1)');
    expect(out).toContain('return a0 * a1;');
  });

  test('ido7.1 `llmulw`: two words widened into the pairs `__ll_mul` takes', () => {
    const out = src(
      [
        '0:\taddiu\tsp,sp,-24',
        '4:\tsw\ta1,28(sp)',
        '8:\tlw\ta3,28(sp)',
        'c:\tmove\ta1,a0',
        '10:\tsw\tra,20(sp)',
        '14:\tsw\ta0,24(sp)',
        '18:\tsra\ta0,a0,0x1f',
        '1c:\tjal\t0 <f>',
        '20:\tsra\ta2,a3,0x1f',
        '24:\tlw\tra,20(sp)',
        '28:\taddiu\tsp,sp,24',
        '2c:\tjr\tra',
        '30:\tnop',
      ],
      {},
      MIPS_IDO,
      [[0x1c, 'R_MIPS_26', '__ll_mul']],
    );
    expect(out).toContain('return (s64)a0 * (s64)a1;');
  });

  const PASS = (lo: string, hi: string) => [
    '0:\taddiu\tsp,sp,-24',
    '4:\tsw\tra,20(sp)',
    '8:\tsw\ta0,24(sp)',
    'c:\tsw\ta1,28(sp)',
    '10:\tsw\ta2,32(sp)',
    '14:\tjal\t0 <f>',
    '18:\tsw\ta3,36(sp)',
    `1c:\tmove\ta0,${hi}`,
    '20:\tjal\t0 <f>',
    `24:\tmove\ta1,${lo}`,
    '28:\tlw\tra,20(sp)',
    '2c:\taddiu\tsp,sp,24',
    '30:\tmove\tv0,zero',
    '34:\tjr\tra',
    '38:\tnop',
  ];
  const PASS_RS: [number, string, string][] = [
    [0x14, 'R_MIPS_26', '__ll_mul'],
    [0x20, 'R_MIPS_26', 'llsink'],
  ];

  test('ido7.1 `llpass`: the pair a helper returned goes on whole to a declared 64-bit parameter', () => {
    const out = src(PASS('v1', 'v0'), { llsink: { params: ['long long'] } }, MIPS_IDO, PASS_RS);
    expect(out).toContain('llsink(a0 * a1);');
  });

  test('the halves handed over the other way round are no pair, and decline', () => {
    expect(() => src(PASS('v0', 'v1'), { llsink: { params: ['long long'] } }, MIPS_IDO, PASS_RS)).toThrow(
      /no lowering for op 'concat'/,
    );
  });

  test('gcc2.7.2kmc `lldivs`: `__divdi3` with the pairs still in a0..a3', () => {
    const out = src(
      [
        '0:\taddiu\tsp,sp,-24',
        '4:\tsw\tra,16(sp)',
        '8:\tjal\t0 <f>',
        'c:\tnop',
        '10:\tlw\tra,16(sp)',
        '14:\tjr\tra',
        '18:\taddiu\tsp,sp,24',
      ],
      {},
      MIPS_GCC,
      [[8, 'R_MIPS_26', '__divdi3']],
    );
    expect(out).toContain('return a0 / a1;');
  });
});

// Two words that are no value the lift can name — two loads here, loop-carried phis in
// snowboardkids2's `isqrt64` — stay the exact word ops they are: the chain is not folded into a
// `concat` nothing spells, which would decline a function that lifts.
describe('a carry chain over words that are no nameable pair', () => {
  test('a borrow over four loaded words stays word arithmetic', () => {
    const out = src([
      '0:\tlw\tt0,0(a0)',
      '4:\tlw\tt1,4(a0)',
      '8:\tlw\tt2,0(a1)',
      'c:\tlw\tt3,4(a1)',
      '10:\tsltu\tt4,t1,t3',
      '14:\tsubu\tt1,t1,t3',
      '18:\tsubu\tt0,t0,t2',
      '1c:\tsubu\tt0,t0,t4',
      '20:\tsw\tt0,0(a2)',
      '24:\tjr\tra',
      '28:\tsw\tt1,4(a2)',
    ]);
    expect(out).not.toContain('s64');
    expect(out).toContain(' - ');
  });
});

// Two incoming words are one 64-bit parameter only in the ABI's order (O32: the high word in the
// first register of an even pair), only where the function's own declaration does not type them as
// two words, and only where nothing else reads either word alone.
describe('argument words a carry chain reads as one parameter', () => {
  const W4 = { f: { params: ['s32', 's32', 's32', 's32'], returns: 's32' } };
  const lowFirst = [
    '0:\taddu\tv1,a0,a2',
    '4:\tsltu\tt0,v1,a2',
    '8:\taddu\tv0,a1,a3',
    'c:\tjr\tra',
    '10:\taddu\tv0,v0,t0',
  ];
  const highFirst = [
    '0:\taddu\tv1,a1,a3',
    '4:\tsltu\tt0,v1,a3',
    '8:\taddu\tv0,a0,a2',
    'c:\tjr\tra',
    '10:\taddu\tv0,v0,t0',
  ];

  test('the low word first is no O32 pair: the chain stays words', () => {
    expect(src(lowFirst, W4)).toContain('return a1 + a3 + (a0 + a2 < a2);');
  });

  test('the high word first is one', () => {
    expect(src(highFirst)).toBe('s64 f(s64 a0, s64 a1) {\n    return a0 + a1;\n}\n');
  });

  test('…but not where the own declaration types the four as words', () => {
    expect(src(highFirst, W4)).toContain(
      's32 f(s32 a0, s32 a1, s32 a2, u32 a3) {\n    return a0 + a2 + (a1 + a3 < a3);',
    );
  });

  // gcc2.7.2kmc `glo = al - bl; return ah - bh - (al < bl);`: the low difference is stored before
  // the high word folds, so `a1` and `a3` are words too, and no pair of them is a parameter
  // gcc2.7.2kmc `long long f(int x, long long a) { return a + x; }`: `a` is aligned to a2:a3, and a1,
  // which the body only writes, is the pad the ABI skips, minted because a slot above it is read
  const PADDED = [
    '0:\tmove\ta1,a0',
    '4:\tsra\ta0,a0,0x1f',
    '8:\taddu\tv1,a3,a1',
    'c:\tsltu\tt0,v1,a1',
    '10:\taddu\tv0,a2,a0',
    '14:\tjr\tra',
    '18:\taddu\tv0,v0,t0',
  ];

  test('the pad below an aligned pair is no parameter where the own declaration lays it out', () => {
    const own = { params: ['s32', 's64'], returns: 's64' };
    expect(src(PADDED, { f: own })).toContain('s64 f(s32 a0, s64 a1) {');
    expect(decompile('f', obj(PADDED), MIPS_GCC, { ownContextProto: own }).source).toContain('f(s32 a0, s64 a1) {');
  });

  test('…and stays a word where nothing declares the function', () => {
    expect(src(PADDED)).toContain('s64 f(s32 a0, s32 a1, s64 a2) {');
  });

  test('a low word also read as a word lifts the chain as words', () => {
    const out = src(
      [
        '0:\tsubu\tv0,a1,a3',
        '4:\tlui\tat,0x0',
        '8:\tsw\tv0,0(at)',
        'c:\tsubu\tv0,a0,a2',
        '10:\tsltu\ta1,a1,a3',
        '14:\tjr\tra',
        '18:\tsubu\tv0,v0,a1',
      ],
      {},
      MIPS_GCC,
      [
        [4, 'R_MIPS_HI16', 'glo'],
        [8, 'R_MIPS_LO16', 'glo'],
      ],
    );
    expect(out).not.toContain('s64');
    expect(out).toContain('return a0 - a2 - (a1 < a3);');
  });
});
