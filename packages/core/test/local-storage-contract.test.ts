// UNIT tests for the respell-variation boundary contract `assertLocalStorageStaysInteger`
// (contracts.ts): a variation must not re-type an access to a local object's bytes as anything
// but an integer. The frame audit licenses a runtime index wider than a byte only while every
// access is one integer type (frontend/frame-objects.ts `indexedWidth`); a pointer is an alias set
// of its own in agbcc, which reads it stale past an integer store to the same bytes.
import { describe, expect, test } from 'vitest';

import { ContractError, assertFrameUnionsViewed, assertLocalStorageStaysInteger } from '../src/contracts';
import { type IrType, T } from '../src/ir/types';
import { type Expr, type SFn } from '../src/l3/ast';

const elem = (field: IrType): Extract<IrType, { kind: 'struct' }> => ({
  kind: 'struct',
  name: 'Elem0',
  fields: [
    { off: 0, type: T.s(32), name: 'field_0' },
    { off: 4, type: field, name: 'field_4' },
  ],
  size: 8,
});

/** `v = ((struct Elem0 *)<over>)[a1].field_4;` beside `((s32 *)sp0)[a1] = 0;`, with `p0 = (s32 *)sp0` */
const tree = (field: IrType, over: Expr): SFn => {
  const st = elem(field);
  return {
    name: 'f',
    params: [{ name: 'a1', type: T.s(32) }],
    locals: [
      { name: 'v', type: T.s(32) },
      { name: 'p0', type: T.ptr(T.s(32)) },
      { name: 'sp0', type: T.array(T.u(8), 16) },
    ],
    retType: T.void(),
    body: [
      { k: 'assign', name: 'p0', value: { k: 'cast', to: T.ptr(T.s(32)), e: { k: 'var', name: 'sp0' } } },
      {
        k: 'store',
        lval: { k: 'index', base: { k: 'var', name: 'p0' }, idx: { k: 'var', name: 'a1' }, width: 4, signed: true },
        value: { k: 'const', value: 0 },
      },
      {
        k: 'assign',
        name: 'v',
        value: {
          k: 'field',
          name: 'field_4',
          base: {
            k: 'index',
            base: { k: 'cast', to: T.ptr(st), e: over },
            idx: { k: 'var', name: 'a1' },
            width: 8,
            signed: true,
          },
        },
      },
    ],
    structs: [{ name: st.name, fields: st.fields, size: st.size }],
  };
};

const sp0: Expr = { k: 'var', name: 'sp0' };
const p0: Expr = { k: 'var', name: 'p0' };

describe('what assertLocalStorageStaysInteger refuses', () => {
  test('an element-struct field over the bytes re-typed a pointer', () => {
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), sp0), tree(T.ptr(T.void()), sp0))).toThrow(ContractError);
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), sp0), tree(T.ptr(T.void()), sp0))).toThrow(/void\*/);
  });

  test('the same, reached through a local the bytes’ address was copied into', () => {
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), p0), tree(T.ptr(T.void()), p0))).toThrow(ContractError);
  });
});

describe('what assertLocalStorageStaysInteger leaves alone', () => {
  test('an integer re-typing, and the identity', () => {
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), sp0), tree(T.u(32), sp0))).not.toThrow();
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), sp0), tree(T.s(32), sp0))).not.toThrow();
  });

  test('a pointer field over memory that is not the frame', () => {
    const rom: Expr = { k: 'const', value: 0x08001000 };
    expect(() => assertLocalStorageStaysInteger(tree(T.s(32), rom), tree(T.ptr(T.void()), rom))).not.toThrow();
  });

  // a DIFFERENTIAL: a type the tree it derives from already read the bytes at is the source's own
  test('a pointer the tree it derives from already read the bytes at', () => {
    expect(() => assertLocalStorageStaysInteger(tree(T.ptr(T.void()), sp0), tree(T.ptr(T.void()), sp0))).not.toThrow();
  });
});

// A FRAME UNION (frontend/frame-objects.ts `unionViews`) is alias-safe only while every access is a
// member access: `assertFrameUnionsViewed`, checked on the default tree and on every respelled one.
// Compiled, agbcc returns a stale `mov r0, #0x1` for `*u.half = 1; u.word[0] = x; return *u.half;`
// and for the cast twin, and reloads for `u.half[0]`.
describe('a frame union is accessed only through its views', () => {
  const U: IrType = {
    kind: 'union',
    members: [
      { off: 0, type: T.array(T.s(32), 1), name: 'word' },
      { off: 0, type: T.array(T.u(16), 2), name: 'half' },
    ],
    size: 4,
  };
  const half = (sub: boolean): Expr => ({
    k: 'index',
    base: { k: 'field', base: { k: 'var', name: 'sp0' }, name: 'half', dot: true },
    idx: { k: 'const', value: 0 },
    width: 2,
    signed: false,
    ...(sub ? { subscript: true as const } : {}),
  });
  const withRead = (read: Expr, extra: SFn['body'] = [], locals: SFn['locals'] = []): SFn => ({
    name: 'f',
    params: [{ name: 'a0', type: T.s(32) }],
    locals: [{ name: 'sp0', type: U }, ...locals],
    retType: T.s(32),
    body: [
      {
        k: 'exprstmt',
        value: { k: 'call', fn: 'fill', args: [{ k: 'addr', name: 'sp0' }] },
      },
      ...extra,
      { k: 'return', value: read },
    ],
  });
  const viewed = withRead(half(true));

  test('a subscripted view, and the address handed on as a value, pass', () => {
    expect(() => assertFrameUnionsViewed(viewed)).not.toThrow();
  });

  test('element 0 dereferenced through the view`s decay is refused', () => {
    expect(() => assertFrameUnionsViewed(withRead(half(false)))).toThrow(/dereferences a view of a frame union/);
  });

  // A subscript at a type the view is not declared at prints through a cast on the view
  // (backend/cfamily.ts `legalizedIndexBase`), `((s16 *)sp0.half)[0]`: an INDIRECT_REF in that
  // type's alias set rather than the union's, which agbcc reorders past a read through a pointer
  // (compiled: a store `((u16 *)sp0.half)[0] = j` beside `s += *p` hoists the read out of the loop)
  test('a view subscripted at another type, or through a cast on it, is refused', () => {
    const view = half(true) as Extract<Expr, { k: 'index' }>;
    expect(() => assertFrameUnionsViewed(withRead({ ...view, signed: true }))).toThrow(
      /subscripts the view 'half' of a frame union at another type/,
    );
    expect(() =>
      assertFrameUnionsViewed(withRead({ ...view, base: { k: 'cast', to: T.ptr(T.s(16)), e: view.base } })),
    ).toThrow(/subscripts a view of a frame union through a cast on it/);
  });

  // …save at ONE width, bytes aside: the read a phi carries there (frame-objects.ts
  // `pointerAccessRefusal`), whose own set conflicts with the views' set 0 and with itself
  test('an access through a pointer to its bytes passes at one width, and two widths are refused', () => {
    const cast: Expr = {
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'addr', name: 'sp0' } },
      idx: { k: 'const', value: 0 },
      width: 2,
      signed: false,
    };
    expect(() => assertFrameUnionsViewed(withRead(cast))).not.toThrow();
    const p: Expr = {
      k: 'index',
      base: { k: 'var', name: 'p0' },
      idx: { k: 'const', value: 0 },
      width: 4,
      signed: false,
    };
    const held = withRead(
      { k: 'bin', op: '+', l: cast, r: p },
      [{ k: 'assign', name: 'p0', value: { k: 'cast', to: T.ptr(T.s(32)), e: { k: 'addr', name: 'sp0' } } }],
      [{ name: 'p0', type: T.ptr(T.s(32)) }],
    );
    expect(() => assertFrameUnionsViewed(held)).toThrow(/through pointers to its bytes at 2 and 4 bytes wide/);
    // …and a byte through the address is char, alias set 0 under any spelling
    const byte: Expr = { ...p, width: 1 };
    const bytes = withRead(
      { k: 'bin', op: '+', l: cast, r: byte },
      [{ k: 'assign', name: 'p0', value: { k: 'cast', to: T.ptr(T.u(8)), e: { k: 'addr', name: 'sp0' } } }],
      [{ name: 'p0', type: T.ptr(T.u(8)) }],
    );
    expect(() => assertFrameUnionsViewed(bytes)).not.toThrow();
  });

  // …and beside the read through such a pointer, every store it may be reordered across is at the
  // read's width and at a type the tree states as an integer (`frameUnionPointerRefusal`). A global
  // stored by its bare name is typed by its declaration: compiled, `gU = i` over `extern s32 gU;`
  // beside a `u16` read through the phi hoists the read out of the loop and sinks the store.
  test('a store beside a read through a pointer is held to its width and to a type the tree states', () => {
    const read: Expr = {
      k: 'index',
      base: { k: 'var', name: 'p0' },
      idx: { k: 'const', value: 0 },
      width: 2,
      signed: false,
    };
    // the pointer the phi carries: the union's bytes on one path, a global's on the other
    const toFrame: SFn['body'][number] = {
      k: 'assign',
      name: 'p0',
      value: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'addr', name: 'sp0' } },
    };
    const toGlobal: SFn['body'][number] = {
      k: 'assign',
      name: 'p0',
      value: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'addr', name: 'gHalf' } },
    };
    const locals: SFn['locals'] = [
      { name: 'p0', type: T.ptr(T.u(16)) },
      { name: 'pp', type: T.ptr(T.ptr(T.u(8))) },
    ];
    const beside = (store: SFn['body'][number]): SFn => withRead(read, [toFrame, toGlobal, store], locals);
    const atGlobal = (width: number): Expr => ({
      k: 'index',
      base: { k: 'addr', name: 'gU' },
      idx: { k: 'const', value: 0 },
      width,
      signed: false,
    });
    expect(() =>
      assertFrameUnionsViewed(beside({ k: 'store', lval: atGlobal(2), value: { k: 'var', name: 'a0' } })),
    ).not.toThrow();
    expect(() =>
      assertFrameUnionsViewed(beside({ k: 'store', lval: atGlobal(4), value: { k: 'var', name: 'a0' } })),
    ).toThrow(/4 bytes wide at a type that may not share the 2-byte pointer access's alias set/);
    expect(() => assertFrameUnionsViewed(beside({ k: 'assign', name: 'gU', value: { k: 'var', name: 'a0' } }))).toThrow(
      /at the type a declaration gives it/,
    );
    const member: Expr = { k: 'field', base: { k: 'var', name: 'gS' }, name: 'm', dot: true };
    expect(() =>
      assertFrameUnionsViewed(beside({ k: 'store', lval: member, value: { k: 'var', name: 'a0' } })),
    ).toThrow(/at the type a declaration gives it/);
    // a pointer stored through a local of pointer-to-pointer type is no integer
    const viaLocal: Expr = {
      k: 'index',
      base: { k: 'var', name: 'pp' },
      idx: { k: 'const', value: 0 },
      width: 4,
      signed: false,
    };
    expect(() =>
      assertFrameUnionsViewed(beside({ k: 'store', lval: viaLocal, value: { k: 'var', name: 'a0' } })),
    ).toThrow(/at a type that may not share/);
  });

  // …but a pointer that holds the union's address on EVERY path (a phi of the frame on each edge,
  // frame-objects.ts `frameOnEveryPath`) reaches no other object, so nothing beside it is held to
  // its type: compiled, `gHalf = j` by its bare name beside `s += *p`, `p` only ever `&sp0.h[4]`,
  // keeps the store and the read in the loop
  test('a pointer that holds the frame union on every path holds nothing beside it to its type', () => {
    const read: Expr = {
      k: 'index',
      base: { k: 'var', name: 'p0' },
      idx: { k: 'const', value: 0 },
      width: 2,
      signed: false,
    };
    const toFrame = (k: number, name = 'p0'): SFn['body'][number] => ({
      k: 'assign',
      name,
      value: {
        k: 'cast',
        to: T.ptr(T.u(16)),
        e: {
          k: 'bin',
          op: '+',
          l: { k: 'cast', to: T.u(32), e: { k: 'addr', name: 'sp0' } },
          r: { k: 'const', value: k },
        },
      },
    });
    const store: SFn['body'][number] = { k: 'assign', name: 'gU', value: { k: 'var', name: 'a0' } };
    const p0: SFn['locals'] = [{ name: 'p0', type: T.ptr(T.u(16)) }];
    expect(() => assertFrameUnionsViewed(withRead(read, [toFrame(0), store, toFrame(2)], p0))).not.toThrow();
    // a parameter holds its caller's value before any assignment, so it is never only the frame
    const param: SFn = {
      ...withRead({ ...read, base: { k: 'var', name: 'a0' } }, [toFrame(0, 'a0'), store]),
      params: [{ name: 'a0', type: T.ptr(T.u(16)) }],
    };
    expect(() => assertFrameUnionsViewed(param)).toThrow(/at the type a declaration gives it/);
  });
});
