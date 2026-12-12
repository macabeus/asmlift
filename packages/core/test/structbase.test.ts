import { describe, expect, test } from 'vitest';

import { cType } from '../src/backend/cfamily';
import { renderDeclarations } from '../src/declare';
import type { Fn } from '../src/ir/core';
import { T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { entryAddressOrder, hoistStructGlobals } from '../src/l3/structbase';
import { globalsFromContext } from '../src/proto-context';
import { type SymbolInfo, structTag } from '../src/symbols';
import { c } from './helpers';

const avatar: SymbolInfo = {
  name: 'gAvatar',
  kind: 'data',
  declared: true,
  shape: 'struct',
  structName: 'Avatar',
  size: 8,
  layout: [
    { name: 'flags', offset: 0, size: 1, signed: false },
    { name: 'state', offset: 1, size: 1, signed: true },
    { name: 'bits', offset: 2, size: 1, signed: false, bitWidth: 3, bitOffset: 0 },
    { name: 'buf', offset: 3, size: 1, signed: false, elemSize: 1, length: 1 },
    { name: 'ptr', offset: 4, size: 4, pointer: true, pointeeSize: 2 },
  ],
};
const info =
  (over: Partial<SymbolInfo> = {}) =>
  (n: string): SymbolInfo | undefined =>
    n === 'gAvatar' ? { ...avatar, ...over } : undefined;
const m = (name: string, g = 'gAvatar'): Expr => ({ k: 'field', base: { k: 'var', name: g }, name, dot: true });
const call: Stmt = { k: 'exprstmt', value: { k: 'call', fn: 'step', args: [] } };
const fn = (body: Stmt[]): SFn => ({
  name: 'f',
  params: [{ name: 'a0', type: T.s(32) }],
  locals: [],
  retType: T.void(),
  body,
});
// the lift's entry block loads `.word gAvatar`
const AT_ENTRY = ['gAvatar'];
const twoSites = (a = 'flags', b = 'state'): Stmt[] => [
  call,
  { k: 'store', lval: m(a), value: c(1) },
  { k: 'store', lval: m(b), value: m(a) },
];

describe('/structbase: a struct global reached through a pointer taken at entry', () => {
  test('every member site reads through the local, assigned `&g` as the first statement', () => {
    const out = hoistStructGlobals(fn(twoSites()), info(), undefined, AT_ENTRY);
    const p: Expr = { k: 'var', name: 'p0' };
    expect(out?.body).toEqual([
      { k: 'assign', name: 'p0', value: { k: 'addr', name: 'gAvatar' } },
      call,
      { k: 'store', lval: { k: 'field', base: p, name: 'flags' }, value: c(1) },
      { k: 'store', lval: { k: 'field', base: p, name: 'state' }, value: { k: 'field', base: p, name: 'flags' } },
    ]);
    // typed by the declaration's own tag, with the members the sites name
    const t = out?.locals[0].type;
    expect(t?.kind === 'ptr' && t.to.kind === 'struct' && [t.to.name, t.to.fields.map((f) => f.name)]).toEqual([
      'Avatar',
      ['flags', 'state'],
    ]);
  });

  test('one site, no map entry, or a qualified global declines', () => {
    expect(
      hoistStructGlobals(fn([call, { k: 'store', lval: m('flags'), value: c(1) }]), info(), undefined, AT_ENTRY),
    ).toBeNull();
    expect(hoistStructGlobals(fn(twoSites()), () => undefined, undefined, AT_ENTRY)).toBeNull();
    expect(hoistStructGlobals(fn(twoSites()), info({ volatile: true }), undefined, AT_ENTRY)).toBeNull();
    expect(hoistStructGlobals(fn(twoSites()), info({ const: true }), undefined, AT_ENTRY)).toBeNull();
    expect(hoistStructGlobals(fn(twoSites()), info({ layout: undefined }), undefined, AT_ENTRY)).toBeNull();
  });

  test('a bitfield, array or pointer member among the sites declines the global', () => {
    expect(hoistStructGlobals(fn(twoSites('flags', 'bits')), info(), undefined, AT_ENTRY)).toBeNull();
    expect(hoistStructGlobals(fn(twoSites('flags', 'ptr')), info(), undefined, AT_ENTRY)).toBeNull();
    expect(hoistStructGlobals(fn(twoSites('flags', 'buf')), info(), undefined, AT_ENTRY)).toBeNull();
  });

  test('a global the function mentions any other way is left alone', () => {
    const bare: Stmt = { k: 'exprstmt', value: { k: 'call', fn: 'use', args: [{ k: 'var', name: 'gAvatar' }] } };
    expect(hoistStructGlobals(fn([...twoSites(), bare]), info(), undefined, AT_ENTRY)).toBeNull();
    const assigned: Stmt = { k: 'assign', name: 'gAvatar', value: c(0) };
    expect(hoistStructGlobals(fn([...twoSites(), assigned]), info(), undefined, AT_ENTRY)).toBeNull();
    // `&gAvatar` names the same object and stays as it is
    const addr: Stmt = { k: 'exprstmt', value: { k: 'call', fn: 'use', args: [{ k: 'addr', name: 'gAvatar' }] } };
    expect(hoistStructGlobals(fn([...twoSites(), addr]), info(), undefined, AT_ENTRY)?.body.at(-1)).toEqual(addr);
  });

  test('the local is typed as the context declares the global: an untagged typedef by its alias', () => {
    const local = (ctx: string): string | null => {
      const out = hoistStructGlobals(fn(twoSites()), info(), globalsFromContext(ctx, 'c'), AT_ENTRY);
      return out === null ? null : cType(out.locals[0].type);
    };
    const body = '{ unsigned char flags; signed char state; }';
    // `struct Avatar` under this context is an incomplete type no member access compiles through
    expect(local(`typedef struct ${body} Avatar; extern Avatar gAvatar;`)).toBe('Avatar *');
    expect(local(`struct Avatar ${body}; extern struct Avatar gAvatar;`)).toBe('struct Avatar *');
    expect(local(`typedef struct A0 ${body} Avatar; extern Avatar gAvatar;`)).toBe('Avatar *');
    // a context that does not declare it leaves the map's tag, which the declarations block defines
    expect(local('extern int gOther;')).toBe('struct Avatar *');
    // declared volatile, or as no struct, it declines
    expect(local(`typedef struct ${body} Avatar; extern volatile Avatar gAvatar;`)).toBeNull();
    expect(local('extern int gAvatar;')).toBeNull();
  });

  test('two globals are taken in the load order of the entry block, not by first mention', () => {
    const second: SymbolInfo = { ...avatar, name: 'gB', structName: 'B' };
    const both = (n: string): SymbolInfo | undefined => (n === 'gAvatar' ? avatar : n === 'gB' ? second : undefined);
    const body = [
      ...twoSites(),
      { k: 'store', lval: m('flags', 'gB'), value: c(3) },
      { k: 'store', lval: m('state', 'gB'), value: c(4) },
    ] as Stmt[];
    const inits = (order: string[]): string[] | undefined =>
      hoistStructGlobals(fn(body), both, undefined, order)
        ?.body.slice(0, 2)
        .map((s) => (s.k === 'assign' && s.value.k === 'addr' ? s.value.name : '?'));
    expect(inits(['gAvatar', 'gB'])).toEqual(['gAvatar', 'gB']);
    // the entry block loads `gB` first
    expect(inits(['gB', 'gAvatar'])).toEqual(['gB', 'gAvatar']);
  });

  test('a global the entry block does not load is left to the dot spelling', () => {
    // the asm loads `.word gAvatar` after a branch or a call: `p = &gAvatar;` at entry cannot be it
    expect(hoistStructGlobals(fn(twoSites()), info(), undefined, [])).toBeNull();
    expect(hoistStructGlobals(fn(twoSites()), info(), undefined, ['gOther'])).toBeNull();
    // of two globals, only the one the entry block loads is taken
    const second: SymbolInfo = { ...avatar, name: 'gB', structName: 'B' };
    const both = (n: string): SymbolInfo | undefined => (n === 'gAvatar' ? avatar : n === 'gB' ? second : undefined);
    const body = [
      ...twoSites(),
      { k: 'store', lval: m('flags', 'gB'), value: c(3) },
      { k: 'store', lval: m('state', 'gB'), value: c(4) },
    ] as Stmt[];
    const out = hoistStructGlobals(fn(body), both, undefined, ['gB']);
    expect(out?.body.filter((s) => s.k === 'assign').map((s) => s.k === 'assign' && s.value)).toEqual([
      { k: 'addr', name: 'gB' },
    ]);
  });

  test('the entry order is the address loads of the entry block, once each', () => {
    const op = (opcode: string, sym?: string) => ({ opcode, attrs: sym ? { sym } : {}, operands: [] });
    const lifted = {
      blocks: [
        { ops: [op('gaddr', 'gB'), op('const'), op('gaddr', 'gA'), op('gaddr', 'gB')] },
        { ops: [op('gaddr', 'gC')] },
      ],
    } as unknown as Fn;
    expect(entryAddressOrder(lifted)).toEqual(['gB', 'gA']);
  });

  test("the entry order stops at the entry block's first call", () => {
    const op = (opcode: string, sym?: string) => ({ opcode, attrs: sym ? { sym } : {}, operands: [] });
    const lifted = { blocks: [{ ops: [op('gaddr', 'gA'), op('call'), op('gaddr', 'gB')] }] } as unknown as Fn;
    expect(entryAddressOrder(lifted)).toEqual(['gA']);
  });

  test('the local and the declarations block name a tagless struct by the same placeholder', () => {
    const out = hoistStructGlobals(fn(twoSites()), info({ structName: undefined }), undefined, AT_ENTRY);
    const t = out?.locals[0].type;
    expect(t?.kind === 'ptr' && t.to.kind === 'struct' && t.to.name).toBe(structTag('gAvatar', {}));
    expect(renderDeclarations([{ name: 'gAvatar', info: { ...avatar, structName: undefined } }])).toContain(
      `extern struct ${structTag('gAvatar', {})} gAvatar;`,
    );
  });
});
