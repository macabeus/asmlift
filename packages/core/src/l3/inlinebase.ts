// L3 respell variation: DELETE a pointer local holding a CONSTANT address and spell each access
// through it as the cast constant (`*(u16 *)0x4000208` rather than `p = (u16 *)0x4000208; *p`).
//
// The local is structure/analysis.ts's value-home spelling for a `const` with 2+ consumers that
// is LIVE ACROSS A CALL: a value the compiler needs after a call survives in a callee-saved
// register, and a named local reproduces that register. The machine fact is real — agbcc does
// park the address in `r4` across the calls — but it does NOT imply the source named anything:
// a constant re-spelled at each use is CSEd into the same one register. So the asm
// underdetermines the spelling, and this is the differ-refereed other side of it.
//
// It is codegen-visible, which is why both sides have to be enumerated rather than one picked:
// the extra `p = …;` statement is scheduled ahead of the rest of the entry block, so the pool
// load moves in front of the frame-address materialization the target emits first
// (pokeemerald:EReader_Reset, agbcc 2.9-arm-000512 — 1 insert + 1 delete, the whole residual).
//
// SEMANTICS ARE PRESERVED BY CONSTRUCTION: this is constant propagation of a local that is
// assigned once, from a compile-time constant, before anything mentions it, and whose address is
// never taken — so every use reads that constant on every path, and the substituted expression
// carries the local's own declared type AND its pointee volatility.
//
// THE QUALIFIER TRAVELS WITH THE ADDRESS. The deleted local is the only place a `volatile`
// pointee could be written, and a raw address is precisely the case with no declaration
// anywhere else to carry it — so dropping it here spells an MMIO access non-volatile in the one
// place the differ sometimes cannot referee. On pokeemerald:EReader_Reset the two spellings
// separate at 11 against 12 on their own, and are BYTE-IDENTICAL once the slot qualifier is
// there too — the shape that matches (agbcc 2.9-arm-000512, `-O2 -mthumb-interwork -Wimplicit
// -fhex-asm -fprologue-bugfix`; `.s` diff empty, `.o` identical under cmp). So rank.ts emits
// the qualified spelling as a second OUTPUT of this variation, `/volatile` narrowed to the locals
// it deletes. Each cast this mints carries the qualifier; a use whose width does not stride the
// declared pointee renders through the C-family printer's reinterpret cast instead, which
// carries it too (backend/cfamily.ts) — in C the access takes the OUTER type, so a plain cast
// there would spell exactly the silent drop this paragraph exists to prevent.
//
// GATE (INLINEBASE_GATES) — the local must be all of: pointer-typed; initialized by a bare
// NONZERO `const` (a `(T *)base` CAST initializer is l3/basecse.ts's reuse hoist, whose own variation
// family owns that question; `0` is NULL, never an address, which is also the sibling qualifier
// variation's rule); assigned exactly once, by a statement at the body's TOP LEVEL that no earlier
// statement's mention precedes; never address-taken; used only as the base of an `index`, at 2+
// sites (one use is not the reused address this exists for); not object-`volatile` (a
// `T *volatile p` has no inhabitant, and cfamily.ts prints that flag in the pointee's position);
// and not `frame` (a slot is an asm fact — see the SFn.locals doc). Anything else, and nothing
// qualifying at all, DECLINES (null) rather than approximating.
//
// A RESPELL VARIATION RATHER THAN A STRUCTURE VARIATION, which is a cost decision and not the
// underdetermination one (docs/level-tower.md, "a third fork sits inside the ranked variations").
// The question — does a `const` with 2+ consumers live across a call in a named local — is the one
// `/reread-globals`, `/addr-home`, `/expr-home` and `/derived-home` each answer as a
// STRUCTURE_VARIATIONS entry. A structure variation here would double the enumeration on every function it admits;
// substituting on the already-homed tree costs 766 candidates over 47058 (+1.6%) across the 33 of
// 69 klonoa functions that lift with no symbol map.
//
// KNOWN GAP, and it is the price of that choice rather than an oversight: only `index` bases are
// re-spelled, so the same L2 home passed to a callee or standing as a `field` base is out of
// reach — `otherUses` refuses it. Reaching those needs the un-homed tree, which is
// structure/analysis.ts's decision; the day a row demands one, this becomes a structure variation.
//
// The idiom it recovers is every GBA project's register macro: `*(vu16 *)0x4000208` is what
// `REG_IME` expands to, so the deleted local is not merely an undone home.
import { type Expr, type SFn, mapExprChildren, mapFusedGuardTests, mapStmtExprs } from './ast';
import { type Gate, firstRejection } from './gates';
import { type Mentions, localMentions } from './mentions';

/** One local as the gates read it. */
interface BaseCtx {
  isPointer: boolean;
  objectVolatile: boolean;
  hasFrame: boolean;
  m: Mentions;
}

export const INLINEBASE_GATES: readonly Gate<BaseCtx>[] = [
  {
    id: 'non-pointer',
    why: 'only a local holding an address is substituted; a local holding a scalar value is a different question',
    sound: false,
    rejects: (c) => !c.isPointer,
  },
  {
    id: 'object-volatile',
    why: 'the substitution keeps only the `volatile` of what the pointer points to, so a pointer that is itself volatile would lose its own',
    sound: true,
    guardedBy: 'inlinebase.test.ts: an object-volatile or frame local declines',
    rejects: (c) => c.objectVolatile,
  },
  {
    id: 'frame',
    why: 'a stack slot the assembly used is a fact about the function, not a spelling to undo',
    sound: false,
    rejects: (c) => c.hasFrame,
  },
  {
    id: 'multi-assign',
    why: 'a name assigned more than once is not one constant',
    sound: true,
    guardedBy: 'inlinebase.test.ts: a second assignment means the name is not one constant',
    rejects: (c) => c.m.assigns !== 1,
  },
  {
    id: 'const-init',
    why: 'only a bare `const` at the body’s top level is an address available on every path',
    sound: true,
    guardedBy: 'inlinebase.test.ts: an assignment below the top level may not run on every path',
    rejects: (c) => c.m.topAssignAt === null || c.m.constValue === null,
  },
  {
    id: 'null-base',
    why: 'a base of `0` is a null pointer, never an address, and `volatile` refuses it too',
    sound: false,
    rejects: (c) => c.m.constValue === 0,
  },
  {
    id: 'use-before-assign',
    why: 'a mention ahead of the assignment reads something the constant does not stand for',
    sound: true,
    guardedBy: 'inlinebase.test.ts: a use in a loop ABOVE the assignment reads the local before it is set',
    rejects: (c) => c.m.firstAt !== c.m.topAssignAt,
  },
  {
    id: 'addr-taken',
    why: 'a deleted local has no address to take',
    sound: true,
    guardedBy: 'inlinebase.test.ts: an address-taken local has an identity the constant cannot stand in for',
    rejects: (c) => c.m.addrTaken !== 0,
  },
  {
    id: 'other-uses',
    why: 'a use the substitution cannot reach would name the deleted local',
    sound: true,
    guardedBy: 'inlinebase.test.ts: a use that is not an `index` base is outside what the variation re-spells',
    rejects: (c) => c.m.otherUses !== 0,
  },
  {
    id: 'single-use',
    why: 'one use is not the reused address this variation exists for',
    sound: false,
    rejects: (c) => c.m.baseUses < 2,
  },
];

/** The locals INLINEBASE_GATES admits, each with the cast its uses become. */
function plan(sfn: SFn): Map<string, Extract<Expr, { k: 'cast' }>> {
  const t = localMentions(sfn);
  const out = new Map<string, Extract<Expr, { k: 'cast' }>>();
  for (const l of sfn.locals) {
    const m = t.get(l.name);
    if (
      m === undefined ||
      firstRejection(INLINEBASE_GATES, {
        isPointer: l.type.kind === 'ptr',
        objectVolatile: l.volatile !== undefined,
        hasFrame: l.frame !== undefined,
        m,
      }) !== null
    ) {
      continue;
    }
    out.set(l.name, {
      k: 'cast',
      to: l.type,
      ...(l.pointeeVolatile ? { volatile: true as const } : {}),
      e: { k: 'const', value: m.constValue! },
    });
  }
  return out;
}

/** Which locals this variation would delete — rank.ts narrows `/volatile` to exactly these before
 *  pairing, so the qualified output never qualifies a pointer the variation leaves standing. */
export function inlinableConstBases(sfn: SFn): string[] {
  return [...plan(sfn).keys()];
}

/** The `/inlinebase` candidate, or null when no local qualifies. Read-only: returns a fresh SFn
 *  whose body is rebuilt, leaving the input untouched. */
export function inlineConstBases(sfn: SFn): SFn | null {
  const inline = plan(sfn);
  if (inline.size === 0) {
    return null;
  }
  // A FRESH node per use — never one shared tree — because identity-keyed rules downstream
  // (contracts.ts's dot-base exemption) read node identity.
  const sub = (e: Expr): Expr => {
    if (e.k === 'var') {
      const at = inline.get(e.name);
      if (at !== undefined) {
        return { ...at, e: { ...at.e } };
      }
    }
    return mapExprChildren(e, sub);
  };
  const body = sfn.body.filter((s) => !(s.k === 'assign' && inline.has(s.name))).map((s) => mapStmtExprs(s, sub));
  return { ...sfn, locals: sfn.locals.filter((l) => !inline.has(l.name)), body };
}

// ── `/inlineconst`: the same question for a SCALAR constant ──────────────────────────────────────
//
// structure/analysis.ts names a `const` with 2+ consumers when a call lies between it and a use by
// linear position (`liveAcrossCall`), because a value the compiler needs past a call survives in a
// callee-saved register. The register is real, but the name is not derivable either way: agbcc CSEs
// a literal written twice into one register past a SIBLING arm's call (pokeemerald GiveBerryPowder,
// `if (v + a > 99999) { SetBerryPowder(p, 99999); return 0; }`, which no path through the other
// arm's call connects), and loop.c hoists a loop-invariant literal bound into a callee-saved
// register whichever way the source spelled it (`while (a < 300) { h(a); a++; }`). A CFG-path test
// in place of the position test fixes the first and breaks a constant agbcc keeps in a register
// with no call between at all (kl2dct sub_080481F4's DMA base), so the default stays the position
// test and this is the differ-refereed other side, as `/inlinebase` is for an address.
//
// GATE (INLINECONST_GATES) — the local must be all of: an integer; not object-`volatile`; not
// `frame`; assigned exactly once, by a bare `const` statement at the body's TOP LEVEL that no earlier
// statement's mention precedes; never address-taken; read at least once. Anything else DECLINES.
//
// SEMANTICS BY CONSTRUCTION: the local is assigned once, from a compile-time constant, before
// anything mentions it, and its address is never taken, so every read sees the constant's value
// converted to the local's type. Each read becomes exactly that value of exactly that type: a
// narrower-than-int local promotes to `int` at every read, so the truncated value as an `int`
// literal reads the same; an `s32` local is the literal itself, save INT_MIN, which C has no `int`
// literal for (`-2147483648` is unsigned in C89) and which is read through an `(s32)` cast; a `u32`
// local keeps its unsignedness through a cast, since a bare literal would turn `x > v` signed against
// an `s32` x.
interface ConstCtx {
  isInt: boolean;
  objectVolatile: boolean;
  hasFrame: boolean;
  m: Mentions;
}

export const INLINECONST_GATES: readonly Gate<ConstCtx>[] = [
  {
    id: 'non-int',
    why: 'only an integer local is substituted here; an address is `/inlinebase`’s, and a float or aggregate is no literal',
    sound: true,
    guardedBy: 'inlineconst.test.ts: a pointer or unknown-typed local is not a scalar constant',
    rejects: (c) => !c.isInt,
  },
  {
    id: 'object-volatile',
    why: 'every read of a volatile local is an access the literal would delete',
    sound: true,
    guardedBy: 'inlineconst.test.ts: a volatile or frame scalar local declines',
    rejects: (c) => c.objectVolatile,
  },
  {
    id: 'frame',
    why: 'a stack slot the assembly used is a fact about the function, not a spelling to undo',
    sound: false,
    rejects: (c) => c.hasFrame,
  },
  {
    id: 'multi-assign',
    why: 'a name assigned more than once is not one constant',
    sound: true,
    guardedBy: 'inlineconst.test.ts: a scalar assigned twice is not one constant',
    rejects: (c) => c.m.assigns !== 1,
  },
  {
    id: 'const-init',
    why: 'only a bare `const` at the body’s top level is a value available on every path',
    sound: true,
    guardedBy: 'inlineconst.test.ts: a scalar assigned below the top level may not hold the constant on every path',
    rejects: (c) => c.m.topAssignAt === null || c.m.constValue === null,
  },
  {
    id: 'use-before-assign',
    why: 'a mention ahead of the assignment reads something the constant does not stand for',
    sound: true,
    guardedBy: 'inlineconst.test.ts: a scalar read in a loop above its assignment declines',
    rejects: (c) => c.m.firstAt !== c.m.topAssignAt,
  },
  {
    id: 'addr-taken',
    why: 'a deleted local has no address to take',
    sound: true,
    guardedBy: 'inlineconst.test.ts: an address-taken scalar declines',
    rejects: (c) => c.m.addrTaken !== 0,
  },
  {
    id: 'unread',
    why: 'a local nothing reads has no use to spell the constant at',
    sound: false,
    rejects: (c) => c.m.baseUses + c.m.otherUses === 0,
  },
];

/** The value a read of `type` sees after `value` is stored in it, as the expression a read becomes. */
function readOfConst(type: Extract<SFn['locals'][number]['type'], { kind: 'int' }>, value: number): Expr {
  const w = type.width;
  if (w < 32) {
    const m = value & ((1 << w) - 1);
    return { k: 'const', value: type.signed && m >= 1 << (w - 1) ? m - (1 << w) : m };
  }
  if (type.signed) {
    const v = value | 0;
    // INT_MIN has no `int` literal in C: `-2147483648` is unary minus on an UNSIGNED 2147483648
    // (C89 types a decimal past INT_MAX `unsigned long`), and every signed operation it reached
    // would turn unsigned. The cast reads it back as the `s32` the local held.
    return v === -0x80000000 ? { k: 'cast', to: type, e: { k: 'const', value: v } } : { k: 'const', value: v };
  }
  return { k: 'cast', to: type, e: { k: 'const', value: value >>> 0 } };
}

function planScalars(sfn: SFn): Map<string, Expr> {
  const t = localMentions(sfn);
  const out = new Map<string, Expr>();
  for (const l of sfn.locals) {
    const m = t.get(l.name);
    if (
      m === undefined ||
      firstRejection(INLINECONST_GATES, {
        isInt: l.type.kind === 'int' && l.type.width <= 32,
        objectVolatile: l.volatile !== undefined,
        hasFrame: l.frame !== undefined,
        m,
      }) !== null ||
      l.type.kind !== 'int'
    ) {
      continue;
    }
    out.set(l.name, readOfConst(l.type, m.constValue!));
  }
  return out;
}

/** The `/inlineconst` candidate — every scalar local holding one constant deleted and the constant
 *  written at each read — or null when no local qualifies. Read-only, like `inlineConstBases`. */
export function inlineConstScalars(sfn: SFn): SFn | null {
  const inline = planScalars(sfn);
  if (inline.size === 0) {
    return null;
  }
  const fresh = (e: Expr): Expr => (e.k === 'cast' ? { ...e, e: { ...e.e } } : { ...e });
  const sub = (e: Expr): Expr => {
    if (e.k === 'var') {
      const at = inline.get(e.name);
      if (at !== undefined) {
        return fresh(at);
      }
    }
    return mapExprChildren(e, sub);
  };
  // a fused guard's test is no expression the tree prints, but the contract reads it as the
  // condition it guards, so a bound read there is spelled the same way
  const body = sfn.body
    .filter((s) => !(s.k === 'assign' && inline.has(s.name)))
    .map((s) => mapFusedGuardTests(mapStmtExprs(s, sub), sub));
  return { ...sfn, locals: sfn.locals.filter((l) => !inline.has(l.name)), body };
}
