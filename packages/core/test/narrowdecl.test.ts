// The `/narrow-decl`, `/narrow-load`, `/narrow-read` and `/narrow-range` variations
// (l3/narrowdecl.ts): `s32 v; v = (u8)(x - 1);` is spelled `u8 v; v = x - 1;`, the spelling
// `kleod:sub_0803E8CC` was compiled from, `s32 v; v = p[4];` is spelled `u8 v; v = p[4];`, the one
// `pokeemerald:LoadMonInfo` was, `s32 v; v = f(); … (u8)v …` is spelled `u8 v; v = f(); … v …`, the
// one `pokeemerald:RtcGetDayCount` was, and `u32 v; … v = (u16)(v + 1);` is spelled `u16 v; … v =
// v + 1;`, the one `pokeemerald:StringCopyN` was. Each refusal edits one fact of an accepted tree: a
// structured fixture below, or a hand-built one where the fact (a pointer operand, a `for` head) is
// not a lift's to produce or the tree is another toolchain's lift (KMC gcc's read-truncated counter).
import { describe, expect, it } from 'vitest';

import { cBackend } from '../src/backend/c';
import { pascalBackend } from '../src/backend/pascal';
import { parse } from '../src/ir/parse';
import { T } from '../src/ir/types';
import { verify } from '../src/ir/verify';
import type { Expr, SFn } from '../src/l3/ast';
import {
  narrowDeclarations,
  narrowLoadDeclarations,
  narrowRangeDeclarations,
  narrowRangeWideDeclarations,
  narrowReadDeclarations,
} from '../src/l3/narrowdecl';
import { recoverTypes } from '../src/raise/recover';
import { STACKED_SUBSETS, STACKED_VARIATIONS, StackedMemberThrew, applyStacked } from '../src/rank-variations';
import { structure } from '../src/structure/structure';

// sub_0803E8CC's shape: a byte read, less one, zero-extended once and read twice around a call
const NAMED = `fn named {
^bb0():
  %0: u8* = gaddr {sym="gA"}
  %1: s32 = load %0 {off=12, signed=false, width=1}
  %2: s32 = const {value=1}
  %3: s32 = sub %1, %2
  %4: unk32 = zext %3 {width=8}
  %5: s32 = call {target="rnd"}
  %6: s32 = const {value=1}
  %7: s32 = and %4, %6
  %8: s32 = const {value=5}
  %9: s32 = sub %8, %4
  %10: s32 = add %7, %9
  %11: s32 = add %10, %5
  %12: u8* = gaddr {sym="gB"}
  store %12, %11 {off=14, width=1}
  ret
}
`;

// RtcGetDayCount's shape: the first call's result named, because the second call's argument load
// must not move ahead of it, and zero-extended right after the call, as a `u8` local stores it
const READ = `fn read {
^bb0(%0: u8*):
  %1: s32 = load %0 {off=0, signed=false, width=1}
  %2: s32 = call %1 {target="cv"}
  %3: unk32 = zext %2 {width=8}
  %4: s32 = load %0 {off=1, signed=false, width=1}
  %5: s32 = call %4 {target="cv"}
  %6: unk32 = zext %5 {width=8}
  %7: s32 = call %3, %6 {target="dc"}
  ret %7
}
`;

// LoadMonInfo's shape: a byte read named because a call runs between it and its second read
const LOADED = `fn loaded {
^bb0(%0: u8*):
  %1: s32 = load %0 {off=4, signed=false, width=1}
  %2: s32 = call %1 {target="rnd"}
  %3: s32 = add %2, %1
  ret %3
}
`;

// sub_0803E8CC's cast-written local beside LoadMonInfo's load-written one
const BOTH = `fn both {
^bb0(%0: u8*):
  %1: s32 = load %0 {off=4, signed=false, width=1}
  %2: u8* = gaddr {sym="gA"}
  %3: s32 = load %2 {off=12, signed=false, width=1}
  %4: s32 = const {value=1}
  %5: s32 = sub %3, %4
  %6: unk32 = zext %5 {width=8}
  %7: s32 = call {target="rnd"}
  %8: s32 = const {value=1}
  %9: s32 = and %6, %8
  %10: s32 = const {value=5}
  %11: s32 = sub %10, %6
  %12: s32 = add %9, %11
  %13: s32 = add %12, %7
  %14: s32 = add %13, %1
  %15: u8* = gaddr {sym="gB"}
  store %15, %14 {off=14, width=1}
  ret
}
`;

const structured = (ir: string): SFn => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return structure(fn, { homeDerivedReads: true });
};

const local = (sfn: SFn, name: string) => sfn.locals.find((l) => l.name === name);

const v0 = { k: 'var' as const, name: 'v0' };
const a0 = { k: 'var' as const, name: 'a0' };
const cast = (width: number, signed: boolean, e: Expr): Expr => ({
  k: 'cast',
  to: { kind: 'int', width, signed },
  e,
});
/** the tree with `g(arg);` appended */
const passed = (sfn: SFn, arg: Expr): SFn => ({
  ...sfn,
  body: [...sfn.body, { k: 'exprstmt', value: { k: 'call', fn: 'g', args: [arg] } }],
});
/** the tree with `st` ahead of its body */
const beforeIt = (sfn: SFn, st: SFn['body'][number]): SFn => ({ ...sfn, body: [st, ...sfn.body] });
/** the tree with `st` right after `v0`'s one write */
const afterTheWrite = (sfn: SFn, st: SFn['body'][number]): SFn => ({
  ...sfn,
  body: sfn.body.flatMap((s) => (s.k === 'assign' && s.name === 'v0' ? [s, st] : [s])),
});
/** where a second write goes: ahead of the call's write, or after it */
const SIDES = [
  ['ahead of', beforeIt],
  ['after', afterTheWrite],
] as const;
/** writes that are neither an `int` nor a call */
const NOT_INT = [
  ['a pointer', { k: 'var', name: 'a0' }],
  ['a float', { k: 'fconst', bits: '3ff8000000000000' }],
  ['of no known type', { k: 'addr', name: 'gX' }],
] satisfies [string, Expr][];
/** the tree with `v0`'s one write storing `value` */
const writing = (sfn: SFn, value: Expr): SFn => ({
  ...sfn,
  body: sfn.body.map((st) => (st.k === 'assign' && st.name === 'v0' ? { ...st, value } : st)),
});

describe('narrowDeclarations', () => {
  it('declares a once-written s32 local at the width of the cast that writes it, and drops the cast', () => {
    const before = structured(NAMED);
    expect(cBackend.emit(before)).toContain('v0 = (u8)(((u8 *)&gA)[12] - 1);');
    const src = cBackend.emit(narrowDeclarations(before)!);
    expect(src).toContain('u8 v0;');
    expect(src).toContain('v0 = ((u8 *)&gA)[12] - 1;');
    expect(src).toContain('(v0 & 1) + (5 - v0)');
  });

  it('keeps a signed narrowing signed', () => {
    const sfn = narrowDeclarations(structured(NAMED.replace('zext %3 {width=8}', 'sext %3 {width=16}')))!;
    expect(local(sfn, 'v0')?.type).toEqual({ kind: 'int', width: 16, signed: true });
  });

  it('does not narrow a u32 local, whose reads are unsigned', () => {
    const sfn = structured(NAMED);
    const wide = {
      ...sfn,
      locals: sfn.locals.map((l) => ({ ...l, type: { kind: 'int' as const, width: 32, signed: false } })),
    };
    expect(narrowDeclarations(wide)).toBeNull();
  });

  it('does not narrow a local written twice', () => {
    const sfn = structured(NAMED);
    const twice = {
      ...sfn,
      body: [...sfn.body, { k: 'assign' as const, name: 'v0', value: { k: 'const' as const, value: 0 } }],
    };
    expect(narrowDeclarations(twice)).toBeNull();
  });

  it('does not narrow a local a `v++` also writes', () => {
    const sfn = structured(NAMED);
    const bumped = {
      ...sfn,
      body: [...sfn.body, { k: 'exprstmt' as const, value: { k: 'postincr' as const, name: 'v0', by: 1 as const } }],
    };
    expect(narrowDeclarations(bumped)).toBeNull();
  });

  it('narrows a local whose one write is a `for` loop init, which every member walks', () => {
    const sfn = structured(NAMED);
    const write = sfn.body.find((st) => st.k === 'assign' && st.name === 'v0')!;
    const looped = {
      ...sfn,
      body: [
        {
          k: 'for' as const,
          init: write,
          cond: { k: 'var' as const, name: 'v0' },
          inc: [{ k: 'break' as const }],
          body: [],
        },
        ...sfn.body.filter((st) => st !== write),
      ],
    };
    const out = narrowDeclarations(looped)!;
    expect(local(out, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
    expect(cBackend.emit(out)).toContain('for (v0 = ((u8 *)&gA)[12] - 1;');
  });

  it('does not narrow a local whose one write is not a narrowing cast', () => {
    const sfn = structured(NAMED.replace('%4: unk32 = zext %3 {width=8}', '%4: s32 = add %3, %2'));
    expect(narrowDeclarations(sfn)).toBeNull();
  });

  it('does not retype a local written through a cast that does not narrow', () => {
    const sfn = structured(NAMED);
    const recast = (list: SFn['body']): SFn['body'] =>
      list.map((st) =>
        st.k === 'assign' && st.name === 'v0' && st.value.k === 'cast'
          ? { ...st, value: { ...st.value, to: { kind: 'int' as const, width: 32, signed: false } } }
          : st,
      );
    const wide = { ...sfn, body: recast(sfn.body) };
    expect(narrowDeclarations(wide)).toBeNull();
  });

  it('keeps the cast that converts a pointer, which C does not convert implicitly', () => {
    const ptr: SFn = {
      name: 'f',
      params: [{ name: 'a0', type: { kind: 'ptr', to: { kind: 'int', width: 8, signed: false } } }],
      locals: [{ name: 'v0', type: { kind: 'int', width: 32, signed: true } }],
      retType: { kind: 'int', width: 32, signed: true },
      body: [
        {
          k: 'assign',
          name: 'v0',
          value: { k: 'cast', to: { kind: 'int', width: 8, signed: false }, e: { k: 'var', name: 'a0' } },
        },
        { k: 'return', value: { k: 'bin', op: '+', l: { k: 'var', name: 'v0' }, r: { k: 'var', name: 'v0' } } },
      ],
    };
    expect(narrowDeclarations(ptr)).toBeNull();
  });

  it('does not narrow a local whose address is taken', () => {
    const sfn = structured(NAMED);
    const taken = {
      ...sfn,
      body: [
        ...sfn.body,
        { k: 'exprstmt' as const, value: { k: 'call' as const, fn: 'f', args: [{ k: 'addr' as const, name: 'v0' }] } },
      ],
    };
    expect(narrowDeclarations(taken)).toBeNull();
  });

  it.each(['volatile', 'frame', 'uninit', 'slots'] as const)(
    'does not narrow a %s local, which lives in memory',
    (fact) => {
      const sfn = structured(NAMED);
      const value = { volatile: true, frame: { loads: 2, stores: 1 }, uninit: true, slots: [4] }[fact];
      const marked = { ...sfn, locals: sfn.locals.map((l) => (l.name === 'v0' ? { ...l, [fact]: value } : l)) };
      expect(narrowDeclarations(marked)).toBeNull();
    },
  );

  it('leaves Pascal, which cannot spell the width, to refuse the narrow local', () => {
    const wide: SFn = {
      name: 'f',
      params: [{ name: 'a0', type: { kind: 'int', width: 32, signed: true } }],
      locals: [{ name: 'v0', type: { kind: 'int', width: 32, signed: true } }],
      retType: { kind: 'int', width: 32, signed: true },
      body: [
        {
          k: 'assign',
          name: 'v0',
          value: { k: 'cast', to: { kind: 'int', width: 8, signed: false }, e: { k: 'var', name: 'a0' } },
        },
        { k: 'return', value: { k: 'bin', op: '+', l: { k: 'var', name: 'v0' }, r: { k: 'var', name: 'v0' } } },
      ],
    };
    const narrow = narrowDeclarations(wide)!;
    expect(local(narrow, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
    expect(() => pascalBackend.emit(narrow)).toThrow(/no spelling for a narrow local \(8 bits\)/);
  });

  it('does not narrow a constant write that fits no type of the narrow width', () => {
    const wide = (value: number): SFn => ({
      name: 'f',
      params: [],
      locals: [{ name: 'v0', type: { kind: 'int', width: 32, signed: true } }],
      retType: { kind: 'int', width: 32, signed: true },
      body: [
        { k: 'assign', name: 'v0', value: cast(8, false, { k: 'const', value }) },
        { k: 'return', value: { k: 'bin', op: '+', l: v0, r: v0 } },
      ],
    });
    expect(narrowDeclarations(wide(300))).toBeNull();
    expect(narrowDeclarations(wide(-129))).toBeNull();
    expect(local(narrowDeclarations(wide(-1))!, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
  });

  it('leaves a local written by a memory read to /narrow-load', () => {
    expect(narrowDeclarations(structured(LOADED))).toBeNull();
  });

  it('leaves a local narrowed at its reads to /narrow-read', () => {
    expect(narrowDeclarations(structured(READ))).toBeNull();
  });
});

describe('narrowLoadDeclarations', () => {
  it('declares a once-written s32 local at the width of the memory read that writes it', () => {
    const before = structured(LOADED);
    expect(cBackend.emit(before)).toContain('s32 v0;');
    const src = cBackend.emit(narrowLoadDeclarations(before)!);
    expect(src).toContain('u8 v0;');
    expect(src).toContain('v0 = a0[4];');
    const signed = narrowLoadDeclarations(structured(LOADED.replace('signed=false, width=1', 'signed=true, width=2')))!;
    expect(local(signed, 'v0')?.type).toEqual({ kind: 'int', width: 16, signed: true });
  });

  it('does not narrow a local written by a word read, or by a narrow variable', () => {
    expect(narrowLoadDeclarations(structured(LOADED.replace('width=1', 'width=4')))).toBeNull();
    const byVar: SFn = {
      name: 'f',
      params: [{ name: 'a0', type: { kind: 'int', width: 8, signed: false } }],
      locals: [{ name: 'v0', type: { kind: 'int', width: 32, signed: true } }],
      retType: { kind: 'int', width: 32, signed: true },
      body: [
        { k: 'assign', name: 'v0', value: { k: 'var', name: 'a0' } },
        { k: 'return', value: { k: 'bin', op: '+', l: v0, r: v0 } },
      ],
    };
    expect(narrowLoadDeclarations(byVar)).toBeNull();
  });

  it('does not narrow a u32 local, or one written twice, by a memory read', () => {
    const sfn = structured(LOADED);
    const unsigned = {
      ...sfn,
      locals: sfn.locals.map((l) => ({ ...l, type: { kind: 'int' as const, width: 32, signed: false } })),
    };
    expect(narrowLoadDeclarations(unsigned)).toBeNull();
    const twice = {
      ...sfn,
      body: [...sfn.body, { k: 'assign' as const, name: 'v0', value: { k: 'const' as const, value: 300 } }],
    };
    expect(narrowLoadDeclarations(twice)).toBeNull();
  });

  it('leaves a local written by a narrowing cast to /narrow-decl', () => {
    expect(narrowLoadDeclarations(structured(NAMED))).toBeNull();
  });
});

describe('narrowReadDeclarations', () => {
  it('declares an s32 local read only through one narrowing cast at that width, and drops the casts', () => {
    const before = structured(READ);
    expect(cBackend.emit(before)).toContain('return dc((u8)v0, (u8)cv(a0[1]));');
    const src = cBackend.emit(narrowReadDeclarations(before)!);
    expect(src).toContain('u8 v0;');
    expect(src).toContain('v0 = cv(*a0);');
    expect(src).toContain('return dc(v0, (u8)cv(a0[1]));');
  });

  it('keeps a signed narrowing signed', () => {
    const sfn = narrowReadDeclarations(structured(READ.replaceAll('zext', 'sext').replaceAll('width=8', 'width=16')))!;
    expect(local(sfn, 'v0')?.type).toEqual({ kind: 'int', width: 16, signed: true });
  });

  it('takes a read narrowed the way the others are', () => {
    const sfn = narrowReadDeclarations(passed(structured(READ), cast(8, false, v0)))!;
    expect(local(sfn, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
  });

  it('leaves a local narrowed at its write to /narrow-decl', () => {
    expect(narrowReadDeclarations(structured(NAMED))).toBeNull();
  });

  it('does not narrow a local one of whose reads is bare', () => {
    expect(narrowReadDeclarations(passed(structured(READ), v0))).toBeNull();
  });

  it('takes a u32 local, whose reads narrow it the way an s32 one is narrowed', () => {
    const sfn = structured(READ);
    const wide = {
      ...sfn,
      locals: sfn.locals.map((l) => ({ ...l, type: { kind: 'int' as const, width: 32, signed: false } })),
    };
    expect(local(narrowReadDeclarations(wide)!, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
  });

  it.each(SIDES)(
    'takes a local written twice, the second write %s the call, each value narrowed by every read',
    (_, at) => {
      const sfn = narrowReadDeclarations(
        at(structured(READ), { k: 'assign', name: 'v0', value: { k: 'const', value: 200 } }),
      )!;
      expect(local(sfn, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
      expect(cBackend.emit(sfn)).toContain('v0 = 200;');
    },
  );

  it.each(SIDES)(
    'does not narrow a local whose write %s the call is a constant that fits no type of the narrow width',
    (_, at) => {
      const twice = at(structured(READ), { k: 'assign', name: 'v0', value: { k: 'const', value: 300 } });
      expect(narrowReadDeclarations(twice)).toBeNull();
    },
  );

  it.each(SIDES)('takes a local whose write %s the call is a `for` loop step', (_, at) => {
    const looped = at(structured(READ), {
      k: 'for',
      init: { k: 'break' },
      cond: { k: 'var', name: 'a0' },
      inc: [{ k: 'assign', name: 'v0', value: { k: 'const', value: 0 } }],
      body: [],
    });
    expect(local(narrowReadDeclarations(looped)!, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
  });

  it('does not narrow a local whose reads are cast to two widths', () => {
    expect(narrowReadDeclarations(passed(structured(READ), cast(16, false, v0)))).toBeNull();
  });

  it('does not narrow a local whose reads are cast to two signednesses', () => {
    expect(narrowReadDeclarations(passed(structured(READ), cast(8, true, v0)))).toBeNull();
  });

  it('takes a constant write that fits the narrow width', () => {
    const sfn = narrowReadDeclarations(writing(structured(READ), { k: 'const', value: 200 }))!;
    expect(local(sfn, 'v0')?.type).toEqual({ kind: 'int', width: 8, signed: false });
  });

  it('does not narrow a constant write that fits no type of the narrow width', () => {
    expect(narrowReadDeclarations(writing(structured(READ), { k: 'const', value: 300 }))).toBeNull();
  });

  it.each(NOT_INT)('does not narrow a local whose write is %s', (_, value) => {
    expect(narrowReadDeclarations(writing(structured(READ), value))).toBeNull();
  });

  it.each(SIDES.flatMap(([side, at]) => NOT_INT.map(([what, value]) => [side, what, at, value] as const)))(
    'does not narrow a local whose write %s the call is %s',
    (_, __, at, value) => {
      expect(narrowReadDeclarations(at(structured(READ), { k: 'assign', name: 'v0', value }))).toBeNull();
    },
  );
});

// pokeemerald:StringCopyN's shape: a byte copy indexed by a counter the asm zero-extends to 16 bits
// at its step, against a byte bound
const COPY = `fn copy {
^bb0(%0: unk32, %1: unk32, %2: unk32):
  %3: unk32 = zext %2 {width=8}
  %4: unk32 = const {value=0}
  %5: u32 = icmp_ult %4, %3
  cond_br %5, ^bb1(%4), ^bb2()
^bb1(%6: unk32):
  %7: unk32 = add %1, %6
  %8: s32 = load %7 {off=0, signed=false, width=1}
  %9: unk32 = add %0, %6
  store %9, %8 {off=0, width=1}
  %10: unk32 = const {value=1}
  %11: unk32 = add %6, %10
  %12: unk32 = zext %11 {width=16}
  %13: u32 = icmp_ult %12, %3
  cond_br %13, ^bb1(%12), ^bb2()
^bb2():
  ret
}
`;

// kleod:WorldMapScreenDrawUnlockedWorlds's shape: a byte counter passed to three calls and tested
// against a literal bound
const PASSED = `fn passed {
^bb0():
  %0: unk32 = const {value=0}
  br ^bb1(%0)
^bb1(%1: unk32):
  %2: s32 = call %1 {target="valid"}
  %3: unk32 = const {value=24}
  %4: unk32 = shl %2, %3
  %5: unk32 = const {value=0}
  %6: u32 = icmp_ne %4, %5
  cond_br %6, ^bb2(), ^bb3()
^bb2():
  %7: s32 = call %1 {target="draw"}
  br ^bb3()
^bb3():
  %8: unk32 = const {value=1}
  %9: unk32 = add %1, %8
  %10: unk32 = zext %9 {width=8}
  %11: unk32 = const {value=6}
  %12: u32 = icmp_ule %10, %11
  cond_br %12, ^bb1(%10), ^bb4()
^bb4():
  ret
}
`;

describe('narrowReadDeclarations over a stepped counter', () => {
  // synthetic:narrowcnt as KMC gcc lifts it: a counter truncated at its reads and stepped bare
  const i = { k: 'var' as const, name: 'i' };
  const r = { k: 'var' as const, name: 'r' };
  const one = { k: 'const' as const, value: 1 };
  const counted = (step: Expr, extra: SFn['body'] = []): SFn => ({
    name: 'narrowcnt',
    params: [{ name: 'a0', type: T.s(32) }],
    locals: [
      { name: 'i', type: T.s(32) },
      { name: 'r', type: T.s(32) },
    ],
    retType: T.s(32),
    body: [
      { k: 'assign', name: 'r', value: { k: 'const', value: 0 } },
      { k: 'assign', name: 'i', value: { k: 'const', value: 0 } },
      {
        k: 'dowhile',
        cond: { k: 'bin', op: '<', l: cast(16, true, i), r: { k: 'const', value: 10 } },
        body: [
          { k: 'assign', name: 'r', value: { k: 'bin', op: '+', l: r, r: cast(16, true, i) } },
          ...extra,
          { k: 'assign', name: 'i', value: step },
        ],
      },
      { k: 'return', value: r },
    ],
  });
  const plus = (l: Expr, rr: Expr): Expr => ({ k: 'bin', op: '+', l, r: rr });

  it('declares a counter read through one cast and stepped bare at that width', () => {
    const src = cBackend.emit(narrowReadDeclarations(counted(plus(i, one)))!);
    expect(src).toContain('s16 i;');
    expect(src).toContain('r = r + i;');
    expect(src).toContain('i = i + 1;');
    expect(src).toContain('} while (i < 10);');
  });

  it('takes a step through the other low-bit operators', () => {
    const steps: Expr[] = [
      { k: 'bin', op: '-', l: { k: 'bin', op: '*', l: i, r: { k: 'const', value: 3 } }, r: a0 },
      { k: 'bin', op: '^', l: { k: 'un', op: '~', e: i }, r: { k: 'bin', op: '<<', l: i, r: one } },
    ];
    for (const step of steps) {
      expect(local(narrowReadDeclarations(counted(step))!, 'i')?.type).toEqual(T.s(16));
    }
  });

  it('does not take a bare read whose high bits reach the write', () => {
    // a shift right brings high bits down, a shift amount reads the whole value, and a compare or
    // a second write's operand reads it as a value
    const reads: Expr[] = [
      { k: 'bin', op: '>>', l: i, r: one },
      { k: 'bin', op: '<<', l: one, r: i },
      plus(i, { k: 'bin', op: '>>', l: i, r: one }),
      { k: 'bin', op: '<', l: i, r: a0 },
    ];
    for (const step of reads) {
      expect(narrowReadDeclarations(counted(step))).toBeNull();
    }
  });

  it('does not take a bare read outside a write back into the counter', () => {
    const elsewhere: SFn['body'] = [{ k: 'assign', name: 'r', value: plus(r, i) }];
    expect(narrowReadDeclarations(counted(plus(i, one), elsewhere))).toBeNull();
  });

  it('does not take a step through a float', () => {
    const f: Expr = { k: 'fconst', bits: '3ff8000000000000' };
    expect(narrowReadDeclarations(counted({ k: 'cast', to: T.s(32), e: plus(i, f) }))).toBeNull();
  });

  it('takes the counter a `for` steps', () => {
    const sfn = counted(plus(i, one));
    const loop = sfn.body[2] as Extract<SFn['body'][number], { k: 'dowhile' }>;
    const looped: SFn = {
      ...sfn,
      body: [
        sfn.body[0]!,
        {
          k: 'for',
          init: sfn.body[1]!,
          cond: loop.cond,
          inc: [loop.body[1]!],
          body: [loop.body[0]!],
        },
        sfn.body[3]!,
      ],
    };
    expect(cBackend.emit(narrowReadDeclarations(looped)!)).toContain('for (i = 0; i < 10; i = i + 1) {');
  });
});

describe('narrowRangeDeclarations', () => {
  const counter = (sfn: SFn) => local(sfn, 'v0')?.type;
  /** the tree with `st` at the end of the body of its first loop */
  const inLoop = (sfn: SFn, st: SFn['body'][number]): SFn => {
    let done = false;
    const put = (list: SFn['body']): SFn['body'] =>
      list.map((s) => {
        if (!done && (s.k === 'for' || s.k === 'dowhile' || s.k === 'while')) {
          done = true;
          return { ...s, body: [...s.body, st] };
        }
        return s.k === 'if' ? { ...s, then: put(s.then), else: put(s.else) } : s;
      });
    return { ...sfn, body: put(sfn.body) };
  };
  const call = (arg: Expr): SFn['body'][number] => ({ k: 'exprstmt', value: { k: 'call', fn: 'use', args: [arg] } });
  const minus1: Expr = { k: 'bin', op: '-', l: v0, r: { k: 'const', value: 1 } };

  it("declares a counter stepped through a cast at the cast's width, and drops the cast", () => {
    const before = structured(COPY);
    const src0 = cBackend.emit(before);
    expect(src0).toContain('u32 v0;');
    expect(src0).toContain('v0 = (u16)(v0 + 1)');
    const src = cBackend.emit(narrowRangeDeclarations(before)!);
    expect(src).toContain('u16 v0;');
    expect(src).toContain('v0 = v0 + 1');
    expect(src).toContain('*(u8 *)(a0 + v0) = *(u8 *)(a1 + v0);');
  });

  it('declares a counter passed to calls and tested against a literal', () => {
    const before = structured(PASSED);
    expect(cBackend.emit(before)).toContain('v0 = (u8)(v0 + 1);');
    const after = narrowRangeDeclarations(before)!;
    expect(counter(after)).toEqual({ kind: 'int', width: 8, signed: false });
    expect(cBackend.emit(after)).toContain('v0 = v0 + 1;');
  });

  it('declares an s32 counter at a signed width too', () => {
    const sfn = structured(COPY.replace('zext %11 {width=16}', 'sext %11 {width=16}'));
    const signed = { ...sfn, locals: sfn.locals.map((l) => (l.name === 'v0' ? { ...l, type: T.s(32) } : l)) };
    expect(counter(narrowRangeDeclarations(signed)!)).toEqual({ kind: 'int', width: 16, signed: true });
  });

  it('does not narrow a u32 local to a signed width, which would read a negative value back', () => {
    const sfn = structured(COPY.replace('zext %11 {width=16}', 'sext %11 {width=16}'));
    expect(counter(sfn)).toEqual(T.u(32));
    expect(narrowRangeDeclarations(sfn)).toBeNull();
  });

  it('does not narrow a u32 local an expression of which reaches a call as a changed type', () => {
    const sfn = inLoop(structured(COPY), call(minus1));
    expect(narrowRangeDeclarations(sfn)).toBeNull();
    // passed bare it is the same value, and through a cast the same bits
    expect(narrowRangeDeclarations(inLoop(structured(COPY), call(v0)))).not.toBeNull();
    expect(narrowRangeDeclarations(inLoop(structured(COPY), call(cast(32, true, minus1))))).not.toBeNull();
  });

  it('takes a call argument the callee declares an integer', () => {
    const sfn = { ...inLoop(structured(COPY), call(minus1)), declaredArgs: { use: ['u32'] } };
    expect(narrowRangeDeclarations(sfn)).not.toBeNull();
    // a 64-bit parameter reads the value; a float one never arrives (target.ts keeps it `undefined`)
    expect(narrowRangeDeclarations({ ...sfn, declaredArgs: { use: ['s64'] } })).toBeNull();
    expect(narrowRangeDeclarations({ ...sfn, declaredArgs: { use: ['long long'] } })).toBeNull();
    expect(narrowRangeDeclarations({ ...sfn, declaredArgs: { use: [undefined] } })).toBeNull();
  });

  it('does not narrow a u32 local when an unsigned compare would read it signed', () => {
    const sfn = structured(COPY.replace('%3: unk32 = zext %2 {width=8}', '%3: s32 = add %2, %2'));
    expect(cBackend.emit(sfn)).toContain('u32 v0;');
    expect(narrowRangeDeclarations(sfn)).toBeNull();
  });

  it('does not narrow a local one of whose writes is out of range', () => {
    const sfn = structured(COPY);
    const wide = (list: SFn['body']): SFn['body'] =>
      list.map((s) =>
        s.k === 'for' && s.init.k === 'assign' ? { ...s, init: { ...s.init, value: { k: 'const', value: 65536 } } } : s,
      );
    const out = { ...sfn, body: wide(sfn.body) };
    expect(cBackend.emit(out)).toContain('v0 = 65536');
    expect(narrowRangeDeclarations(out)).toBeNull();
  });

  it('does not narrow a local whose writes are cast to two widths', () => {
    const sfn = inLoop(structured(COPY), { k: 'assign', name: 'v0', value: cast(8, false, minus1) });
    expect(narrowRangeDeclarations(sfn)).toBeNull();
  });

  it('does not narrow a local a `v++` also writes', () => {
    const sfn = inLoop(structured(COPY), { k: 'exprstmt', value: { k: 'postincr', name: 'v0', by: 1 } });
    expect(narrowRangeDeclarations(sfn)).toBeNull();
  });

  it('does not narrow a local whose address is taken', () => {
    const sfn = inLoop(structured(COPY), call({ k: 'addr', name: 'v0' }));
    expect(narrowRangeDeclarations(sfn)).toBeNull();
  });

  it('leaves a local written once to /narrow-decl', () => {
    expect(narrowRangeDeclarations(structured(NAMED))).toBeNull();
  });

  // a u32 local written once through a cast, which /narrow-decl and /narrow-load refuse as unsigned
  const once = (signed: boolean): SFn => ({
    name: 'f',
    params: [
      { name: 'a0', type: T.u(32) },
      { name: 'a2', type: T.u(32) },
    ],
    locals: [{ name: 'v0', type: { kind: 'int', width: 32, signed } }],
    retType: T.s(32),
    body: [
      { k: 'assign', name: 'v0', value: cast(16, false, { k: 'bin', op: '+', l: a0, r: { k: 'const', value: 1 } }) },
      call(v0),
      call(v0),
      { k: 'return', value: { k: 'bin', op: '<', l: v0, r: { k: 'var', name: 'a2' }, unsignedCmp: true } },
    ],
  });

  it('declares a u32 local written once at its cast width, which no write-side member takes', () => {
    expect(narrowDeclarations(once(false))).toBeNull();
    expect(narrowLoadDeclarations(once(false))).toBeNull();
    const src = cBackend.emit(narrowRangeDeclarations(once(false))!);
    expect(src).toContain('u16 v0;');
    expect(src).toContain('v0 = a0 + 1;');
  });

  it('leaves a signed local written once through a cast to /narrow-decl', () => {
    expect(narrowDeclarations(once(true))).not.toBeNull();
    expect(narrowRangeDeclarations(once(true))).toBeNull();
  });

  // written on two arms and read through the cast both writes store
  const arms = (): SFn => ({
    name: 'f',
    params: [
      { name: 'a0', type: T.s(32) },
      { name: 'a1', type: T.s(32) },
      { name: 'a2', type: T.s(32) },
    ],
    locals: [{ name: 'v0', type: T.s(32) }],
    retType: T.s(32),
    body: [
      {
        k: 'if',
        cond: { k: 'var', name: 'a2' },
        then: [{ k: 'assign', name: 'v0', value: cast(8, false, a0) }],
        else: [{ k: 'assign', name: 'v0', value: cast(8, false, { k: 'var', name: 'a1' }) }],
      },
      call(cast(8, false, v0)),
      call(cast(8, false, v0)),
    ],
  });

  it('spells a read cast to the declared type bare', () => {
    const src = cBackend.emit(narrowRangeDeclarations(arms())!);
    expect(src).toContain('u8 v0;');
    expect(src).toContain('use(v0);');
    expect(src).not.toContain('(u8)');
  });

  // sa3 VramGetTotalAllocatedTiles as the lift prints it: a skip `i = (u16)(a0[i] + (i + 65535))`
  // and a count, each written through a `u16` cast
  const skip = (x: Expr = { k: 'index', base: a0, idx: v0, width: 2, signed: false }): SFn => {
    const k: Expr = { k: 'const', value: 65535 };
    const v1: Expr = { k: 'var', name: 'v1' };
    return {
      name: 'f',
      params: [
        { name: 'a0', type: T.ptr(T.u(16)) },
        { name: 'a1', type: T.s(32) },
      ],
      locals: [
        { name: 'v0', type: T.s(32) },
        { name: 'v1', type: T.s(32) },
      ],
      retType: T.s(32),
      body: [
        { k: 'assign', name: 'v1', value: { k: 'const', value: 0 } },
        { k: 'assign', name: 'v0', value: { k: 'const', value: 0 } },
        { k: 'assign', name: 'v1', value: cast(16, false, { k: 'bin', op: '+', l: v1, r: x }) },
        {
          k: 'assign',
          name: 'v0',
          value: cast(16, false, { k: 'bin', op: '+', l: x, r: { k: 'bin', op: '+', l: v0, r: k } }),
        },
        { k: 'return', value: v1 },
      ],
    };
  };
  const GCC = { reassociatesConstantOperand: 'evaluation-order' } as const;

  it("keeps the machine's association of a narrowed sum on a compiler whose folder re-associates it", () => {
    // agbcc builds the u16 spelling `X + K + i` as the s32 one's `(u16)(X + (i + K))`
    const src = cBackend.emit(narrowRangeDeclarations(skip(), GCC)!);
    expect(src).toContain('u16 v0;');
    expect(src).toContain('v0 = a0[v0] + 65535 + v0;');
    // a compiler that builds each spelling as written (mwcc, IDO) keeps it
    expect(cBackend.emit(narrowRangeDeclarations(skip())!)).toContain('v0 = a0[v0] + (v0 + 65535);');
    // a wide `X` builds the printed sum unswapped on agbcc
    const wide = cBackend.emit(narrowRangeDeclarations(skip({ k: 'var', name: 'a1' }), GCC)!);
    expect(wide).toContain('u16 v0;');
    expect(wide).toContain('v0 = a1 + (v0 + 65535);');
  });

  const v1: Expr = { k: 'var', name: 'v1' };
  /** A loop-carried accumulator written `init` and then `step` once per element of `a0`, returned. */
  const carried = (init: Expr, step: Expr, elem = T.u(16)): SFn => ({
    name: 'f',
    params: [
      { name: 'a0', type: T.ptr(elem) },
      { name: 'a1', type: T.s(32) },
    ],
    locals: [
      { name: 'v0', type: T.s(32) },
      { name: 'v1', type: T.s(32) },
    ],
    retType: T.s(32),
    body: [
      { k: 'assign', name: 'v0', value: init },
      { k: 'assign', name: 'v1', value: { k: 'const', value: 0 } },
      {
        k: 'while',
        cond: { k: 'bin', op: '<', l: v1, r: { k: 'var', name: 'a1' } },
        body: [
          { k: 'assign', name: 'v0', value: step },
          { k: 'assign', name: 'v1', value: { k: 'bin', op: '+', l: v1, r: { k: 'const', value: 1 } } },
        ],
      },
      { k: 'return', value: { k: 'un', op: '~', e: v0 } },
    ],
  });
  const c = (value: number): Expr => ({ k: 'const', value });
  const bin = (op: '>>>' | '>>' | '^' | '&' | '|' | '<<' | '+', l: Expr, r: Expr): Expr => ({ k: 'bin', op, l, r });
  const elem = (i: Expr, width = 2, signed = false): Expr => ({ k: 'index', base: a0, idx: i, width, signed });
  // `c = (c >> 8) ^ tab[(u8)(c ^ d[i])]`, the table-driven checksum (pokeemerald CalcCRC16WithTable)
  const crc = bin('^', bin('>>>', cast(32, false, v0), c(8)), elem(cast(8, false, bin('^', v0, elem(v1)))));

  it('declares a loop-carried accumulator every write of which stays narrow by induction', () => {
    const after = narrowRangeDeclarations(carried(c(4385), crc))!;
    expect(counter(after)).toEqual({ kind: 'int', width: 16, signed: false });
    // its writes store what they stored: nothing was truncated, so nothing is dropped
    expect(cBackend.emit(after)).toContain('v0 = (u32)v0 >> 8 ^ a0[(u8)(v0 ^ a0[v1])];');
    // `c = (c & d[i]) | (c >> 1)` over bytes stays in a byte, `c = (c >> 4) ^ d[i]` in 16 bits
    const mask = bin('|', bin('&', v0, elem(v1, 1)), bin('>>', v0, c(1)));
    expect(counter(narrowRangeDeclarations(carried(c(0), mask, T.u(8)))!)).toEqual(T.u(8));
    expect(counter(narrowRangeDeclarations(carried(c(0), bin('^', bin('>>', v0, c(4)), elem(v1))))!)).toEqual(T.u(16));
  });

  it('offers an accumulator several unsigned types hold at the widest as /narrow-range-wide', () => {
    // `c = (c >> 1) ^ d[i]` over bytes stays in a byte and in 16 bits: a `u8` and a `u16` source
    // build apart on agbcc, so each is a candidate
    const halve = bin('^', bin('>>>', cast(32, false, v0), c(1)), elem(v1, 1));
    expect(counter(narrowRangeDeclarations(carried(c(0), halve, T.u(8)))!)).toEqual(T.u(8));
    expect(counter(narrowRangeWideDeclarations(carried(c(0), halve, T.u(8)))!)).toEqual(T.u(16));
    // the first write need not be a literal, only bounded (`c = k & 0x7f`)
    const masked = bin('&', { k: 'var', name: 'a1' }, c(127));
    expect(counter(narrowRangeWideDeclarations(carried(masked, halve, T.u(8)))!)).toEqual(T.u(16));
    // one type alone holds the checksum's: the tree would be /narrow-range's
    expect(narrowRangeWideDeclarations(carried(c(4385), crc))).toBeNull();
    // and a counter whose writes state their type has no choice either
    expect(narrowRangeDeclarations(structured(COPY))).not.toBeNull();
    expect(narrowRangeWideDeclarations(structured(COPY))).toBeNull();
  });

  it('refuses an accumulator a write of which can leave the narrow range', () => {
    // a left shift and a sum carry a value past 16 bits
    expect(narrowRangeDeclarations(carried(c(4385), bin('^', bin('<<', v0, c(1)), elem(v1))))).toBeNull();
    expect(narrowRangeDeclarations(carried(c(0), bin('+', v0, elem(v1))))).toBeNull();
    // an initial value past 16 bits, and a signed element, which can be negative
    expect(narrowRangeDeclarations(carried(c(70000), crc))).toBeNull();
    expect(
      narrowRangeDeclarations(carried(c(4385), bin('^', bin('>>', v0, c(8)), elem(v1, 2, true)), T.s(16))),
    ).toBeNull();
    // a write of a value no bound is known for (a parameter)
    expect(narrowRangeDeclarations(carried({ k: 'var', name: 'a1' }, crc))).toBeNull();
  });

  it('refuses an accumulator whose arithmetic shift or signed cast reads a bit-31 value negative', () => {
    // `(s32)(v ^ 0xFFFF0000) >> 16` is -1 at v = 1, and 65535 once v is a u16
    const signedCast = bin('>>', cast(32, true, bin('^', v0, c(4294901760))), c(16));
    expect(narrowRangeDeclarations(carried(c(1), signedCast))).toBeNull();
    // `(v | 0x80000000) >> 24` is arithmetic: -128 in 32 bits, 128 once v is a u8
    expect(narrowRangeDeclarations(carried(c(1), bin('>>', bin('|', v0, c(2147483648)), c(24)), T.u(8)))).toBeNull();
    // the logical shift of the same value stays in a byte
    expect(counter(narrowRangeDeclarations(carried(c(1), bin('>>>', bin('|', v0, c(2147483648)), c(24))))!)).toEqual(
      T.u(8),
    );
  });

  it('leaves a flag no write of which reads it, its literals stating no type', () => {
    expect(narrowRangeDeclarations(carried(c(0), c(1)))).toBeNull();
    // one element read carries nothing from the local either
    expect(narrowRangeDeclarations(carried(c(0), bin('&', elem(v1), c(255))))).toBeNull();
  });

  it('leaves a local /narrow-read also takes to /narrow-read in a candidate holding both', () => {
    const both = applyStacked(
      STACKED_VARIATIONS.filter((x) => x.name === 'narrow-read' || x.name === 'narrow-range'),
      arms(),
    )!;
    expect(both.variations).toEqual(['narrow-read']);
  });
});

describe('/narrow-decl and /narrow-load stacked', () => {
  const widths = (sfn: SFn) => sfn.locals.map((l) => (l.type.kind === 'int' ? l.type.width : undefined));
  const stacked = (...names: string[]) =>
    applyStacked(
      STACKED_VARIATIONS.filter((x) => names.includes(x.name)),
      structured(BOTH),
    )!;

  it('offers the load-written local and the cast-written local each narrowed alone', () => {
    expect(cBackend.emit(structured(BOTH))).toContain('v0 = a0[4];');
    expect(widths(structured(BOTH))).toEqual([32, 32]);
    expect(widths(stacked('narrow-load').out)).toEqual([8, 32]);
    expect(widths(stacked('narrow-decl').out)).toEqual([32, 8]);
    expect(widths(stacked('narrow-decl', 'narrow-load').out)).toEqual([8, 8]);
  });
});

describe('/narrow-decl and /narrow-read stacked', () => {
  // v0's one read is the narrowing cast that is v1's whole write: `s32 v0; s16 v1; v1 = v0;` and
  // `s16 v0; s32 v1; v1 = v0;` are both offered, and together the write is taken first
  const chained = (): SFn => ({
    name: 'f',
    params: [{ name: 'a0', type: { kind: 'int', width: 32, signed: true } }],
    locals: [
      { name: 'v0', type: { kind: 'int', width: 32, signed: true } },
      { name: 'v1', type: { kind: 'int', width: 32, signed: true } },
    ],
    retType: { kind: 'int', width: 32, signed: true },
    body: [
      { k: 'assign', name: 'v0', value: { k: 'call', fn: 'g', args: [{ k: 'var', name: 'a0' }] } },
      { k: 'assign', name: 'v1', value: cast(16, true, v0) },
      { k: 'return', value: { k: 'bin', op: '+', l: { k: 'var', name: 'v1' }, r: { k: 'var', name: 'v1' } } },
    ],
  });
  const widths = (sfn: SFn) => sfn.locals.map((l) => (l.type.kind === 'int' ? l.type.width : undefined));
  const stacked = (...names: string[]) =>
    applyStacked(
      STACKED_VARIATIONS.filter((x) => names.includes(x.name)),
      chained(),
    )!;

  it('offers each side alone', () => {
    expect(widths(stacked('narrow-decl').out)).toEqual([32, 16]);
    expect(widths(stacked('narrow-read').out)).toEqual([16, 32]);
  });

  it('takes the write first when both are applied', () => {
    const both = stacked('narrow-decl', 'narrow-read');
    expect(both.variations).toEqual(['narrow-decl']);
    expect(widths(both.out)).toEqual([32, 16]);
  });
});

describe('the stacked subsets', () => {
  const names = STACKED_SUBSETS.map((subset) => subset.map((x) => x.name).join('/'));
  const shapes = [[], ['initfirst'], ['pollguard'], ['pollread'], ['initfirst', 'pollguard', 'pollread']];
  const THREE = [
    [],
    ['narrow-decl'],
    ['narrow-load'],
    ['narrow-read'],
    ['narrow-decl', 'narrow-load'],
    ['narrow-decl', 'narrow-read'],
    ['narrow-load', 'narrow-read'],
    ['narrow-decl', 'narrow-load', 'narrow-read'],
  ];
  const widths = [
    ...THREE,
    ['narrow-range'],
    ['narrow-read', 'narrow-range'],
    ['narrow-range-wide'],
    ['narrow-read', 'narrow-range-wide'],
  ];

  it('offers every shape choice with every width subset, each once, the shapes first', () => {
    const product = shapes.flatMap((s) => widths.map((w) => [...s, ...w].join('/'))).filter((n) => n !== '');
    expect([...names].sort()).toEqual(product.sort());
  });

  it('lists fewer members first', () => {
    const sizes = STACKED_SUBSETS.map((subset) => subset.length);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
  });
});

describe('applyStacked', () => {
  const member = (name: string) => STACKED_VARIATIONS.find((x) => x.name === name)!;
  // no member throws on any known input, so the thrower is a stand-in under a member's name
  const throwingStandIn = {
    name: member('narrow-read').name,
    apply: (): SFn | null => {
      throw new Error('stand-in failure');
    },
  };

  it('names a member that throws by the members that fired before it, then itself', () => {
    const subset = [member('pollguard'), member('narrow-decl'), throwingStandIn, member('narrow-load')];
    expect(member('pollguard').apply(structured(BOTH))).toBeNull();
    let thrown: unknown;
    try {
      applyStacked(subset, structured(BOTH));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(StackedMemberThrew);
    expect((thrown as StackedMemberThrew).variations).toEqual(['narrow-decl', 'narrow-read']);
    expect((thrown as StackedMemberThrew).message).toBe('stand-in failure');
  });
});
