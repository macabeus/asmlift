// CodeWarrior (Metrowerks) name mangling — offline. The golden symbols are captured from REAL
// mwcceppc `.cp` compiles (objdump -t of the .o): free functions, member functions, unsigned/
// pointer/void argument codes. Each is asserted in BOTH directions (mangle and demangle) and for
// round-trip stability — the property the C++ backend relies on to generate a symbol that objdiff
// will align to the target.
import { describe, expect, test } from 'vitest';

import {
  type CppSig,
  type CwType,
  declareCpp,
  demangle,
  demangledName,
  implicitArgumentWords,
  mangle,
  mangleCw,
  spellType,
} from '../src/mangle';

// sym ↔ signature, golden from real mwcceppc output where noted.
const CASES: { sym: string; sig: CppSig; note: string }[] = [
  {
    sym: 'dot__3VecFP3Vec',
    sig: { name: 'dot', cls: 'Vec', params: [{ base: 'Vec', ptr: 1 }] },
    note: 'member Vec::dot(Vec*) — REAL mwcc symbol',
  },
  {
    sym: 'dot__FP3VecP3Vec',
    sig: {
      name: 'dot',
      params: [
        { base: 'Vec', ptr: 1 },
        { base: 'Vec', ptr: 1 },
      ],
    },
    note: 'free dot(Vec*,Vec*) — REAL mwcc symbol',
  },
  {
    sym: 'Vec_scale__FP3Veci',
    sig: {
      name: 'Vec_scale',
      params: [
        { base: 'Vec', ptr: 1 },
        { base: 'int', ptr: 0 },
      ],
    },
    note: 'free Vec_scale(Vec*,int) — REAL mwcc symbol',
  },
  {
    sym: 'add__Fii',
    sig: {
      name: 'add',
      params: [
        { base: 'int', ptr: 0 },
        { base: 'int', ptr: 0 },
      ],
    },
    note: 'free add(int,int)',
  },
  { sym: 'get__3FooFv', sig: { name: 'get', cls: 'Foo', params: [] }, note: 'member Foo::get() — no args ⇒ Fv' },
  {
    sym: 'umul__FUiUi',
    sig: {
      name: 'umul',
      params: [
        { base: 'unsigned int', ptr: 0 },
        { base: 'unsigned int', ptr: 0 },
      ],
    },
    note: 'unsigned args (Ui)',
  },
  {
    sym: 'at__3ArrFPi',
    sig: { name: 'at', cls: 'Arr', params: [{ base: 'int', ptr: 1 }] },
    note: 'member with a pointer-to-builtin arg (Pi)',
  },
  {
    // one code table both directions and both manglers read (`mangleCw`'s): `b__FScSccUcsUslUlxUx`,
    // `c__Ffdrbw`, measured on mwcc 2.3.3
    sym: 'put__1KFScPUxrw',
    sig: {
      name: 'put',
      cls: 'K',
      params: [
        { base: 'signed char', ptr: 0 },
        { base: 'unsigned long long', ptr: 1 },
        { base: 'long double', ptr: 0 },
        { base: 'wchar_t', ptr: 0 },
      ],
    },
    note: 'the builtins only the measured table codes (Sc, Ux, r, w)',
  },
];

describe('CodeWarrior mangling — mangle/demangle round-trip on real symbols', () => {
  for (const { sym, sig, note } of CASES) {
    test(note, () => {
      expect(mangle(sig)).toBe(sym); // signature → symbol
      expect(demangle(sym)).toEqual(sig); // symbol → signature
      expect(mangle(demangle(sym)!)).toBe(sym); // round-trip stable
    });
  }
});

test('demangle returns null for an unmangled C symbol (so it reads as plain C)', () => {
  expect(demangle('plain_c_func')).toBeNull();
  expect(demangle('half')).toBeNull();
});

test('demangle returns null (not throw) for a valid symbol using an unmodelled type code', () => {
  // `constp__FPC3Vec` (pointer-to-const) and `reffn__FR3Vec` (reference) are REAL mwcc symbols whose
  // `C`/`R` codes this scheme-subset doesn't model. Per the documented contract they degrade to null
  // rather than crashing the caller — const/reference support is out-of-scope tail work (cpp.ts).
  expect(demangle('constp__FPC3Vec')).toBeNull();
  expect(demangle('reffn__FR3Vec')).toBeNull();
});

test('spellType spells pointers and builtins for C++ source', () => {
  expect(spellType({ base: 'Vec', ptr: 1 })).toBe('Vec *');
  expect(spellType({ base: 'int', ptr: 0 })).toBe('int');
  expect(spellType({ base: 'unsigned int', ptr: 0 })).toBe('unsigned int');
});

// A DECLARATION is a declarator, in C++ as in C: the `*` binds to the name, not to the type. The
// positions that declare — the parameter list and the class fields — go through this, so a C++
// function cannot spell `unsigned short * a1` in its signature and `u16 *v1` in its body.
test('declareCpp binds a pointer`s star to the name', () => {
  expect(declareCpp({ base: 'Vec', ptr: 1 }, 'p')).toBe('Vec *p');
  expect(declareCpp({ base: 'unsigned short', ptr: 2 }, 'a1')).toBe('unsigned short **a1');
  expect(declareCpp({ base: 'int', ptr: 0 }, 'x')).toBe('int x');
});

test('demangledName reads the source name of a real CodeWarrior symbol, including what demangle refuses', () => {
  // Pikmin symbols: a member, a nested class with a reference-to-array parameter, a constructor, a
  // destructor, a free function, and a const member
  expect(demangledName('getStartHour__11PlayerStateFv')).toBe('PlayerState::getStartHour');
  expect(demangledName('RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf')).toBe('zen::particleGenerator::RotAxisX');
  expect(demangledName('__ct__12RefCountableFv')).toBe('RefCountable::RefCountable');
  expect(demangledName('__dt__6SystemFv')).toBe('System::~System');
  expect(demangledName('searchKanjiCode__FUs')).toBe('searchKanjiCode');
  expect(demangledName('getX__4Vec3CFv')).toBe('Vec3::getX');
  // a plain C name with a double underscore in it, and an operator
  expect(demangledName('sa2__sub_808558C')).toBeNull();
  expect(demangledName('__as__8Vector3fFR8Vector3f')).toBeNull();
});

// A member function is handed `this` in argument 0, which its declared parameters leave out, so the
// own-declaration bound (`proto.ts` `ownArgumentWords`) asks how many words a symbol may be handed
// ahead of them.
describe('implicitArgumentWords', () => {
  test('a class after the `__`, in either scheme, may be a member taking `this`', () => {
    for (const sym of [
      'pick__3FooFiPi',
      'getStartHour__11PlayerStateCFv',
      'RotAxisX__Q23zen17particleGeneratorFf',
      '__as__3FooFRC3Foo',
      'pick__3FooiPi',
      'pick__C3FooiPi',
      // gcc 2 spells a template class `t<n><name><args>` (`Vec<int>`)
      'get__t3Vec1Zii',
      'get__Ct3Vec1Zii',
      '__as__t3Vec1ZiRCt3Vec1Zi',
      // gcc 2 puts a const or volatile mark before a nested or template class, and spells volatile V
      'get__CQ21A1Bi',
      'get__V3Fooi',
      'get__CV3Fooi',
      'get__CQ2t1V1Zi2Ini',
      'get__Q_12_1A1B1C1D1E1F1G1H1I1J1K1Li',
    ]) {
      expect(implicitArgumentWords(sym)).toBe(1);
    }
  });

  test('a constructor or destructor may take a flag too, so it answers nothing', () => {
    for (const sym of [
      '__ct__12RefCountableFv',
      '__dt__6SystemFv',
      '__3Foo',
      '__Q23zen3Foo',
      '_$_3Foo',
      '_._3Foo',
      '__t3Vec1Zii',
      '_$_t3Vec1Zi',
      // a nested class's destructor is handed `this` and the in-charge flag all the same
      '_._Q21A1B',
      '_$_Q21A1B',
      '__Q_12_1A1B1C1D1E1F1G1H1I1J1K1L',
    ]) {
      expect(implicitArgumentWords(sym)).toBeUndefined();
    }
  });

  test('a free function and a plain C name take none', () => {
    for (const sym of [
      'uninitfirst__FiPi',
      'ksNesInit13__Fv',
      'map__Fill16',
      'uninit_spill',
      '__divsi3',
      'func_80012345',
    ]) {
      expect(implicitArgumentWords(sym)).toBe(0);
    }
  });
});

describe('mangleCw', () => {
  const b = (name: string): CwType => ({ kind: 'builtin', name });
  const cls = (...scopes: string[]): CwType => ({ kind: 'class', scopes });
  const ptr = (to: CwType): CwType => ({ kind: 'pointer', to });
  const ref = (to: CwType): CwType => ({ kind: 'reference', to });
  const arr = (size: number, of: CwType): CwType => ({ kind: 'array', size, of });
  const q = (of: CwType, c: boolean, v = false): CwType => ({ kind: 'qualified', const: c, volatile: v, of });
  const fn = (name: string, scopes: string[], params: CwType[], marks: { const?: boolean; volatile?: boolean } = {}) =>
    mangleCw({ name, scopes, params, const: marks.const ?? false, volatile: marks.volatile ?? false });

  // every symbol below is mwcc's own, identical on 2.3.3, 2.4.2 and 2.4.7 (`-lang=c++`, objdump -t)
  test('a nested class member over references to arrays and floats (pikmin RotAxisX)', () => {
    const f32 = b('float');
    expect(fn('RotAxisX', ['zen', 'particleGenerator'], [ref(arr(3, arr(4, f32))), ref(f32), ref(f32)])).toBe(
      'RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf',
    );
    expect(fn('a', ['zen', 'K'], [ref(arr(3, arr(4, f32))), ref(f32), ref(q(f32, true))])).toBe(
      'a__Q23zen1KFRA3_A4_fRfRCf',
    );
    // a const array's qualifier is its element's
    expect(fn('a', ['K'], [ref(arr(3, arr(4, q(f32, true))))])).toBe('a__1KFRA3_A4_Cf');
  });

  test('every builtin code, plain char apart from signed char', () => {
    expect(
      fn(
        'b',
        ['zen', 'K'],
        ['signed char', 'signed char', 'char', 'unsigned char', 'short', 'unsigned short', 'long', 'unsigned long']
          .concat(['long long', 'unsigned long long'])
          .map(b),
      ),
    ).toBe('b__Q23zen1KFScSccUcsUslUlxUx');
    expect(fn('c', ['zen', 'K'], ['float', 'double', 'long double', 'bool', 'wchar_t'].map(b))).toBe(
      'c__Q23zen1KFfdrbw',
    );
  });

  test('qualifiers: C before V, on what follows them', () => {
    const c = b('char');
    expect(
      fn(
        'd',
        ['zen', 'K'],
        [
          ptr(q(c, true)),
          ptr(c),
          ptr(q(ptr(q(c, true)), true)),
          ptr(q(b('int'), false, true)),
          ptr(q(b('int'), true, true)),
        ],
      ),
    ).toBe('d__Q23zen1KFPCcPcPCPCcPViPCVi');
    expect(fn('ch', ['K'], [c, ptr(q(c, true, true))])).toBe('ch__1KFcPCVc');
  });

  test("a member's own qualifiers follow its class", () => {
    expect(fn('f', ['zen', 'K'], [], { const: true })).toBe('f__Q23zen1KCFv');
    expect(fn('v', ['K'], [], { volatile: true })).toBe('v__1KVFv');
    expect(fn('cv', ['K'], [], { const: true, volatile: true })).toBe('cv__1KCVFv');
  });

  test('classes by their scopes, a nested class and a free function in a namespace', () => {
    expect(
      fn(
        'e',
        ['zen', 'K'],
        [ptr(cls('Anon')), ptr(cls('Tagged_s')), cls('Col'), ptr(b('float')), ptr(arr(4, b('float')))],
      ),
    ).toBe('e__Q23zen1KFP4AnonP8Tagged_s3ColPfPA4_f');
    expect(fn('g', ['zen', 'K', 'In'], [ptr(cls('zen', 'K', 'In'))])).toBe('g__Q33zen1K2InFPQ33zen1K2In');
    expect(fn('s', ['zen', 'K'], [ref(cls('zen', 'G')), ptr(cls('G'))])).toBe('s__Q23zen1KFRQ23zen1GP1G');
    expect(fn('h', ['zen', 'K'], [ptr(arr(4, b('int'))), ref(arr(2, b('float')))])).toBe('h__Q23zen1KFPA4_iRA2_f');
    expect(fn('free1', [], [b('int'), ref(cls('zen', 'K'))])).toBe('free1__FiRQ23zen1K');
    expect(fn('free2', ['zen'], [ptr(cls('zen', 'K'))])).toBe('free2__3zenFPQ23zen1K');
  });

  test('a type it does not code spells no symbol', () => {
    expect(fn('x', ['K'], [b('__int128')])).toBeUndefined();
    expect(fn('x', ['K'], [arr(0, b('int'))])).toBeUndefined();
    expect(fn('x', ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'], [])).toBeUndefined();
    expect(fn('operator==', ['K'], [])).toBeUndefined();
  });
});
