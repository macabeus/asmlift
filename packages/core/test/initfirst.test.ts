// The /initfirst variation (l3/initfirst.ts): a loop init moves above its guard and the guard reads
// the initialized variable. Both source forms lift to the same IR — a const has no position, and
// an adjacent pure-read pair collapses to one load either way — so the differ referees between
// them. The read case's refusals (volatile, un-owned names the declaration context does not declare
// plain, raw-address derefs, compare-meaning) are pinned below alongside the const case's deadness
// rules.
import { expect, test } from 'vitest';

import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { initFirstGuards } from '../src/l3/initfirst';
import { signedOverUnsignedCompare } from '../src/l3/typing';
import { type ContextGlobals, globalsFromContext } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC } from '../src/target';
import { c, s32, v } from './helpers';

const assign = (name: string, value: Expr): Stmt => ({ k: 'assign', name, value });
const bin = (op: '<' | '>=' | '!=', l: Expr, r: Expr): Expr => ({ k: 'bin', op, l, r });
const fn = (body: Stmt[]): SFn => ({
  name: 'f',
  params: [{ name: 'a0', type: s32 }],
  locals: [{ name: 'v0', type: s32 }],
  retType: s32,
  body,
});
const dowhile = (cond: Expr, body: Stmt[]): Stmt => ({ k: 'dowhile', cond, body });

test('the guard re-spells through the hoisted init: if (0 < n) { v = 0; … } → v = 0; if (v < n)', () => {
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
    ]),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', c(0)));
  const g = r!.body[1] as Extract<Stmt, { k: 'if' }>;
  expect(g.cond).toEqual(bin('<', v('v0'), v('a0')));
  expect(g.then[0].k).toBe('dowhile');
});

test('a common leading assign hoists out of both arms, the emptied then flips, and the cond reads it', () => {
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('>=', c(0), v('a0')),
        then: [assign('v0', c(0))],
        else: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
      },
    ]),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', c(0)));
  const g = r!.body[1] as Extract<Stmt, { k: 'if' }>;
  expect(g.cond).toEqual(bin('<', v('v0'), v('a0'))); // flipped AND reading the hoisted var
  expect(g.else).toEqual([]);
});

test('refused: the variable appears after the if (the skip path would now hold K)', () => {
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
      { k: 'return', value: v('v0') },
    ]),
  );
  expect(r).toBeNull();
});

test('refused: the only later mention is a `v0++` in a bottom test', () => {
  // The same deadness question as the test above, with the later read spelled by the node that
  // both reads and writes. A collector blind to it reports the name untouched after the `if` and
  // the init moves onto the path the guard skips, where the loop it feeds then counts from K.
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
      dowhile(bin('<', { k: 'postincr', name: 'v0', by: 1 }, v('a0')), []),
    ]),
  );
  expect(r).toBeNull();
});

test('a plain-read init moves too, replacing its own expression in the cond', () => {
  // if (0 < a0) { v0 = a0; … } → v0 = a0; if (0 < v0): guard and init read the same value back
  // to back; the local-spelling source reads it once.
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('v0', v('a0')), dowhile(bin('!=', v('v0'), c(0)), [])],
        else: [],
      },
    ]),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', v('a0')));
  expect((r!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', c(0), v('v0')));
});

// A deref init through the function's own plain pointer: the everyday `for (j = *p; j < size;…)`
// shape. The identical deref side becomes the variable.
const deref = (base: Expr): Expr => ({ k: 'index', base, idx: c(0), width: 2, signed: false });
const fnWith = (locals: SFn['locals'], body: Stmt[]): SFn => ({
  name: 'f',
  params: [{ name: 'a0', type: s32 }],
  locals,
  retType: s32,
  body,
});
const u32t = { kind: 'int', width: 32, signed: false } as const;
const ptrLocal = { name: 'p0', type: { kind: 'ptr', to: { kind: 'int', width: 16, signed: false } } as const };

test('a non-volatile deref init moves and the guard reads the variable', () => {
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: s32 }, ptrLocal],
      [
        {
          k: 'if',
          cond: bin('<', deref(v('p0')), v('a0')),
          then: [assign('v0', deref(v('p0'))), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', deref(v('p0'))));
  expect((r!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
});

test('refused: a deref through a VOLATILE pointer never moves (two observable reads)', () => {
  const r = initFirstGuards(
    fnWith(
      [
        { name: 'v0', type: u32t },
        { ...ptrLocal, pointeeVolatile: true },
      ],
      [
        {
          k: 'if',
          cond: bin('<', deref(v('p0')), v('a0')),
          then: [assign('v0', deref(v('p0'))), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('refused: an X mentioning a name the function does not own (a global could be volatile)', () => {
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', v('gCount'), v('a0')),
        then: [assign('v0', v('gCount')), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
    ]),
  );
  expect(r).toBeNull();
});

const globalGuard = (read: Expr): Stmt => ({
  k: 'if',
  cond: bin('<', read, v('a0')),
  then: [assign('v0', read), dowhile(bin('<', v('v0'), v('a0')), [])],
  else: [],
});

test('a read through a global the context declares plain moves, and one it does not declare stays', () => {
  const read = deref(v('gP'));
  const r = initFirstGuards({ ...fn([globalGuard(read)]), plainGlobals: ['gP'] });
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', read));
  expect((r!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
  expect(initFirstGuards(fn([globalGuard(read)]))).toBeNull();
  expect(initFirstGuards({ ...fn([globalGuard(read)]), plainGlobals: ['gOther'] })).toBeNull();
});

test('refused: a read through a plain-declared global that a volatile cast qualifies', () => {
  const u16p = { kind: 'ptr', to: { kind: 'int', width: 16, signed: false } } as const;
  const read = deref({ k: 'cast', to: u16p, e: v('gP'), volatile: true });
  expect(initFirstGuards({ ...fn([globalGuard(read)]), plainGlobals: ['gP'] })).toBeNull();
});

test('refused: a local of the function that carries a plain global’s name keeps its own rule', () => {
  const shadow = { name: 'gP', type: { kind: 'ptr', to: { kind: 'int', width: 16, signed: false } } as const };
  const sfn = fnWith(
    [
      { name: 'v0', type: s32 },
      { ...shadow, pointeeVolatile: true },
    ],
    [globalGuard(deref(v('gP')))],
  );
  expect(initFirstGuards({ ...sfn, plainGlobals: ['gP'] })).toBeNull();
});

// agbcc -O2 of `struct T { u16 n; u16 first; s32 *data; }; extern struct T *gT; s32 w(void) { s32 s
// = 0; u32 i; for (i = gT->first; i < gT->n; i++) s += gT->data[i]; return s; }`
const W =
  'w:\n\tpush\t{r4, lr}\n\tmov\tr4, #0x0\n\tldr\tr0, .L8\n\tldr\tr0, [r0]\n\tldrh\tr2, [r0, #0x2]\n' +
  '\tldrh\tr3, [r0]\n\tcmp\tr2, r3\n\tbcs\t.L4\n\tldr\tr1, [r0, #0x4]\n\tlsl\tr0, r2, #0x2\n' +
  '\tadd\tr1, r0, r1\n.L6:\n\tldmia\tr1!, {r0}\n\tadd\tr4, r4, r0\n\tadd\tr2, r2, #0x1\n\tcmp\tr2, r3\n' +
  '\tbcc\t.L6\n.L4:\n\tadd\tr0, r4, #0\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L9:\n\t.align\t2, 0\n' +
  '.L8:\n\t.word\tgT\n';

test('the structurer names the plain globals from the declaration context, so /reread-globals inits first', () => {
  const hdr = (q: string) =>
    `typedef unsigned short u16; typedef int s32; struct T { u16 n; u16 first; s32 *data; }; extern ${q}struct T *gT;`;
  const initFirst = (contextGlobals: ContextGlobals | undefined) =>
    enumerateCandidates('w', W, ARMV4T_AGBCC, { contextGlobals, prototypes: { w: { params: [], returns: 's32' } } })
      .filter((cand) => cand.variations.includes('reread-globals') && cand.variations.includes('initfirst'))
      .map((cand) => cand.source);
  const hoisted = /v2 = \(\(struct Struct0 \*\)gT\)->field_2;\n\s+if \(v2 < \(\(struct Struct0 \*\)gT\)->field_0\)/;
  const plain = initFirst(globalsFromContext(hdr(''), 'c'));
  expect(plain.length).toBeGreaterThan(0);
  expect(plain.every((source) => hoisted.test(source))).toBe(true);
  // nothing declares it: the read stays behind the guard
  expect(initFirst(undefined).some((source) => hoisted.test(source))).toBe(false);
  // its pointee is volatile: the read is never the plain one
  expect(initFirst(globalsFromContext(hdr('volatile '), 'c')).some((source) => hoisted.test(source))).toBe(false);
});

test('refused: the swap would flip the compare signedness (u32 variable into a signed compare)', () => {
  // a0 < a0 spelled over s32 sides compares signed; v0 is u32-declared, so v0 < a0 compares
  // unsigned — a different result whenever a0 is negative.
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u32t }],
      [
        {
          k: 'if',
          cond: bin('<', v('a0'), c(-5)),
          then: [assign('v0', v('a0')), dowhile(bin('!=', v('v0'), c(0)), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('a common-hoisted u32 variable does not re-spell a signed compare it would make unsigned', () => {
  // gcc 2.7.2 `blez a1` over `s = 0` in both arms: `if (0 >= a0)` read through a u32 `v0` holding
  // the 0 is `v0 >= a0`, which compares unsigned and is true only at a0 == 0. The hoist still
  // happens; the cond keeps its const.
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u32t }],
      [
        {
          k: 'if',
          cond: bin('>=', c(0), v('a0')),
          then: [assign('v0', c(0))],
          else: [assign('v0', c(0)), dowhile(bin('!=', v('a0'), c(0)), [])],
        },
      ],
    ),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', c(0)));
  const g = r!.body[1] as Extract<Stmt, { k: 'if' }>;
  expect(g.cond).toEqual(bin('<', c(0), v('a0')));
});

test('refused inside a loop: the skip-path write would re-execute where an enclosing scope watches', () => {
  // do { if (0 < a0) { v0 = 0; … } } while (v0 != 5) — re-spelled, a guard-false iteration
  // writes v0 = 0 and the outer condition observes it: the original terminates, that C spins.
  const inner: Stmt = {
    k: 'if',
    cond: bin('<', c(0), v('a0')),
    then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
    else: [],
  };
  const r = initFirstGuards(fn([{ k: 'dowhile', cond: bin('!=', v('v0'), c(5)), body: [inner] }]));
  expect(r).toBeNull();
});

test('refused for a global: a bare-global assign is a store other code observes', () => {
  const g: SFn = {
    ...fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('gState', c(0)), dowhile(bin('<', v('gState'), v('a0')), [])],
        else: [],
      },
    ]),
    locals: [],
  };
  expect(initFirstGuards(g)).toBeNull();
});

test('refused for a VOLATILE local: its store is itself observable (escaped DMA scratch)', () => {
  const g: SFn = {
    ...fn([
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('sp0', c(0)), dowhile(bin('<', v('sp0'), v('a0')), [])],
        else: [],
      },
    ]),
    locals: [{ name: 'sp0', type: s32, volatile: true }],
  };
  expect(initFirstGuards(g)).toBeNull();
});

test('refused for an address-taken local: a captured pointer reads it with no name in sight', () => {
  const takeAddr: Stmt = { k: 'assign', name: 'p1', value: { k: 'addr', name: 'v0' } };
  const g: SFn = {
    ...fn([
      takeAddr,
      {
        k: 'if',
        cond: bin('<', c(0), v('a0')),
        then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
    ]),
  };
  expect(initFirstGuards(g)).toBeNull();
});

test('the guard re-spells NESTED under an if when the variable is dead after it', () => {
  // if (a0 != 0) { if (0 < a0) { v0 = 0; do … } }  →  the init hoists within the outer arm
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('!=', v('a0'), c(0)),
        then: [
          {
            k: 'if',
            cond: bin('<', c(0), v('a0')),
            then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
            else: [],
          },
        ],
        else: [],
      },
    ]),
  );
  expect(r).not.toBeNull();
  const outer = r!.body[0] as Extract<Stmt, { k: 'if' }>;
  expect(outer.then[0]).toEqual(assign('v0', c(0)));
  expect((outer.then[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
});

test('refused nested: an ancestor tail reads the variable (the skip path would now hold K)', () => {
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('!=', v('a0'), c(0)),
        then: [
          {
            k: 'if',
            cond: bin('<', c(0), v('a0')),
            then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
            else: [],
          },
        ],
        else: [],
      },
      assign('a0', v('v0')),
    ]),
  );
  expect(r).toBeNull();
});

test('both arms of one if re-spell their own guard over a SHARED counter (never live across arms)', () => {
  const arm = (base: number): Stmt => ({
    k: 'if',
    cond: bin('<', c(0), v('a0')),
    then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [assign('v0', bin('<', v('v0'), c(base)))])],
    else: [],
  });
  const r = initFirstGuards(fn([{ k: 'if', cond: bin('!=', v('a0'), c(0)), then: [arm(1)], else: [arm(2)] }]));
  expect(r).not.toBeNull();
  for (const armOut of [
    (r!.body[0] as Extract<Stmt, { k: 'if' }>).then,
    (r!.body[0] as Extract<Stmt, { k: 'if' }>).else,
  ]) {
    expect(armOut[0]).toEqual(assign('v0', c(0)));
    expect((armOut[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
  }
});

test('under a loop ancestor the re-spell fires only when the variable appears nowhere outside its if', () => {
  const inner: Stmt = {
    k: 'if',
    cond: bin('<', c(0), v('a0')),
    then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
    else: [],
  };
  // confined to the if: fires even under the loop
  const ok = initFirstGuards(fn([{ k: 'dowhile', cond: bin('!=', v('a0'), c(5)), body: [inner] }]));
  expect(ok).not.toBeNull();
  const loop = ok!.body[0] as Extract<Stmt, { k: 'dowhile' }>;
  expect(loop.body[0]).toEqual(assign('v0', c(0)));
  // a sibling arm touching it counts as "outside" once a loop ancestor exists: the next
  // iteration can run that arm and read what the skip-path write left behind
  const armB: Stmt = { k: 'if', cond: bin('<', v('v0'), c(9)), then: [assign('a0', c(1))], else: [] };
  const shared = initFirstGuards(
    fn([
      {
        k: 'dowhile',
        cond: bin('!=', v('a0'), c(5)),
        body: [{ k: 'if', cond: bin('!=', v('a0'), c(0)), then: [inner], else: [armB] }],
      },
    ]),
  );
  expect(shared).toBeNull();
});

test('refused: a RAW-address deref never moves (no declaration claims it non-volatile)', () => {
  const raw: Expr = {
    k: 'index',
    base: { k: 'cast', to: { kind: 'ptr', to: { kind: 'int', width: 16, signed: false } }, e: c(0x4000130) },
    idx: c(0),
    width: 2,
    signed: false,
  };
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: s32 }],
      [
        {
          k: 'if',
          cond: bin('<', raw, v('a0')),
          then: [assign('v0', raw), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('refused: an effectful condition — the hoist would move the read across the call', () => {
  // the call side wears an (s32) cast so the compare-meaning gate is determinate and only the
  // effect gate refuses — an uncast call refuses one gate earlier on indeterminate signedness
  const call: Expr = { k: 'cast', to: s32, e: { k: 'call', fn: 'bump', args: [v('a0')] } };
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: s32 }, ptrLocal],
      [
        {
          k: 'if',
          cond: bin('!=', call, deref(v('p0'))),
          then: [assign('v0', deref(v('p0'))), dowhile(bin('!=', v('v0'), c(0)), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('refused: a NARROW-declared variable — the assignment truncates, no signedness reasoning survives', () => {
  const u8t = { kind: 'int', width: 8, signed: false } as const;
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u8t }, ptrLocal],
      [
        {
          k: 'if',
          cond: bin('<', deref(v('p0')), v('a0')),
          then: [assign('v0', deref(v('p0'))), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('a CONST init still moves under an effectful condition — nothing crosses a hoisted 0', () => {
  const call: Expr = { k: 'cast', to: s32, e: { k: 'call', fn: 'bump', args: [v('a0')] } };
  const r = initFirstGuards(
    fn([
      {
        k: 'if',
        cond: bin('<', c(0), call),
        then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
        else: [],
      },
    ]),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', c(0)));
});

// The unsigned-compare spelling renders one compare operand `(u32)…` to make the branch unsigned,
// and on a zero-trip guard that operand IS the init's const. Without the cast tolerance it and
// `/initfirst` cannot appear in one candidate, which is what `synthetic:unsguard:agbcc` needs.
test('a (u32)-cast comparison side still matches the init it spells: (u32)0 < n → v < n', () => {
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u32t }],
      [
        {
          k: 'if',
          cond: bin('<', { k: 'cast', to: u32t, e: c(0) }, v('a0')),
          then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).not.toBeNull();
  expect(r!.body[0]).toEqual(assign('v0', c(0)));
  // the WHOLE side becomes the variable — the cast went with it, and v0's u32 declaration is
  // what keeps the compare unsigned
  expect((r!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
});

test('refused: a NARROWING cast side is not the value the init stores ((u8)a0 vs v0 = a0)', () => {
  const u8t = { kind: 'int', width: 8, signed: false } as const;
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u32t }],
      [
        {
          k: 'if',
          cond: bin('<', { k: 'cast', to: u8t, e: v('a0') }, c(9)),
          then: [assign('v0', v('a0')), dowhile(bin('!=', v('v0'), c(0)), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

test('refused: a `volatile` cast side — the qualifier is the access, and the swap would drop it', () => {
  const r = initFirstGuards(
    fnWith(
      [{ name: 'v0', type: u32t }],
      [
        {
          k: 'if',
          cond: bin('<', { k: 'cast', to: u32t, e: c(0), volatile: true }, v('a0')),
          then: [assign('v0', c(0)), dowhile(bin('<', v('v0'), v('a0')), [])],
          else: [],
        },
      ],
    ),
  );
  expect(r).toBeNull();
});

// The swap's own proof is a VALUE proof the finished tree cannot repeat: over two `u16` operands
// the unsigned compare is value-faithful uncast, and read through an `s32 v0` holding one of them
// the declarations no longer show the range. rank.ts judges every emitted tree
// (typing.ts signedOverUnsignedCompare), so a proved swap drops the compare's `unsignedCmp`
// evidence, and an unproved one keeps it (kleod:sub_08014184:agbcc lost its winner without this).
test('a proved swap marks the unsigned compare value-faithful; an unfaithful one stays judged', () => {
  const u16t = { kind: 'int', width: 16, signed: false } as const;
  const ucmp = (l: Expr, r: Expr): Expr => ({ k: 'bin', op: '<', l, r, unsignedCmp: true });
  const run = (paramType: typeof u16t | typeof s32) =>
    initFirstGuards({
      name: 'f',
      params: [
        { name: 'a0', type: paramType },
        { name: 'a1', type: paramType },
      ],
      locals: [{ name: 'v0', type: s32 }],
      retType: s32,
      body: [
        {
          k: 'if',
          cond: ucmp(v('a1'), v('a0')),
          then: [assign('v0', v('a1')), dowhile(bin('!=', v('v0'), c(0)), [])],
          else: [],
        },
      ],
    });
  const proved = run(u16t);
  expect((proved!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(bin('<', v('v0'), v('a0')));
  expect(signedOverUnsignedCompare(proved!)).toBe(false);
  // over s32 operands the compare was signed before the swap (the /signed-cmp spelling) and the
  // swap only keeps that, so the evidence stays for the judgment to find
  const unproved = run(s32);
  expect((unproved!.body[1] as Extract<Stmt, { k: 'if' }>).cond).toEqual(ucmp(v('v0'), v('a0')));
  expect(signedOverUnsignedCompare(unproved!)).toBe(true);
});
