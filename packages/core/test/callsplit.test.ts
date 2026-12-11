import { describe, expect, test } from 'vitest';

import { T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { splitCallArgs } from '../src/l3/callsplit';
import { c } from './helpers';

const U8 = T.int(8, false);
const v = (name: string): Expr => ({ k: 'var', name });
const call = (fn: string, args: Expr[]): Extract<Expr, { k: 'call' }> => ({ k: 'call', fn, args });
const narrow = (e: Expr): Expr => ({ k: 'cast', to: U8, e });
const fn = (body: Stmt[], locals: SFn['locals'] = []): SFn => ({
  name: 'f',
  params: [
    { name: 'a0', type: T.u(32) },
    { name: 'a1', type: T.u(32) },
  ],
  locals,
  retType: T.void(),
  body,
});
const stmt = (args: Expr[]): Stmt => ({ k: 'exprstmt', value: call('take', args) });

describe('/callsplit: a narrowed call argument as its own statement', () => {
  test('the inner call moves into a fresh s32 local, and the cast reads it', () => {
    const buf = { name: 'sp0', type: T.array(U8, 16) };
    const out = splitCallArgs(
      fn([stmt([narrow(v('a0')), v('sp0'), narrow(call('width', [c(1), v('sp0')])), c(255)])], [buf]),
    );
    expect(out?.locals).toEqual([buf, { name: 'v0', type: T.s(32) }]);
    expect(out?.body).toEqual([
      { k: 'assign', name: 'v0', value: call('width', [c(1), v('sp0')]) },
      stmt([narrow(v('a0')), v('sp0'), narrow(v('v0')), c(255)]),
    ]);
  });

  test('an assignment of the outer call splits the same way, and nested lists are reached', () => {
    const inner: Stmt = { k: 'assign', name: 'a1', value: call('take', [v('a0'), narrow(call('width', [v('a0')]))]) };
    const out = splitCallArgs(fn([{ k: 'if', cond: v('a0'), then: [inner], else: [] }]));
    const arm = out?.body[0];
    expect(arm?.k === 'if' && arm.then.map((s) => s.k)).toEqual(['assign', 'assign']);
  });

  test('a sibling argument the inner call could observe declines the site', () => {
    const global = stmt([v('gCount'), narrow(call('width', []))]);
    expect(splitCallArgs(fn([global]))).toBeNull();
    const load = stmt([{ k: 'index', base: v('a0'), idx: c(0), width: 4, signed: false }, narrow(call('width', []))]);
    expect(splitCallArgs(fn([load]))).toBeNull();
    // a local whose address the function takes
    const local = { name: 'x', type: T.s(32) };
    const escaped = fn(
      [{ k: 'exprstmt', value: call('g', [{ k: 'addr', name: 'x' }]) }, stmt([v('x'), narrow(call('width', []))])],
      [local],
    );
    expect(splitCallArgs(escaped)).toBeNull();
    const volatileLocal = fn([stmt([v('x'), narrow(call('width', []))])], [{ ...local, volatile: true }]);
    expect(splitCallArgs(volatileLocal)).toBeNull();
    // another call anywhere among the arguments
    expect(splitCallArgs(fn([stmt([call('h', []), narrow(call('width', []))])]))).toBeNull();
  });

  test('two narrowed calls, a word-wide cast, or a non-integer return declines', () => {
    expect(splitCallArgs(fn([stmt([narrow(call('g', [])), narrow(call('width', []))])]))).toBeNull();
    expect(splitCallArgs(fn([stmt([v('a0'), { k: 'cast', to: T.u(32), e: call('width', []) }])]))).toBeNull();
    const site = fn([stmt([v('a0'), narrow(call('width', []))])]);
    expect(splitCallArgs(site, { width: { returns: 'u8 *' } })).toBeNull();
    expect(splitCallArgs(site, { width: { returns: 'float' } })).toBeNull();
    expect(splitCallArgs(fn([stmt([v('a0'), narrow({ ...call('width', []), wide64: true })])]))).toBeNull();
    expect(splitCallArgs(site, { width: { returns: 's32' } })).not.toBeNull();
  });

  test('the fresh name collides with nothing the function mentions', () => {
    const out = splitCallArgs(fn([stmt([v('v0'), narrow(call('width', []))])], [{ name: 'v0', type: T.s(32) }]));
    expect(out?.locals.map((l) => l.name)).toEqual(['v0', 'v1']);
  });
});
