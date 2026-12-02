// asmlift — the idiom layer: rewrite patterns AS DATA + a generic greedy driver.
// A pattern is a serializable object (match-DAG over the SSA def-graph → replacement);
// a single generic interpreter applies any of them, so a PDL-style data format and
// AI-generation are an incremental step, not a rewrite.
//
// Crucially, rewrites go through replaceAllUsesWith + DCE — never in-place opcode
// mutation of a live value.
import { Block, Fn, Op, Value, defOpMap, mkOp, mkValue, replaceAllUsesWith } from '../ir/core';
import { deadOps, effectful, orderSensitive } from '../ir/discipline';
import { NEGATED_FCMP, NEGATED_ICMP, OPCODES, type OpSig, type Opcode } from '../ir/opcodes';
import type { IrType } from '../ir/types';
import { T } from '../ir/types';

export type MatchNode =
  | {
      op: string;
      attrEquals?: Record<string, number>;
      bindImm?: Record<string, string>;
      /** Match this node's two operands in the WRITTEN order only, even when the opcode is in
       *  `COMMUTATIVE` — for an idiom where the machine's operand order is evidence about the
       *  source rather than an accident of the encoding (see HWMOD_PATTERNS for the one case). */
      ordered?: true;
      args: MatchNode[];
    }
  | { bind: string } // bind this operand's VALUE to a name
  // this operand must equal a previously-bound value — or, when both are `const`, have its value:
  // two `li rN,10` are one operand to C, as they are to the compiler that materialised both
  | { same: string }
  | { constImm: string } // this operand must be a `const`; bind its numeric VALUE to an imm name
  | { constEq: ImmExpr }; // this operand must be a `const` whose value is this, modulo 2^32

// A tiny declarative arithmetic over bound immediate names. It keeps a *computed* replacement
// attribute DATA rather than a JS closure, so a strength-reduced idiom whose replacement is a
// FUNCTION of the matched immediates — `x*(2^k+1)` from a bound shift `k`, `x*(c·2^k)` from a bound
// multiplier `c` and shift `k` — stays serializable/AI-generable like every other pattern.
// `pow2(e)` = 2**e.
export type ImmExpr =
  number | { imm: string } | { op: '+' | '-' | '*'; args: [ImmExpr, ImmExpr] } | { op: 'pow2'; args: [ImmExpr] };

function evalImm(e: ImmExpr, imms: Map<string, number>): number {
  if (typeof e === 'number') {
    return e;
  }
  if ('imm' in e) {
    const v = imms.get(e.imm);
    if (v === undefined) {
      throw new Error(`pattern references unbound immediate '${e.imm}'`);
    }
    return v;
  }
  const a = e.args.map((x) => evalImm(x, imms));
  switch (e.op) {
    case '+':
      return a[0] + a[1];
    case '-':
      return a[0] - a[1];
    case '*':
      return a[0] * a[1];
    case 'pow2':
      return 2 ** a[0];
  }
}

// A replacement operand is either a previously-BOUND value (by name) or a SYNTHESIZED constant
// computed from the bound immediates (e.g. the derived multiplier `2^k+1`). A synthesized const
// is materialized as its own `const` op spliced in before the rewrite site.
// A NESTED replacement — an op of its own, spliced in before the root — lets an idiom fold to a
// two-op expression (`-(a < b)`) without a pattern per intermediate.
export type ReplaceArg = string | { constImm: ImmExpr } | Replacement;

export interface Replacement {
  op: string;
  args: ReplaceArg[];
  attrs?: Record<string, number | ImmExpr>;
  resultType?: IrType;
}

export interface RewritePattern {
  id: string;
  // `applies` is DATA, consumed generically by patternApplies — NOT an `arch ==` branch.
  // `isa` pins the ISA; `compilers` pins which COMPILERS emit this idiom (the same shift-sequence
  // for `/2` is produced by agbcc AND gcc, so a compiler LIST, not a single arch, is the honest
  // predicate); `capabilities` is a hardware predicate. An absent field means "don't constrain on it".
  applies: { isa?: string; compilers?: string[]; capabilities?: Partial<{ hwDivide: boolean; hwFloat: boolean }> };
  match: MatchNode; // rooted at the op result to replace
  // NOTE: a RELATIONAL guard (a `where` clause constraining the bound immediates, e.g. "two shift
  // amounts sum to 32") is deliberately NOT built — the one candidate, magic-number division, needs
  // a computed divisor proof and lives as the bespoke raise/magicdiv.ts pass instead. The
  // COMPUTED-attr half of the envelope (ImmExpr, above) IS built — earned by the
  // multiply-by-constant idioms.
  replaceWith: Replacement;
  /** Two REPLACEMENT operand names, in the order the replacement RENDERS them, whose defs C leaves
   *  UNSEQUENCED against each other. A fold that collapses a multi-op idiom into one op drops its
   *  operands from several uses to one, which lets the structurer inline both at that one use — and
   *  then the RECOMPILING COMPILER, not asmlift, picks which of the two runs first. Naming this pair
   *  makes the driver refuse a fold that would CHANGE the machine's order. What counts as "the
   *  operand" and as "the order" is subtler than it reads, and `reordersUnsequenced` below owns both.
   *
   *  The `RightFirst` half is a compiler fact about the operator the replacement spells, verified by
   *  compiling in both directions rather than assumed: mwcc lowers `f() % g()` as `bl g; bl f` and
   *  `g() % f()` as `bl f; bl g`. It holds per OPERATOR, not per target — the same compiler runs
   *  `-`'s LEFT operand first (`f() - g()` is `bl f; bl g`) — which is why it lives on the pattern
   *  rather than on TargetDescription, and stays a field name rather than an order enum while there
   *  is one inhabitant. The direction was measured on ONE compiler, so `validatePattern` pins the
   *  declaring pattern's compiler gate to that set; widening it fails loud. */
  unsequencedRightFirst?: [string, string];
  /** The compilers measured to RECOMPUTE this idiom instead of CSEing it back, when an interior op
   *  of the match survives the fold because something outside still reads it (a read by an op `dce`
   *  will delete does not count, as for `foldsOnlyDyingInterior`). On one of these the
   *  fold refuses that shape (`sharesInterior`, which carries the disassemblies); everywhere else
   *  it is byte-neutral and refusing it costs matches, so the list is opt-in and per-compiler. A
   *  compiler absent from it was either measured neutral or not measured — `validatePattern`
   *  refuses a name that is not in `applies.compilers`, where the fold cannot fire anyway. */
  recomputesSharedInterior?: string[];
  /** The fold fires only where its interior DIES with it, on every compiler: an interior op some
   *  live op outside the match still reads refuses it (a read by an op `dce` will delete does not
   *  count). For an idiom whose interior means something of its own to a later pass — a `bdnz`'s
   *  decremented counter is the loop's, not a subtraction to fold away. */
  foldsOnlyDyingInterior?: true;
}

/** What the pattern layer reads off a target. STRUCTURAL on purpose: the pattern set is
 *  serializable data and does not import `target.ts`, so a `TargetDescription` satisfies this by
 *  shape. It is the layer's ONE channel — `patternApplies` and `applyPattern` both take it, so a
 *  caller that raises through the patterns cannot hand one of them a target and the other nothing. */
export interface PatternTarget {
  id: string;
  compiler: string;
  capabilities: { hwDivide: boolean; hwFloat: boolean };
}

/** Does this pattern apply to `target`? Every DECLARED field must match: the ISA (so an idiom can be
 *  pinned to one frontend), the compiler set (so an idiom fires only for the compilers that emit
 *  it — the reason MIPS+IDO and MIPS+GCC are distinguishable despite one frontend), and every
 *  declared capability. An omitted field is unconstrained. */
export function patternApplies(p: RewritePattern, target: PatternTarget): boolean {
  if (p.applies.isa && p.applies.isa !== target.id) {
    return false;
  }
  if (p.applies.compilers && !p.applies.compilers.includes(target.compiler)) {
    return false;
  }
  const req = p.applies.capabilities;
  if (!req) {
    return true;
  }
  return Object.entries(req).every(([k, v]) => target.capabilities[k as keyof typeof target.capabilities] === v);
}

// mwcc's `x == 0` / `!x` spelling, as pure data: `cntlzw rD,rS; srwi rD,rD,5` — clz(x) is 32
// exactly when x == 0, so `clz(x) >> 5` IS the boolean. Folding to `icmp_eq(x, 0)` gives
// recovery/structuring the comparison it actually is, and re-emitting `x == 0` reproduces the
// cntlzw+srwi pair under mwcc (byte-exact — the iszero/notb benchmark rows). Without the fold,
// the transient `clz` survives to the structurer and gaps loud (see ir/opcodes.ts).
export const CNTLZW_EQ0: RewritePattern = {
  id: 'cntlzw-eq0',
  applies: { compilers: ['mwcc'] },
  match: {
    op: 'shr_u',
    attrEquals: { imm: 5 },
    args: [{ op: 'clz', args: [{ bind: 'X' }] }],
  },
  replaceWith: { op: 'icmp_eq', args: ['X', { constImm: 0 }], resultType: T.u(32) },
};

// ── mwcc's branch-free compares ─────────────────────────────────────────────────────────────
// CodeWarrior materialises a 0/1 compare with no branch and no set-on-compare instruction: either
// through the carry bit (the frontend reads each carry as the compare it is — frontend/ppc.ts
// `readCarry`), or with a bit trick on the operands. Each fold is an IDENTITY over every pair of
// 32-bit words (PPC `slw` by 32 is 0; mwcc-compare.test.ts and ppc-carry.test.ts evaluate both
// sides over the edge words).
// The compiled forms, at -O4,p (2.4.2 and 2.4.7 identical), a and b in r3 and r4:
//
//   a <u b     2.4.x  xor r0,b,a; cntlzw r0,r0; slw r0,b,r0; srwi r3,r0,31
//              2.3.3  subfc r3,b,a; subfe r0,r0,r0; neg r3,r0          -(CA - 1), CA = a >=u b
//   a >=u b    2.4.x  subf r0,b,a; orc r3,a,b; srwi r0,r0,1; subf r0,r0,r3; srwi r3,r0,31
//              2.3.3  subfc r0,b,a; li r0,-1; subfze r3,r0              CA itself
//   a <s b     2.4.x  xor r0,b,a; srawi r3,r0,1; and r0,r0,b; subf r0,r0,r3; srwi r3,r0,31
//              2.3.3  eqv r0,b,a; subfc r3,b,a; srwi r0,r0,31; addze r3,r0; clrlwi r3,r3,31
//   a >=s b    all    srawi r6,a,31; srwi r5,b,31; subfc r0,b,a; adde r3,r6,r5
//   -(a <u b)  2.4.x  subfc r0,b,a; subfe r3,r0,r0                     CA - 1
//
// `>` and `<=` are the same code with the operands swapped, and fold to `b < a` / `b >= a`. A
// constant operand is materialised once, into a register the trick reads twice — except in the
// `orc` form, which subtracts it as `addi rD,a,-K`, hence that form's second pattern. The signed
// and unsigned forms share no shape, so no fold reads one as the other.
const mwccOnly = { compilers: ['mwcc'] };
const C31 = { imm: 31 };

/** `shr_u(shl(b, clz(a ^ b)), 31)`: b's bit at the highest bit where a and b differ, set exactly
 *  when b is the larger. */
export const MWCC_CLZ_ULT: RewritePattern = {
  id: 'mwcc-clz-ult',
  applies: mwccOnly,
  match: {
    op: 'shr_u',
    attrEquals: C31,
    args: [
      {
        op: 'shl',
        args: [{ bind: 'B' }, { op: 'clz', args: [{ op: 'xor', args: [{ bind: 'A' }, { same: 'B' }] }] }],
      },
    ],
  },
  replaceWith: { op: 'icmp_ult', args: ['A', 'B'], resultType: T.u(32) },
};

/** `shr_u((a | ~b) - ((a - b) >>u 1), 31)`, and its constant-b twin over `a + -K`. */
export const MWCC_ORC_UGE: RewritePattern[] = [
  {
    id: 'mwcc-orc-uge',
    applies: mwccOnly,
    match: {
      op: 'shr_u',
      attrEquals: C31,
      args: [
        {
          op: 'sub',
          args: [
            { op: 'or', args: [{ bind: 'A' }, { op: 'not', args: [{ bind: 'B' }] }] },
            { op: 'shr_u', attrEquals: { imm: 1 }, args: [{ op: 'sub', args: [{ same: 'A' }, { same: 'B' }] }] },
          ],
        },
      ],
    },
    replaceWith: { op: 'icmp_uge', args: ['A', 'B'], resultType: T.u(32) },
  },
  {
    id: 'mwcc-orc-uge-k',
    applies: mwccOnly,
    match: {
      op: 'shr_u',
      attrEquals: C31,
      args: [
        {
          op: 'sub',
          args: [
            { op: 'or', args: [{ bind: 'A' }, { op: 'not', args: [{ constImm: 'k' }] }] },
            {
              op: 'shr_u',
              attrEquals: { imm: 1 },
              args: [{ op: 'add', args: [{ same: 'A' }, { constEq: { op: '-', args: [0, { imm: 'k' }] } }] }],
            },
          ],
        },
      ],
    },
    replaceWith: { op: 'icmp_uge', args: ['A', { constImm: { imm: 'k' } }], resultType: T.u(32) },
  },
];

/** `shr_u(((a ^ b) >>s 1) - ((a ^ b) & b), 31)`. The `and` names b, so the two xor operand orders
 *  are two patterns: a commutative match commits to the first order that binds. */
const xorSlt = (first: string, second: string): RewritePattern => ({
  id: `mwcc-xor-slt/${first}${second}`,
  applies: mwccOnly,
  match: {
    op: 'shr_u',
    attrEquals: C31,
    args: [
      {
        op: 'sub',
        args: [
          {
            op: 'shr_s',
            attrEquals: { imm: 1 },
            args: [{ op: 'xor', ordered: true, args: [{ bind: first }, { bind: second }] }],
          },
          {
            op: 'and',
            args: [{ op: 'xor', ordered: true, args: [{ same: first }, { same: second }] }, { same: 'B' }],
          },
        ],
      },
    ],
  },
  replaceWith: { op: 'icmp_slt', args: ['A', 'B'], resultType: T.u(32) },
});
export const MWCC_XOR_SLT: RewritePattern[] = [xorSlt('A', 'B'), xorSlt('B', 'A')];

/** `(a >>s 31) + (b >>u 31) + (a >=u b)`, `adde` over the `subfc` carry: the sign words cancel
 *  when the signs agree, and decide the compare when they differ. */
export const MWCC_ADDE_SGE: RewritePattern = {
  id: 'mwcc-adde-sge',
  applies: mwccOnly,
  match: {
    op: 'add',
    args: [
      { op: 'icmp_uge', args: [{ bind: 'A' }, { bind: 'B' }] },
      {
        op: 'add',
        args: [
          { op: 'shr_s', attrEquals: C31, args: [{ same: 'A' }] },
          { op: 'shr_u', attrEquals: C31, args: [{ same: 'B' }] },
        ],
      },
    ],
  },
  replaceWith: { op: 'icmp_sge', args: ['A', 'B'], resultType: T.u(32) },
};

/** 2.3.3's `((~(a ^ b) >>u 31) + (a >=u b)) & 1`, `addze` over the `subfc` carry: one plus the
 *  carry when the signs agree, the carry alone when they differ. */
export const MWCC_EQV_SLT: RewritePattern = {
  id: 'mwcc-eqv-slt',
  applies: mwccOnly,
  match: {
    op: 'and',
    args: [
      {
        op: 'add',
        args: [
          { op: 'icmp_uge', args: [{ bind: 'A' }, { bind: 'B' }] },
          {
            op: 'shr_u',
            attrEquals: C31,
            args: [{ op: 'not', args: [{ op: 'xor', args: [{ same: 'A' }, { same: 'B' }] }] }],
          },
        ],
      },
      { op: 'const', attrEquals: { value: 1 }, args: [] },
    ],
  },
  replaceWith: { op: 'icmp_slt', args: ['A', 'B'], resultType: T.u(32) },
};

/** A carry less one (`subfe rD,rY,rY`): `cmp - 1` is `-(!cmp)`, and negated again (2.3.3's `neg`)
 *  `!cmp`. One of each per comparison of NEGATED_ICMP, since a carry is any of them (`addic -1`
 *  makes `!=`, `subfic 0` makes `==`); the negated form runs first, while the `- 1` is whole. */
const carryLessOne = (cmp: string): MatchNode => ({
  op: 'add',
  args: [
    { op: cmp, args: [{ bind: 'A' }, { bind: 'B' }] },
    { op: 'const', attrEquals: { value: -1 }, args: [] },
  ],
});
const carryNot = (cmp: string): RewritePattern => ({
  id: `mwcc-carry-not/${cmp}`,
  applies: mwccOnly,
  match: { op: 'neg', args: [carryLessOne(cmp)] },
  replaceWith: { op: NEGATED_ICMP[cmp], args: ['A', 'B'], resultType: T.u(32) },
});
const carryMask = (cmp: string): RewritePattern => ({
  id: `mwcc-carry-mask/${cmp}`,
  applies: mwccOnly,
  match: carryLessOne(cmp),
  replaceWith: { op: 'neg', args: [{ op: NEGATED_ICMP[cmp], args: ['A', 'B'], resultType: T.u(32) }] },
});

/** `(b - a) == 0` / `!= 0` is `a == b` / `a != b`: the form 2.3.3's `!=` takes through the carry
 *  (`subf r3,a,b; addic r0,r3,-1; subfe r3,r0,r3`), and every build's `==` (`subf; cntlzw; srwi`),
 *  measured byte-exact in this operand order for both on 2.3.3 and for `==` on 2.4.2. Only where
 *  the difference dies: a `bdnz` tests its decremented counter this way, and a record-form `subf.`
 *  its result. */
const subZeroTest = (test: 'icmp_eq' | 'icmp_ne'): RewritePattern => ({
  id: `mwcc-sub-zerotest/${test}`,
  applies: mwccOnly,
  foldsOnlyDyingInterior: true,
  match: {
    op: test,
    args: [
      { op: 'sub', args: [{ bind: 'B' }, { bind: 'A' }] },
      { op: 'const', attrEquals: { value: 0 }, args: [] },
    ],
  },
  replaceWith: { op: test, args: ['A', 'B'], resultType: T.u(32) },
});

/** `-x == 0` / `-x != 0` is `x == 0` / `x != 0`: 2.3.3 materialises every `x != 0` as `neg; addic
 *  -1; subfe` (`a != 0`, `a > 0u`, `(a - b) != 0`), so the carry reads the negation. AFTER
 *  `subZeroTest`, which must not see the difference this exposes: 2.3.3's `a != b` is `subf; addic;
 *  subfe` with no `neg`, so `(a - b) != 0` keeps its subtraction. No dying gate: a `bdnz` counts down
 *  with a `sub`, never a `neg`. */
const negZeroTest = (test: 'icmp_eq' | 'icmp_ne'): RewritePattern => ({
  id: `mwcc-neg-zerotest/${test}`,
  applies: mwccOnly,
  match: {
    op: test,
    args: [
      { op: 'neg', args: [{ bind: 'X' }] },
      { op: 'const', attrEquals: { value: 0 }, args: [] },
    ],
  },
  replaceWith: { op: test, args: ['X', { constImm: 0 }], resultType: T.u(32) },
});

/** The branch-free compare bundle. */
export const MWCC_COMPARE_PATTERNS: RewritePattern[] = [
  MWCC_CLZ_ULT,
  ...MWCC_ORC_UGE,
  ...MWCC_XOR_SLT,
  MWCC_ADDE_SGE,
  MWCC_EQV_SLT,
  ...Object.keys(NEGATED_ICMP).map(carryNot),
  ...Object.keys(NEGATED_ICMP).map(carryMask),
  subZeroTest('icmp_eq'),
  subZeroTest('icmp_ne'),
  negZeroTest('icmp_eq'),
  negZeroTest('icmp_ne'),
];

// The PPC rotate mirror, as pure data: hardware only rotates LEFT, so mwcc spells `rotr(x, n)`
// as `rotlw(x, 32 - n)`. Lowering that literally emits `x << (32 - n) | x >> (32 - (32 - n))`,
// whose inner subtraction recompiles to an extra instruction; folding to `rotr(x, n)` lets the
// structurer spell the clean right-rotate idiom. mwcc-gated: a thumb `ror` whose amount happens
// to be a source-level `32 - n` must NOT be respelled (that round-trip is unverified on agbcc).
export const ROTL_MIRROR: RewritePattern = {
  id: 'rotl-mirror',
  applies: { compilers: ['mwcc'] },
  match: {
    op: 'rotl',
    args: [{ bind: 'X' }, { op: 'sub', args: [{ op: 'const', attrEquals: { value: 32 }, args: [] }, { bind: 'M' }] }],
  },
  replaceWith: { op: 'rotr', args: ['X', 'M'] },
};

// Signed-division-by-2 idiom, as pure data:  shr_s( add( X, shr_u(X, 31) ), 1 )  ==  X / 2.
// The lifted IR shape is ISA-NEUTRAL (shr_u/add/shr_s), and BOTH agbcc (ARMv4T) and KMC GCC
// (MIPS) strength-reduce signed `/2` to exactly it — even KMC despite the N64 having hardware
// divide (shifting is cheaper than `div` for a power of two). So the predicate is the COMPILER,
// not a hardware capability: gate by `compilers`, and re-emitting `x / 2` reproduces the sequence.
export const SDIV_POW2_2: RewritePattern = {
  id: 'sdiv-pow2/2',
  applies: { compilers: ['agbcc', 'gcc'] },
  match: {
    op: 'shr_s',
    attrEquals: { imm: 1 },
    args: [
      {
        op: 'add',
        args: [{ bind: 'X' }, { op: 'shr_u', attrEquals: { imm: 31 }, args: [{ same: 'X' }] }],
      },
    ],
  },
  replaceWith: { op: 'sdiv', args: ['X'], attrs: { imm: 2 }, resultType: T.s() },
};

// ── the synthesized remainder (PPC) ─────────────────────────────────────────────────────
// PowerPC divides in hardware but has no remainder instruction, so `a % b` is lowered as
// `divw rQ,a,b; mullw rP,rQ,b; subf rD,rP,a` — the operator is GONE from the machine code, spelled
// out as its own definition. Folding the triple back to one `smod`/`umod` gives recovery and the
// structurer the operator the source wrote, and re-emitting `%` reproduces the triple byte-exact.
//
// This is NOT the `capabilities.hwDivide` field: MIPS also divides in hardware and needs no fold at
// all, because `div` leaves the remainder in `hi` and the frontend reads it straight out. The
// narrower fact is a hardware divide that yields the QUOTIENT ONLY; `isa: 'ppc'` STANDS IN for it
// until a second ISA earns the capability, and `compilers` carries the measured half, that mwcc's
// lowering is exactly this triple in exactly this order. Neither clause is independently
// falsifiable today — PPC_MWCC is the only target either one selects.
//
// `ordered: true` on the multiply says quotient-first is the PRECONDITION for re-emitting `%` — NOT
// that the order identifies what the source wrote, which is false: `int q = a / b; return a - q *
// b;` is a decomposition that compiles quotient-first too. So over-firing is byte-neutral (verified
// by compiling both), and the flag buys the refusal direction: matching the swapped `mullw rP,b,rQ`
// of `a - a / b * b` would respell an already byte-exact decomposition into a miss.
//
// A CONSTANT divisor is out of reach and deliberately left so — see the recognizer table on
// `smod` in ir/opcodes.ts, which owns why. It costs nothing: `mulli` has no register operand
// order to lose, and both spellings assemble to the same bytes.
function hwModPattern(div: 'sdiv' | 'udiv', mod: 'smod' | 'umod'): RewritePattern {
  return {
    id: `hwmod-${mod}`,
    applies: { isa: 'ppc', compilers: ['mwcc'] },
    match: {
      op: 'sub',
      args: [
        { bind: 'A' },
        {
          op: 'mul',
          ordered: true,
          args: [{ op: div, args: [{ same: 'A' }, { bind: 'B' }] }, { same: 'B' }],
        },
      ],
    },
    replaceWith: { op: mod, args: ['A', 'B'] },
    unsequencedRightFirst: ['A', 'B'],
  };
}

/** `a - a / b * b` → `a % b`, signed and unsigned. The `same` bindings are load-bearing: a
 *  different dividend or divisor is a subtraction, not a remainder. */
export const HWMOD_PATTERNS: RewritePattern[] = [hwModPattern('sdiv', 'smod'), hwModPattern('udiv', 'umod')];

// ── multiply-by-constant idioms (DIVMUL) ────────────────────────────────────────────────
// A compiler strength-reduces `x * C` for a small constant C into shifts + one add/sub, because a
// shift-add chain is cheaper than a general multiply. The reduction is COMPILER-driven and shared
// across every target measured (agbcc/ARM, IDO/MIPS, GCC/MIPS all emit `lsl;add` / `sll;addu` for
// `x*5`), so — like the /2 idiom — the honest predicate is the compiler LIST, not the ISA. The
// replacement multiplier is a FUNCTION of the bound shift amount (ImmExpr), not a literal.
// Re-emitting `x * C` lets the compiler regenerate the exact shift chain byte-for-byte.
const MUL_COMPILERS = ['agbcc', 'ido', 'gcc'];

// x * (2^k + 1)  ==  (x << k) + x     (`lsl rD,x,#k; add rD,rD,x`)
export const MUL_SHIFT_ADD: RewritePattern = {
  id: 'mul-shift-add',
  applies: { compilers: MUL_COMPILERS },
  match: {
    op: 'add',
    args: [{ op: 'shl', bindImm: { imm: 'k' }, args: [{ bind: 'X' }] }, { same: 'X' }],
  },
  replaceWith: { op: 'mul', args: ['X', { constImm: { op: '+', args: [{ op: 'pow2', args: [{ imm: 'k' }] }, 1] } }] },
};

// x * (2^k - 1)  ==  (x << k) - x     (`lsl rD,x,#k; sub rD,rD,x`)  — sub is non-commutative.
export const MUL_SHIFT_SUB: RewritePattern = {
  id: 'mul-shift-sub',
  applies: { compilers: MUL_COMPILERS },
  match: {
    op: 'sub',
    args: [{ op: 'shl', bindImm: { imm: 'k' }, args: [{ bind: 'X' }] }, { same: 'X' }],
  },
  replaceWith: { op: 'mul', args: ['X', { constImm: { op: '-', args: [{ op: 'pow2', args: [{ imm: 'k' }] }, 1] } }] },
};

// x * (c · 2^k)  ==  (x * c) << k — the composite tail a compiler appends when the constant is not
// itself 2^k±1 (`x*6` = `(x*3)<<1`, `x*12` = `(x*3)<<2`). Runs AFTER the two base multiplies fold
// the inner `x*c`; binds the inner multiplier `c` off its `const` operand and the outer shift `k`,
// and folds to a single `x * (c·2^k)`. This is the operand-const bind + computed-attr combination.
export const MUL_SHIFT_SCALE: RewritePattern = {
  id: 'mul-shift-scale',
  applies: { compilers: MUL_COMPILERS },
  match: {
    op: 'shl',
    bindImm: { imm: 'k' },
    args: [{ op: 'mul', args: [{ bind: 'X' }, { constImm: 'c' }] }],
  },
  replaceWith: {
    op: 'mul',
    args: ['X', { constImm: { op: '*', args: [{ imm: 'c' }, { op: 'pow2', args: [{ imm: 'k' }] }] } }],
  },
};

/** The multiply-by-constant idiom bundle (ordered: the two base folds before the composite tail). */
export const MUL_CONST_PATTERNS: RewritePattern[] = [MUL_SHIFT_ADD, MUL_SHIFT_SUB, MUL_SHIFT_SCALE];

// ── byte/half extension idioms ───────────────────────────────────────────────────────────────
// A compiler with no dedicated byte/half move lowers a narrowing cast `(u8)x` / `(s8)x` (and 16-bit)
// to a shift PAIR `(x << (32-w)) >> (32-w)`: LOGICAL `shr_u` for unsigned (zero-extend), ARITHMETIC
// `shr_s` for signed (sign-extend). agbcc (ARMv4T, no byte move) emits exactly this (`lsl #24;
// lsr/asr #24`). The naive lift prints `x << 24 >> 24` — but C's `>>` over the s32-typed value is
// ARITHMETIC, so the UNSIGNED case recompiles with `asr` where the target has `lsr`: a miscompile
// (tou8/zextb/tou16 nonmatch). Folding to a cast op both fixes that and reads correctly; recompiling
// `(u8)x` reproduces `lsl;lsr`. `k = 32 - w`.
//
// THE TWO SIGNEDNESSES ARE GATED SEPARATELY, because MIPS spells them differently and the pair of
// gates is the measurement. Compiled at each row's own flags — IDO 7.1 `-mips2 -O2 -32 -non_shared
// -G 0`, KMC gcc `-mips3 -O2`, gcc 2.7.2 `-mips3 -O1`:
//
//     (s8)x   sll v0,a0,0x18 ; sra v0,v0,0x18      (s16)x  sll 0x10 ; sra 0x10     all three
//     (u8)x   andi v0,a0,0xff                                                      all three
//
// So the SIGN-extend is a shift pair on MIPS exactly as on agbcc, and folding it is byte-neutral
// there: the fold changes the printed spelling from `x << 24 >> 24` to `(s8)x` and recompiles to
// the same two instructions. The ZERO-extend is not — `andi` is not a shift pair, and folding an
// IDO `srl` to a `zext` would re-spell it as `andi`, a miscompile. So `zextPat` is pinned to agbcc
// alone, and the row that pin protects is `synthetic:zextb:ido7.1` — whose target IS that `andi`.
//
// mwcc/PowerPC is in NEITHER list: it has `extsb`/`extsh`, which the frontend lifts straight to
// `sext`, so the shift-pair shape is not one it emits and no measurement licenses the fold there.
/** The compilers measured to lower a SIGNED narrowing cast to a shift pair — see the pair of
 *  disassemblies above. A compiler outside this list keeps the raw shifts. */
export const SEXT_SHIFT_PAIR_COMPILERS = ['agbcc', 'ido', 'gcc'];

const zextPat = (w: number, k: number): RewritePattern => ({
  id: `zext${w}`,
  applies: { compilers: ['agbcc'] },
  match: { op: 'shr_u', attrEquals: { imm: k }, args: [{ op: 'shl', attrEquals: { imm: k }, args: [{ bind: 'X' }] }] },
  replaceWith: { op: 'zext', args: ['X'], attrs: { width: w } },
});
const sextPat = (w: number, k: number): RewritePattern => ({
  id: `sext${w}`,
  applies: { compilers: SEXT_SHIFT_PAIR_COMPILERS },
  // IDO alone emits the `sll` twice when the pair's own `sll` has a second reader; agbcc and both
  // MIPS GCCs CSE it back, byte-identically. `sharesInterior` carries the three-spelling table.
  recomputesSharedInterior: ['ido'],
  match: { op: 'shr_s', attrEquals: { imm: k }, args: [{ op: 'shl', attrEquals: { imm: k }, args: [{ bind: 'X' }] }] },
  replaceWith: { op: 'sext', args: ['X'], attrs: { width: w } },
});

/** Byte/half zero- and sign-extension casts. Byte = shift by 24, half = shift by 16. The
 *  zero-extend forms fix a miscompile; the sign-extend forms already byte-matched as raw shifts and
 *  fold here for readability + `(s8)`/`(s16)` parity, staying byte-exact (`(s8)x` → `lsl;asr`).
 *
 *  SHADOWING NOTE: these run at the idiom stage, BEFORE structuring — so a symbol-map BITFIELD of
 *  width exactly 8 or 16 whose bits start at bit 0 of its load is folded to `(u8)x`/`(u16)x` here
 *  and never reaches the bitfield member recognizer (structure.ts, which matches the raw
 *  `shr(shl(load))` shape only). Honest output, not a miscompile — the field just keeps the cast
 *  spelling at those widths. Teaching the recognizer a zext/sext arm is the coverage extension if
 *  a row ever needs it. The SIGNED half of that shadow reaches MIPS too, where the symbol maps are:
 *  measured over the whole corpus, no row's emitted C moves for it (`pnpm bench sweep`). */
export const CAST_PATTERNS: RewritePattern[] = [zextPat(8, 24), zextPat(16, 16), sextPat(8, 24), sextPat(16, 16)];

// ── boolean-negation idiom ───────────────────────────────────────────────────────────────────
// `cmp ^ 1` IS `!cmp`: an `icmp_*` result is 0 or 1 by construction (ir/opcodes.ts), so xoring the
// low bit flips exactly the boolean. A compiler with no set-on-greater-equal spells a MATERIALISED
// `a >= b` as its opposite plus that flip — MIPS `slt v0,a0,a1; xori v0,v0,1`, the shape IDO and
// both GCCs emit and the only one asmlift has measured (m2c `40cbae3` reports ARM `eor #1` too;
// no agbcc row in the corpus carries it, agbcc materializing the same boolean via branches).
// The naive lift prints that as the double-negative `a < b ^ 1`, and hides the comparison from
// every consumer that reasons about booleans: the short-circuit recognizer's `&&`/`||` fold matches
// an `icmp` feeder, not an `xor` of one. (It does not by itself unblock that fold — measured on
// this idiom's one benchmark inhabitant, the diamond still declines because raise/shortcircuit.ts
// additionally wants a 0/1 CONST arm and both arms here are comparisons. It removes one of the two
// blockers, and the spelling win stands on its own.)
//
// UNGATED, unlike the compiler-pinned folds above. Two independent reasons, and the second is the
// load-bearing one:
//   • it is a semantic IDENTITY on asmlift's own IR, not a spelling trade — `xor(icmp, 1)` cannot
//     mean anything but the negated compare on any target;
//   • THE SHAPE IS ITS OWN GATE. The pattern can only fire where the compiler itself emitted the
//     flip, and wherever it did, "the negated comparison" is precisely what it was spelling. A
//     compiler with a set-on-greater-equal never produces the shape and so can never be harmed.
// Byte evidence is narrower than the reasoning: synthetic:inrange stays MATCH under gcc2.7.2kmc
// with the folded spelling, which proves the round-trip there; elsewhere it is unmeasured.
//
// The negation comes from THE shared tables (ir/opcodes.ts NEGATED_ICMP, and NEGATED_FCMP for a float
// compare, whose negation is the unordered twin: `!(a > b)` is true on a NaN, `a <= b` is not), so
// this fold, the MIPS `slt …; beqz` branch fold and the short-circuit diamond negation cannot
// disagree about what the opposite of a compare is. One pattern per comparison — a data-driven fold
// needs a fixed replacement opcode, so the tables are unrolled into one pattern per entry rather
// than expressed as a (nonexistent) computed-opcode replacement.
const NEGATED_CMP: Readonly<Record<string, Opcode>> = { ...NEGATED_ICMP, ...NEGATED_FCMP };
// An integer compare's result is pinned u32 (below). A float compare's is the untyped word both
// frontends give one (raise/recover.ts stamps no float compare), not the `xor`'s or the zero test's:
// mwcc's `!(a > b)` is a `cntlzw` test that CNTLZW_EQ0 has already typed u32, and a u32 result
// would declare an `int` function `u32`.
const cmpResultType = (cmp: string): IrType => (cmp in NEGATED_ICMP ? T.u(32) : T.unk(32));
const notCmpPat = (cmp: string): RewritePattern => ({
  id: `not-${cmp}`,
  applies: {},
  match: {
    op: 'xor',
    args: [
      { op: cmp, args: [{ bind: 'A' }, { bind: 'B' }] },
      { op: 'const', attrEquals: { value: 1 }, args: [] },
    ],
  },
  // Pinned u32, matching CNTLZW_EQ0 — the other pattern in this file that produces a comparison.
  // It is what raise/recover.ts stamps on every icmp result unconditionally anyway, so inheriting
  // the `xor`'s type would reach the same place; saying it here keeps the two icmp-producing
  // patterns on one discipline instead of leaving a reader to infer which is canonical.
  replaceWith: { op: NEGATED_CMP[cmp], args: ['A', 'B'], resultType: cmpResultType(cmp) },
});

// The BRANCH-form siblings. Testing a boolean against zero is the same negation by another
// spelling, and it is what a compare-and-branch ISA actually emits: MIPS `slt v0,…; xori v0,v0,1;
// beqz v0,L` lifts to `icmp_eq(icmp_sge(…), 0)` once the `xori` has folded, because the branch is a
// genuine test of the materialised boolean (the frontend's own `slt …; beqz` fusion cannot fire —
// its pending compare was invalidated by the `xori` that redefined the register). Without these the
// `^ 1` fold just trades one double negative for another: `a0 >= a1 == 0`.
//   icmp_eq(cmp, 0) → !cmp     `(a >= b) == 0`  is  `a < b`
//   icmp_ne(cmp, 0) →  cmp     `(a >= b) != 0`  is  `a >= b`
// Same soundness argument as the `^ 1` fold (an icmp result is 0/1, so `== 0` is exactly negation)
// and the same shape-is-its-own-gate reason to leave them ungated.
const cmpZeroPat = (cmp: string, test: 'icmp_eq' | 'icmp_ne'): RewritePattern => ({
  id: `${test === 'icmp_eq' ? 'not' : 'is'}-zerotest-${cmp}`,
  applies: {},
  match: {
    op: test,
    args: [
      { op: cmp, args: [{ bind: 'A' }, { bind: 'B' }] },
      { op: 'const', attrEquals: { value: 0 }, args: [] },
    ],
  },
  replaceWith: { op: test === 'icmp_eq' ? NEGATED_CMP[cmp] : cmp, args: ['A', 'B'], resultType: cmpResultType(cmp) },
});

// KNOWN GAP: `!(a == b)` folds to `fcmp_une`, which C spells `a != b` — one program, which mwcc
// compiles apart (`cntlzw` of the EQ bit for the first, `xori` for the second), so it recompiles to
// the other object. Unfolded it would be no better: the zero test is CNTLZW_EQ0's u32, and a u32
// result declares an `int` function `u32`.
const notCmpPatterns = (
  table: Readonly<Record<string, Opcode>>,
  tests: readonly ('icmp_eq' | 'icmp_ne')[],
): RewritePattern[] => [
  ...Object.keys(table).map(notCmpPat),
  ...Object.keys(table).flatMap((cmp) => tests.map((t) => cmpZeroPat(cmp, t))),
];
/** The float compares' share of `NOT_CMP_PATTERNS`, which raise/pre-recovery.ts runs again once
 *  agbcc's compare helpers have folded to float compares: the idioms run before that pass, when
 *  `__ltsf2(a, b) >> 31 ^ 1` has no compare to negate yet. WITHOUT `cmp != 0 → cmp`, which is how
 *  PowerPC's record-form extract of a compare's bit reaches a branch (`mfcr; srwi. r0,r0,31;
 *  bnelr`): mwcc 2.4.2 and 2.4.7 compile `if (!(a < b)) gI = 1;` to that. Folded through it, `if
 *  (!(a0 < a1)) { gI = 1; return; }` recompiles to a plain `bltlr`; unfolded, `if (a0 < a1 == 0) {
 *  …; return; }` recompiles to the extract (`synthetic:fcmpbrn`). */
export const NOT_FCMP_PATTERNS: RewritePattern[] = notCmpPatterns(NEGATED_FCMP, ['icmp_eq']);
/** `cmp ^ 1` and the zero-test forms `cmp == 0` / `cmp != 0` → the (negated) comparison. Every
 *  entry is one comparison of `NEGATED_ICMP` or `NEGATED_FCMP` (a float compare's `!= 0` aside,
 *  `NOT_FCMP_PATTERNS`); the bundle is what the boolean-reasoning consumers downstream
 *  (short-circuit recovery, the structurer's condition spelling) actually match on. */
export const NOT_CMP_PATTERNS: RewritePattern[] = [
  ...notCmpPatterns(NEGATED_ICMP, ['icmp_eq', 'icmp_ne']),
  ...NOT_FCMP_PATTERNS,
];

// The DEFAULT idiom bundle `decompile()` applies when the caller passes no `patterns`. It is
// EVERY idiom asmlift owns; the list self-selects per target through patternApplies — agbcc/gcc get
// sdiv-pow2, agbcc/ido/gcc get the mul-const folds, mwcc gets cntlzw-eq0 + rotl-mirror + the PPC
// remainder fold, and agbcc gets the casts. MOST patterns are `{compilers}`-gated because they
// trade one spelling for another and are only byte-safe where measured; the boolean-negation folds
// are deliberately UNGATED (see their comment — the shape is its own gate), so "gated per compiler"
// is the common case, not the invariant. Ordered like the sub-bundles: the division idioms, then
// the multiplies (base folds before the composite tail). Passing an explicit `patterns` (including
// `[]`) overrides this — `[]` runs the naive lift with no idiom folding.
export const DEFAULT_IDIOM_PATTERNS: RewritePattern[] = [
  SDIV_POW2_2,
  ...HWMOD_PATTERNS,
  CNTLZW_EQ0,
  ...MWCC_COMPARE_PATTERNS,
  // AFTER cntlzw-eq0, which is what turns mwcc's `clz(x) >> 5` into the `icmp_eq` this fold then
  // negates — `!(x == 0)` composes only in that order (each pattern runs to fixpoint in turn).
  ...NOT_CMP_PATTERNS,
  ROTL_MIRROR,
  ...MUL_CONST_PATTERNS,
  ...CAST_PATTERNS,
];

// Ops whose operands a compiler may emit in either order — so an idiom's match must try both
// (agbcc emits `add(X, shr_u(X,31))`; KMC GCC emits `add(shr_u(X,31), X)` for the SAME `x/2`).
// `icmp_eq`/`icmp_ne` are here for the same reason, not as arithmetic: `x == 0` and `0 == x` are the
// same test, and which one a frontend builds is an accident of how the branch was decoded — the
// zero-test folds must match either. The ORDERED comparisons are deliberately absent: swapping the
// operands of `a < b` is `b > a`, a different opcode, which this mechanism cannot express.
// Membership is the OPCODE's (`OpSig.commutative`); a single pattern node opts back out with `ordered: true`.
const COMMUTATIVE: ReadonlySet<string> = new Set(
  Object.entries(OPCODES)
    .filter(([, sig]) => (sig as OpSig).commutative === true)
    .map(([opcode]) => opcode),
);

interface Binds {
  values: Map<string, Value>;
  imms: Map<string, number>;
  /** Every value matched by an `op` node of the pattern, root included — the ops this rewrite is
   *  about to REPLACE. `sharesInterior` below turns it into the fold's own legality condition. */
  interior: Set<Value>;
}

/** Two constants that are the same 32-bit word (`-1` and `0xffffffff` are one register value). */
function sameWord(x: unknown, y: unknown): boolean {
  return typeof x === 'number' && typeof y === 'number' && x >>> 0 === y >>> 0;
}

function tryMatch(node: MatchNode, v: Value, defs: Map<Value, Op>, b: Binds): boolean {
  if ('bind' in node) {
    b.values.set(node.bind, v);
    return true;
  }
  if ('same' in node) {
    const bound = b.values.get(node.same);
    if (bound === v) {
      return true;
    }
    const [x, y] = [bound && defs.get(bound), defs.get(v)];
    return x?.opcode === 'const' && y?.opcode === 'const' && sameWord(x.attrs.value, y.attrs.value);
  }
  if ('constEq' in node) {
    const d = defs.get(v);
    return d?.opcode === 'const' && sameWord(d.attrs.value, evalImm(node.constEq, b.imms));
  }
  if ('constImm' in node) {
    const d = defs.get(v);
    if (!d || d.opcode !== 'const') {
      return false;
    }
    b.imms.set(node.constImm, d.attrs.value as number);
    return true;
  }
  const d = defs.get(v);
  if (!d || d.opcode !== node.op) {
    return false;
  }
  b.interior.add(v);
  if (node.attrEquals) {
    for (const [k, val] of Object.entries(node.attrEquals)) {
      if (d.attrs[k] !== val) {
        return false;
      }
    }
  }
  // Bind selected immediate attributes of this op (e.g. a shift amount) for use in a computed
  // replacement. Absent attrs fail the match rather than binding `undefined`.
  if (node.bindImm) {
    for (const [attr, name] of Object.entries(node.bindImm)) {
      const val = d.attrs[attr];
      if (typeof val !== 'number') {
        return false;
      }
      b.imms.set(name, val);
    }
  }
  if (d.operands.length !== node.args.length) {
    return false;
  }
  // A commutative binary op matches its two args in EITHER order, unless the pattern declared this
  // node `ordered`. Each order is tried on a cloned bind map so a partial (then-failed) match can't
  // leak bindings; the first full match commits.
  if (COMMUTATIVE.has(d.opcode) && node.args.length === 2 && !node.ordered) {
    for (const [i, j] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const trial: Binds = { values: new Map(b.values), imms: new Map(b.imms), interior: new Set(b.interior) };
      if (tryMatch(node.args[0], d.operands[i], defs, trial) && tryMatch(node.args[1], d.operands[j], defs, trial)) {
        for (const [k, val] of trial.values) {
          b.values.set(k, val);
        }
        for (const [k, val] of trial.imms) {
          b.imms.set(k, val);
        }
        for (const val of trial.interior) {
          b.interior.add(val);
        }
        return true;
      }
    }
    return false;
  }
  return node.args.every((a, i) => tryMatch(a, d.operands[i], defs, b));
}

/** Walk a pattern's match DAG once and reject a declaration that could not have an effect, or one
 *  whose compiler gate outruns the evidence behind it. Same diagnosability-first rule as the
 *  unbound-`replaceWith` throw below: `ordered` is consulted ONLY inside `tryMatch`'s
 *  commutative-swap branch, so on a non-commutative or non-binary node it would be silently inert,
 *  and a pattern author (or a generator emitting patterns as data) would get no error and no effect.
 *
 *  Everything checked here is a property of the pattern OBJECT, so the answer is memoized against it
 *  rather than recomputed per lift — patterns may still be built at runtime, which is why this is a
 *  WeakSet and not module-scope validation of the DEFAULT list. Only a PASSING run is recorded: a
 *  pattern that threw must throw again on the next lift, or the first caller (annotate mode, which
 *  swallows the throw into a stub) would silently license the malformed pattern for the whole run. */
const UNSEQUENCED_RIGHT_FIRST_MEASURED_ON = ['mwcc'];
const validated = new WeakSet<RewritePattern>();

function validatePattern(pat: RewritePattern): void {
  if (validated.has(pat)) {
    return;
  }
  const walk = (n: MatchNode): void => {
    if (!('op' in n)) {
      return;
    }
    if (n.ordered && !(COMMUTATIVE.has(n.op) && n.args.length === 2)) {
      throw new Error(
        `pattern '${pat.id}' declares 'ordered' on a '${n.op}' node with ${n.args.length} operand(s), ` +
          `where the written order is already the only reading — the flag would be inert`,
      );
    }
    n.args.forEach(walk);
  };
  walk(pat.match);
  if (pat.unsequencedRightFirst) {
    for (const name of pat.unsequencedRightFirst) {
      if (!pat.replaceWith.args.includes(name)) {
        throw new Error(
          `pattern '${pat.id}' names '${name}' in 'unsequencedRightFirst', which is not a replaceWith operand`,
        );
      }
    }
    const on = pat.applies.compilers ?? [];
    const measured = UNSEQUENCED_RIGHT_FIRST_MEASURED_ON;
    if (on.length !== measured.length || !measured.every((c) => on.includes(c))) {
      throw new Error(
        `pattern '${pat.id}' declares 'unsequencedRightFirst' but applies to compilers [${on.join(', ')}]; ` +
          `the operand direction is only measured for [${measured.join(', ')}] — measure the new one and widen the set`,
      );
    }
  }
  const recompiles = pat.recomputesSharedInterior;
  if (recompiles?.length) {
    const on = pat.applies.compilers;
    const inert = on === undefined ? [] : recompiles.filter((c) => !on.includes(c));
    if (inert.length) {
      throw new Error(
        `pattern '${pat.id}' names [${inert.join(', ')}] in 'recomputesSharedInterior' but does not apply to ` +
          `${on === undefined ? 'them' : `[${on.join(', ')}]`} — the refusal could never fire, so the declaration is inert`,
      );
    }
  }
  validated.add(pat);
}

/** Would this fold DE-SEQUENCE the two named operands — leave the recompiling compiler, rather than
 *  the machine code, deciding which of two observable effects runs first?
 *
 *  The fold collapses a several-op idiom into one, which drops each named operand from two uses to
 *  one; the structurer then inlines a single-use def at its one use, TRANSITIVELY THROUGH PURE
 *  SINGLE-USE OPS. So what lands at an operand position is that operand's whole inlinable CONE, not
 *  just its def, and the question has to be asked over the cones: one pure `+ 1` between an effect
 *  and the fold's operand is the difference between `f() % g()` and `(f() + 1) % g()`, and the
 *  second one reorders exactly as the first does. Both cones become operands of ONE expression,
 *  where C leaves their order unspecified. asmlift's inline-at-use model (structure/analysis.ts,
 *  the barrier scan) keeps two operands of one statement inline only in the order every corpus
 *  compiler gives back — a call before the reads beside it — but it judges the program the fold
 *  leaves, after the idiom's own ops are gone. The fold INVENTS the expression, so it checks the
 *  cones it joins itself.
 *
 *  A cone's members are weighed by `orderSensitive`, not `effectful`: a memory read answers
 *  whichever stores ran before it, so hoisting a `load` over a `call` — one asmlift may itself be
 *  passing the loaded pointer to — changes the answer as surely as swapping two calls. Two READS
 *  are the exception and commute, the same fact the structurer states as "a plain load never bars
 *  a load", so a hazard needs an EFFECT on at least one side; `*p % *q` is admitted. Two `volatile`
 *  device reads do not commute, and the structurer names the first of them itself.
 *
 *  Refuses only what it must — the alternative spelling (the idiom written out) names the operands
 *  and states the order, so a refusal is a loud, correct, slightly-worse-scoring answer. */
function reordersUnsequenced(
  fn: Fn,
  root: Op,
  names: [string, string],
  binds: Binds,
  defs: Map<Value, Op>,
  pid: string,
): boolean {
  // Both cones are read within the ROOT's block, on two different grounds. A cross-block EFFECT the
  // structurer materializes unconditionally — its execution would otherwise become path-dependent —
  // so the C names it and pins the order there. A cross-block READ it does not; what pins that one
  // is the structurer's own def→render write scan, where a call counts as a write, so a read cannot
  // reach this expression across the very call it would be racing.
  const blk: Block | undefined = fn.blocks.find((b) => b.ops.includes(root));
  if (!blk) {
    return false;
  }
  const at = new Map<Op, number>(blk.ops.map((o, i) => [o, i]));
  const uses = new Map<Value, number>();
  for (const b of fn.blocks) {
    for (const o of b.ops) {
      for (const v of [...o.operands, ...o.successors.flatMap((x) => x.args)]) {
        uses.set(v, (uses.get(v) ?? 0) + 1);
      }
    }
  }
  /** What the structurer may pull in at one operand position: the operand's own def — which this
   *  fold is about to drop to a single use — then each operand def that is ALREADY single-use, a
   *  multi-use value being named and so staying a statement of its own. */
  const coneOf = (name: string): Set<Op> => {
    const v = binds.values.get(name);
    if (!v) {
      throw new Error(`pattern '${pid}' names unbound value '${name}' in 'unsequencedRightFirst'`);
    }
    const cone = new Set<Op>();
    const stack: (Op | undefined)[] = [defs.get(v)];
    while (stack.length) {
      const op = stack.pop();
      if (!op || cone.has(op) || !at.has(op)) {
        continue;
      }
      cone.add(op);
      for (const o of op.operands) {
        if (uses.get(o) === 1) {
          stack.push(defs.get(o));
        }
      }
    }
    return cone;
  };
  const [lc, rc] = names.map(coneOf);
  const sensitive = (c: Set<Op>) => [...c].filter(orderSensitive);
  for (const l of sensitive(lc)) {
    for (const r of sensitive(rc)) {
      // One op standing in BOTH cones is one evaluation and cannot be sequenced against itself; two
      // READS commute; and a right-cone op the machine ALREADY runs first loses nothing.
      if (l === r || at.get(l)! >= at.get(r)! || !(effectful(l) || effectful(r))) {
        continue;
      }
      // The left one runs first, so an inlined `A op B` would swap them — UNLESS a sibling effect
      // stands between, which the inline-at-use model refuses to cross, forcing a named temp at the
      // def's own position. A cone member is no sibling: it is inlined into this very expression.
      if (!blk.ops.slice(at.get(l)! + 1, at.get(r)!).some((o) => effectful(o) && !lc.has(o) && !rc.has(o))) {
        return true;
      }
    }
  }
  return false;
}

/** Would this fold RECOMPUTE the idiom rather than re-spell it — leave an INTERIOR op standing
 *  because something outside the match still reads it, while the replacement computes the same
 *  thing again?
 *
 *  Every pattern here is licensed by a compiled pair showing that the replacement's C recompiles to
 *  the SAME instructions. That pair is measured on the shape where the fold's interior ops DIE with
 *  it — `dce` below removes exactly the ops nothing else reads. An interior op with a surviving
 *  reader does not die, and whether the recompiling compiler then emits the work twice or CSEs it
 *  back is a COMPILER fact, so it was compiled rather than reasoned. One function, three spellings,
 *  each toolchain at its own canonical flags:
 *
 *      int r1(int x){ int y = x << 24; return (y >> 24) + y; }
 *
 *      ido7.1        raw `(a0 << 24 >> 24) + (a0 << 24)`   4 words   == the object of the C above
 *                    folded `(s8)a0 + (a0 << 24)`          5 words   an extra `sll`
 *      gcc2.7.2kmc   raw 4 words / folded 4 words, BYTE-IDENTICAL
 *      gcc2.7.2      raw 4 words / folded 4 words, BYTE-IDENTICAL
 *      agbcc         raw and folded identical (`lsl;asr;add`) — one `lsl` either way
 *
 *  So only IDO recomputes, and `recomputesSharedInterior` carries that list. On the other three the
 *  fold stays byte-neutral in this shape and refusing it would COST: agbcc's `s16 i; i++` is one
 *  `lsl #16` read by both the write-back's `lsr` and the comparison's `asr`, and a blanket refusal
 *  measured `synthetic:{membnarrow,sibwalk}:agbcc` out of MATCH and `kleod:sub_0800A5B8:agbcc` from
 *  173 to 179.
 *
 *  The ROOT is exempt and must be: `replaceAllUsesWith` brings its readers along, which is what
 *  makes a fold a re-spelling at all. It is the interior — the operands the match walked THROUGH —
 *  that this asks about. CONSTANTS REACH IT ASYMMETRICALLY, and both answers are the wanted ones:
 *  a `constImm` node binds a literal and returns before the record, so a shared constant the
 *  replacement re-spells as a literal never refuses a fold — nothing keeps a register alive for a
 *  literal. An `{ op: 'const' }` node is walked like any other op and IS interior, so one the
 *  replacement drops while another op still reads it counts as a survivor and refuses, which is the
 *  conservative direction for a materialization the compiler may or may not rematerialize.
 *
 *  Refusing leaves the raw ops standing, which is the spelling that was byte-exact before any fold
 *  existed — a worse-READING answer, never a worse-scoring one. */
function sharesInterior(fn: Fn, root: Op, interior: Set<Value>, defs: Map<Value, Op>, dead?: Set<Op>): boolean {
  const matched = new Set([...interior].map((v) => defs.get(v)));
  for (const b of fn.blocks) {
    for (const o of b.ops) {
      if (matched.has(o) || dead?.has(o)) {
        continue; // a read from INSIDE the idiom is one this rewrite is replacing
      }
      for (const v of [...o.operands, ...o.successors.flatMap((x) => x.args)]) {
        if (v !== root.results[0] && interior.has(v)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Apply one pattern greedily to a fixed point. Returns the number of rewrites.
 *
 *  `target` is the same one `patternApplies` filtered with, REQUIRED because exactly one refusal
 *  reads it (`recomputesSharedInterior`, whose answer is per-compiler). Both towers that fold —
 *  `pipeline.ts` and `trace.ts` — must hand it over or the traced tower shows a fold `decompile()`
 *  refuses; required, a caller that omits it is a type error rather than a wrong answer. */
export function applyPattern(fn: Fn, pat: RewritePattern, target: PatternTarget): number {
  validatePattern(pat);
  let count = 0,
    changed = true;
  while (changed) {
    changed = false;
    const defs = defOpMap(fn);
    scan: for (const b of fn.blocks) {
      for (let i = 0; i < b.ops.length; i++) {
        const op = b.ops[i];
        if (op.results.length !== 1) {
          continue;
        }
        const binds: Binds = { values: new Map(), imms: new Map(), interior: new Set() };
        if (!tryMatch(pat.match, op.results[0], defs, binds)) {
          continue;
        }
        // Both interior gates ask one question — does an interior op outlive the fold? — and both
        // skip a reader `dce` will delete: the stage DCEs only after every pattern ran, so an op an
        // earlier fold orphaned still reads the interior here and keeps nothing alive.
        const askInterior = pat.foldsOnlyDyingInterior || pat.recomputesSharedInterior?.includes(target.compiler);
        if (askInterior && sharesInterior(fn, op, binds.interior, defs, deadOps(fn.blocks))) {
          continue;
        }
        if (pat.unsequencedRightFirst && reordersUnsequenced(fn, op, pat.unsequencedRightFirst, binds, defs, pat.id)) {
          continue;
        }
        // Materialize the replacement: synthesized constants and nested ops become their own ops,
        // spliced in before the rewrite; bound-value operands resolve from the value binds.
        const spliced: Op[] = [];
        const build = (rw: Replacement, type: IrType): Op => {
          const operands: Value[] = rw.args.map((a) => {
            if (typeof a === 'string') {
              // Attribute a malformed pattern HERE with its id — an unbound value would otherwise
              // become `undefined` and detonate stages later; patterns are meant to become
              // AI-generated data, so diagnosability is first-class.
              const bound = binds.values.get(a);
              if (!bound) {
                throw new Error(`pattern '${pat.id}' replaceWith references unbound value '${a}'`);
              }
              return bound;
            }
            if ('constImm' in a) {
              const cv = mkValue(T.s());
              spliced.push(mkOp('const', { results: [cv], attrs: { value: evalImm(a.constImm, binds.imms) } }));
              return cv;
            }
            const inner = build(a, a.resultType ?? T.unk(32));
            spliced.push(inner);
            return inner.results[0];
          });
          const attrs: Record<string, number> = {};
          for (const [k, v] of Object.entries(rw.attrs ?? {})) {
            attrs[k] = typeof v === 'number' ? v : evalImm(v, binds.imms);
          }
          return mkOp(rw.op as Opcode, { operands, results: [mkValue(type)], attrs }); // pattern data boundary: verify() rejects unknowns
        };
        const newOp = build(pat.replaceWith, pat.replaceWith.resultType ?? op.results[0].type);
        const newRes = newOp.results[0];
        b.ops.splice(i, 1, ...spliced, newOp);
        replaceAllUsesWith(fn, op.results[0], newRes);
        count++;
        changed = true;
        break scan;
      }
    }
  }
  return count;
}

/** Remove effect-free ops whose single result is unused, to a fixed point: ir/discipline.ts
 *  `deadOps`, which keeps a read the lift pinned `volatile` (the machine made it, so the recompile
 *  has to) and is the same set the dead-read pin (frontend/dead-reads.ts) calls dead. */
export function dce(fn: Fn): void {
  const dead = deadOps(fn.blocks);
  if (dead.size === 0) {
    return;
  }
  for (const b of fn.blocks) {
    b.ops = b.ops.filter((op) => !dead.has(op));
  }
}
