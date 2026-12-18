// UNIT tests for the `cellupdate` expression node (l3/ast.ts): how each backend spells a cell update of
// a memory cell, what type it has, and the walks that must see it read AND write its cell — the
// shared effect predicate, the effect contract's count of a volatile cell, and DCE's keep list.
//
// Hand-built AST, the way postincr.test.ts pins its sibling: the coverage is the property, not
// which pass produces the shape today. Its one producer is l3/preincr.ts (preincr.test.ts).
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { pascalBackend } from '../src/backend/pascal';
import { assertEffectsPreserved } from '../src/contracts';
import { type Fn, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import { type Expr, type SFn, type Stmt, exprEquals, exprHasEffect } from '../src/l3/ast';
import { eliminateDeadStores } from '../src/l3/dce';
import { exprCType, renderedIntSignedness } from '../src/l3/typing';
import { c, v } from './helpers';

/** `p[i]`, a byte or halfword cell of the width and sign given */
const cell = (width: number, signed: boolean, base: Expr = v('a0'), idx: Expr = v('a1')): Expr => ({
  k: 'index',
  base,
  idx,
  width,
  signed,
});
const pre = (lv: Expr, by = -1): Expr => ({ k: 'cellupdate', lv, by });

const fnWith = (body: Stmt[], locals: SFn['locals'] = []): SFn => ({
  name: 'f',
  params: [
    { name: 'a0', type: T.ptr(T.u(8)) },
    { name: 'a1', type: T.s(32) },
  ],
  locals,
  retType: T.s(32),
  body,
});

// A prefix operator over the access, parenthesized under a postfix parent like any prefix form; any
// step but one is the compound assignment, ALWAYS parenthesized — it binds looser than everything.
test('the C backend spells a cell update prefix for a unit step and as a compound assignment otherwise', () => {
  const src = cBackend.emit(
    fnWith([
      { k: 'if', cond: { k: 'bin', op: '==', l: pre(cell(1, false)), r: c(255) }, then: [], else: [] },
      { k: 'if', cond: { k: 'bin', op: '<', l: pre(cell(1, false), 1), r: v('a1') }, then: [], else: [] },
      { k: 'return', value: { k: 'bin', op: '&', l: pre(cell(1, false), -3), r: c(7) } },
    ]),
  );
  expect(src).toContain('if (--a0[a1] == 255)');
  expect(src).toContain('if (++a0[a1] < a1)');
  expect(src).toContain('return (a0[a1] -= 3) & 7;');
});

test('a negation of a pre-decrement keeps the two minus signs apart', () => {
  const src = cBackend.emit(fnWith([{ k: 'return', value: { k: 'un', op: '-', e: pre(cell(1, false)) } }]));
  expect(src).toContain('return -(--a0[a1]);');
});

// A pass that rewrote the access into a value would leave nothing to update: refused, never printed
// as `--v`, which would update a temporary and leave the cell alone.
test('the C backend refuses a cell update whose operand is no memory access', () => {
  expect(() => cBackend.emit(fnWith([{ k: 'return', value: pre(v('a1')) }]))).toThrow(/no memory access/);
});

test('the Pascal backend declines a cell update loud', () => {
  expect(() => pascalBackend.emit(fnWith([{ k: 'return', value: pre(cell(1, false)) }]))).toThrow(/cell update/);
});

// C89 3.3.16: an assignment expression has the type of its left operand, so `--g.b` on an `s8` is an
// `s8` that promotes to a signed int — which is what makes `--b == -1` a compare of the new value.
test('a cell update has the type of its cell and promotes as the cell does', () => {
  const vt = (n: string) => (n === 'a0' ? T.ptr(T.u(8)) : n === 'a1' ? T.s(32) : undefined);
  const u8 = pre(cell(1, false));
  expect(exprCType(u8, vt)).toEqual(T.u(8));
  expect(renderedIntSignedness(u8, vt)).toBe(true);
  const word = pre(cell(4, false, { k: 'cast', to: T.ptr(T.u(32)), e: v('a0') }));
  expect(exprCType(word, vt)).toEqual(T.u(32));
  expect(renderedIntSignedness(word, vt)).toBe(false);
});

test('a cell update is an effect, and its step and its cell are part of the spelling', () => {
  expect(exprHasEffect(pre(cell(1, false)))).toBe(true);
  expect(exprHasEffect({ k: 'bin', op: '==', l: pre(cell(1, false)), r: c(0) })).toBe(true);
  expect(exprEquals(pre(cell(1, false)), pre(cell(1, false)))).toBe(true);
  expect(exprEquals(pre(cell(1, false)), pre(cell(1, false), 1))).toBe(false);
  expect(exprEquals(pre(cell(1, false)), pre(cell(1, false, v('a0'), c(2))))).toBe(false);
  expect(exprEquals(pre(cell(1, false)), cell(1, false))).toBe(false);
});

// A dead local whose value updates a cell is not dead: deleting the assignment deletes the store.
test('DCE keeps an otherwise dead assignment whose value updates a cell', () => {
  const sfn = fnWith(
    [
      { k: 'assign', name: 'v0', value: pre(cell(1, false)) },
      { k: 'return', value: c(0) },
    ],
    [{ name: 'v0', type: T.s(32) }],
  );
  expect(JSON.stringify(eliminateDeadStores(sfn).body)).toContain('cellupdate');
});

// The effect contract reads `--REG` as a read, the write, and a read back of the cell: the least
// count above one, where agbcc makes 3 reads, gcc 2.7.2 and KMC gcc 2, IDO 7.1 and mwcc 1. The
// asm's one read and one write refuse it, which is what refuses a fold of a volatile cell the tree does not show qualified.
test('the effect contract counts a cell update of a device register as two reads and one write', () => {
  const REG = 0x4000006;
  const ir = (write: boolean, readBack = true): Fn => {
    const base = mkValue(T.ptr(T.u(16)));
    const attrs = { off: 0, width: 2, volatile: true };
    const read = () =>
      mkOp('load', { operands: [base], results: [mkValue(T.u(16))], attrs: { ...attrs, signed: false } });
    return {
      name: 'F',
      blocks: [
        {
          params: [],
          ops: [
            mkOp('const', { results: [base], attrs: { value: REG } }),
            read(),
            ...(write ? [mkOp('store', { operands: [base, mkValue(T.u(16))], attrs })] : []),
            ...(readBack ? [read()] : []),
            mkOp('ret', {}),
          ],
        },
      ],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
  };
  const reg: Expr = {
    k: 'index',
    base: { k: 'cast', to: T.ptr(T.u(16)), e: c(REG), volatile: true },
    idx: c(0),
    width: 2,
    signed: false,
  };
  const test1: Stmt = { k: 'if', cond: { k: 'bin', op: '==', l: pre(reg), r: c(0) }, then: [], else: [] };
  const sfn = (body: Stmt[]): SFn => ({ name: 'F', params: [], locals: [], retType: T.void(), body });
  const check = (write: boolean, body: Stmt[], readBack = true) =>
    assertEffectsPreserved(ir(write, readBack), sfn(body), { pollStoreMotion: 'sinks' });
  expect(() => check(true, [test1])).not.toThrow();
  expect(() => check(false, [test1])).toThrow(/write/);
  expect(() => check(true, [test1], false)).toThrow(/emitted 2 reads of the device register at 0x4000006 on one path/);
  expect(() => check(true, [test1, test1])).toThrow(/emitted 4 reads of the device register at 0x4000006 on one path/);
});
