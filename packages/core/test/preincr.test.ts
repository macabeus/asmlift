// UNIT tests for the `/preincr` pre-respell variation (l3/preincr.ts): a read-modify-write of a
// memory cell whose new value the next statement uses, folded into `--cell` at that use — and every
// gate of PREINCR_GATES, each refusing a site the fold would make a different program, with the
// ablated table folding it (so each gate is what refuses it).
//
// Hand-built trees: the property is the fold's, whichever structured tree carries the shape. The
// row it was built for is `kleod:sub_0801DE44:agbcc`.
import { describe, expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { without } from '../src/l3/gates';
import { PREINCR_GATES, foldPreIncrements } from '../src/l3/preincr';
import { asg, c, v } from './helpers';

/** `a0[a1]`, a byte cell (unsigned unless said) */
const cell = (signed = false, base: Expr = v('a0'), idx: Expr = v('a1')): Expr => ({
  k: 'index',
  base,
  idx,
  width: 1,
  signed,
});
const bin = (op: '+' | '-' | '&' | '==' | '!=' | '&&', l: Expr, r: Expr): Expr => ({ k: 'bin', op, l, r });
const u8 = (e: Expr): Expr => ({ k: 'cast', to: T.u(8), e });
const store = (lval: Expr, value: Expr): Stmt => ({ k: 'store', lval, value });
const iff = (cond: Expr, then: Stmt[] = [{ k: 'exprstmt', value: { k: 'call', fn: 'f', args: [] } }]): Stmt => ({
  k: 'if',
  cond,
  then,
  else: [],
});
/** `v0 = LV; LV = v0 - 1;` — the read, then the store of the sum */
const rmw = (lv: Expr = cell(), name = 'v0', by = 1): Stmt[] => [asg(name, lv), store(lv, bin('-', v(name), c(by)))];
const fn = (body: Stmt[], locals: SFn['locals'] = [{ name: 'v0', type: T.s(32) }]): SFn => ({
  name: 'f',
  params: [
    { name: 'a0', type: T.ptr(T.u(8)) },
    { name: 'a1', type: T.s(32) },
  ],
  locals,
  retType: T.s(32),
  body,
});
const emit = (sfn: SFn | null): string => {
  expect(sfn).not.toBeNull();
  return cBackend.emit(sfn!);
};
/** `if ((u8)(v0 - 1) == 255) f();` after the read-modify-write — the row's first site */
const tested = (lv: Expr = cell()): Stmt[] => [...rmw(lv), iff(bin('==', u8(bin('-', v('v0'), c(1))), c(255)))];

describe('folds', () => {
  test('folds a decrement read into a local and tested at the cell width', () => {
    const src = emit(foldPreIncrements(fn(tested())));
    expect(src).toContain('if (--a0[a1] == 255)');
    expect(src).not.toContain('v0');
  });

  test('folds the sum stored through the local, tested under the cell mask', () => {
    const body: Stmt[] = [
      asg('v0', bin('-', cell(), c(1))),
      store(cell(), v('v0')),
      iff(bin('==', bin('&', v('v0'), c(0xff)), c(0))),
    ];
    expect(emit(foldPreIncrements(fn(body)))).toContain('if (--a0[a1] == 0)');
  });

  // the row's shape: the second update sits in the first test's arm
  test('folds a second site inside the arm of the first', () => {
    const inner = [
      asg('v1', cell(false, v('a0'), c(3))),
      store(cell(false, v('a0'), c(3)), bin('-', v('v1'), c(1))),
      iff(bin('==', bin('&', bin('-', v('v1'), c(1)), c(0xff)), c(0))),
    ];
    const body: Stmt[] = [...rmw(), iff(bin('==', u8(bin('-', v('v0'), c(1))), c(255)), inner)];
    const src = emit(
      foldPreIncrements(
        fn(body, [
          { name: 'v0', type: T.s(32) },
          { name: 'v1', type: T.s(32) },
        ]),
      ),
    );
    expect(src).toContain('if (--a0[a1] == 255)');
    expect(src).toContain('if (--a0[3] == 0)');
  });

  test('folds into an assignment to a local and into a return, and any step but one as a compound', () => {
    const toLocal = foldPreIncrements(
      fn(
        [...rmw(), asg('x', u8(bin('-', v('v0'), c(1)))), { k: 'return', value: v('x') }],
        [
          { name: 'v0', type: T.s(32) },
          { name: 'x', type: T.s(32) },
        ],
      ),
    );
    expect(emit(toLocal)).toContain('x = --a0[a1];');
    const returned = foldPreIncrements(
      fn([...rmw(cell(), 'v0', 3), { k: 'return', value: u8(bin('-', v('v0'), c(3))) }]),
    );
    expect(emit(returned)).toContain('return (a0[a1] -= 3);');
  });

  // the row's own shape: agbcc materializes a constant for later between the `sub` and the `strb`,
  // and the structurer places its local there
  test('folds past a register local set from literals between the read and the store', () => {
    const body: Stmt[] = [
      asg('v0', cell()),
      asg('v1', c(0)),
      store(cell(), bin('-', v('v0'), c(1))),
      iff(bin('==', u8(bin('-', v('v0'), c(1))), c(255))),
      { k: 'return', value: v('v1') },
    ];
    const src = emit(
      foldPreIncrements(
        fn(body, [
          { name: 'v0', type: T.s(32) },
          { name: 'v1', type: T.s(32) },
        ]),
      ),
    );
    expect(src).toMatch(/v1 = 0;\s*if \(--a0\[a1\] == 255\)/);
  });

  test('declines a tree with no site', () => {
    expect(foldPreIncrements(fn([{ k: 'return', value: cell() }], []))).toBeNull();
  });
});

/** The site is refused by `id`, and folded with `id` ablated: the gate is what refuses it. */
const refusedBy = (sfn: SFn, id: string): void => {
  expect(foldPreIncrements(sfn)).toBeNull();
  expect(foldPreIncrements(sfn, without(PREINCR_GATES, id))).not.toBeNull();
};

describe('refuses', () => {
  test('an address that reads memory is not folded', () => {
    const through = cell(false, { k: 'index', base: v('a0'), idx: c(0), width: 4, signed: false }, v('a1'));
    refusedBy(fn(tested(through)), 'address-reads-nothing');
  });

  test('a statement between that sets a name of the address is not folded', () => {
    const body: Stmt[] = [
      asg('v0', cell()),
      asg('a1', c(0)),
      store(cell(), bin('-', v('v0'), c(1))),
      iff(bin('==', u8(bin('-', v('v0'), c(1))), c(255))),
    ];
    refusedBy(fn(body), 'address-unchanged');
  });

  test('a local read again later is not folded', () => {
    refusedBy(fn([...tested(), { k: 'return', value: v('v0') }]), 'value-used-once');
  });

  test('a local narrower than a word is not folded', () => {
    refusedBy(fn(tested(), [{ name: 'v0', type: T.u(8) }]), 'value-holds-the-cell');
  });

  test('a cell of unknown type is not folded', () => {
    const member: Expr = { k: 'field', base: v('gUnknown'), name: 'm' };
    refusedBy(fn(tested(member)), 'use-reads-new-value');
  });

  test('a use at another width or sign is not folded', () => {
    const s8: Expr = { k: 'cast', to: T.s(8), e: bin('-', v('v0'), c(1)) };
    refusedBy(fn([...rmw(), iff(bin('==', s8, c(-1)))]), 'use-reads-new-value');
  });

  test('a mask that is not the cell width is not folded', () => {
    refusedBy(fn([...rmw(), iff(bin('==', bin('&', bin('-', v('v0'), c(1)), c(0x7f)), c(0)))]), 'use-reads-new-value');
  });

  test('a use under a short-circuit operator is not folded', () => {
    const cond = bin('&&', bin('!=', v('a1'), c(0)), bin('==', u8(bin('-', v('v0'), c(1))), c(255)));
    refusedBy(fn([...rmw(), iff(cond)]), 'use-runs-once');
  });

  test('an assignment of the new value to a global is not folded', () => {
    refusedBy(fn([...rmw(), asg('gOut', u8(bin('-', v('v0'), c(1))))]), 'use-runs-once');
  });

  // a loop test runs again every iteration, and a store is a second write the update may race:
  // neither is a position the fold looks in at all
  test('a use in a loop test or a store is not folded, being no position the fold looks in', () => {
    const sum = u8(bin('-', v('v0'), c(1)));
    expect(foldPreIncrements(fn([...rmw(), { k: 'while', cond: bin('!=', sum, c(0)), body: [] }]))).toBeNull();
    expect(foldPreIncrements(fn([...rmw(), store(cell(false, v('a0'), c(9)), sum)]))).toBeNull();
  });

  test('a use beside a memory read is not folded', () => {
    refusedBy(
      fn([...rmw(), iff(bin('==', u8(bin('-', v('v0'), c(1))), cell(false, v('a0'), c(0))))]),
      'use-touches-nothing-else',
    );
  });

  test('a site inside a loop is not folded', () => {
    refusedBy(fn([{ k: 'while', cond: bin('!=', v('a1'), c(0)), body: tested() }]), 'outside-loops');
  });
});
