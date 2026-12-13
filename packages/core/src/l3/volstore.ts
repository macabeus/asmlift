// L3 respell variation: pin a STORE at a fixed DEVICE-REGISTER address `volatile`
// (`*(volatile s32 *)0x40000d4 = x` rather than `*(s32 *)0x40000d4 = x`).
//
// A numeric address has no declaration anywhere, so whether the original source wrote through a
// `volatile` lvalue is not derivable from the asm — the same gap l3/volatileptr.ts's header
// argues. That variation answers it for a pointer LOCAL holding the address; this one answers it
// where there is no local at all, which is the spelling a `#define REG(x) *(vu32 *)(x)` macro
// produces and the shape structure.ts leaves when the address re-materializes at each use.
//
// IT IS CODEGEN-VISIBLE, and the mechanism is one line of the compiler. agbcc's loop optimizer
// runs `load_mems` (gcc/loop.c:8877) between the invariant hoist and strength reduction; it
// PROMOTES a loop-invariant MEM into a register for the loop's duration and writes it back once
// after the exit, and it stands down on exactly two conditions (gcc/loop.c:8934):
//
//     if (MEM_VOLATILE_P (mem) || invariant_p (XEXP (mem, 0)) != 1)
//       loop_mems[i].optimize = 0;
//
// So an unpinned store to a fixed address inside a loop LEAVES THE LOOP — verified in both
// directions on synthetic:dmafill (unpinned: one store in the body, three after the `ble`, two
// pool words; pinned: four stores per iteration, four pool words). A decompiler that never spells
// the qualifier can therefore never reproduce the loop body of any function that drives a device
// register in a loop, whatever else it gets right.
//
// SEMANTICS ARE PRESERVED BY CONSTRUCTION: `volatile` only RESTRICTS what a compiler may do with
// an access; every execution of the qualified spelling is an execution of the plain one. The
// qualifier goes on the POINTEE of the deref cast, which is where C puts it and what
// backend/cfamily.ts already prints for the casts l3/inlinebase.ts mints.
//
// GATE (VOL_STORE_GATES, read once per access). THE ADMISSION RULE IS ONE: the access's WHOLE
// address must be a compile-time constant — a base that rematerializes to a numeric address plus a
// constant subscript, no `lead` — lying inside a device-register window the target declares
// (TargetDescription.capabilities.deviceRegisters); and the access must not already be qualified.
// The first three entries PARTITION the first half rather than adding to it: `inRange` is false
// when there is no window OR no constant OR the wrong constant, so ablating `no-window` or
// `non-const-address` changes no admission anywhere in the ctx space. What they buy is a refusal
// that says WHICH half is missing — "this target declares no device page" and "this address is
// IWRAM" are different facts about a row, and over the corpus they are 283 and 711 of the 1011
// refusals against `outside-window`'s 17. Nothing qualifying ⇒ decline (null), never a duplicate
// of the default.
//
// THE WINDOW IS A REACH GATE, PRICED — not a soundness one, which is why it is `sound: false`.
// A `volatile` qualifier only restricts the compiler, so widening the range can never make a
// candidate WRONG; what it would make is a claim about ordinary memory that the target denies
// (IWRAM, EWRAM, palette, VRAM and OAM are memory a source does not qualify — target.ts) and that
// the differ can only referee by luck. Measured by running the variation twice, once with the declared
// range and once with one admitting every constant address: 8 trees over 7 rows carry a
// const-address store the window excludes, and the fan moves on two of them —
// `synthetic:readarm` 6 candidates → 8 (the extra one TIES its match at 0) and
// `synthetic:fieldbase` 14 → 20 (best extra 22, losing to 0). No row's score or outcome moves
// either way. So the range buys candidate discipline and the honesty of the claim, and no match
// rests on it.
//
// WHAT THE WINDOW IS NOT: A CLAIM THAT NOTHING ELSE MAY QUALIFY ORDINARY MEMORY. `/volatile`
// (l3/volatileptr.ts) does exactly that, and a sweep over 834 corpus trees finds it qualifying an
// address outside this window on 21 (tree, local, address) pairs, 16 of them on agbcc — including
// `kleod:WritePaletteColor:agbcc` (retired 2026-09-13), then a published byte-exact MATCH whose winning source contained
// `*(volatile s32 *)50351492 = v2 + 5;` at 0x03004D84, which is IWRAM — the same minted-cast form
// this variation produces, at an address this variation's window refuses.
//
// THE TWO ARE SEPARATED BY THEIR DERIVATION AND NOT BY WHAT THEY EMIT, which is the trap in
// reading that spelling as a contradiction. `/inlinebase` alone mints no qualifier at all —
// enumerated on that row, `unsigned/inlinebase` carries zero `volatile` casts and
// `unsigned/inlinebase/volatile` carries three. The qualifier comes from `/volatile`, which put it
// on a pointer LOCAL the asm shows the compiler re-materializing rather than keeping; inlining
// then carries that codegen fact onto each cast it leaves behind. This variation runs where no such
// local ever existed, so its only input is the number — and outside a range the target has
// declared, a number supports nothing. The window is where THIS variation's evidence runs out, not
// where the target's permission does.
//
// (So the two are not foldable on the window, and the fold is not free: adopting it for `/volatile`
// would delete the WritePaletteColor spelling. `deviceVolatileClaims` in volatileptr.ts already
// unifies the COUNT side, which is the half where one answer really is enough. Nor do they
// COMPOSE over the tree's OWN locals: that pairing would qualify a function's existing pointer-local
// homes and its raw-constant stores together, and over 834 corpus trees both variations fire on ONE —
// `kleod:SetupBG3WindowOverlay:agbcc`, which neither decompiler scores — and under two DIFFERENT
// published classifications: asmlift `noncompile` (agbcc rejects its call to `m4aSoundVSyncOff`),
// m2c `declined`. A pairing whose whole reach is a row asmlift cannot compile is one a row has yet
// to demand.
//
// A variation that MINTS the locals is a different question with a different answer, and `rank.ts`
// pairs this pass with one: `/regionbase` homes the regions holding two or more direct uses of a
// device base and leaves every other spelling of the same address inline, so both qualifiers have
// something to claim in one function. `synthetic:dmascope` is that row.)
//
// WHAT THE DEFAULT TREE ALREADY PINS: the store the effect contract names as moved out of a loop
// that polls or drives a device (contracts.ts `sunkPollStore`) is spelled through
// `qualifiedAccess` in the structured tree itself (l3/pollpin.ts), so every variation inherits it
// and this one finds it `already-qualified`. Every other device store stays this variation's.
//
// SCOPE: STORES only. A device READ is a different question with a different answer — the idiom
// fold's DCE drops a use-less device load outright (synthetic:dmaback), so a read that survives to
// L3 is one whose value the function consumes, and whether THAT may be CSEd is the question
// `/reread-globals` referees as a structure variation. The price of pinning one is real and is
// measured on `synthetic:ucmp:agbcc`, a byte-exact match whose loop test READS 0x3001048: qualify
// that read and the row scores 15. This variation does not reach it — ucmp's stores go through a
// runtime address (`*(u8 *)(v1 + 0x3002000)`), so it declines there on `non-const-address`, in
// both configurations and with any window. No row demands the read spelling, and a variation with no
// inhabitant is what "earn the level" forbids.
import { type IrType, T, scalarTypeForAccess } from '../ir/types';
import { cellAddress, inRange, qualifiedBase } from './address';
import { type Expr, type SFn, type Stmt, dotBase, stmtChildren } from './ast';
import { type Gate, firstRejection } from './gates';
import { derefStrideOk } from './typing';

/** One STORE lvalue as the gates read it. */
interface AccessCtx {
  /** the target declares a device-register range at all */
  hasWindow: boolean;
  /** the access's whole address as a compile-time constant, or null */
  address: number | null;
  /** that address lies inside the declared window */
  inWindow: boolean;
  /** the lvalue already carries a `volatile` qualifier */
  qualified: boolean;
}

// One rule at three resolutions, most general first: `inRange` fails for all three reasons, so
// only `outside-window` and `already-qualified` change an admission. See the header's GATE
// paragraph — what the first two decide is the REASON a row is refused, not whether it is.
export const VOL_STORE_GATES: readonly Gate<AccessCtx>[] = [
  {
    id: 'no-window',
    why: 'a target that declares no device range has no address this variation may call volatile',
    sound: false,
    rejects: (c) => !c.hasWindow,
  },
  {
    id: 'non-const-address',
    why: 'a runtime address names no cell, so nothing here can say which object it reaches',
    sound: false,
    rejects: (c) => c.address === null,
  },
  {
    // NOT "the target denies this address may be volatile" — `/volatile` qualifies IWRAM on eleven
    // agbcc rows, one of them a published match, and it is right to: see the header's last
    // paragraph. This gate is about what THIS variation has evidence for, which is the address alone.
    id: 'outside-window',
    why: 'the address is the only evidence this variation has, and outside the window it supports nothing',
    sound: false,
    rejects: (c) => !c.inWindow,
  },
  {
    id: 'already-qualified',
    why: 'a second qualifier would nest a cast over a spelling that already asserts volatility',
    sound: false,
    rejects: (c) => c.qualified,
  },
];

/** The pointee the deref cast carries: the access's own scalar type. */
const pointee = (ix: Extract<Expr, { k: 'index' }>): IrType =>
  scalarTypeForAccess(ix.width, ix.signed, ix.float === true);

/** What the gates read about one indexed access: its cell address, and whether that address is
 *  evidence — a window to place it in, the placement itself, and whether the base already carries
 *  the qualifier. */
function accessCtx(lval: Extract<Expr, { k: 'index' }>, window: readonly [number, number] | undefined): AccessCtx {
  const address = cellAddress(lval);
  return {
    hasWindow: window !== undefined,
    address,
    inWindow: inRange(address, window),
    qualified: qualifiedBase(lval.base),
  };
}

/** The store lvalue the gates admit, rewritten — or the input unchanged. */
function qualify(lval: Expr, window: readonly [number, number] | undefined): Expr {
  if (lval.k !== 'index') {
    return lval; // a `field` lvalue is a recovered struct view, whose declaration owns volatility
  }
  const ctx = accessCtx(lval, window);
  if (firstRejection(VOL_STORE_GATES, ctx) !== null) {
    return lval;
  }
  return qualifiedAccess(lval);
}

/** An indexed access with `volatile` on the pointee of its deref cast. An existing scalar pointer
 *  cast takes the qualifier in place; a bare base gets one minted, exactly the node
 *  backend/cfamily.ts's own deref legalization would have synthesized. Also how
 *  {@link qualifiedMemoryAccess} spells an indexed access the lift marked `volatile`. */
export function qualifiedAccess(lval: Extract<Expr, { k: 'index' }>): Extract<Expr, { k: 'index' }> {
  if (qualifiedBase(lval.base)) {
    return lval;
  }
  const base: Expr =
    lval.base.k === 'cast' && lval.base.to.kind === 'ptr'
      ? { ...lval.base, volatile: true }
      : { k: 'cast', to: T.ptr(pointee(lval)), volatile: true, e: lval.base };
  return { ...lval, base };
}

/** A memory access the lift marked `volatile` (frontend/device-pins.ts), spelled through a
 *  `volatile` pointee: an indexed access by {@link qualifiedAccess}; a recovered struct member
 *  through the struct pointer it is reached by — `((volatile struct S *)0x40000B0)[ch].field_0`,
 *  `((volatile struct S *)p)->field_0` — whether that pointer is already a cast or a variable
 *  `typeOf` types as one; and a union view through the member it views. A named global — `gSym`,
 *  `gSym.field` — is returned unchanged, since its declaration owns its qualifiers. Null when the
 *  pointer the access is reached by has no type to cast it to, for the caller to refuse rather
 *  than drop the qualifier. */
export function qualifiedMemoryAccess(e: Expr, typeOf: (x: Expr) => IrType | undefined): Expr | null {
  if (e.k === 'index') {
    return qualifiedAccess(e);
  }
  if (e.k !== 'field') {
    return e;
  }
  const element = dotBase(e);
  if (element !== undefined) {
    const base = qualifiedPointer(element.base, typeOf);
    return base === null ? null : { ...e, base: { ...element, base } };
  }
  if (e.dot === true) {
    if (e.base.k !== 'field') {
      return e;
    }
    const member = qualifiedMemoryAccess(e.base, typeOf);
    return member === null ? null : { ...e, base: member };
  }
  const base = qualifiedPointer(e.base, typeOf);
  return base === null ? null : { ...e, base };
}

/** Does this access reach the object it names through a pointer cast — one the tree spells,
 *  `((struct T *)&gSym)->f`, or one the C-family printer puts on a base that does not stride the
 *  access as spelled (backend/cfamily.ts `legalizedIndexBase`), `((u16 *)&gSym)[3]` — rather than
 *  through the object's own name, element or member? The pointee of such a cast carries none of the
 *  object's declared qualifiers unless it says so itself. `typeOf` is the rendered C type the
 *  printer judges a base by. */
export function castOffDeclaration(e: Expr, typeOf: (x: Expr) => IrType | undefined): boolean {
  if (e.k === 'field') {
    // A dot member over an element prints that element's base as spelled.
    const element = dotBase(e);
    if (element !== undefined) {
      return addressCast(element.base, typeOf);
    }
    return e.dot === true ? castOffDeclaration(e.base, typeOf) : addressCast(e.base, typeOf);
  }
  if (e.k !== 'index') {
    return false;
  }
  if (addressCast(e.base, typeOf)) {
    return true;
  }
  if (e.lead !== undefined && e.lead.length > 0) {
    return false; // a multidimensional global's subscript prints its base as spelled
  }
  return !derefStrideOk(
    typeOf(e.base) ?? (e.baseElem !== undefined ? T.ptr(e.baseElem) : undefined),
    e.width,
    e.signed,
    e.float === true,
  );
}

/** Is there a cast between this address and the object it is taken from: one on it, under its
 *  arithmetic, or on the access whose element or member it is? */
const addressCast = (p: Expr, typeOf: (x: Expr) => IrType | undefined): boolean =>
  p.k === 'cast' ||
  (p.k === 'bin' && (addressCast(p.l, typeOf) || addressCast(p.r, typeOf))) ||
  ((p.k === 'index' || p.k === 'field') && castOffDeclaration(p, typeOf));

/** A pointer expression carrying `volatile` on its pointee: a pointer cast takes it in place, and
 *  any other pointer is cast to its own type with it. */
function qualifiedPointer(p: Expr, typeOf: (x: Expr) => IrType | undefined): Expr | null {
  if (qualifiedBase(p)) {
    return p;
  }
  if (p.k === 'cast' && p.to.kind === 'ptr') {
    return { ...p, volatile: true };
  }
  const t = typeOf(p);
  return t?.kind === 'ptr' ? { k: 'cast', to: t, volatile: true, e: p } : null;
}

/** How many stores this tree would qualify — the enumeration gate, so a function with no device
 *  store costs one walk and no candidate.
 *
 *  A COUNT, so the shared `stmtChildren` walk order (a switch's default at `defaultAt`, not last)
 *  cannot reach the answer. */
export function deviceStoreCount(sfn: SFn, window?: readonly [number, number]): number {
  let n = 0;
  const visit = (stmts: readonly Stmt[]): void => {
    for (const s of stmts) {
      if (s.k === 'store' && qualify(s.lval, window) !== s.lval) {
        n++;
      }
      visit(stmtChildren(s));
    }
  };
  visit(sfn.body);
  return n;
}

/** The `/vol-store` candidate, or null when no store qualifies. Read-only: returns a fresh SFn
 *  whose body is rebuilt, leaving the input untouched. */
export function volatileDeviceStores(sfn: SFn, window?: readonly [number, number]): SFn | null {
  if (deviceStoreCount(sfn, window) === 0) {
    return null;
  }
  const rewrite = (stmts: readonly Stmt[]): Stmt[] =>
    stmts.map((s): Stmt => {
      switch (s.k) {
        case 'store':
          return { ...s, lval: qualify(s.lval, window) };
        case 'if':
          return { ...s, then: rewrite(s.then), else: rewrite(s.else) };
        case 'while':
        case 'dowhile':
          return { ...s, body: rewrite(s.body) };
        case 'for':
          return { ...s, init: rewrite([s.init])[0], inc: rewrite(s.inc), body: rewrite(s.body) };
        case 'switch':
          return {
            ...s,
            cases: s.cases.map((c) => ({ ...c, body: rewrite(c.body) })),
            ...(s.default ? { default: rewrite(s.default) } : {}),
          };
        default:
          return s;
      }
    });
  return { ...sfn, body: rewrite(sfn.body) };
}
