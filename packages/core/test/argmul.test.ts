// `/argmul` (l3/regspell.ts `copyParamIntoProduct`): a product of a parameter built in a copy of the parameter
// (pokeemerald MathUtil_Mul16Shift: `result = x; result *= y; result /= (1 << s);`).
import { expect, test } from 'vitest';

import { T } from '../src/ir/types';
import type { Expr, SFn } from '../src/l3/ast';
import { copyParamIntoProduct } from '../src/l3/regspell';

const v = (name: string): Expr => ({ k: 'var', name });
const fnOf = (value: Expr, addressed = false): SFn =>
  ({
    name: 'f',
    params: [
      { name: 'a0', type: T.u(8) },
      { name: 'a1', type: T.s(16) },
      { name: 'a2', type: T.s(16) },
    ],
    locals: [],
    ret: T.s(32),
    body: [
      ...(addressed
        ? [
            {
              k: 'exprstmt' as const,
              value: { k: 'call' as const, fn: 'g', args: [{ k: 'addr' as const, name: 'a1' }] },
            },
          ]
        : []),
      { k: 'return', value },
    ],
  }) as unknown as SFn;

const product: Expr = { k: 'bin', op: '*', l: v('a1'), r: v('a2') };
const shifted: Expr = {
  k: 'cast',
  to: T.s(16),
  e: { k: 'bin', op: '/', l: product, r: { k: 'bin', op: '<<', l: { k: 'const', value: 1 }, r: v('a0') } },
};

test('the product moves into a copy of its parameter, assigned in place, ahead of the return', () => {
  const out = copyParamIntoProduct(fnOf(shifted));
  expect(out).not.toBeNull();
  expect(out!.locals).toEqual([{ name: 'w0', type: T.s(32) }]);
  expect(out!.body.slice(0, 2)).toEqual([
    { k: 'assign', name: 'w0', value: v('a1') },
    { k: 'assign', name: 'w0', value: { ...product, l: v('w0') } },
  ]);
  expect(out!.body[2]).toEqual({
    k: 'return',
    value: { ...shifted, e: { ...(shifted as { e: Expr }).e, l: v('w0') } },
  });
});

test('a product whose right operand reads memory, or of an address-taken parameter, is left alone', () => {
  const load: Expr = {
    k: 'bin',
    op: '*',
    l: v('a1'),
    r: { k: 'index', base: v('a2'), idx: { k: 'const', value: 0 }, width: 4, signed: true },
  } as Expr;
  expect(copyParamIntoProduct(fnOf(load))).toBeNull();
  expect(copyParamIntoProduct(fnOf(shifted, true))).toBeNull();
});

test('a product with no parameter on its left is left alone', () => {
  expect(copyParamIntoProduct(fnOf({ k: 'bin', op: '*', l: { k: 'const', value: 3 }, r: v('a2') }))).toBeNull();
});

const wide = (type: ReturnType<typeof T.s>): SFn =>
  ({
    name: 'f',
    params: [
      { name: 'a0', type },
      { name: 'a1', type },
    ],
    locals: [],
    ret: T.s(32),
    body: [{ k: 'return', value: { k: 'bin', op: '*', l: v('a0'), r: v('a1') } }],
  }) as unknown as SFn;

test('a product wider than a word is left alone: no 32-bit local holds it', () => {
  // `long long f(long long x, long long y) { return x * y; }`
  expect(copyParamIntoProduct(wide(T.s(64)))).toBeNull();
  expect(copyParamIntoProduct(wide(T.u(64)))).toBeNull();
  // `(s32)(((s64)a * b) >> 16)`: s32 parameters widened by a cast (pokeemerald MathUtil_Mul32)
  const cast = (name: string): Expr => ({ k: 'cast', to: T.s(64), e: v(name) });
  const fx: SFn = {
    ...wide(T.s(32)),
    body: [
      {
        k: 'return',
        value: {
          k: 'cast',
          to: T.s(32),
          e: {
            k: 'bin',
            op: '>>',
            l: { k: 'bin', op: '*', l: cast('a0'), r: cast('a1') },
            r: { k: 'const', value: 16 },
          },
        },
      },
    ],
  } as unknown as SFn;
  expect(copyParamIntoProduct(fx)).toBeNull();
});

test('a product in the right operand of && or || is not staged ahead of the statement', () => {
  // `return c < 8 && a * (b >> c) > 3;` — the shift runs only where c < 8
  const guarded = (op: '&&' | '||'): Expr => ({
    k: 'bin',
    op,
    l: { k: 'bin', op: '<', l: v('a0'), r: { k: 'const', value: 8 } },
    r: { k: 'bin', op: '>', l: product, r: { k: 'const', value: 3 } },
  });
  expect(copyParamIntoProduct(fnOf(guarded('&&')))).toBeNull();
  expect(copyParamIntoProduct(fnOf(guarded('||')))).toBeNull();
  // the left operand always runs, so a product there is still taken
  const left: Expr = {
    k: 'bin',
    op: '&&',
    l: { k: 'bin', op: '>', l: product, r: { k: 'const', value: 3 } },
    r: v('a0'),
  };
  expect(copyParamIntoProduct(fnOf(left))?.body[1]).toEqual({
    k: 'assign',
    name: 'w0',
    value: { ...product, l: v('w0') },
  });
});
