// The `/inlineconst` variation (l3/inlinebase.ts): an integer local holding one constant is deleted
// and the constant written at each read, the scalar side of `/inlinebase`. These pin the gates (one
// bare `const` assignment at the body's top level, nothing earlier mentions it, no address taken,
// not volatile, read at least once), the value and type each read becomes, and the end-to-end shape
// the default names and this candidate inlines (pokeemerald GiveBerryPowder).
import { expect, test } from 'vitest';

import { type IrType, T } from '../src/ir/types';
import { type Expr, type SFn, type Stmt } from '../src/l3/ast';
import { inlineConstScalars } from '../src/l3/inlinebase';
import { enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC } from '../src/target';
import { joinVariations } from '../src/variation-tokens';

const fn = (type: IrType, body: Stmt[], extra: Partial<SFn['locals'][number]> = {}): SFn => ({
  name: 'f',
  params: [{ name: 'a0', type: T.s(32) }],
  locals: [{ name: 'k', type, ...extra }],
  retType: T.s(32),
  body,
});
const k: Expr = { k: 'var', name: 'k' };
const a0: Expr = { k: 'var', name: 'a0' };
const set = (value: number): Stmt => ({ k: 'assign', name: 'k', value: { k: 'const', value } });
const reads = (): Stmt[] => [
  { k: 'exprstmt', value: { k: 'call', fn: 'g', args: [k] } },
  { k: 'return', value: { k: 'bin', op: '>', l: a0, r: k } },
];
const retOf = (s: SFn): Expr => (s.body.at(-1) as Extract<Stmt, { k: 'return' }>).value!;

test('a scalar local holding one constant is written as the constant at each read', () => {
  const s = fn(T.s(32), [set(299), ...reads()]);
  const out = inlineConstScalars(s)!;
  expect(out.locals).toEqual([]);
  expect(out.body).toHaveLength(2);
  expect(retOf(out)).toEqual({ k: 'bin', op: '>', l: a0, r: { k: 'const', value: 299 } });
  // read-only
  expect(s.body).toHaveLength(3);
});

test('a u32 local keeps its unsignedness on each read, so `a0 > k` stays an unsigned compare', () => {
  const out = inlineConstScalars(fn(T.u(32), [set(99999), ...reads()]))!;
  expect((retOf(out) as Extract<Expr, { k: 'bin' }>).r).toEqual({
    k: 'cast',
    to: T.u(32),
    e: { k: 'const', value: 99999 },
  });
});

test('a narrow local reads the value its type stores', () => {
  const out = inlineConstScalars(fn(T.s(8), [set(0xff), ...reads()]))!;
  expect((retOf(out) as Extract<Expr, { k: 'bin' }>).r).toEqual({ k: 'const', value: -1 });
  const u = inlineConstScalars(fn(T.u(16), [set(0x12345), ...reads()]))!;
  expect((retOf(u) as Extract<Expr, { k: 'bin' }>).r).toEqual({ k: 'const', value: 0x2345 });
});

test('an s32 local holding INT_MIN reads through an (s32) cast, since `-2147483648` is unsigned in C', () => {
  const out = inlineConstScalars(fn(T.s(32), [set(-0x80000000), ...reads()]))!;
  expect((retOf(out) as Extract<Expr, { k: 'bin' }>).r).toEqual({
    k: 'cast',
    to: T.s(32),
    e: { k: 'const', value: -0x80000000 },
  });
  // the same value stored as 0x80000000 reads the same
  const hi = inlineConstScalars(fn(T.s(32), [set(0x80000000), ...reads()]))!;
  expect((retOf(hi) as Extract<Expr, { k: 'bin' }>).r).toEqual({
    k: 'cast',
    to: T.s(32),
    e: { k: 'const', value: -0x80000000 },
  });
});

test('a pointer or unknown-typed local is not a scalar constant', () => {
  expect(inlineConstScalars(fn(T.ptr(T.u(16)), [set(0x4000208), ...reads()]))).toBeNull();
  expect(inlineConstScalars(fn({ kind: 'unknown', width: 32 }, [set(5), ...reads()]))).toBeNull();
});

test('a volatile or frame scalar local declines', () => {
  expect(inlineConstScalars(fn(T.s(32), [set(5), ...reads()], { volatile: true }))).toBeNull();
  expect(inlineConstScalars(fn(T.s(32), [set(5), ...reads()], { frame: { loads: 1, stores: 1 } }))).toBeNull();
});

test('a scalar assigned twice is not one constant', () => {
  const s = fn(T.s(32), [set(5), ...reads(), { k: 'if', cond: a0, then: [set(6)], else: [] }]);
  expect(inlineConstScalars(s)).toBeNull();
  const inc = fn(T.s(32), [set(5), { k: 'exprstmt', value: { k: 'postincr', name: 'k', by: 1 } }, ...reads()]);
  expect(inlineConstScalars(inc)).toBeNull();
});

test('a scalar assigned below the top level may not hold the constant on every path', () => {
  const s = fn(T.s(32), [{ k: 'if', cond: a0, then: [set(5)], else: [] }, ...reads()]);
  expect(inlineConstScalars(s)).toBeNull();
});

test('a scalar read in a loop above its assignment declines', () => {
  const s = fn(T.s(32), [{ k: 'while', cond: k, body: [] } as Stmt, set(5), ...reads()]);
  expect(inlineConstScalars(s)).toBeNull();
});

test('an address-taken scalar declines', () => {
  const s = fn(T.s(32), [set(5), { k: 'exprstmt', value: { k: 'call', fn: 'g', args: [{ k: 'addr', name: 'k' }] } }]);
  expect(inlineConstScalars(s)).toBeNull();
});

test('a scalar assigned from anything but a bare constant declines', () => {
  const s = fn(T.s(32), [{ k: 'assign', name: 'k', value: { k: 'bin', op: '+', l: a0, r: a0 } }, ...reads()]);
  expect(inlineConstScalars(s)).toBeNull();
});

// pokeemerald GiveBerryPowder (agbcc): the constant feeds the compare and the taken arm's call, and
// the other arm's call lies between the two by position, so the default names it. agbcc CSEs the
// literal written twice into the same `r2`, and only the literal places the `ldr` after the sum.
const GIVE = `
\t.thumb_func
GiveBerryPowder:
\tpush\t{r4, r5, lr}
\tadd\tr4, r0, #0
\tldr\tr0, .L6
\tldr\tr0, [r0]
\tmov\tr1, #0xfa
\tlsl\tr1, r1, #0x1
\tadd\tr5, r0, r1
\tadd\tr0, r5, #0
\tbl\tDecryptBerryPowder
\tadd\tr1, r0, r4
\tldr\tr2, .L6+0x4
\tcmp\tr1, r2
\tbhi\t.L3
\tadd\tr0, r5, #0
\tbl\tSetBerryPowder
\tmov\tr0, #0x1
\tb\t.L5
\t.align\t2, 0
.L6:
\t.word\tgSaveBlock2Ptr
\t.word\t0x1869f
.L3:
\tadd\tr0, r5, #0
\tadd\tr1, r2, #0
\tbl\tSetBerryPowder
\tmov\tr0, #0x0
.L5:
\tpop\t{r4, r5}
\tpop\t{r1}
\tbx\tr1
`;

test('the default names the constant read past a sibling arm’s call, and /inlineconst writes the literal', () => {
  const cands = enumerateCandidates('GiveBerryPowder', GIVE, ARMV4T_AGBCC, {
    prototypes: {
      GiveBerryPowder: { params: ['u32'], returns: 's32' },
      DecryptBerryPowder: { params: ['u32*'], returns: 'u32' },
      SetBerryPowder: { params: ['u32*', 'u32'], returnsVoid: true },
    },
  });
  const plain = cands.find((c) => joinVariations(c.variations) === 'unsigned')!;
  expect(plain.source).toMatch(/v\d = 99999;/);
  const inl = cands.find((c) => joinVariations(c.variations) === 'unsigned/inlineconst')!;
  expect(inl.source).not.toMatch(/v\d = 99999;/);
  expect(inl.source.match(/\(u32\)99999/g)).toHaveLength(2);
});
