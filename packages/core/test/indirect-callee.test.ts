// Which declared pointer a call through a register calls, read off the address's SSA provenance
// (frontend/indirect-callee.ts `declaredPointerOf`): a whole element of a declared table, or a single
// declared pointer read whole, and nothing else.
import { describe, expect, test } from 'vitest';

import { declaredPointerOf } from '../src/frontend/indirect-callee';
import { type Op, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import { globalsFromContext } from '../src/proto-context';

const TABLE_CTX = `
typedef struct M420DllPlayerStruct { char pad[72]; int unk_48; } M420DllPlayerStruct;
typedef void (*M420DllUnkFunc)(M420DllPlayerStruct *);
extern M420DllUnkFunc lbl_1_data_EC[0xC];
`;

describe('which declared pointer an address was loaded from (declaredPointerOf)', () => {
  const ctx = globalsFromContext(`${TABLE_CTX} extern M420DllUnkFunc gOne;`, 'c');
  /** `load [&sym + idx + off]`, the index `i << shift` where a shift is given */
  const shape = (sym: string, off: number, shift?: number) => {
    const ops: Op[] = [];
    const base = mkValue(T.ptr(T.unk()));
    ops.push(mkOp('gaddr', { results: [base], attrs: { sym } }));
    let at = base;
    if (shift !== undefined) {
      const i = mkValue(T.unk(32));
      const scaled = mkValue(T.unk(32));
      at = mkValue(T.ptr(T.unk()));
      ops.push(mkOp('shl', { operands: [i], results: [scaled], attrs: { imm: shift } }));
      ops.push(mkOp('add', { operands: [base, scaled], results: [at] }));
    }
    const address = mkValue(T.unk(32));
    ops.push(mkOp('load', { operands: [at], results: [address], attrs: { off, width: 4, signed: false } }));
    return declaredPointerOf([{ ops }], address, ctx);
  };
  test('an element of a declared table, indexed or constant, and a single pointer read whole', () => {
    expect(shape('lbl_1_data_EC', 0, 2)?.spelling).toBe('M420DllUnkFunc');
    expect(shape('lbl_1_data_EC', 8)?.spelling).toBe('M420DllUnkFunc');
    expect(shape('gOne', 0)?.spelling).toBe('M420DllUnkFunc');
  });
  test('not a word inside an element, past the extent, under an unscaled index, or off a single pointer', () => {
    expect(shape('lbl_1_data_EC', 2)).toBeUndefined();
    expect(shape('lbl_1_data_EC', 48)).toBeUndefined();
    expect(shape('lbl_1_data_EC', 0, 1)).toBeUndefined();
    expect(shape('gOne', 4)).toBeUndefined();
    expect(shape('gOne', 0, 2)).toBeUndefined();
    expect(shape('undeclared', 0)).toBeUndefined();
  });
});
