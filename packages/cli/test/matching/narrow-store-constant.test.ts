// THE PROBE BEHIND `compilerBehaviors.narrowStoreConstantTakesLvalueType` (core target.ts), on every
// bench compiler. Each body stores one constant through a narrow lvalue; the lift is raised through
// the pre-recovery passes and the test reads the const each store takes, which is the register the
// compiler materialized, and the `signed` raise/storesign.ts stamped from it.
//
// The fact: the compiler converts the constant to the lvalue's type FIRST. `u16 = -1` loads 0xffff
// and `s16 = 0xFFFF` loads -1, so the upper bits say the type whenever the narrow sign bit is set.
// Every MIPS and PowerPC compiler lifts every body to a const. agbcc builds some of them out of two
// instructions the const fold does not take (`mov #1; neg` for -1, `mov #0x80; lsl #8` for
// 0x8000), so there the value is not a const and nothing is stamped — the fact holds, the reader
// does not see it.
//
// The SHARED bodies store through two pointers, and no compiler reuses one register for them: each
// store gets its own materialization (agbcc does share one through the SAME base — core target.ts).
// But the conversion is a fact about a LITERAL: a variable whose value is a known constant is stored
// unconverted, from the register a wider use of it reads (the NONLITERAL bodies), and a constant
// stored at two widths looks the same — so sh5's -1, stored as both an s8 and an s16, is not
// stamped.
import { defOpMap } from '@asmlift/core/ir/core';
import { applyIdiomPatterns, decompile, liftStamped, raiseRecovered } from '@asmlift/core/pipeline';
import { TOOLCHAIN_TARGETS, type TargetDescription } from '@asmlift/core/target';
import {
  type MwccToolchainId,
  assembleTarget,
  compileMipsGcc272Target,
  compileMipsGccTarget,
  compileMipsTarget,
  compilePpcTarget,
  compileTargetAsm,
  gcc272Available,
  scoreObjects,
} from '@asmlift/toolchains';
import { describe, expect, test } from 'vitest';

import { kmcGate, ppcDockerGate } from './docker-gate';

const BUDGET = 300_000;

/** [symbol, body, the const each store takes on a compiler whose fold sees it] */
const BODIES: [string, string, number[]][] = [
  ['su16m1', 'void su16m1(u16 *p) { p[6] = -1; }', [65535]],
  ['ss16ffff', 'void ss16ffff(s16 *p) { p[6] = 0xFFFF; }', [-1]],
  ['su8m1', 'void su8m1(u8 *p) { p[1] = -1; }', [255]],
  ['ss8m1', 'void ss8m1(s8 *p) { p[1] = -1; }', [-1]],
  ['su16min', 'void su16min(u16 *p) { p[6] = -32768; }', [32768]],
  ['ss16min', 'void ss16min(s16 *p) { p[6] = -32768; }', [-32768]],
  ['su16big', 'void su16big(u16 *p) { p[6] = 0x1ffff; }', [65535]],
  ['ss16pos', 'void ss16pos(s16 *p) { p[6] = 0x7fff; }', [32767]],
  // shared: two types side by side, both orders, and a byte/half triple
  ['sh3', 'void sh3(u16 *p, s16 *r) { p[1] = -1; r[1] = -1; }', [65535, -1]],
  ['sh4', 'void sh4(s16 *r, u16 *p) { r[1] = -1; p[1] = -1; }', [-1, 65535]],
  ['sh5', 'void sh5(u8 *p, s8 *r, s16 *h) { p[1] = -1; r[1] = -1; h[1] = -1; }', [255, -1, -1]],
];

/** A constant raise/storesign.ts refuses to read, because its value is stored at another width too. */
const SHARED_ACROSS_WIDTHS = new Set(['sh5:1', 'sh5:2']);

/** What agbcc's lift leaves at a store whose constant is not one instruction: `null`. */
const AGBCC_UNFOLDED = new Set(['ss16ffff', 'ss8m1', 'su16min', 'sh3:1', 'sh4:0', 'sh5:1', 'sh5:2']);

const read = (sym: string, asm: string, target: TargetDescription) => {
  const fn = liftStamped(sym, asm, target, {}, undefined, undefined, undefined);
  applyIdiomPatterns(fn, target);
  raiseRecovered(fn, target);
  const defs = defOpMap(fn);
  return fn.blocks.flatMap((b) =>
    b.ops
      .filter((o) => o.opcode === 'store')
      .map((o) => {
        const d = defs.get(o.operands[1]);
        return { value: d?.opcode === 'const' ? (d.attrs.value as number) : null, signed: o.attrs.signed };
      }),
  );
};

const expected = (sym: string, values: number[], agbcc: boolean) =>
  values.map((v, i) => {
    const hidden = agbcc && (AGBCC_UNFOLDED.has(sym) || AGBCC_UNFOLDED.has(`${sym}:${i}`));
    const value = hidden ? null : v;
    // what storesign stamps from that const: bit w-1 clear (32767) says nothing
    const signed = value === null || value === 32767 || SHARED_ACROSS_WIDTHS.has(`${sym}:${i}`) ? undefined : value < 0;
    return { value, signed };
  });

const PPC_FLAGS = TOOLCHAIN_TARGETS.mwcc_242_81.canonicalFlags;
const PPC_O0 = [...PPC_FLAGS.filter((f) => f !== '-O4,p'), '-O0,p'];

const probes: [string, boolean, (c: string, sym: string) => string, TargetDescription][] = [
  [
    'gcc2.7.2',
    gcc272Available(),
    (c, s) => compileMipsGcc272Target(c, s, TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags).asm,
    TOOLCHAIN_TARGETS['gcc2.7.2'].description,
  ],
  [
    'gcc2.7.2kmc',
    kmcGate('narrow-store-constant'),
    (c, s) => compileMipsGccTarget(c, s, TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags).asm,
    TOOLCHAIN_TARGETS['gcc2.7.2kmc'].description,
  ],
  [
    'ido7.1',
    true,
    (c, s) => compileMipsTarget(c, s, TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags).asm,
    TOOLCHAIN_TARGETS['ido7.1'].description,
  ],
  [
    'agbcc',
    true,
    (c) => compileTargetAsm(c, TOOLCHAIN_TARGETS.agbcc.canonicalFlags),
    TOOLCHAIN_TARGETS.agbcc.description,
  ],
  ...(['mwcc_242_81', 'mwcc_233_163n', 'mwcc_247_107'] as MwccToolchainId[]).map(
    (id): [string, boolean, (c: string, sym: string) => string, TargetDescription] => [
      id,
      ppcDockerGate('narrow-store-constant', id),
      (c, s) => compilePpcTarget(id, c, s, PPC_FLAGS).asm,
      TOOLCHAIN_TARGETS[id].description,
    ],
  ),
  [
    'mwcc_247_107 -O0,p',
    ppcDockerGate('narrow-store-constant', 'mwcc_247_107'),
    (c, s) => compilePpcTarget('mwcc_247_107', c, s, PPC_O0).asm,
    TOOLCHAIN_TARGETS.mwcc_247_107.description,
  ],
];

describe('a narrow store of a constant materializes the constant converted to the lvalue type', () => {
  for (const [name, have, compile, target] of probes) {
    test.runIf(have)(
      name,
      () => {
        expect(target.compilerBehaviors.narrowStoreConstantTakesLvalueType).toBe(true);
        for (const [sym, c, values] of BODIES) {
          expect({ sym, stores: read(sym, compile(c, sym), target) }).toEqual({
            sym,
            stores: expected(sym, values, name === 'agbcc'),
          });
        }
      },
      BUDGET,
    );
  }
});

// Every narrow lvalue here is UNSIGNED, and every stored value is a variable or a chained assignment
// holding -1 that a WORD store also reads: gcc2.7.2 and KMC store it from the register the word
// store reads (`li v0,-1; sw v0; sh v0`), ido7.1 from a second `li -1`. A signed stamp would
// declare `s16`/`s8` for a u16/u8 source. Without the word store (`s32 v = -1; p[6] = v;`) the
// variable IS stamped, from the register it holds — raise/storesign.ts says why that stands.
const NONLITERAL: [string, string][] = [
  ['nl1', 'typedef struct { s32 a; u16 h; u16 g; } S; void nl1(S *p) { p->h = p->a = -1; p->g = 3; }'],
  ['nl2', 'void nl2(u16 *p, s32 *q) { s32 v = -1; *q = v; p[1] = v; }'],
  ['nl3', 'typedef struct { s32 a; u8 b; u8 c; } S; void nl3(S *p) { s32 i = -1; p->a = i; p->b = i; p->c = 1; }'],
  ['nl4', 'void nl4(u8 *p, s32 *q) { s32 v = -1; *q = v; p[3] = v; p[4] = 0x80; }'],
];

describe('a narrow store of a constant a word store also reads is never stamped signed for an unsigned lvalue', () => {
  for (const [name, have, compile, target] of probes) {
    test.runIf(have)(
      name,
      () => {
        for (const [sym, c] of NONLITERAL) {
          expect({ sym, signed: read(sym, compile(c, sym), target).filter((st) => st.signed === true) }).toEqual({
            sym,
            signed: [],
          });
        }
      },
      BUDGET,
    );
  }
});

// The reader's payoff, byte-exact: a read types `p` first, so without the stamp the signed store is
// spelled through a cast to the unsigned view (or the reverse) and recompiles to the other constant.
// rt2 is the unsigned control, which matches without the stamp too. rt4 and rt5 are the indexed
// stores the stamp rides into (`astore`, scalar and struct element); rt6 is a member whose load
// declared it unsigned and whose store the stamp spells through the signed cell; rt7 is the same
// through a struct-ARRAY element (`((s16 *)(a0 + a1))[1] = -104`); rt8 is a union member whose
// view one store's stamp declared signed and whose other store, stamped unsigned and reaching the
// return register's join, is spelled through the unsigned cell.
//
// The fourth entry names a toolchain a body does not round-trip on FOR A REASON OTHER THAN SIGN, and
// what that reason is. rt7 on ido7.1: the store is spelled `li -104` under `s16 field_2`, but ido
// schedules the two stores in the opposite order to the C whichever order the C writes them.
const ROUND_TRIP: [string, string[], string, Record<string, string>?][] = [
  ['rt1', ['s16 *', 's16 *'], 'void rt1(s16 *p, s16 *q) { *q = p[6]; p[6] = -1; }'],
  ['rt2', ['u16 *', 'u16 *'], 'void rt2(u16 *p, u16 *q) { *q = p[6]; p[6] = -1; }'],
  ['rt3', ['s8 *', 's8 *'], 'void rt3(s8 *p, s8 *q) { *q = p[1]; p[1] = -1; }'],
  ['rt4', ['void *', 's32'], 'void rt4(s16 *p, s32 i) { p[i] = -1; }'],
  [
    'rt5',
    ['void *', 's32'],
    'typedef struct { s16 a; s16 b; s32 c; } E; void rt5(E *p, s32 i) { p[i].b = -1; p[i].c = 0; }',
  ],
  [
    'rt6',
    ['void *', 'u16 *'],
    'typedef struct { u16 a; u16 b; u16 c; s16 h; s32 d; s32 z; } S;\n' +
      'void rt6(S *p, u16 *q) { u16 t = (u16)p->h; p->h = -104; p->z = 0; *q = t; }',
  ],
  [
    'rt7',
    ['void *', 's32', 'void *'],
    'typedef struct { u16 a; s16 h; s32 c; } E;\n' +
      'void rt7(E *p, s32 i, u16 *q) { *q = (u16)p[i].h; p[i].h = -104; p[i].c = 0; }',
    { 'ido7.1': 'statement order: ido swaps the two stores' },
  ],
  [
    'rt8',
    ['void *', 's32'],
    'typedef struct { s32 a; union { s16 h; u8 b[2]; } u; s16 z; } S;\n' +
      'void rt8(S *p, s32 c) { p->u.h = -1; p->u.b[1] = 3; if (c) *(u16 *)&p->u = 0x8000; }',
  ],
];

const roundTrips: [string, boolean, (c: string, sym: string) => { obj: string; asm: string }, TargetDescription][] = [
  [
    'gcc2.7.2',
    gcc272Available(),
    (c, s) => compileMipsGcc272Target(c, s, TOOLCHAIN_TARGETS['gcc2.7.2'].canonicalFlags),
    TOOLCHAIN_TARGETS['gcc2.7.2'].description,
  ],
  [
    'gcc2.7.2kmc',
    kmcGate('narrow-store-constant'),
    (c, s) => compileMipsGccTarget(c, s, TOOLCHAIN_TARGETS['gcc2.7.2kmc'].canonicalFlags),
    TOOLCHAIN_TARGETS['gcc2.7.2kmc'].description,
  ],
  [
    'ido7.1',
    true,
    (c, s) => compileMipsTarget(c, s, TOOLCHAIN_TARGETS['ido7.1'].canonicalFlags),
    TOOLCHAIN_TARGETS['ido7.1'].description,
  ],
  [
    'mwcc_242_81',
    ppcDockerGate('narrow-store-constant', 'mwcc_242_81'),
    (c, s) => compilePpcTarget('mwcc_242_81', c, s, PPC_FLAGS),
    TOOLCHAIN_TARGETS.mwcc_242_81.description,
  ],
];

describe('a narrow store of a constant recompiles byte-exact through the view its constant witnessed', () => {
  for (const [name, have, compile, target] of roundTrips) {
    test.runIf(have)(
      name,
      () => {
        for (const [sym, params, c, notOn] of ROUND_TRIP) {
          if (notOn?.[name] !== undefined) {
            continue;
          }
          const { obj, asm } = compile(c, sym);
          const r = decompile(sym, asm, target, { prototypes: { [sym]: { params, returnsVoid: true } } });
          expect({ sym, score: scoreObjects(obj, compile(r.source, sym).obj, sym).score }).toEqual({ sym, score: 0 });
        }
      },
      BUDGET,
    );
  }
});

// THE PROBE BEHIND `compilerBehaviors.rmwConstantTakesCellSign`: a narrow read-modify-write of one
// cell. The stored register is the same for both cell types; agbcc's constant is not. `S` = the
// store is stamped signed, `U` = unsigned, `-` = not stamped. rm11 is a 4-bit bitfield store, which
// agbcc does in the byte's signed mode. Every other compiler declares no reading and stamps nothing.
const RMW_CELL = (t: string) => `struct S { unsigned char pad[0x2d]; ${t}; };`;
const RMW: [string, string, string][] = [
  ['rm1', `${RMW_CELL('signed char b')} void rm1(struct S *p) { p->b &= -16; }`, 'S'],
  ['rm2', `${RMW_CELL('unsigned char b')} void rm2(struct S *p) { p->b &= -16; }`, 'U'],
  ['rm3', `${RMW_CELL('signed char b')} void rm3(struct S *p) { p->b &= 0xf0; }`, 'S'],
  ['rm4', `${RMW_CELL('unsigned char b')} void rm4(struct S *p) { p->b &= 0xf0; }`, 'U'],
  ['rm5', `${RMW_CELL('signed char b')} void rm5(struct S *p) { p->b |= 0x80; }`, 'S'],
  ['rm6', `${RMW_CELL('unsigned char b')} void rm6(struct S *p) { p->b |= 0x80; }`, 'U'],
  ['rm7', `${RMW_CELL('signed char b')} void rm7(struct S *p) { p->b ^= 0x80; }`, 'S'],
  ['rm8', `${RMW_CELL('unsigned char b')} void rm8(struct S *p) { p->b ^= 0x80; }`, 'U'],
  ['rm9', 'struct S { unsigned char pad[0x2c]; short b; }; void rm9(struct S *p) { p->b &= -16; }', 'S'],
  ['rm10', 'struct S { unsigned char pad[0x2c]; unsigned short b; }; void rm10(struct S *p) { p->b &= -16; }', 'U'],
  ['rm11', `${RMW_CELL('unsigned char lo:4; unsigned char hi:4')} void rm11(struct S *p) { p->lo = 0; }`, 'S'],
];

const stampOf = (sym: string, asm: string, target: TargetDescription): string =>
  read(sym, asm, target)
    .map((st) => (st.signed === undefined ? '-' : st.signed ? 'S' : 'U'))
    .join('');

describe("a narrow read-modify-write's constant says the cell's signedness where the target declares it", () => {
  for (const [name, have, compile, target] of probes) {
    test.runIf(have)(
      name,
      () => {
        const reads = target.compilerBehaviors.rmwConstantTakesCellSign === true;
        expect({ name, reads }).toEqual({ name, reads: name === 'agbcc' });
        for (const [sym, c, want] of RMW) {
          expect({ sym, stamp: stampOf(sym, compile(c, sym), target) }).toEqual({ sym, stamp: reads ? want : '-' });
        }
      },
      BUDGET,
    );
  }

  // WHY NO CodeWarrior build reads it: the reading would stamp a cell the source declared the other
  // way. At -O4,p mwcc_242_81 does s8 `&= 0xf0` as `rlwinm 24,27`, the u8 constant, and
  // mwcc_233_163n does u8 `&= -16` as `clrrwi`, the s8 one. (At -O0,p every build re-masks the
  // result with `clrlwi 24`, a nested op the reader refuses.)
  const PPC_READING = (t: TargetDescription): TargetDescription => ({
    ...t,
    compilerBehaviors: { ...t.compilerBehaviors, rmwConstantTakesCellSign: true },
  });
  const refuted: [MwccToolchainId, readonly string[], string, string][] = [
    ['mwcc_242_81', PPC_FLAGS, 'rm3', 'U'],
    ['mwcc_233_163n', PPC_FLAGS, 'rm2', 'S'],
  ];
  for (const [id, flags, sym, wrong] of refuted) {
    test.runIf(ppcDockerGate('narrow-store-constant', id))(
      `${id} ${flags.includes('-O0,p') ? '-O0,p' : '-O4,p'} would stamp ${sym} the other way`,
      () => {
        const [, c] = RMW.find(([s]) => s === sym)!;
        const asm = compilePpcTarget(id, c, sym, flags).asm;
        expect(stampOf(sym, asm, PPC_READING(TOOLCHAIN_TARGETS[id].description))).toBe(wrong);
      },
      BUDGET,
    );
  }
});

// The payoff, byte-exact: each RMW body recompiles to its own object through the stamped cell. The
// two `|= 0x80` bodies (rm5, rm6) are skipped for a difference that is not their sign, the u8 one as
// much as the s8 one: agbcc loads the cell into `r2` for the struct spelling and into `r1` for the
// lift's pointer one, with the same constant on both sides.
const RMW_ROUND_TRIP_SKIP = new Set(['rm5', 'rm6']);
test(
  'a narrow read-modify-write recompiles byte-exact on agbcc through the cell its constant witnessed',
  () => {
    const flags = TOOLCHAIN_TARGETS.agbcc.canonicalFlags;
    for (const [sym, c] of RMW.filter(([s]) => !RMW_ROUND_TRIP_SKIP.has(s))) {
      const asm = compileTargetAsm(c, flags);
      const r = decompile(sym, asm, TOOLCHAIN_TARGETS.agbcc.description, {
        prototypes: { [sym]: { params: ['void *'], returnsVoid: true } },
      });
      const cand = compileTargetAsm(r.source, flags);
      expect({ sym, score: scoreObjects(assembleTarget(asm), assembleTarget(cand), sym).score }).toEqual({
        sym,
        score: 0,
      });
    }
  },
  BUDGET,
);
