// `/argmul` (l3/argmul.ts): a product of a parameter built in a copy of the parameter
// (pokeemerald MathUtil_Mul16Shift: `result = x; result *= y; result /= (1 << s);`).
import { expect, test } from 'vitest';

import { T } from '../src/ir/types';
import { copyParamIntoProduct } from '../src/l3/argmul';
import type { Expr, SFn } from '../src/l3/ast';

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
