import { describe, expect, test } from 'vitest';

import { parse } from '../src/ir/parse';
import type { IrType } from '../src/ir/types';
import { T } from '../src/ir/types';
import type { Expr } from '../src/l3/ast';
import { hasClobberedCopyRead, sequentialize } from '../src/structure/edge-copies';
import { c } from './helpers';

const U8 = T.int(8, false);
const v = (name: string): Expr => ({ k: 'var', name });
const bin = (op: '+' | '-' | '*' | '|' | '<<', l: Expr, r: Expr): Expr => ({ k: 'bin', op, l, r });
const u8 = (e: Expr): Expr => ({ k: 'cast', to: U8, e });
// Base10DigitsToHexNibbles' back edge: `v0 = v1` first in the record, `r` reads v0 under a u8 cast
const digit = u8(bin('-', v('v0'), bin('*', v('v1'), c(10))));
const copies = () => [
  { name: 'v0', value: v('v1') },
  { name: 'r', value: bin('|', v('r'), bin('<<', digit, bin('<<', v('i'), c(2)))) },
  { name: 'i', value: bin('+', v('i'), c(1)) },
];
const run = (nameReads?: () => boolean) => {
  const types = new Map<string, IrType>([
    ['v0', T.u(16)],
    ['r', T.u(16)],
    ['i', U8],
  ]);
  return { out: sequentialize(copies(), types, { n: 0 }, 'f', nameReads), types };
};

describe('/copy-name: keep the record order by naming the clobbered read', () => {
  test('the default emits the reader first', () => {
    expect(run().out.map((s) => s.k === 'assign' && s.name)).toEqual(['r', 'v0', 'i']);
  });

  test('named: the cast goes into a temp at its own type, then the first copy, then the reader', () => {
    const { out, types } = run(() => true);
    expect(out).toEqual([
      { k: 'assign', name: 't0', value: digit },
      { k: 'assign', name: 'v0', value: v('v1') },
      { k: 'assign', name: 'r', value: bin('|', v('r'), bin('<<', v('t0'), bin('<<', v('i'), c(2)))) },
      { k: 'assign', name: 'i', value: bin('+', v('i'), c(1)) },
    ]);
    expect(types.get('t0')).toEqual(U8);
  });

  test('the option is asked only where it would change the emission, and its false is the default', () => {
    let asked = 0;
    const off = run(() => (asked++, false)).out;
    expect(asked).toBe(1);
    expect(off).toEqual(run().out);
    // a copy set no copy of which clobbers another's read never asks
    let never = 0;
    sequentialize(
      [
        { name: 'a', value: c(1) },
        { name: 'b', value: v('x') },
      ],
      new Map(),
      { n: 0 },
      'f',
      () => (never++, true),
    );
    expect(never).toBe(0);
  });

  test('a read not under an integer cast is left to the default', () => {
    const bare = [
      { name: 'v0', value: v('v1') },
      { name: 'r', value: bin('|', v('r'), v('v0')) },
    ];
    expect(sequentialize(bare, new Map(), { n: 0 }, 'f', () => true).map((s) => s.k === 'assign' && s.name)).toEqual([
      'r',
      'v0',
    ]);
    // a volatile cast is a device access, never moved
    const vol = [
      { name: 'v0', value: v('v1') },
      { name: 'r', value: { k: 'cast', to: U8, e: v('v0'), volatile: true } as Expr },
    ];
    expect(sequentialize(vol, new Map(), { n: 0 }, 'f', () => true).map((s) => s.k === 'assign' && s.name)).toEqual([
      'r',
      'v0',
    ]);
  });

  test('a cast that also reads another pending destination still names: every name holds its old value', () => {
    const tangled = [
      { name: 'v0', value: v('v1') },
      { name: 'r', value: u8(bin('+', v('v0'), v('r'))) },
    ];
    expect(sequentialize(tangled, new Map(), { n: 0 }, 'f', () => true)).toEqual([
      { k: 'assign', name: 't0', value: u8(bin('+', v('v0'), v('r'))) },
      { k: 'assign', name: 'v0', value: v('v1') },
      { k: 'assign', name: 'r', value: v('t0') },
    ]);
  });
});

describe("/copy-name gate: an edge where one copy is built from another copy's destination", () => {
  // The loop's back edge copies `%1 <- %4` while `%5` is computed from `%1`'s old value.
  const LOOP = `fn f {
^bb0(%0: s32):
  br ^bb1(%0, %0)
^bb1(%1: s32, %2: s32):
  %3: s32 = const {value=10}
  %4: s32 = udiv %1, %3
  %5: s32 = sub %1, %3
  %6: s32 = or %2, %5
  br ^bb1(%4, %6)
}`;
  test("admits a back edge whose second copy reads the first copy's destination", () => {
    expect(hasClobberedCopyRead(parse(LOOP))).toBe(true);
  });

  test('withholds an edge whose copies read only their own destinations', () => {
    const fn = parse(`fn f {
^bb0(%0: s32):
  br ^bb1(%0, %0)
^bb1(%1: s32, %2: s32):
  %3: s32 = const {value=1}
  %4: s32 = add %1, %3
  %5: s32 = add %2, %3
  br ^bb1(%4, %5)
}`);
    expect(hasClobberedCopyRead(fn)).toBe(false);
  });

  test("withholds a forward edge: its arguments cannot read the target block's own params", () => {
    const fn = parse(`fn f {
^bb0(%0: s32, %1: s32):
  %2: s32 = add %0, %1
  br ^bb1(%2, %0)
^bb1(%3: s32, %4: s32):
  ret %3
}`);
    expect(hasClobberedCopyRead(fn)).toBe(false);
  });
});
