// validatePrototypes — the guard on a hand-written prototype table (the CLI's `--proto` JSON).
// What each refusal is FOR: `declaredCallArgs` reads a malformed `params` as an omitted one and
// falls back to the arg-register heuristic, so anything accepted here decompiles at a guessed arity.
import { describe, expect, test } from 'vitest';

import { declaredCallArgs, validatePrototypes } from '../src/proto';
import { ARMV4T_AGBCC } from '../src/target';

describe('accepts every form the type allows', () => {
  test.each([
    ['a bare arity', { f: { params: 2 } }],
    ['a typed list', { f: { params: ['u8', 's32'] } }],
    ['zero parameters', { f: { params: 0 } }],
    ['returnsVoid alone', { f: { returnsVoid: true } }],
    ['both', { f: { params: ['u8'], returnsVoid: false } }],
    ['a declared return width', { f: { params: [], returns: 'long long' } }],
    ['a return spelling nothing can size — silence, which the frontend already handles', { f: { returns: 'Fixed64' } }],
    ['the two return keys agreeing', { f: { returnsVoid: true, returns: 'void' } }],
    ['a struct return', { f: { params: ['s32'], returns: 'Pair', returnLayout: { kind: 'struct' } } }],
    [
      'a struct return with its members',
      {
        f: {
          returns: 'struct Blob64',
          returnLayout: {
            kind: 'struct',
            members: [
              { name: 'w', type: 'u32', dims: [16] },
              { name: '', type: 'u32', bits: 3 },
              { name: 'in', type: { kind: 'union', members: [{ name: 'a', type: 'u8' }] } },
            ],
          },
        },
      },
    ],
    [
      'a packed struct return, nested packed union included (proto-context lays these out)',
      {
        f: {
          returns: 'struct P',
          returnLayout: {
            kind: 'struct',
            packed: true,
            members: [{ name: 'u', type: { kind: 'union', packed: true, members: [{ name: 'a', type: 'u16' }] } }],
          },
        },
      },
    ],
    ['an empty proto — the frontend then guesses, which is a choice not a mistake', { f: {} }],
    ['an empty table', {}],
  ])('%s', (_label, table) => {
    expect(validatePrototypes(table)).toEqual([]);
  });
});

describe('refuses what would otherwise decompile at a guessed arity', () => {
  test('a stringly-typed count — the case declaredCallArgs silently drops', () => {
    expect(declaredCallArgs({ params: '2' } as never, ARMV4T_AGBCC)?.widths).toBeUndefined();
    expect(validatePrototypes({ f: { params: '2' } })).toEqual([
      'f: "params" must be a non-negative integer or a list of type strings',
    ]);
  });

  test('a misspelled key, which would simply do nothing', () => {
    expect(validatePrototypes({ f: { returnVoid: true } })).toEqual([
      'f: unknown key "returnVoid" (expected "params", "returnsVoid", "returns", "returnLayout", "wordParams", ' +
        '"byValueParams", "byValueLayouts", "variadicParams", "fromContext", "paramNames", "declaredVoid" or ' +
        '"memberThis")',
    ]);
  });

  // `memberThis` is the context's finding, published beside the mark; a plain C name takes no `this`
  test('whether a C++ function takes `this`: a boolean, on the mark, of a symbol that may name a member', () => {
    const mark = { params: [], fromContext: true };
    expect(validatePrototypes({ f__3FooFv: { ...mark, memberThis: true } })).toEqual([]);
    expect(
      validatePrototypes({ f__3FooFv: { ...mark, memberThis: false }, g__Fi: { ...mark, memberThis: false } }),
    ).toEqual([]);
    expect(validatePrototypes({ f__3FooFv: { ...mark, memberThis: 1 } as never })).toEqual([
      'f__3FooFv: "memberThis" must be a boolean',
    ]);
    expect(validatePrototypes({ f__3FooFv: { params: [], memberThis: true } })).toEqual([
      'f__3FooFv: "memberThis" is carried only on the context\'s own entry, under "fromContext": true',
    ]);
    expect(validatePrototypes({ foo: { ...mark, memberThis: true }, g__Fi: { ...mark, memberThis: true } })).toEqual([
      'foo: "memberThis" says true of a symbol that cannot name a member',
      'g__Fi: "memberThis" says true of a symbol that cannot name a member',
    ]);
    expect(validatePrototypes({ __dt__3FooFv: { ...mark, memberThis: false } })).toEqual([
      '__dt__3FooFv: "memberThis" says false of a symbol that cannot name that member',
    ]);
  });

  test("the context's void on a stated own entry, which is true", () => {
    expect(validatePrototypes({ f: { params: [], declaredVoid: true } })).toEqual([]);
    expect(validatePrototypes({ f: { declaredVoid: false } })).toEqual([
      'f: "declaredVoid" must be true where it is stated',
    ]);
  });

  test('the own context mark, which is a boolean', () => {
    expect(validatePrototypes({ f: { params: ['s32'], fromContext: true } })).toEqual([]);
    expect(validatePrototypes({ f: { params: ['s32'], fromContext: 1 } })).toEqual([
      'f: "fromContext" must be a boolean',
    ]);
  });

  test("a variadic declaration's fixed parameters, which stand beside no typed list", () => {
    const bad = ['f: "variadicParams" must be a list of parameter types, beside no "params"'];
    expect(validatePrototypes({ f: { params: ['s32'], variadicParams: ['s32'] } })).toEqual(bad);
    expect(validatePrototypes({ f: { variadicParams: [0] } })).toEqual(bad);
    expect(validatePrototypes({ f: { variadicParams: ['Q_t'], byValueParams: [0], returnsVoid: true } })).toEqual([]);
    expect(validatePrototypes({ f: { variadicParams: ['Q_t'], byValueParams: [1] } })).toEqual([
      'f: "byValueParams" must list indices into a typed "params" or "variadicParams" list',
    ]);
  });

  test('word parameters that index no typed parameter list', () => {
    const bad = ['f: "wordParams" must list indices into a typed "params" or "variadicParams" list'];
    expect(validatePrototypes({ f: { params: 2, wordParams: [0] } })).toEqual(bad);
    expect(validatePrototypes({ f: { params: ['GXTexFmt'], wordParams: [1] } })).toEqual(bad);
    expect(validatePrototypes({ f: { params: ['GXTexFmt'], wordParams: [0] } })).toEqual([]);
    expect(validatePrototypes({ f: { params: 1, byValueParams: [0] } })).toEqual([
      'f: "byValueParams" must list indices into a typed "params" or "variadicParams" list',
    ]);
    expect(validatePrototypes({ f: { params: ['B_t'], byValueParams: [0] } })).toEqual([]);
  });

  test('one parameter listed both as a word and as a by-value copy', () => {
    expect(validatePrototypes({ f: { params: ['T'], wordParams: [0], byValueParams: [0] } })).toEqual([
      'f: "wordParams" and "byValueParams" both list one parameter',
    ]);
  });

  test.each([
    ['a negative arity', { f: { params: -1 } }],
    ['a fractional arity', { f: { params: 1.5 } }],
    ['a list holding a non-string', { f: { params: ['u8', 4] } }],
    ['a non-boolean returnsVoid', { f: { returnsVoid: 'yes' } }],
    ['a non-string returns', { f: { returns: 64 } }],
    ['a proto that is not an object', { f: 2 }],
    ['a proto that is an array', { f: [] }],
    ['a layout of no known kind', { f: { returnLayout: { kind: 'class' } } }],
    ['members that are not a list', { f: { returnLayout: { kind: 'struct', members: {} } } }],
    ['a member with no name', { f: { returnLayout: { kind: 'struct', members: [{ type: 'u8' }] } } }],
    [
      'a member extent of zero',
      { f: { returnLayout: { kind: 'struct', members: [{ name: 'a', type: 'u8', dims: [0] }] } } },
    ],
    [
      'a bitfield with extents',
      { f: { returnLayout: { kind: 'struct', members: [{ name: 'a', type: 'u8', bits: 1, dims: [2] }] } } },
    ],
    [
      'a nested layout of no known kind',
      { f: { returnLayout: { kind: 'struct', members: [{ name: 'a', type: { kind: 'x' } }] } } },
    ],
    ['a packed flag that is not true', { f: { returnLayout: { kind: 'struct', packed: false } } }],
    ['a layout beside a void return', { f: { returnsVoid: true, returnLayout: { kind: 'struct' } } }],
    ['a layout beside a scalar return', { f: { returns: 'u32', returnLayout: { kind: 'union' } } }],
  ])('%s', (_label, table) => {
    expect(validatePrototypes(table).length).toBeGreaterThan(0);
  });

  // THE TWO RETURN KEYS ARE ONE FACT SPELLED TWICE, and a table that says both means one of them.
  // Neither reading is safe to pick: honouring `returnsVoid` drops a pair the other key says comes
  // back, and honouring `returns` licenses the out-parameter frame the `void` was ruling out. BOTH
  // directions, because both keys are now READ — an explicit `returnsVoid: false` beside
  // `returns: "void"` is the same disagreement written the other way round.
  test('the two return keys contradicting each other, the other way round', () => {
    expect(validatePrototypes({ f: { returnsVoid: false, returns: 'void' } })).toEqual([
      'f: "returnsVoid" is false but "returns" says "void"',
    ]);
    // …and an omitted `returnsVoid` is not a contradiction with anything. The wide arm carries a
    // `params` because a wide `returns` with no parameter list has its own problem, below.
    expect(validatePrototypes({ f: { returns: 'void' } })).toEqual([]);
    expect(validatePrototypes({ f: { params: [], returnsVoid: false, returns: 'long long' } })).toEqual([]);
  });

  test('the two return keys contradicting each other', () => {
    expect(validatePrototypes({ f: { params: [], returnsVoid: true, returns: 'long long' } })).toEqual([
      'f: "returnsVoid" is true but "returns" says "long long"',
    ]);
  });

  // A `returns` WIDER THAN A REGISTER IS THE ONE THE REST OF THE ENTRY HAS TO CARRY, and before
  // this check every one of these was accepted and then did nothing: the frontend reads the pair
  // only where the callee's own prototype can be PRINTED into the candidate, so the user met
  // `frontend/ssa.ts` reporting a destroyed register — a sentence that is true about the bytes and
  // says nothing about the prototype in the same run. A blanket refusal has to name the gate that
  // bounds it, and the gate is `spellableProto`.
  describe('a wide `returns` the rest of the entry cannot carry is named, not ignored', () => {
    test.each([
      ['no parameter list at all', { llsrc: { returns: 'long long' } }],
      ['a bare argument-register count', { llsrc: { params: 2, returns: 'long long' } }],
      ['a spelling no candidate prelude declares', { llsrc: { params: [], returns: 'int64_t' } }],
      ['an unspellable PARAMETER beside it', { llsrc: { params: ['Fixed64'], returns: 'long long' } }],
    ])('%s', (_label, table) => {
      expect(validatePrototypes(table)).toEqual([expect.stringContaining('is wider than a register')]);
    });

    // …and the complete form is silent, which is what makes the check a claim about completeness
    // rather than about the key. A register-WIDTH return is silent whatever the rest says: it is
    // not inert there (`returnsWithoutHiddenPointer` reads it), so refusing it would be a refusal
    // this could not justify.
    test.each([
      ['a complete wide prototype', { llsrc: { params: [], returns: 'long long' } }],
      ['a complete wide prototype with parameters', { llsrc: { params: ['u32'], returns: 's64' } }],
      ['a register-width return with no parameter list', { llsrc: { returns: 'u32' } }],
      ['a return spelled void with no parameter list', { llsrc: { returns: 'void' } }],
      ['a return this cannot size at all', { llsrc: { returns: 'Fixed64' } }],
    ])('%s is accepted', (_label, table) => {
      expect(validatePrototypes(table)).toEqual([]);
    });
  });

  test.each([
    ['null', null],
    ['an array', [{ f: { params: 1 } }]],
    ['a scalar', 'f=2'],
  ])('the table itself being %s', (_label, table) => {
    expect(validatePrototypes(table)).toEqual(['must be an object mapping a symbol name to its prototype']);
  });

  test('every broken entry is named, not just the first', () => {
    const problems = validatePrototypes({ a: { params: '1' }, b: { returnsVoid: 1 }, c: { params: 3 } });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('a:');
    expect(problems[1]).toContain('b:');
  });
});

// `struct A { u16 a, b, c, d; s8 e, f; }; void take2(struct A a);` — the members that size the struct
const A = {
  kind: 'struct' as const,
  members: [
    ...['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u16' })),
    { name: 'e', type: 's8' },
    { name: 'f', type: 's8' },
  ],
};

describe('a by-value parameter layout', () => {
  test('is accepted for a parameter the list passes by value', () => {
    expect(validatePrototypes({ take2: { params: ['struct A'], byValueLayouts: { 0: A } } })).toEqual([]);
    expect(validatePrototypes({ t: { params: ['s32', 'A_t'], byValueParams: [1], byValueLayouts: { 1: A } } })).toEqual(
      [],
    );
  });

  test('keyed by any other parameter, or malformed, is refused', () => {
    expect(validatePrototypes({ t: { params: ['s32'], byValueLayouts: { 0: A } } })).toEqual([
      't: "byValueLayouts" key "0" is not a parameter the typed "params" pass by value',
    ]);
    expect(validatePrototypes({ t: { params: ['struct A'], byValueLayouts: { 1: A } } })).toEqual([
      't: "byValueLayouts" key "1" is not a parameter the typed "params" pass by value',
    ]);
    expect(validatePrototypes({ t: { params: 1, byValueLayouts: { 0: A } } })).toEqual([
      't: "byValueLayouts" key "0" is not a parameter the typed "params" pass by value',
    ]);
    expect(validatePrototypes({ t: { params: ['struct A'], byValueLayouts: [A] } })).toEqual([
      't: "byValueLayouts" must map a parameter index to its layout',
    ]);
    expect(validatePrototypes({ t: { params: ['struct A'], byValueLayouts: { 0: { kind: 'class' } } } })).toEqual([
      't: "byValueLayouts" 0: "kind" must be "struct" or "union"',
    ]);
  });
});
