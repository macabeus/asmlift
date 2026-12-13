// A FLOAT IN MEMORY IS SPELLED AS THAT FLOAT, OR NOT AT ALL (structure/structure.ts `floatCell`,
// l3/ast.ts `index.float`). A `load` whose result or a `store` whose value is a float — what
// frontend/fpu.ts `fpMemoryOp` builds — reaches the C backend as a cell that reads the float: a
// declared float global by its bare name, a `float *` by its subscript, and any other address
// through `float *`. Read through the integer of its width, C would convert it: two floats compared
// as integers, a float truncated on the store. These run the raise and the structurer on IR, the way
// `decompile` runs the tower's ends, so they hold for every FPU frontend.
import { describe, expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { T } from '../src/ir/types';
import { verify } from '../src/ir/verify';
import { derefStrideOk, ptrElemBytes } from '../src/l3/typing';
import { globalsFromContext } from '../src/proto-context';
import { recoverTypes } from '../src/raise/recover';
import { structure } from '../src/structure/structure';
import type { SymbolInfo } from '../src/symbols';
import { PPC_MWCC, structureOptionsFor } from '../src/target';

const emitC = (text: string, context?: string, symbols?: Map<string, SymbolInfo>): string => {
  const fn = parse(text);
  verify(fn);
  recoverTypes(fn);
  verify(fn);
  return cBackend.emit(
    structure(fn, {
      ...structureOptionsFor(PPC_MWCC, false),
      ...(context !== undefined ? { contextGlobals: globalsFromContext(context, 'c') } : {}),
      ...(symbols !== undefined ? { symbols } : {}),
    }),
  );
};

/** No float access reads or writes through an integer pointee. */
const noIntegerCell = (src: string) => expect(src).not.toMatch(/\((volatile )?[su](8|16|32) \*\)/);

// `int f(void){ return g <= h; }` over two floats: mwcc `lfs f1,g; lfs f0,h; fcmpo; cror`
const COMPARE = `fn f {
^bb0():
  %0: unk32 = gaddr {sym="g"}
  %1: f32 = load %0 {off=0, width=4, signed=true}
  %2: unk32 = gaddr {sym="h"}
  %3: f32 = load %2 {off=0, width=4, signed=true}
  %4: unk32 = fcmp_ole %1, %3
  ret %4
}
`;

describe('a float global', () => {
  test('one the context declares float is read by its bare name', () => {
    const src = emitC(COMPARE, 'float g; float h;');
    expect(src).toContain('return g <= h;');
    noIntegerCell(src);
  });

  test('one nothing declares is read through float *, never the integer the lift would declare', () => {
    const src = emitC(COMPARE);
    expect(src).toContain('*(float *)&g <= *(float *)&h');
    noIntegerCell(src);
  });

  test('one the context declares an integer is read through float *: the bare name would convert', () => {
    const src = emitC(COMPARE, 'int g; float h;');
    expect(src).toContain('*(float *)&g <= h');
    noIntegerCell(src);
  });

  test('a double the context declares is stored by its bare name, and a float it is not stored as', () => {
    const store = (t: string) => `fn f {
^bb0(%0: ${t}):
  %1: unk32 = gaddr {sym="g"}
  store %1, %0 {off=0, width=${t === 'f64' ? 8 : 4}}
  ret
}
`;
    expect(emitC(store('f64'), 'double g;')).toContain('g = a0;');
    const single = emitC(store('f32'), 'double g;');
    expect(single).toContain('*(float *)&g = a0;');
    noIntegerCell(single);
  });

  test('a global read both as a float and as an integer is no one scalar, and each access states its own', () => {
    const src = emitC(
      `fn f {
^bb0(%0: unk32):
  %1: unk32 = gaddr {sym="g"}
  %2: f32 = load %1 {off=0, width=4, signed=true}
  %3: unk32 = gaddr {sym="g"}
  %4: unk32 = load %3 {off=0, width=4, signed=true}
  %5: unk32 = fcmp_ole %2, %2
  %6: unk32 = add %4, %5
  ret %6
}
`,
      'float g;',
    );
    expect(src).toContain('*(float *)&g');
    expect(src).toContain('*(s32 *)&g');
  });
});

describe('a float pointer', () => {
  // `void cp(float *a, float *b){ b[1] = a[2]; }`
  test('a float copied between two pointers subscripts both as float *', () => {
    const src = emitC(`fn f {
^bb0(%0: unk32, %1: unk32):
  %2: f32 = load %0 {off=8, width=4, signed=true}
  store %1, %2 {off=4, width=4}
  ret
}
`);
    expect(src).toContain('float *a0');
    expect(src).toContain('a1[1] = a0[2];');
    noIntegerCell(src);
  });

  // `void cp(float *a, float *b, int i){ b[i] = a[i]; }`: the array forms (`aload`, `astore`)
  test('an element of a float array at a runtime index subscripts it as float *', () => {
    const src = emitC(`fn f {
^bb0(%0: unk32, %1: unk32, %2: unk32):
  %3: f32 = aload %0, %2 {elemSize=4, signed=true}
  astore %1, %2, %3 {elemSize=4}
  ret
}
`);
    expect(src).toContain('a1[a2] = a0[a2];');
    expect(src).toContain('float *a0');
    noIntegerCell(src);
  });

  // …and a double through the same rule, at eight bytes
  test('a double read through a pointer subscripts it as double *', () => {
    const src = emitC(`fn f {
^bb0(%0: unk32, %1: f64):
  %2: f64 = load %0 {off=16, width=8, signed=true}
  %3: f64 = fadd %2, %1
  ret %3
}
`);
    expect(src).toContain('double *a0');
    expect(src).toContain('a0[2] + a1');
  });

  // `float *nx(float *p){ *p = -*p; return p + 3; }` (real mwcc_242_81): the pointer the function
  // returns advances by three floats, which C spells as the element count, not as bytes through u8 *
  test('a float pointer advanced by whole elements adds the element count', () => {
    const src = emitC(`fn f {
^bb0(%0: unk32):
  %1: f32 = load %0 {off=0, width=4, signed=true}
  %2: f32 = fneg %1
  store %0, %2 {off=0, width=4}
  %3: unk32 = const {value=12}
  %4: unk32 = add %0, %3
  ret %4
}
`);
    expect(src).toContain('return a0 + 3;');
    expect(src).not.toContain('u8 *');
  });

  test('the element size of a float is its width, and it strides only a float access', () => {
    expect(ptrElemBytes(T.f32())).toBe(4);
    expect(ptrElemBytes(T.f64())).toBe(8);
    expect(ptrElemBytes(T.fUnstated())).toBe(0);
    // an integer word through `float *` would convert the float C reads: it takes the cast
    expect(derefStrideOk(T.ptr(T.f32()), 4, true)).toBe(false);
    expect(derefStrideOk(T.array(T.f32(), 4), 4, true)).toBe(false);
    expect(derefStrideOk(T.ptr(T.f32()), 4, true, true)).toBe(true);
    expect(derefStrideOk(T.ptr(T.s(32)), 4, true, true)).toBe(false);
    expect(derefStrideOk(T.ptr(T.s(32)), 4, true)).toBe(true);
  });
});

describe('a spelling that is no float declines', () => {
  // A map's struct member is typed from its width and sign (no map states a float), so the member
  // the access rules name for a 4-byte float is an integer, and C would convert through it.
  test('a map-declared struct member of the access width is an integer here, and the read declines', () => {
    const info: SymbolInfo = {
      name: 'gS',
      kind: 'data',
      declared: true,
      shape: 'struct',
      structName: 'S',
      size: 8,
      layout: [
        { name: 'a', offset: 0, size: 4, signed: true },
        { name: 'b', offset: 4, size: 4, signed: true },
      ],
    };
    expect(() =>
      emitC(
        `fn f {
^bb0(%0: f32):
  %1: unk32 = gaddr {sym="gS"}
  %2: f32 = load %1 {off=4, width=4, signed=true}
  %3: f32 = fadd %2, %0
  ret %3
}
`,
        undefined,
        new Map([['gS', info]]),
      ),
    ).toThrow(/moves a f32, and its spelling here is no f32: C would convert it/);
  });
});
