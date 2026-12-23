// asmlift — the Target: (isa, compiler) as first-class fields. ABI + capabilities are DATA
// consumed generically by shared passes — never a target-name branch inside a shared pass
// (m2c's `arch.arch ==` leakage).
//
// What each datum drives:
//   • id               → frontend dispatch (registry.ts)
//   • compiler         → idiom gating (patternApplies) + the report
//   • argRegs / returnReg → entry-param ordering and return-value read in the frontends; argRegs
//     also says whether an ARM body's argument scan counts this target's words
//     (frontend/arm-body.ts `scansArgumentsOf`, read by frontend/callee-body.ts)
//   • capabilities.hwDivide → gates the MIPS hardware-divide decode (mips.ts), the soft-division
//     pre-recovery pass, and idiom gating; a `div` on a target declaring no divider degrades to
//     a loud opaque (exercised by packages/cli/test/matching/divmul.test.ts). `hwFloat` → idiom
//     gating only (no float pass yet).
//   • capabilities.endianness → structureOptionsFor (`littleEndian`), gating LSB-first
//     bitfield-extract recognition in the structurer.
//   • capabilities.flags → RESERVED, not yet read by any pass (PPC condition regs will).
//   • capabilities.readOnlyAddressSinks → the frame-object audit: a frame address stored to
//     one of these reached a device that only reads through it, so it does not retract `undef`.
//   • capabilities.readSourceControl → the same audit: which frame bytes beside the object that
//     device may read, so a slot it cannot reach is not refused.
//   • capabilities.blockTransferCalls → the same audit: a frame address handed to one of these
//     as its SOURCE is read as far as the call's literal control word says, and never written.
//   • capabilities.deviceRegisters → five readers, and they ask ONE question — "would a source
//     have spelled this address `volatile`" — which is a question about SPELLING and may be
//     approximate: the `/vol-store` variation's eligibility (l3/volstore.ts), rank.ts's volatility
//     tie-break between two byte-identical spellings, the first half of `/unreduce`'s
//     disjointness gate (l3/unreduce.ts), the `/homesplit` pairing's refusal to leave a device
//     READ inline where the spelling it replaces would have qualified it (l3/homesplit.ts), and the
//     device pin (frontend/device-pins.ts), which spells every access in the window `volatile`
//     in a function the frame-object audit keeps as one object, and in one it accepts object by
//     object every device read and the device stores a later store overwrites (no call between) —
//     under either policy save a read the compiler could not have made of a `volatile`
//     (`volatileReadsExtendInRegister`) — and in every other function those overwritten stores.
//     That last reader makes the answer a correctness one — agbcc deletes or hoists a plain
//     device access the machine made — so it may be approximate in ONE direction only: the
//     window must cover every register a source reaches, and covering more costs a spelling,
//     never an access.
//   • capabilities.deviceMemoryWriters → the MEMORY-MODEL question, which is a different one and
//     may NOT be approximate: "can a write to this register make the DEVICE write ordinary
//     memory". One reader — `/unreduce`'s second half. Split from `deviceRegisters` because
//     conflating them recorded a false premise (see the field's own comment).
//   • compilerBehaviors.* → mostly consumed by the structurer (threaded via StructureOptions).
//     Others are read off the target directly by a consumer that is not the structurer — among
//     them `nearBaseSpan` and `foldsConstAddrOffset` (rank.ts, L3 respell variations),
//     `reloadsLocalReread`, `narrowParamWitness` and `aggregateBoundary` (raise/pre-recovery.ts),
//     `aggregateReturn`, `largestAlignment`, `enumBytes`, `bitfieldPacking` and
//     `byValueAggregateArgWords` (aggregate.ts, for frontend/call-plan.ts — which the Thumb, MIPS
//     and PowerPC lowerings share — frontend/thumb.ts, frontend/mips.ts, frontend/ppc.ts and
//     frontend/frame-objects.ts; `enumBytes` is the structurer's too, through StructureOptions),
//     `hoistsSingleSetArm` (raise/narrowlocal.ts and raise/retsink.ts), `arrayShapeFromStride`
//     (raise/globalshape.ts, run on the LIFTED fn), `eightByteReturnScratch`
//     (frontend/thumb.ts, which reads the epilogue), `callThunks` (frontend/thumb.ts, which
//     lowers a `bl` to one as a call through its register), `farJumpRelay` (frontend/thumb.ts,
//     which declines a marked `bl` to a label outside the function's code; the far jump itself,
//     marked or not, is lowered by a proof on the text), `roundTripsDoubleLiterals`
//     (raise/floathelpers.ts, and frontend/fpu.ts `constantLiteral`), `roundTripsFloatLiterals`
//     (frontend/fpu.ts `singleLiteral`, as frontend/mips.ts lowers an `mtc1`),
//     `leavesNoUnreadFloatReturnWrite` (frontend/fpu.ts
//     `readFloatHome`, as frontend/mips.ts settles the return home),
//     `volatileReadsExtendInRegister` (frontend/device-pins.ts, and
//     raise/declared-volatile.ts through liftStamped and the offset-name pass), and
//     `keepsUnusedReads` and `discardsUnusedReadsInto` (frontend/dead-reads.ts, the second
//     gathered by frontend/ppc.ts and frontend/mips.ts as they lower a load). The
//     field names are a SUPERSET of
//     StructureOptions' — see `structureOptionsFor`.
//
// `capabilities` (HARDWARE facts) vs `compilerBehaviors` (COMPILER canonicalization decisions) are
// deliberately separate bags: a new compiler must set its behaviors EXPLICITLY instead of
// silently inheriting a universal that is really per-compiler. `coalesceLoopInit` already
// differs across targets (IDO true, agbcc/GCC false).
// This module is browser-pure by contract (no Node APIs, enforced by
// test/browser-safe.test.ts): the toolchain paths that COMPILE for these targets
// live in @asmlift/toolchains.
import { type CodegenProfile, type FlagFamily, dialectOf, parseFlags } from './codegen-flags';
import type { Op } from './ir/core';
import { PRELUDE_TYPEDEFS, type ParamType, type Prototypes, declaredWidth, spellableType } from './proto';
import {
  AGBCC_RUNTIME_HELPERS,
  IDO_RUNTIME_HELPERS,
  MIPS_GCC_RUNTIME_HELPERS,
  PPC_MWCC_RUNTIME_HELPERS,
  PPC_MWCC_SAVE_ROUTINES,
  type RegisterSaveRoutines,
  type RuntimeHelper,
} from './runtime-helpers';
import type { StaticLayout } from './structure/local-statics';
import type { StructureOptions } from './structure/structure';
import type { SwitchBoundCase } from './structure/switch-recover';
import { TrackedSettings } from './structure/tracked-settings';

/** What a compiler's OBJECT shows for a narrow declared parameter — see
 *  `compilerBehaviors.narrowParamWitness` for the compiled pair behind each value. */
export type NarrowParamWitness = 'prologue-extension' | 'home-store-and-in-place' | 'none';

/** What one transfer reads from its SOURCE, as its control bits say: the `unit` it reads in, and
 *  which way it `walk`s from the address — `fixed` re-reading one unit, `increment` upward for
 *  `bytes` when the control says how many and without end when it does not, `decrement` downward
 *  without end. Each transfer source decodes its own bit layout into this (`sourceControlRead`,
 *  `blockTransferRead`), and `sourceReach` alone turns it into frame bytes. */
export interface SourceRead {
  unit: number;
  walk: 'fixed' | 'increment' | 'decrement';
  bytes?: number;
}

/** WHERE THIS ABI CAN LEAVE A GENERAL ARGUMENT REGISTER EMPTY BELOW ONE A CALL FILLS — the two ways
 *  argument words stop filling in order, read off the facts that already place them:
 *   - `skippable`: the registers an argument aligned to 8 can skip, every odd argument word where
 *     `evenWordAlignedArgs` holds (O32 `a1`/`a3`, PowerPC `r4`/`r6`/`r8`/`r10`). Compiled on
 *     2026-10-18: `g(1, b, 3LL)` and `g(1, 3LL)` are one object on gcc2.7.2kmc, gcc2.7.2 and the
 *     three mwcc builds, `a1`/`r4` untouched under a set pair. agbcc fills every word in order
 *     (`g(1, 3LL)` is r0, r1:r2), so it has none.
 *   - `floatShadowed`: every general word a leading floating argument can leave empty. Such an
 *     argument travels in the FPU's registers and leaves the general words it counts against holding
 *     nothing (`fpu.slots: 'leading'`, O32): with `gp` unprototyped, `gp(x, 5)` of a `float x`
 *     parameter and of an `int x` one compile alike on ido7.1, gcc2.7.2kmc and gcc2.7.2 (`li a1,5`,
 *     `a0` untouched). Each of the `fpu.argRegs` slots may take a double, two words, so the first two
 *     words per slot may all hold nothing under a filled one: on O32 a0..a3. IDO 7.1 `-O2 -mips2`
 *     (compiled 2026-11-20), with `void g(double, float, int)` declared, `g(1.0, 2.0f, x)` sets
 *     $f12/$f14 and moves x into a3, a2 untouched; undeclared, the float is promoted to a double and
 *     x goes to 16(sp). A guessed callee may be one the source declared and the lift was not told of.
 *     PowerPC's floats take no general word (`'separate'`), so they leave no hole there. The set is
 *     always a prefix from the first register.
 *  Its readers are the guessed-arity gap (frontend/call-plan.ts `decideGap`, of a gap starting at the
 *  first register) and the dispatch stops (`maySkip`: the marker `ceiling` and `parked`, each of which
 *  drops every word above the register it stops at). A hole missing here is a register those stops
 *  cap at below a real argument, so they are sound only as far as this is complete. */
export function argRegisterHoles(target: Pick<TargetDescription, 'argRegs' | 'evenWordAlignedArgs' | 'fpu'>): {
  skippable: ReadonlySet<string>;
  floatShadowed: ReadonlySet<string>;
} {
  const leading = target.fpu?.slots === 'leading';
  return {
    skippable: new Set(target.evenWordAlignedArgs ? target.argRegs.filter((_, k) => k % 2 === 1) : []),
    floatShadowed: new Set(leading ? target.argRegs.slice(0, 2 * target.fpu!.argRegs.length) : []),
  };
}

/** The bytes a source read reaches from an address `off` bytes into the frame, as `[lo, hi)`
 *  relative to that address. The machine may force the address down to a unit boundary — the
 *  GBA's DMA and BIOS both do — so a 32-bit read of the halfword at [sp,#2] reads from [sp,#0],
 *  and the object below shares its unit. The frame base is at least unit-aligned, so the offset
 *  says how far down. */
export function sourceReach(read: SourceRead, off: number): { lo: number; hi: number } {
  return {
    lo: read.walk === 'decrement' ? -Infinity : 0 - (off % read.unit),
    hi: read.walk === 'increment' ? (read.bytes ?? Infinity) : read.unit,
  };
}

/** The attr raise/storesign.ts puts beside the `signed` it stamps on the load of a read-modify-write:
 *  that `signed` is the CELL's reading, not an extension the machine made. The load is a plain
 *  `ldrb`/`ldrh`, and `*(volatile s8 *)p = -2 & *(volatile s8 *)p` compiles to it too, since the
 *  store drops the extension. `readCouldBeVolatile` reads past it, and every pass that rebuilds such
 *  a load carries it (raise/arrays.ts, raise/struct-arrays.ts). */
export const RMW_CELL_SIGN = 'rmwCellSign';

/** Could the source have made this read through a `volatile` lvalue, on a compiler that behaves as
 *  `behaviors` says? Not a sign-extending narrow load where the compiler extends a qualified narrow
 *  read in a register (`volatileReadsExtendInRegister`): the qualified read is another instruction
 *  sequence. A `signed` that is a read-modify-write's cell reading (`RMW_CELL_SIGN`) is no such
 *  extension. The device pin (frontend/device-pins.ts) and the `declared` stamp
 *  (raise/declared-volatile.ts) both ask it, so the two placements read one load the same way. */
export function readCouldBeVolatile(
  behaviors: Pick<TargetDescription['compilerBehaviors'], 'volatileReadsExtendInRegister'>,
  op: Op,
): boolean {
  const width = (op.opcode === 'aload' ? op.attrs.elemSize : op.attrs.width) as number;
  const extends_ = op.attrs.signed === true && op.attrs[RMW_CELL_SIGN] !== true;
  return !(behaviors.volatileReadsExtendInRegister === true && extends_ && width < 4);
}

/** How a compiler that behaves as `behaviors` says moves a plain store out of a poll loop
 *  (`pollStoreMotion`), or undefined where it moves none at these flags: both motions are the loop
 *  pass's, which a level that keeps loop-invariant code does not run — IDO's hoist is loop-invariant
 *  motion, and agbcc's sink is `load_mems`, which gcc's loop pass runs from `-O1`
 *  (`keepsLoopInvariantReadsAt`; `-O0` keeps the store in the loop). The poll-store contract
 *  (contracts.ts `sunkPollStore`) judges a loop's stores by it, and the frame audit qualifies the
 *  stores that contract would judge (frontend/frame-objects.ts `keepAsOneObject`). */
export function pollStoreMotionAt(
  behaviors: Pick<TargetDescription['compilerBehaviors'], 'pollStoreMotion' | 'keepsLoopInvariantReads'>,
): 'sinks' | 'hoists' | undefined {
  return behaviors.keepsLoopInvariantReads === true ? undefined : behaviors.pollStoreMotion;
}

/** A device channel's source control, read off the halfword at `sink + offset` of a
 *  `readOnlyAddressSinks` register: `modes`, indexed by `(control >> modeShift) & (modes.length -
 *  1)`, is the way the source address steps per unit, null for a setting that bounds nothing; a
 *  unit is `units[1]` bytes when `wideBit` is set and `units[0]` when not. See `sourceControlRead`. */
export interface SourceControl {
  offset: number;
  modeShift: number;
  modes: readonly ('increment' | 'decrement' | 'fixed' | null)[];
  wideBit: number;
  units: readonly [number, number];
}

/** The source read one control halfword arms, or null for a mode that bounds nothing. The count
 *  lives in another register, so an incrementing read carries no `bytes`. */
export function sourceControlRead(control: SourceControl, half: number): SourceRead | null {
  const unit = control.units[(half & control.wideBit) !== 0 ? 1 : 0];
  const walk = control.modes[(half >> control.modeShift) & (control.modes.length - 1)];
  return walk === null || walk === undefined ? null : { unit, walk };
}

/** How far a block-transfer call reads through its `source` argument, decoded from the argument
 *  at `control`: `control & countMask` units, of `units[1]` bytes when `wideBit` is set and
 *  `units[0]` when not, rounded up to a multiple of `countGranule` units — or ONE unit when
 *  `fixedBit` is set, since a fill reads its source once. See `blockTransferRead`. */
export interface BlockTransferCall {
  source: number;
  control: number;
  countMask: number;
  fixedBit: number;
  wideBit: number;
  units: readonly [number, number];
  countGranule: number;
}

/** The source read a block-transfer call makes for a literal control word. */
export function blockTransferRead(call: BlockTransferCall, control: number): SourceRead {
  const unit = call.units[(control & call.wideBit) !== 0 ? 1 : 0];
  if ((control & call.fixedBit) !== 0) {
    return { unit, walk: 'fixed' };
  }
  const count = (control & call.countMask) >>> 0;
  return { unit, walk: 'increment', bytes: Math.ceil(count / call.countGranule) * call.countGranule * unit };
}

/** One precision's spelling of a float's absolute value (`TargetDescription.absoluteValue`). */
export interface AbsoluteValueSpelling {
  readonly fn: string;
  readonly returns: 32 | 64;
  /** a library function the translation unit must declare, so the lift names it only where its
   *  context does */
  readonly declared?: true;
}

export interface TargetDescription {
  id: string; // the ISA — 'armv4t' / 'mips' / 'ppc'. Selects the frontend (registry.ts).
  // The COMPILER is a first-class field distinct from the ISA (matching = deoptimize to a specific
  // compiler): two targets can share an ISA (⇒ one frontend) yet differ here — e.g. MIPS_IDO vs
  // MIPS_GCC. Consumed by pattern gating (patternApplies) and the report. (version/flags are future
  // fields, added when earned.)
  compiler: string; // 'agbcc' / 'ido' / 'gcc' / 'mwcc'
  /** `'c++'` when the build compiles its unit as C++ (mwcc `-lang=c++`/`ec++`), which is what
   *  `targetFor` reads off the flags; absent is C. A candidate is C-shaped text either way — only
   *  what the C++ front end refuses differs, and `structureOptionsFor` is where that is answered. */
  dialect?: 'c++';
  argRegs: string[];
  returnReg: string;
  /** The floating-point ABI: where a float argument and a float return travel, on a target whose
   *  frontend lifts hardware floating point (`docs/floating-point.md`). ABSENT ⇒ none is claimed, and
   *  a frontend refuses every read of its FPU file that no instruction of the function wrote.
   *
   *  `argRegs` are the float argument registers in argument order, spelled as the frontend keys
   *  them; `returnReg` the float return. `slots` is how they count against `argRegs` above, and the
   *  two ABIs here differ in kind rather than in degree — both MEASURED by compiling (below):
   *   - `'leading'` (MIPS o32): argument k is in `argRegs[k]` only while arguments 0..k are ALL
   *     floating, and it still takes integer slot k — `float f(float a, int b)` reads `$f12` and
   *     `a1`, while `float f(int a, float b)` receives `b` in `a1` and moves it over with `mtc1`.
   *   - `'separate'` (PowerPC EABI): floating arguments count on their own and take no integer
   *     slot — `float g(int *p, float b)` and `float g(float b, int *p)` are one object, `r3` and
   *     `f1` either way.
   *
   *  `calleeSaved` are the float registers a function must hand back as it found them, keyed as
   *  `argRegs` (an even register for an o32 pair): its prologue saves one to a frame slot before the
   *  body names it and restores it before it returns, which the frontends read as that save
   *  (the save model, frontend/ppc.ts and frontend/mips.ts `saveInto`) and `refuseFloatFrameSlot`
   *  (frontend/fpu.ts) tells from a float local. A float kept across a call lives in one. o32:
   *  `$f20`..`$f30`, the even halves (IDO 7.1 and gcc 2.7.2 `sdc1 $f20,K(sp)`); PowerPC EABI:
   *  `f14`..`f31` (mwcc `stfd f31,K(r1)` beside `psq_st`).
   *
   *  `callerSaved` are the float registers a callee may destroy: every one of the file that is not
   *  `calleeSaved`, the argument and return registers among them (`frontend/ssa.ts`
   *  `clobberedByCall` checks that they are). A call leaves each holding nothing the caller can name,
   *  save the return register where the callee's declaration says it returns a float there
   *  (`frontend/call-plan.ts` `plan`). Keyed as `calleeSaved` is: PowerPC EABI `f0`..`f13`; o32 the
   *  even keys `$f0`..`$f18`, each standing for its pair, so the odd half goes with it. */
  fpu?: {
    argRegs: readonly string[];
    returnReg: string;
    slots: 'leading' | 'separate';
    calleeSaved: readonly string[];
    callerSaved: readonly string[];
  };
  /** A `double` crosses a call in GENERAL argument words: the two a 64-bit argument takes wherever
   *  this target's call placement puts them, HIGH word first, so the sign and exponent are in the
   *  first word. Its readers are `proto.ts` `declaredCallArgs` (the call's layout) and
   *  `raise/floathelpers.ts` (a literal's two words). ABSENT ⇒ a declared `double` parameter states
   *  no layout and the call takes the arg-register guess.
   *
   *  IT IS AN ABI FACT BESIDE `fpu`, NOT INSTEAD OF IT. Where the words go is the frontend's 64-bit
   *  placement, which a `long long` shares; this states only that a double takes them, and their
   *  order, which a `long long` need not share. agbcc: FLOAT_WORDS_BIG_ENDIAN 1
   *  (gcc/config/arm/thumb.h:335) on a little-endian target, so the pair is not a `long long`'s
   *  naming of the same bits; FUNCTION_ARG (:632) places by word offset, FUNCTION_ARG_PARTIAL_NREGS
   *  (:636) splits a pair across r3 and the stack, FUNCTION_ARG_ADVANCE (:647) rounds to a word and
   *  PARM_BOUNDARY is 32 (:354).
   *
   *  o32 MIPS has an FPU and a double after an integer argument still takes two general words,
   *  high first, at an even word as its `long long` does (`evenWordAlignedArgs`). The MIPS targets
   *  do not state it: their frontend lays out a `long long` argument (`pairWords`), but a double
   *  in general words is a float the FPU lowering would have to move out of them, which it does not.
   *  PowerPC EABI passes a double in a float register that takes no general word
   *  (`fpu.slots: 'separate'`), so it has none to state. */
  doubleArgWords?: 'high-first';
  /** AN ARGUMENT ALIGNED TO 8 STARTS AT AN EVEN ARGUMENT WORD, and the word it skips is left empty:
   *  a `long long`, a `double` in general words, and a struct passed by value whose alignment is 8,
   *  alike. `proto.ts` `wordsOf` counts the skipped word, and `aggregate.ts` `byValueCallArgs` reads
   *  the same count to place a struct. O32, compiled on ido7.1, gcc2.7.2kmc and gcc2.7.2:
   *  `takeLL(1, 0x200000003LL)` and `takeD(1, 2.5)` set `a0` and `a2:a3` with `a1` unset, and so does
   *  `takeL(s32 k, struct L { long long v; } l)`; at word 0 each is `a0:a1`. mwcc's PowerPC EABI aligns
   *  a `long long` the same way (its doubles take no general word, and a struct passed by value is
   *  passed by address). ABSENT ⇒ every argument takes the next free word: agbcc (the note at
   *  `wordsOf`). */
  evenWordAlignedArgs?: true;
  /** A 64-BIT INTEGER IN A REGISTER PAIR: which word the first register of a pair holds, and the
   *  pair a 64-bit result comes back in, first register first. The first register of an argument
   *  pair is the lower-numbered one (`argRegs[k]` before `argRegs[k + 1]`), at an even word where
   *  `evenWordAlignedArgs` holds.
   *
   *  THE ORDER IS THE ABI'S, AND PAIRING THE HALVES THE OTHER WAY ROUND PRINTS A DIFFERENT VALUE.
   *  agbcc (little-endian AAPCS): the LOW word first, `r0:r1` for a result. O32 MIPS and the PowerPC
   *  EABI (big-endian): the HIGH word first — `v0` holds the high word of a result and `v1` the low
   *  one, `r3` the high and `r4` the low, and an argument pair `a0:a1` / `r3:r4` likewise. The
   *  synthetic `lladd` row (`return a + b;` over two `long long`s) compiles to `addu v1,a1,a3;
   *  sltu t0,v1,a3; addu v0,a0,a2; addu v0,v0,t0` on gcc2.7.2kmc (ido7.1 adds the carry first), and
   *  to `addc r4,r4,r6; adde r3,r3,r5` on mwcc 2.4.2: the carry leaves the second register of each
   *  pair. ABSENT ⇒ no frontend of this target builds a pair (`frontend/call-plan.ts`
   *  `CallLowering.pairs`). */
  pairWords?: { order: 'low-first' | 'high-first'; returnRegs: readonly [string, string] };
  /** Registers this ABI does NOT pass arguments in — half of what makes a def-less live-in read an
   *  uninitialised local rather than an argument. The other half is a measurement the FRONTEND
   *  owes (did this function save the register), and the rule that combines them is in
   *  frontend/ssa.ts (LiveInModel.uninitRegs). Thumb and PPC state it and measure the save half
   *  from their prologues (Thumb `savedRegs`, PPC and MIPS `prologueSavedRegs`). ABSENT ⇒ no register
   *  partition is claimed.
   *
   *  It must be DISJOINT from `argRegs`, and the frontend hands both to the builder so that is
   *  checked rather than trusted (`checkedLiveInModel`): a spelling that lands in both lists used
   *  to delete a parameter and emit `uninit_<reg>` in its place, silently. */
  nonArgRegs?: readonly string[];
  /** Of `nonArgRegs`, the ones this ABI does NOT require a callee to preserve — so the compiler may
   *  home a local in one with no prologue save at all, and the save half of the rule above does not
   *  apply to it. AAPCS's `ip` is the whole set on Thumb, and agbcc really does use it that way;
   *  on PPC it is `r0`, `r11` and `r12`, where mwcc homes a leaf's uninitialised locals (PPC_MWCC).
   *
   *  UNDER-stating this list only makes the classification stricter: an unlisted register whose save
   *  the frontend cannot find is read as one the callee must preserve, and a read of it before any
   *  write refuses (frontend/ssa.ts `LiveInModel.unsavedCalleeSavedRegs`). OVER-stating it is the
   *  unsound direction — a callee-saved register listed here is classified with no evidence at all,
   *  which is the defect the save half exists to close. Every entry must appear in `nonArgRegs`;
   *  the frontend refuses a target where one does not. */
  scratchRegs?: readonly string[];
  /** Of `scratchRegs`, the ones something outside the C calling convention hands an input in. On
   *  PPC that is mwcc's RUNTIME: its register save routines take their frame address in r11
   *  (`addi r11,r1,N; bl _savegpr_NN`, and `_savegpr_31` is `stw r31,-4(r11); blr`), and
   *  `__ptmf_scall` takes its member-function pointer in r12 (`lwz r0,0(r12)`). On O32 it is
   *  hand-written asm, and every scratch register (`O32_SCRATCH_REGS`). Asm that reads one of these
   *  first is being handed a value, not reading an uninitialised local.
   *
   *  What separates the two is MEASURED on 2.4.2 and 2.3.3: the uninitialised local the compiler
   *  homes in r11 or r12 is assigned on SOME path (`uninit_r12`: `if (s) { x = a*b; ... }`), so its
   *  entry value meets that definition at a join. A def-less read of one of these registers whose
   *  entry value no join meets with a definition of its own refuses (frontend/ssa.ts
   *  `LiveInModel.hiddenInputRegs`). r0 is not
   *  listed: the same compilers read a never-assigned local straight out of r0 (`int x; return x +
   *  a;` is `add r3,r0,r3`), and the runtime passes nothing there.
   *
   *  Every entry must appear in `scratchRegs`; the frontend refuses a target where one does not. */
  hiddenInputRegs?: readonly string[];
  /** FILE-SCOPE GLOBAL REGISTER VARIABLES this compiler accepts (`register T g __asm__("r8");`):
   *  each callee-saved register a translation unit may bind a global to, keyed by its disassembly
   *  spelling and valued by the name `__asm__` takes. gcc's `globalize_reg` (agbcc regclass.c
   *  :587-611) makes such a register fixed and call-used, so no prologue saves it: a callee-saved
   *  register a function reads before writing, or writes, WITHOUT saving it is one of these, and
   *  the lift reads and writes it as that global (frontend/ssa.ts `LiveInModel.globalRegs`).
   *  `contiguous` is the order a compiler that declares them only as a contiguous run requires
   *  them in: declaring one declares every register before it. ABSENT ⇒ the compiler has no
   *  spelling for one, and such a read or write refuses (`unsavedCalleeSavedRegs`). */
  globalRegisterVariables?: { regs: Readonly<Record<string, string>>; contiguous?: readonly string[] };
  /** How this compiler's C spells a float's ABSOLUTE VALUE (the IR's `fabs`) in each precision: the
   *  intrinsic it compiles to its FPU's absolute-value instruction with no call. C has no operator
   *  for it, and `x < 0 ? -x : x` is none (a negative zero and a NaN keep their sign, and every
   *  compiler here compiles it to a compare and a negation), so ABSENT ⇒ the instruction refuses
   *  where a frontend decodes it. Compiled, each at its canonical flags:
   *   - mwcc: `__fabsf(x)` is `fabs` alone and `__fabs(x)` returns a double, so `(float)__fabs(x)` is
   *     `fabs; frsp`.
   *   - gcc 2.7.2 and KMC: `__builtin_fabs` returns a double, and `(float)__builtin_fabs(x)` of a
   *     float is `abs.s` alone, which `-fno-builtin` (KMC) does not turn off; a bare `fabs` is a
   *     call there.
   *   - IDO 7.1: no builtin (`__builtin_fabs` is an undeclared call); `fabsf` and `fabs` are
   *     `abs.s`/`abs.d` only under math.h's `#pragma intrinsic`, so each is spelled only where the
   *     function's context DECLARES it (`declared`), and compiles to the library call where the
   *     pragma is missing, the same value.
   *  `returns` is the precision the intrinsic computes in and returns; one wider than the value is
   *  cast back (l3: `(float)__builtin_fabs(x)`). */
  absoluteValue?: {
    readonly f32: AbsoluteValueSpelling;
    readonly f64: AbsoluteValueSpelling;
    /** The NEGATED absolute value's own intrinsic, of either precision (PowerPC `fnabs`): mwcc's
     *  `__fnabs`, a double, where `-__fabs(x)` compiles to `fabs; fneg`. Absent, `fnabs` refuses. */
    readonly negated?: AbsoluteValueSpelling;
  };
  /** Registers a CALL destroys: after one, they hold whatever the callee left there, and no value
   *  this function computed. The frontends hand this to the SSA builder so a read of one past a
   *  call refuses instead of resolving to the pre-call definition (frontend/ssa.ts).
   *
   *  REQUIRED, unlike its two neighbours above, and the asymmetry is the point. An absent
   *  `nonArgRegs` claims no partition, which only makes classification stricter; an absent
   *  `scratchRegs` under-states a set whose own comment says under-stating is safe. An absent
   *  caller-saved list takes the UNSOUND direction — nothing refuses, so a destroyed register keeps
   *  resolving to a value the callee overwrote, silently and with exit 0. A channel whose omission
   *  is unsound is a required argument, so that forgetting it is a type error.
   *
   *  `argRegs` must be a SUBSET of it — a register the caller passes arguments in is by
   *  construction one the callee may destroy — and `clobberedByCall` (frontend/ssa.ts) checks that
   *  rather than trusting it, the way `checkedLiveInModel` checks the register partition. */
  callerSaved: readonly string[];
  /** Registers the ABI reserves to the kernel, which an exception handler may overwrite between ANY
   *  two instructions (O32's `k0`/`k1`), so no value written to one is proved to be there when it is
   *  read. A read of one refuses, and the return proof never counts one as holding the return
   *  address (frontend/mips.ts). Only hand-written asm names them. Absent on an ABI that reserves
   *  none. */
  kernelRegs?: readonly string[];
  /** The COMPILER RUNTIME HELPERS this compiler's codegen calls, and what each computes
   *  (runtime-helpers.ts). A compiler fact, which is why it lives here and not in `proto.ts`: that
   *  file holds signatures fixed by the C STANDARD, and a helper name is fixed by a runtime
   *  library — agbcc calls `__muldi3`, CodeWarrior `__div2i`, IDO `__ll_mul`.
   *
   *  ABSENT ⇒ no helper is recognised AND none is refused, so every such call stays an ordinary
   *  call with its arguments guessed and the backend spells it. That is the UNMEASURED direction,
   *  not the safe one: re-emitting a compiler's own runtime call is the one failure that MATCHES,
   *  because a compiler handed `__div2i(a, b)` emits the `bl __div2i` the row was lifted from
   *  (`raise/widehelpers.ts` states this at the refusal it exists to make). Absence is still the
   *  right default, because a name outside the table cannot be told from a project's own
   *  `__`-prefixed function by spelling — but it buys nothing on a target whose runtime has simply
   *  not been enumerated. */
  runtimeHelpers?: Readonly<Record<string, RuntimeHelper>>;
  /** The runtime's OUT-OF-LINE REGISTER SAVE ROUTINES (runtime-helpers.ts `RegisterSaveRoutines`).
   *  ABSENT ⇒ none is recognised: a `bl` to one is an ordinary call, and the frame address it would
   *  have consumed is the stack pointer read as data, which refuses. */
  registerSaveRoutines?: RegisterSaveRoutines;
  // HARDWARE / ISA facts — independent of the compiler.
  capabilities: {
    endianness: 'little' | 'big'; // consumed by structureOptionsFor (bitfield extract recognition is LSB-first)
    hwDivide: boolean; // consumed by patternApplies (idiom gating)
    hwFloat: boolean; // consumed by patternApplies (idiom gating)
    flags: boolean; // RESERVED — no pass reads it yet (PPC condition regs will)
    // Addresses a device reads an object THROUGH. A frame address stored to one of these is handed
    // over as a transfer SOURCE, and two facts together are what make that safe to model: the
    // device only ever reads from it, and the register is WRITE-ONLY, so nobody can read the
    // address back out and turn it into a destination. The only code that can name the frame is
    // therefore this function's own, which the frame-object audit walks.
    //
    // Hardware, so it belongs here — `endianness` above is a board fact rather than an ISA one too
    // (ARMv4T is bi-endian). ABSENT ⇒ every escape is assumed to write, which is the safe
    // direction and what every other target gets.
    readOnlyAddressSinks?: readonly number[];
    // HOW FAR a device reads from the address a `readOnlyAddressSinks` register was handed, read
    // off the control halfword at `sink + offset` (`SourceControl`). A fixed source re-reads one
    // unit — the unit-aligned one holding the address, since the device may drop its low bits — so
    // the frame bytes outside that unit are provably not read.
    // ABSENT ⇒ the read is unbounded in both directions, the safe direction.
    readSourceControl?: SourceControl;
    // The device-register window, `[start, end)`. A cell in it changes under the program's feet,
    // so a source that touched one all but certainly declared it `volatile`. Its readers all ask
    // the same SPELLING question — "would a source have written `volatile` here" — and the file
    // header's ledger names them and what each does with the answer. All but one leave the
    // decision to the differ: which cells a source qualified is not derivable from the asm, so
    // both spellings are enumerated and the differ referees. The device pin decides, because
    // there the plain spelling recompiles to a different program; that is why the window has to
    // cover every register. ABSENT ⇒ the variation declines everywhere and the tie-break
    // has no preference, which is the neutral direction — outside a declared window the qualifier
    // is a claim about ordinary memory that the target does not support.
    //
    // IT IS NOT A MEMORY-MODEL CLAIM, and reading it as one is how a false premise got recorded
    // in four places (`deviceMemoryWriters` below carries the correction). Approximating the
    // range costs a candidate; approximating the memory model costs a wrong answer.
    deviceRegisters?: readonly [number, number];
    // Byte ranges, `[start, end)`, whose WRITE can make the DEVICE write ordinary memory. The
    // separate, stronger claim: `deviceRegisters` says a cell is not an object a source declares,
    // which is true and says nothing about what the DEVICE then does. A DMA controller reads a
    // control word and writes memory on the program's behalf, so a loop whose every write is a
    // "device register" write can still rewrite any cell — including one a moved read reads.
    //
    // GBA: the four DMA channel CONTROL halfwords (DMAnCNT_H). Bit 15 is the channel enable, and
    // writing it with the bit set starts the transfer immediately; the other three registers of a
    // channel (SAD, DAD, CNT_L) only stage it — which is the same split `readOnlyAddressSinks`
    // above already reasons about from the source side. A store is a trigger when its BYTE RANGE
    // touches one of these, so the 32-bit `DMA3CNT` write every GBA DMA macro ends with
    // (`*(vu32 *)0x040000DC = 0x84000020`) is one, and a halfword write to `DMA3CNT_L` is not.
    //
    // ABSENT ⇒ the target claims nothing, and the one reader treats EVERY device write as a
    // possible memory write — the conservative direction, and what every non-GBA target takes.
    deviceMemoryWriters?: readonly (readonly [number, number])[];
    // CALLS that only READ through one argument, as far as a control argument says — a platform's
    // block-transfer services, bound to a name by the SDK's own stubs. The frame-object audit is
    // the reader: a frame address handed to one as its `source`, with a literal control word,
    // reaches the bytes `blockTransferRead` decodes and is not an address anything writes through.
    // The destination needs no entry, since a frame address handed over anywhere else keeps
    // escaping as one a callee may write through.
    //
    // ABSENT, or a callee it does not name ⇒ an address handed to a callee may be read and written
    // without bound, the safe direction.
    blockTransferCalls?: Readonly<Record<string, BlockTransferCall>>;
  };
  // COMPILER BEHAVIORS — the specific compiler's canonicalization decisions, distinct from
  // hardware `capabilities`. Mostly consumed by the structurer (threaded through StructureOptions);
  // the exceptions are listed at the top of this file and each says so at its own field.
  compilerBehaviors: CompilerBehaviors;
}

/** THE COMPILER BEHAVIORS, one interface per concern; `CompilerBehaviors` is their intersection, so every field stays
 *  flat on `TargetDescription.compilerBehaviors` and no reader names a group. A field is in exactly one group, and
 *  within a group the fields keep the order they had in the one flat bag. */
export type CompilerBehaviors = ControlFlowBehaviors &
  FrameLayoutBehaviors &
  CallBehaviors &
  LoadBehaviors &
  SpellingBehaviors &
  AggregateLayoutBehaviors;

/** How the compiler lays out CONTROL FLOW: loops, branch sense, the copies at a CFG edge, switch dispatch, and the
 *  tails before a return. Mostly read by the structurer and switch recovery, and by the return-tail chooser
 *  (pipeline.ts `structureReturnTailReading`). */
export interface ControlFlowBehaviors {
  // When a loop induction variable's initial value comes from an argument register, some
  // compilers keep mutating that register across the loop (coalesce → no init copy); others
  // copy to a fresh local. IDO -O2 and KMC GCC -O2 reuse the arg register (true); agbcc
  // allocates fresh (false).
  coalesceLoopInit?: boolean;
  // A counted loop written top-tested (`for (i = lo; i < p->n; i++)`, `while`) compiles to other code
  // than the same loop written as a guarded `do-while` (`if (lo < p->n) do { .. } while (++i < p->n);`),
  // so the structurer may offer the top-tested reading of a guarded loop (structure.ts
  // `readGuardedLoopsAsFor`, rank.ts `/top-test`). COMPILED, four shapes, for against guarded
  // do-while, objdump lines between the pair: a pointer-member bound with a multi-block body differs
  // on agbcc (10), KMC (10), gcc 2.7.2 (14) and mwcc_242_81 (25); a global bound differs on gcc 2.7.2
  // (3) and mwcc (45); a parameter bound on agbcc (26) and mwcc (47). IDO 7.1 compiles all four
  // pairs byte-identical, and leaves it off: the variation would add candidates the differ cannot
  // tell apart. Absent ⇒ false.
  topTestedLoopsDiffer?: boolean;
  // Divergent-if (both arms terminate, no join): reproduce the source branch DIRECTION by
  // emitting the forward-branch-on-negated-condition (taken arm as `else`). IDO/MIPS preserves
  // source direction so this must be on to be byte-exact; agbcc/GCC canonicalize either way so
  // true is a safe default there. A compiler that inverts branch canonicalization sets it
  // false. Absent ⇒ true; a compiler opts OUT. It carries the JOINED case with it:
  // `TrackedValues.negateJoinedBranchSense` defaults to this value, so the first compiler that
  // preserves divergent sense and inverts joined sense splits them by promoting that option to a
  // field here — never by an `arch ==` branch in the structurer.
  preserveDivergentBranchSense?: boolean;
  // Order the parallel-copy assignments at a CFG edge by the order the PREDECESSOR WROTE THEIR
  // DESTINATIONS — the frontend's own measurement (ir/core.ts `WriteOrder`), falling back to a
  // def-position proxy on a predecessor no frontend measured. Not "computation order": a
  // destination written with a value defined elsewhere is a plain register copy, and it ranks by
  // where that copy sits, not by where its value was computed. Uniform (true) across all current
  // compilers; absent ⇒ true, and a compiler that opts OUT turns the sort off entirely and emits
  // in source/param order. WHICH order a measured edge takes is not this flag's question and
  // cannot be: the benchmark has rows on both sides inside one compiler (mwcc), so that decision is
  // refereed per row by `/copy-defpos` (rank.ts), never declared per compiler here.
  orderArgCopiesByWriteOrder?: boolean;
  // Regime-A switch recovery: accept an `x != K` test as a case (the EQUAL side is the case
  // body). GCC freely emits `!=`; IDO prefers `==`/`<`. Absent ⇒ true (permissive); the
  // decline path keeps recovery sound either way.
  switchAllowsNeqCase?: boolean;
  // The compiler collapses `if (…) x = a; else x = b;` into `x = b; if (…) x = a;` when both
  // arms are ONE speculatable SET — gcc 2.x's `jump_optimize` (`gcc/jump.c:443-445`, guard at
  // `:471-502`). Absent ⇒ false, and every clause below never admits. `structureOptionsFor`
  // spreads it onto StructureOptions like every other field here, but NO structurer code reads
  // it: both readers are raising passes, threaded from their driver's own `target`.
  //
  // TWO READERS, ONE FACT, BOTH READING IT BACKWARDS. One field rather than one per reader,
  // because a second boolean for the same guard lets a round that measures another compiler's
  // `jump_optimize` set one and leave the other false, with both comments reading as
  // authoritative.
  //
  //   • raise/narrowlocal.ts's `edge-extends`: a diamond this compiler would have collapsed and
  //     did NOT is evidence the source DECLARED the local narrow, because `gcc/thumb.h:344`
  //     PROMOTE_MODE expands a narrow-declared assignment past one SET.
  //   • raise/retsink.ts's `compiler-hoists-single-set-arm`: a merge-variable select whose arms
  //     this guard would have collapsed never comes back as a diamond, so a TARGET holding one
  //     was written with early returns and its returns should be sunk.
  //
  // Set on agbcc, where the 2x2 in raise/narrowlocal.ts's header was compiled and scored and
  // where retsink's seven-function spelling pair was compiled and committed
  // (`packages/core/test/corpus/agbcc-select-{merge,early}.s`). NOT set on MIPS_GCC despite it
  // being the same compiler family: nothing has measured the pair there, the clause reaches 0 of
  // its benchmark rows on either reader, and `docs/level-tower.md`'s rule for an unmeasured
  // compiler behavior is to claim nothing. The evidence a future round needs is one run of
  // `scripts/regen-select-spelling-probes.ts` retargeted at the compiler in question.
  hoistsSingleSetArm?: boolean;
  // How this compiler marks a BRANCH it had to spell as a call: a `bl <label>` whose line carries
  // a comment matching `comment` (tested against the text from its `@` to the end of the line) is
  // its relay to that label of the same function, not a call. The Thumb frontend lowers it to `b`
  // behind a proof on the function's own text that the lr it writes is never read
  // (`lowerFarJumpRelays`) — the compiler pushes lr in every function with one, so every compiled
  // relay passes — and declines a marked `bl` that targets no code label of the function.
  //
  // The mark is not what makes the lowering sound: an unmarked `bl` to a code label of the
  // function (a disassembly carries no comment) is lowered behind the same proof. ABSENT ⇒ every
  // comment is dropped, and such a `bl` is read by that shape alone.
  //
  // So this field decides ONE outcome besides a decline's wording: a marked `bl` to a label that
  // is not a code label of this function declines, because the mark says it is a branch, where
  // the same `bl` unmarked keeps the call reading (`bl _X` lifts as `_X(...)`).
  farJumpRelay?: { readonly comment: RegExp };
  // Regime-A switch recovery: accept a RELATIONAL test as a case where the scrutinee values that
  // can reach it — narrowed by the tests above it — leave exactly one on a side this compiler's
  // dispatch lands a case body on: `'taken'` for its BRANCH only, `'either'` for both sides
  // (structure/switch-recover.ts, the note at `Ranges`).
  //
  // One mechanism on both compilers that declare it: a binary-search dispatch stops testing a
  // value once the tests above have narrowed it to one. agbcc's `emit_case_nodes` jumps straight to
  // `node->left->code_label` on LT once `node_is_bounded (node->left)` holds, so
  // `switch (x) { case 1: … case 2: … case 3: … case 4: … case 5: … case 1000: … case 2000: … }`
  // pins `case 3` with `cmp r1, #2; bgt` under `x < 4`, `x != 2` (`corpus/agbcc-swpathbound.s`),
  // and an unsigned switch's `case 0` with `cmp r0, #1; bcc`, which pins it at the end of the
  // domain whatever came first. mwcc's `switch (x) { case 0: … case 1: … default: … }` is
  // `cmpwi r3,1; beq- case1; bge- default; cmpwi r3,0; bge- case0; b default`, where `x >= 0` is
  // `case 0` only because `x != 1` and `x < 1` came first (`corpus/mwcc-swdispatch.asm`).
  //
  // THE SIDES DIFFER, and each is read off its own compiler. Every jump in `emit_case_nodes` that
  // lands on a case body is its test's BRANCH, while the fall-through always continues into more
  // dispatch, and none of 3176 generated agbcc dispatches lands a body on a fall side — so agbcc
  // is `'taken'`. mwcc lands one on either: `synthetic:sw_ret:mwcc_242_81` pins `case 3` on the
  // FALL side (`cmpwi r3,4; bge- default; b case3` under `x > 2`, `x != 2`), so mwcc is
  // `'either'`.
  //
  // A DEFAULT rather than a candidate variation because each declaring compiler's other producer
  // of the same test is told apart by its LAYOUT. An if/else-if ladder written with relational
  // tests pins values by its path just the same (`if (x >= 4) { if (x < 5) … } else if (x >= 3)
  // …` pins 4 and 3) but puts a body between two tests, where the dispatch puts every test above
  // every body — so this reading needs `switchRequiresFrontLoadedTests` beside it, and both
  // declaring compilers declare that too (`corpus/mwcc-sw{dispatch,ladder,relladder,relnest}.asm`
  // from `corpus/probe-mwcc-sw*.c`, regenerated by `scripts/regen-switch-spelling-probes.ts`). On
  // agbcc the unsigned endpoint has no ladder at all: -O2 fold-const rewrites `x < 1u` into
  // `cmp r0, #0 / bne` before codegen. All three builds PPC_MWCC serves emit the dispatch
  // identically at -O4,p and at -O0,p (`packages/cli/test/matching/ppc-compiler-behaviors.test.ts`).
  //
  // Absent ⇒ every relational test navigates, and inheriting it would be wrong rather than merely
  // unmeasured: on the MIPS lanes `sltiu rd, rs, 1` is the ordinary spelling of `!x`, and it lifts
  // to `icmp_ult rs, 1` with no equality fold anywhere — the identical IR shape, from a producer
  // that is not a dispatch. Each compiler opts in on its own dispatch's evidence.
  switchBoundCase?: SwitchBoundCase;
  // Switch recovery: emit the case arms in the order the ASSEMBLY lays their bodies out, rather
  // than sorted by ascending case value. True claims the compiler emits case bodies as it walks
  // the arms and never MOVES one afterwards — neither reordering basic blocks nor scheduling
  // across them. agbcc declares it from its own sources: `stmt.c` expand_end_case takes
  // `before_case = get_last_insn()` AFTER the bodies are expanded in source order and its closing
  // `reorder_insns` moves only the DISPATCH in front of them, and the Makefile's SRCS compiles
  // neither sched.c nor reorg.c. SCOPE — SRCS does compile jump.c, whose cross-jump merges two
  // identical arm bodies into ONE block, so a merged pair's own order is gone from the asm; that
  // surfaces as two case values sharing a body, which switch-recover.ts ties by ascending value.
  // Absent ⇒ ascending case value, where ido/kmc-gcc/mwcc sit. ido and kmc-gcc have a scheduler
  // and have not been put through that evidence. mwcc_242_81 HAS been, on two compiled pairs, and
  // lays the bodies in source order: `synthetic:sw_defmid` with `default:` between two cases, and
  // a three-case switch whose first case is a `beqlr`. What keeps it from declaring the reading is
  // its FRONTEND: frontend/ppc.ts appends every conditional-return block after all the real ones,
  // so such an arm sorts last whatever its address (switch-recover.ts, at `layoutIndex`). Placing
  // those blocks at their branch's address is the prerequisite, and a declaration after it owes
  // its own pairs. A compiler opts in on its own, never by inheriting.
  switchArmsFollowLayout?: boolean;
  // Switch recovery: DECLINE a comparison tree whose own layout INTERLEAVES a test block with a
  // case body, on the reading that the source wrote an if/else-if LADDER there. True claims the
  // compiler emits a source `switch`'s whole dispatch AHEAD of every arm body — the same
  // `expand_end_case` closing `reorder_insns` `switchArmsFollowLayout` is read off, used for the
  // other half of what it does — while a ladder's tests stay above their own bodies.
  //
  // IT NEEDS HALF OF `switchArmsFollowLayout`'s PREMISE, AND THE IMPLICATION RUNS ONE WAY ONLY.
  // That flag PLACES the arms and so needs the whole no-reordering claim (nothing moved a block
  // at all); this one only asks whether any BODY sits above a test, so a compiler that moves
  // instructions, fills delay slots, or reorders within a block can still declare it. A compiler
  // that declares the PLACING one has therefore already said what this one needs — never the
  // converse. `MIPS_GCC` is the standing counterexample to the converse: it declares this flag on
  // its own pairs (below) and deliberately does NOT declare `switchArmsFollowLayout`, because it
  // has a scheduler. Declaring this one is not evidence for that one.
  //
  // agbcc declares it, and its own pair of objects says the reading is not vacuous: at agbcc's
  // canonical flags the same two-case body is 20 bytes (0x14, ten Thumb instructions)
  // written either way and is a DIFFERENT object — the `switch` emits `cmp #0x1e; beq` then
  // `cmp #0x64; bne` before either body, sorted ascending and so in the reverse of the written
  // order; the ladder emits `cmp #0x64; bne` directly above its own body and reaches `cmp #0x1e`
  // only after it. The pair is committed: `corpus/agbcc-sw{frontload,ladder}.s` from
  // `corpus/probe-agbcc-sw{frontload,ladder}.c`, regenerated by
  // `scripts/regen-switch-spelling-probes.ts`, asserted in switch-arms.test.ts.
  //
  // mwcc declares it on its own objects: its `switch` dispatch puts every test above every body,
  // and a ladder written with relational tests puts a body between two of them
  // (`corpus/mwcc-sw{dispatch,relladder,relnest}.asm`, the note at `switchBoundCase`).
  //
  // Absent ⇒ every recoverable tree is still spelled `switch`, which is where ido sits: it has a
  // scheduler that may move a body above a test, and it has not been put through the pair.
  // A compiler opts in on its own compiled evidence, never by inheriting — and where one
  // description serves two toolchains (`MIPS_GCC`), each toolchain owes its own pair, because the
  // field cannot distinguish them (the KEYED BY DESCRIPTION note at `spillSlotOrder`).
  switchRequiresFrontLoadedTests?: boolean;
  // DOES THE COMPILER CROSS-JUMP RETURN TAILS? Where two arms end in the same code before the
  // same return, does it keep ONE copy and jump the other arm into it? Where it does, the source
  // may have written the tail into every arm (`h(10, 0); return;` in each) and the object still
  // holds it once. So a join in the CFG is no evidence the source wrote one. What tells the two
  // spellings apart is where the surviving copy sits, and which arms became one block. Read by
  // the return-tail chooser (pipeline.ts `structureReturnTailReading`): it publishes the copies
  // where the target's layout shows that merge (structure/cross-jumped-tail.ts), and never reads
  // the layout where this is absent.
  //
  // gcc 2.x's jump2 pass does it: jump.c, in the `JUMP_CROSS_JUMP` run of `jump_optimize` that
  // toplev.c makes at `optimize > 0`.
  //   - An unconditional jump is first cross-jumped into the code before its own target label
  //     (`find_cross_jump (insn, JUMP_LABEL (insn), 1)`).
  //   - Only then is it tried against the other jumps to that label, and that search runs only
  //     `if (INSN_UID (JUMP_LABEL (insn)) < max_uid)`.
  //   - `do_cross_jump` keeps the LATER copy and jumps to a label before it. `get_label_before`
  //     creates that label, so a jump already redirected is never searched for siblings again.
  // So the copies spelling leaves three shapes in the object (structure/cross-jumped-tail.ts):
  //   - an arm that does not use the tail stays laid out after the surviving copy, and that copy
  //     ends in a jump over it;
  //   - identical arm bodies stay separate blocks, where the join's one original label would have
  //     merged them;
  //   - `find_cross_jump` compares backward and stops at the first pair that differs, so a call
  //     the tail opens with can be cut from the argument setup each arm keeps.
  // MEASURED on two probe pairs, `corpus/probe-rettail-{pa,pb}-{copies,join}.c`: a three-arm `if`
  // and a seven-case `switch`. Each is compiled at each toolchain's canonical flags by
  // `scripts/regen-rettail-probes.ts`, and cross-jumped-tail.test.ts reads the objects:
  //   - agbcc: the `pa` copies keep the tail mid-construct, ending in `b`, with the else arm laid
  //     out after it. The `pb` copies hold the tail's store ONCE, in six case bodies; the join
  //     has three bodies.
  //   - gcc2.7.2 (-O1) and gcc2.7.2kmc (-O2): `pb` is the same, one store, six bodies against
  //     three. The `pa` copies and join compile byte-identical, because the fall-through arm's
  //     call merged too.
  //   - ido7.1 and mwcc_242_81: NO. The `pb` copies keep all seven stores, each before its own
  //     return, and the `pa` copies keep three calls.
  // So `true` on ARMV4T_AGBCC and on MIPS_GCC. Each toolchain MIPS_GCC serves owes its own pair
  // (the KEYED BY DESCRIPTION note at `spillSlotOrder`), and both are committed. ABSENT means no
  // such merge: the chooser's size bound alone decides. mwcc_233_163n and mwcc_247_107 are
  // unprobed, and PPC_MWCC claims nothing for them. Read only where the join is the default
  // (`joinPastReturnsByDefault`), which both descriptions declaring this field leave out, so the
  // marks decide no shipped default; the probe pairs still pin each one.
  crossJumpsReturnTails?: boolean;
  // DOES THE COMPILER FOLD THE CONSTANT A BRANCH PROVED INTO A RETURN ON THE BRANCH'S TAKEN EDGE?
  // After `if (x == 0)`, a `return x` the jump reaches is `return 0` where it does. gcc 2.x's cse
  // records the branch's equivalence on the NOT-taken edge of every jump (`record_jump_equiv
  // (insn, 0)`, cse.c:7597), and on the taken edge only along a path it follows (`record_jump_equiv
  // (insn, 1)`, cse.c:8545). It follows one only under -fcse-follow-jumps, which toplev.c:3606-3607
  // sets at `optimize >= 2` (-fcse-skip-blocks skips a block without recording the edge:
  // `cseFollowsJumpsUnder`). (Line numbers are agbcc's gcc 2.9 tree; for
  // 2.7.2 the probe below is the evidence.) So where this is `false`, a return of the tested value
  // left UNFOLDED in the object was the jump-target arm of its branch in the source: an `else`.
  // The join past early returns spells it `if (x == 0) return x;`, the then arm, which folds.
  // Read by the return-tail chooser (pipeline.ts `structureReturnTailReading`), which publishes the
  // copies at such a return (structure/unfolded-branch-constant.ts), and only where the join is
  // the default (`joinPastReturnsByDefault`), which MIPS_GCC, the one description declaring this
  // field, leaves out: so it decides no shipped default, and the probes below still pin it.
  // `false` only by the flags (`targetFor`), never declared.
  //
  // MEASURED on the probe pair `corpus/probe-rettail-pg-{copies,join}.c`, the `return gB` after a
  // `gB` tested against 0, compiled by scripts/regen-rettail-probes.ts. The `beqz`'s delay slot:
  //   - gcc2.7.2 at -O1 (canonical): copies `nop`, join `move v0,zero`. With the arms of the
  //     copies flipped (the return the then arm), and with `-O1 -fcse-follow-jumps`, `move v0,zero`.
  //   - gcc2.7.2 at -O2, and gcc2.7.2kmc at -O2 (canonical): `move v0,zero` under every spelling.
  // So `true` on MIPS_GCC, and `false` from the flags where cse follows no jump (level 1 without
  // -fcse-follow-jumps, or -fno-cse-follow-jumps: `cseFollowsJumpsUnder`). Absent elsewhere: agbcc
  // at -O2 re-loads `gB` for the copies' `else` and does not fold it, which no value of this field
  // says; ido7.1 and mwcc are unprobed.
  foldsBranchConstantOnTakenEdge?: boolean;
  // IS THE JOIN PAST EARLY RETURNS THE DEFAULT READING HERE? Not a compiler behaviour but a MEASURED
  // DEFAULT, kept beside the behaviours because it is per compiler and read by the chooser they
  // feed (pipeline.ts `structureReturnTailReading`), which the size bound and the marks above
  // steer only where this is `true`. ABSENT ⇒ the return-tail copies are published, as before the
  // join was a default, and the join is still structured and kept in the ranked fan as
  // `/ret-join`. A compiler the held-out measurement has not reached publishes the copies first,
  // and the join only where the copies refuse, so it lifts every function it lifted before and
  // may lift one the old default declined (pipeline.ts `copiesByDefault`).
  // docs/level-tower.md (A MEASURED DEFAULT IS THE ONE EXCEPTION) says why a field whose readings
  // split site by site may still be declared here, and what re-measures it.
  //
  // MEASURED over held-out real functions, every function of a project outside the 620 the marks
  // were chosen on, both readings really compiled against the project's own objects (2026-11-06),
  // and over 160 generated functions written with the copies (2026-11-09). `true` only where the
  // size bound with every mark loses no match the copies have on every measured set:
  //   - mwcc_233_163n (Pikmin at its own flags, 2733 functions lifted, 66 re-spelled): 0 lost,
  //     3 gained (two `actByEvent` methods 4/22 -> 0/20, `stickSlot__6PelletFi` 3/28 -> 0/26);
  //     the generated functions: every source identical to the copies';
  //   - mwcc_242_81 (ac-decomp and Mario Party 4, every unit compiled at this build although 9 of
  //     Mario Party 4's rows are mwcc_247_107; 141 re-spelled): 0 lost, 0 gained; the generated
  //     functions: every source identical to the copies'.
  // So `true` on PPC_MWCC (mwcc_242_81) and PPC_MWCC_233; PPC_MWCC_247 (mwcc_247_107) leaves it
  // out, no held-out unit measured at that build. Left out where it loses, the copies' default
  // given back with the join's gains:
  //   - gcc2.7.2kmc: held out (Snowboard Kids 2, 78 re-spelled) 0 lost, 2 gained
  //     (`func_8003513C_35D3C`, `func_80045564_46164`); generated, 3 lost (the copies match, the
  //     join is 2 to 8 lines off) and 5 gained. Given up: those 2 held out and the 5 generated.
  //   - gcc2.7.2: held out (Mario Party 3, all 10019 functions, 150 re-spelled) 0 lost once the
  //     unfolded return is read (`foldsBranchConstantOnTakenEdge`), none gained; generated, 1 lost
  //     (4 lines off) and 2 gained. No mark read from the layout or the unfolded return separates
  //     the 4 generated losses on the two lanes. Given up: the 2 generated, and the held-out and
  //     620 functions the join brought closer.
  //   - agbcc (pokeemerald, 15062 functions, 963 re-spelled): 9 lost, 18 gained. None of the 9 is
  //     marked: switch and comparison-tree sites, a call cross-jumped across arms that pass it
  //     different arguments, and a third source spelling the copies happen to share. Given up:
  //     18 held out and 2 of the 620.
  //   - ido7.1 (Animal Forest, 11363 functions, 252 re-spelled): 4 lost, one shape, 18 gained. ido
  //     never cross-jumps, so no cross-jump mark applies. Counting copies of the arm's store does
  //     not separate the readings either: compiled, the join of `func_80A42DB4_jp` ALSO keeps two
  //     `sw zero,0(a3)`, because ido fills a `beql`'s likely slot with a copy of its target's first
  //     word. What differs is the branch the slot copy rides: the copies' arm schedules its own
  //     store into the slot of a plain `b`, the join's copy sits in a `beql`'s. That is the
  //     candidate signal, unmeasured: frontend/mips.ts `normaliseBranchLikely` rewrites both to one
  //     shape (its `likely` and `freed` sets still tell them apart) before the layout is recorded,
  //     so no layout entry carries it. Given up: 18 held out and 7 of the 620.
  joinPastReturnsByDefault?: boolean;
}

/** Where the compiler puts things in a function's own FRAME: spilled and address-taken locals, the outgoing argument
 *  area, and what an escaping frame address names. Read by the frontends and the frame-object audit
 *  (frontend/frame-objects.ts), and `spillSlotOrder` by the structurer. */
export interface FrameLayoutBehaviors {
  // Which way this compiler hands out FRAME SLOTS against a spilled local's DECLARATION RANK:
  // `ascending` = the earlier-declared spilled local takes the LOWER `[sp,#k]`. Consumed by the
  // structurer (StructureOptions.spillSlotOrder) and applied at emit time by l3/slotorder.ts.
  //
  // `'unknown'` and absent both REFUSE the ordering — there is deliberately no default
  // direction, because the wrong one reorders every declaration list on that target for no
  // reason. That is why three of the four descriptions below ship `'unknown'`: no MIPS or PPC
  // benchmark row lifts with two or more spilled user locals, so no row on those tiers can
  // referee a value, and a value no row can falsify does not earn the level. Two of the three
  // have a direction MEASURED against a committed probe and withheld for that reason; the third
  // (mwcc) has no direction at all, because the probe does not spill there. Each says which it
  // is, and its flip condition, at its own site.
  //
  // KEYED BY DESCRIPTION, WHILE THE FACT IS PER TOOLCHAIN — the first field in this bag with a
  // stated instance of that gap. `MIPS_GCC` serves BOTH `gcc2.7.2kmc` (Snowboard Kids 2's Kyoto
  // build at -O2) and `gcc2.7.2` (Mario Party 3's at -O1); they agree here, and a committed probe
  // says so, but nothing in this bag could express it if they did not. Any behavior that can
  // differ between two toolchains sharing one description is mis-keyed by construction.
  spillSlotOrder?: 'ascending' | 'descending' | 'unknown';
  // Which way this compiler places the ADDRESS-TAKEN local arrays of one frame against their
  // DECLARATION order: `ascending` = the earlier-declared array takes the lower address. Read
  // where the frame audit declares the one object as several (frame-objects.ts
  // `keepAsOneObject`, which declares the parts `provenParts` finds in this order), so the
  // recompile puts each part back at its own offset. Absent REFUSES that split: the one object
  // stays one array.
  //
  // MEASURED on `u8 a[64]; u8 b[32]; u8 c[48];`, each filled by a `memcpy`, at canonical flags:
  // agbcc a@0 b@64 c@96; gcc2.7.2 and gcc2.7.2kmc a@16 b@80 c@112; ido7.1 a@104 b@72 c@24 (the
  // reverse); mwcc_242_81 a@88 b@8 c@40, neither order — so absent there.
  addressTakenArrayOrder?: 'ascending' | 'descending';
  // The frame-offset multiple this compiler starts each address-taken `u8` array of a frame at,
  // whatever its size. Read by the same split (frame-objects.ts `provenParts`): a boundary off
  // this multiple is never where two of the source's arrays met, and a part declared there is
  // placed at the next multiple by the recompile, moving it and growing the frame. Absent
  // REFUSES the split, as `addressTakenArrayOrder` does.
  //
  // MEASURED on `u8 a[na]; u8 b[nb];`, each filled by a `memcpy` and both handed to a callee, at
  // canonical flags, for na x nb = 4x12, 12x12, 6x10, 8x8, 20x16, 2x14: agbcc puts b at sp+4,
  // 12, 8, 8, 20, 4 (4); gcc2.7.2 and gcc2.7.2kmc a@16 and b@24, 32, 24, 24, 40, 24 (8:
  // BIGGEST_ALIGNMENT on MIPS, for a BLKmode local); ido7.1 b@24 and a@36, 36, 40, 32, 44, 44 (4).
  addressTakenArrayAlignment?: 4 | 8;
  // A constant COLUMN of a frame array of narrow elements is added to the array's address BEFORE
  // the runtime row offset: `u16 a[6][2]`'s `a[i][1]` is `mov r0, sp / add r0, #0x2 / add r0, r1 /
  // ldrh r0, [r0]`. agbcc gcc/expr.c:5487-5509 (expand_expr's get_inner_reference path) folds the
  // constant bit position onto the object's address only where the object's alignment equals the
  // access mode's, which an array of `u8`/`u16` elements meets and a struct row does not
  // (STRUCTURE_SIZE_BOUNDARY 32, thumb.h:367): `struct { u16 x, y; } a[6]`'s `a[i].y` and the
  // cast asmlift otherwise spells both read `ldrh r0, [r0, #0x2]` off `sp + row`. Read by the
  // frame audit (frame-objects.ts `stampRows`), which declares such an object `T a[R][C]`. A word
  // element tells the array from the cast but not from a struct row of words, which is word-aligned
  // too and compiles the same (both `add r1, sp, #0x4 / add r1, r1, r2 / ldr r1, [r1]`), so there
  // the declaration is a pick that matches either source — the cast matches neither.
  // MEASURED at canonical flags: on ido7.1, gcc2.7.2, gcc2.7.2kmc and mwcc_242_81 the rank-2 array
  // and the struct row compile alike, so the base does not say which the source had. Absent there.
  // KNOWN GAP on gcc2.7.2 and gcc2.7.2kmc: either declared form would match there, and asmlift
  // offers neither — it keeps `u8 sp16[24]` read through `((struct Elem1 *)((u32)sp16 + 2))[i]`,
  // which compiles unlike both (the `andi` order, `addu v0, v0, v1` for `addu v1, v1, v0`). The
  // synthetic row `framerows` records it there (ido7.1 declines its frame arithmetic first).
  // The fact is the ARRAY OBJECT's, not the frame's: a global of narrow elements is folded the same
  // way (`extern u16 g[6][2]`'s `g[a][1]` is `ldr r2, =g / add r2, #0x2 / add r0, r2 /
  // ldrh r0, [r0]`). Only the frame audit reads the field, hence its name. KNOWN GAP: such a
  // global keeps `((struct Elem0 *)((u32)&g + 2))[a].field_0`, which compiles unlike `g[a][1]` —
  // with no context and with a context declaring `u16 g[6][2]` alike (the plain agbcc lift,
  // measured).
  columnBeforeRowFrameBase?: boolean;
  // Arguments past the argument registers are staged into an area this function RESERVES at the
  // BOTTOM of its own frame — `[sp,#0]` upward, one word each — rather than pushed at the call
  // site. It is GCC's ACCUMULATE_OUTGOING_ARGS target macro, and it is what makes an outgoing
  // argument INDISTINGUISHABLE by code alone from a dead local: the words sit inside this
  // frame's reservation and nothing this function does ever reloads one.
  //
  // It says WHERE the words go and nothing about the rest of the frame. Its one reader is the
  // Thumb frontend's stack-argument licence (`frontend/thumb.ts` `declaredCall`): a declared call
  // consumes the words it stages. Absent ⇒ no outgoing area is claimed, and a `[sp,#k]` store
  // reaching a call unread declines.
  //
  // Set on agbcc, where the layout was read off `gcc/config/arm/thumb.h` and then measured — the
  // corpus's `stkarg` and `stkwide` rows and kleod's `sub_0804C300` all stage their words at
  // [sp,#0] upward inside the prologue's own reservation. NOT set anywhere
  // else: a push-based caller would stage nothing inside the frame, and `docs/level-tower.md`'s
  // rule for an unmeasured compiler behavior is to claim nothing. No other frontend calls the
  // analysis today, so a second armv4t compiler must state this premise rather than inherit it.
  stagesOutgoingArgsInFrame?: boolean;
  // The outgoing area is ONE region at the frame bottom, sized for the widest call and shared by
  // every call, with every local and spill above it, and the caller never reads a word of it
  // back after a call — the callee may assign to its stack parameters, so the caller re-stages
  // an argument before every call. A compiler can stage in its frame
  // (`stagesOutgoingArgsInFrame`) and still break this. mwcc does not, though it puts a local in
  // the words a call COULD take as stack arguments where no call takes any — which is why a
  // guess that cannot say whether one does refuses (`frontend/ppc.ts`, "A GUESS THAT FILLS EVERY
  // ARGUMENT REGISTER") — and not where one does: the area starts past them.
  //
  // It is a UNIVERSAL — for every source, the compiler emits no such read — and its readers apply
  // the contrapositive (`docs/level-tower.md`, THE CONTRAPOSITIVE OF A UNIVERSAL IS NOT A
  // BACKWARDS READING): a word loaded after a call is not in the area, so it is a local, and so is
  // every word above it (`frontend/frame-objects.ts` `storedNeverRead`). An own-frame word no store
  // reaches on any path is a local too, but only the Thumb frontend acts on that
  // (`frontend/thumb.ts`'s own-frame load arm, which reads it as uninitialised), and it was probed
  // on agbcc alone; a MIPS or PPC reader needs its own probe first. A callee that assigned the
  // word as its stack parameter ran before the load, so the load is after a call, and with no
  // call reaching the load there is no such callee. It is
  // exactly as sound as the universal, so its residue is every producer the universal does not
  // cover: hand-written asm that reads its outgoing argument back after a call loses that argument
  // silently. The premise is this compiler's, not the ISA's.
  // Absent ⇒ every staged word stays a candidate argument.
  //
  // It promises the AFTER-CALL form and no more: a compiler may still load a staged word BEFORE a
  // call — o32 gcc defines REG_PARM_STACK_SPACE, so calls.c's save_fixed_argument_area loads
  // staged reg-parm words around a nested call. The stronger form, no load of the area at all,
  // is its own field (`outgoingAreaNeverLoadedFrom`), stated per compiler and never read off this.
  //
  // Set on agbcc: thumb.h puts the locals at sp + outgoing_args_size (ACCUMULATE_OUTGOING_ARGS)
  // and `calls.c` sizes the area as the maximum over all calls; compiled, `spill10` and
  // `spillarg` keep their spills above the area, and `test/corpus/agbcc-restage.s` holds the
  // re-staging, the callee's write, and no load of the area around calls inside arguments. Set
  // on the three MIPS toolchains off their own probe (`test/corpus/probe-o32-frame.c`), where
  // the frame-object audit is the only reader. Set on
  // mwcc off `test/corpus/probe-mwcc-frame.c` on all three builds (`mwcc-frame-probes.test.ts`):
  // nothing but outgoing words lies below the local area, no word there is loaded, and `twice9`
  // stores its ninth argument again before its second call. The frame-object audit is the only
  // reader there too, and on mwcc it is LOAD-BEARING: it is what refuses an undeclared call whose
  // ninth argument the arity guess cannot see (frontend/ppc.ts `measurePpcFrame`).
  localsAboveOutgoingArea?: boolean;
  // The STRONG form of `localsAboveOutgoingArea`, which it requires: from this offset up, the
  // caller never loads a word of its outgoing area at all — not after a call, and not before one
  // either. The offset counts from the area's start, the frame bottom: `[sp,#0]` on Thumb, `0(sp)`
  // on O32 (whose area opens with the a0..a3 home), `0(r1)` past the push on PowerPC (whose
  // parameter area opens at 8, past the callee's back chain and link-register words). From it up
  // the area holds only what the caller staged for a callee; every argument that contains a call
  // is computed before any word is staged, and nothing is saved there around a nested call. So
  // ANY frame word this function loads at or above the offset is a local, and so is every word
  // above it, since the area is one region at the frame bottom. Its readers apply that
  // contrapositive, at exactly the soundness of the universal. Each frontend measures the lowest
  // such word once (Thumb through `frontend/stackargs.ts` `loadedWordBound`, MIPS in `liftOnce`,
  // PPC `ppcLoadedWordBound`; on Thumb a load through a runtime index may step it lower, under a
  // second premise, `stagedStackWordReachesOnlyItsCall`, and every reader below then rests on that
  // one too), and every reader takes that number: Thumb's outgoing-argument
  // analysis, `frontend/frame-objects.ts` `storedNeverRead` for its pending stores, the MIPS and
  // PPC undeclared-call guesses (`frontend/mips.ts` `lowerJal`, `frontend/ppc.ts` `bl`), and PPC's
  // unread-slot decline, each weighing only the words beneath it. On MIPS it also caps how far an
  // undeclared call's area can reach (`o32OutgoingArea`'s `widest`), which the local area's
  // partition (`measureO32Frame`) and the owned range of an uninitialised read
  // (`measureOwnedFrame`) both read. A load BELOW the offset proves nothing, and no reader counts
  // it. A word no store reaches on any path needs only the after-call form (see
  // `localsAboveOutgoingArea`).
  // Absent ⇒ only the after-call form is claimed (when `localsAboveOutgoingArea` is set).
  //
  // Its residue is the universal's: hand-written asm that loads a word it staged, then stages it
  // for a call, loses that argument. Each value is MEASURED, and the compiled probes are committed
  // (`packages/core/test/outgoing-area-probes.test.ts` reads every one):
  //   • agbcc, 0, off its source: thumb.h defines no REG_PARM_STACK_SPACE, so calls.c:642's
  //     save_fixed_argument_area — which loads staged words around a nested call — is not
  //     compiled; calls.c:1599-1610 precomputes every argument containing a call; and
  //     store_one_arg (calls.c:3420-3470) saves an argument word only when a nested call overlaps
  //     it, which the precompute rules out. Compiled, `test/corpus/agbcc-restage.s` loads no word
  //     of the area around calls in stack arguments.
  //   • ido7.1, gcc2.7.2kmc and gcc2.7.2, 16: `test/corpus/*-outarea.txt` at the rows' levels
  //     (ido -O1, -O2 and -O2 -g3; gcc 2.7.2 -O1 and -O2) and at -O0. NOT 0 — ido stages a
  //     by-value aggregate's register words in the a1..a3 home and loads them back before the
  //     call (`big1`: `lw a1,4(sp)`), and kmc and gcc 2.7.2 do it for a char-array struct (`d3`,
  //     `d5`): o32 gcc defines REG_PARM_STACK_SPACE, and GCC 2.9's save_fixed_argument_area
  //     (calls.c:648-711) covers only `[0, reg_parm_stack_space)`. No probe loads a word from
  //     16(sp) up the area.
  //   • mwcc, 8, on all three builds at the rows' flags and at -O0,p, and on mwcc_242_81 at -O4,s
  //     too: no probe loads a word of the parameter area; a struct-return temp or a by-value copy
  //     sits at 8(r1) only where no call takes a stack word, and above the area beside one that
  //     does.
  // Like `stagesOutgoingArgsInFrame`, a second compiler of the same ISA must state this premise
  // rather than inherit it.
  outgoingAreaNeverLoadedFrom?: number;
  // A frame of EXACTLY ONE reserved word whose base escapes this function holds that object and
  // nothing else. It is the layout premise the Thumb frontend's address-taken-local capability
  // rests on (`frontend/thumb.ts`, `capturedObjectIsTheWholeFrame`): a bare `mov rD, sp` names
  // frame offset 0, and the question this answers is whether the rest of that reservation could
  // be somebody else's — an outgoing argument staged at [sp,#0], a by-value struct argument's
  // block-copy destination, or a struct return's hidden pointer.
  //
  // Absent ⇒ no such claim, and every `[sp,#k]` store reaching a call unread keeps the refusal
  // it had before the capability existed. It is a layout fact about ONE compiler and it is not
  // derivable from the architecture, which is why it is a field and not an `arch ==` branch
  // (`docs/level-tower.md`).
  //
  // Set on agbcc, where it is two compiled producer tables rather than a reading — one per
  // escape, both written out at the predicate: at one word agbcc stages no outgoing argument
  // under a captured local (it moves the local above the area and spells its address `add rD,
  // sp, #4`), and it names a block-copy base with a register only from two words up. The one
  // producer a one-word frame does NOT exclude is a <=4-byte non-integer-like struct return,
  // which the post-lift audit settles per call rather than by size.
  oneWordFrameIsTheCapturedObject?: boolean;
  // A frame address this function hands out — in an argument register at a call, or stored to
  // memory — is the address of a LOCAL, so its receiver may read the frame from there up and no
  // word from there up is a call's outgoing argument. Its first reader is the outgoing-argument
  // analysis (`frontend/stackargs.ts`, the `escape` event): a store never reloaded HERE is read
  // THERE. Absent ⇒ a handed-out frame address explains nothing.
  //
  // Set on agbcc, compiled at 2.9-arm-000512 and its canonical flags, and re-measurable from the
  // committed probe (`scripts/regen-outgoing-area-probes.ts` → `test/corpus/agbcc-escape.s`, read
  // by `frame-escape-probes.test.ts`). An address-taken local sits ABOVE the outgoing area
  // (`f1`: `add r0, sp, #4` beside `h5(1,2,3,4,x)`), and at [sp,#0] only when no call in the
  // function takes a stack word (`f0`).
  //
  // Its RESIDUE is a by-value struct argument's block copy (`mov r0, sp` / `add r0, sp, #4`, then
  // `bl memcpy`), whose base IS the outgoing area. agbcc stages a call's outgoing words in
  // ASCENDING offset order, the copy included (`qh5`, `a2`, `a3`): a word staged before the copy
  // lies below its base, and one staged after it is still pending at the call. That is why the
  // event ends pending words PER PROGRAM POINT and only from its offset up — read
  // flow-insensitively, it would set aside `qh5`'s fifth `h5` word and lift `h5(1, 2, 3, 4)`. The
  // cost is false alarms that decline loud (`if (x) gt(&s); else h(y);`); where the analysis also
  // reads the event whole-function, it only refuses or excuses a word no call takes
  // (stackargs.ts). `oneWordFrameIsTheCapturedObject` is the flow-insensitive licence for any
  // receiver, sound only where no block copy fits.
  //
  // Its SECOND reader is the Thumb frame model's [sp,#0] capture (`frontend/thumb.ts`, beside
  // `noCallTakesAStackWord`), which reads the universal whole-function at offset 0: where the
  // frame base is handed as the hidden pointer of a callee DECLARED to return a struct through
  // memory, it is a local's address, so no word of the frame is any call's outgoing argument and
  // the area is empty — whatever the other calls are (sret2knr: `u8 rnd();` beside two temps).
  // This premise is read only where some call may take a stack word: where none does there is
  // no outgoing area to confuse, and an escaping frame base is a local's address on any target,
  // whoever receives it (a DMA source published to the device's registers, `dmafill_wh`).
  // The residue cannot reach it: a block copy's base goes to `memcpy`, no struct-returning
  // callee. That reading is agbcc's layout, and is measured beyond `f0`: thumb.h:573
  // STARTING_FRAME_OFFSET 0 and :620-621 add `current_function_outgoing_args_size` to every
  // elimination to sp (:628 ACCUMULATE_OUTGOING_ARGS); function.c:2629 puts STACK_DYNAMIC_OFFSET
  // past the same size; calls.c:1598-1609 precomputes into a temp every argument containing a
  // call whenever the call has stack arguments, so a struct result is never built straight into
  // an outgoing word. Compiled at the rows' flags: `mk(..)` by value as the 5th argument, as the
  // 1st followed by four ints, `mk(..).a` as the 5th, a 20-byte struct by value, and a 5-argument
  // K&R `rnd(1, 2, 3, 4, 5)` beside a temp each put the temp at sp+4 or higher, with [sp,#0] the
  // outgoing word. A frame whose sp moves between two accesses is refused before this is read
  // (thumb.ts `frameDepthBlocker`). Hand-written asm that builds a struct return at [sp,#0] and
  // also stores a stack argument there declines; one that hands that word, unstored, to an
  // undeclared callee as its fifth argument loses it from the callee's guessed arity.
  //
  // Its THIRD reader is the same [sp,#0] capture for a frame base PUBLISHED to memory (thumb.ts
  // `frameBaseIsTheObject`, its measured half): a stored `sp + 0` is a local's address, so where
  // the outgoing-argument analysis measures an area of 0 the base word is that local's. Unlike the
  // second it is read where some undeclared call may take a stack word, but only once no store
  // stages one; the block-copy residue cannot reach it, as C gives an argument word no address to
  // publish (`dtwo`, `dfive` in `test/corpus/agbcc-dmafill.s`). Its FOURTH is a declared struct-
  // return temp's extent (thumb.ts `isFrameObjectAccess`, `returnStorage`): the hidden pointer is
  // an escape, so a word of a sized temp above the area is that temp's, read back by direct sp
  // loads, and no slot (sret8, sret12). A load through a runtime index into the frame
  // (stackargs.ts `indexed-read`) is read under this premise AND an order one,
  // `stagedStackWordReachesOnlyItsCall`, which says why it needs both.
  escapedFrameAddressNamesALocal?: boolean;
  // A CALL'S STAGED STACK WORDS REACH THAT CALL, AND THE ONES IT STAGES LATER LIE HIGHER: every
  // path from the store of a word staged for a call reaches that call with no other call on the
  // way (a block copy into the area aside), and a word the call stages after another lies above
  // it — or below every word staged by the first pass, which a later one never ends. It is the
  // premise a load through a runtime index into the frame rests on (`frontend/stackargs.ts`, the
  // `indexed-read` event), whose base proves no local: a pointer formed below its array (`u32 *p =
  // a - 1; … p[i]`, the 1-based table idiom) bases the read at a word an outgoing argument may own.
  // Only a read in agbcc's own `a[i]` spelling clears anything: the index added to sp itself, then
  // the array's offset, which bases it at the array (`im1`, `six1`..`six3`). An index added to a frame
  // address held in a register is a pointer's (`mov r4, sp` or `add r4, sp, #4`, then `add r2, r2,
  // r4`), and a pointer formed below its array bases its read on words a declaration may leave
  // unstated (`blk1`/`blk2` under a 4-word `kr`, `blk3` under a 5-word one), so it clears nothing
  // and those keep the refusal a plain call gets. A struct member's array (`p[i].y`, `add r1, sp,
  // #8 / add r1, r1, r0`) has the pointer's spelling and clears nothing either. A pointer captured
  // before a loop and stepped up by its load (`mov r5, sp` … `ldmia r5!`, thumb.ts
  // `steppedFrameReads`) is read only with no ceiling at all, every call after it stated exactly by
  // a typed parameter list, based at its capture, the lowest word it can read (`walk4`, `walkcall`;
  // `walkbelow` captures beneath its array, at a typed call's staged word, and declines).
  // The Thumb frontend gives each read a ceiling (`below`): with no call that may take a stack word
  // after it, none; otherwise the lowest, over the paths to such calls, of the words each one's
  // declaration states, and no event at all where a call nothing sizes lies ahead. Under this
  // premise a word beneath the ceiling and stored before the read is staged for no call ahead but
  // one that states it, which then finds it missing and refuses, so the read is read twice:
  //   • the event ENDS the stores pending from its base up to its ceiling, as an escape does.
  //   • `loadedWordBound` STEPS THE AREA'S BOUND DOWN to a read's base where every store to a word
  //     it would clear reaches, with no call on the way, a read based at or beneath that word and
  //     ceiled above it; staged words are contiguous from [sp,#0], so the range holds none.
  // `outgoingAreaNeverLoadedFrom`'s bound and the frame-object audit's `loadedWords` take that
  // stepped number, so they rest on this premise too where a read moved it.
  // Absent ⇒ no `indexed-read` event is emitted: a frame word read only through an index is never
  // read by its offset, and an undeclared call beside it keeps the refusal. Read only together
  // with `escapedFrameAddressNamesALocal`, which makes the words from the base up a local's at all.
  //
  // Set on agbcc, off its source (2.9-arm-000512, gcc/calls.c). calls.c:1597-1609 precomputes
  // every argument containing a call whenever the call has stack arguments (`must_preallocate`,
  // set under ACCUMULATE_OUTGOING_ARGS), so nothing between a staged word and its call is a call
  // but `emit_block_move`'s copy of a by-value argument into the area, whose base escapes to it.
  // The words are staged in passes: :1916-1919 `store_one_arg`s the stack arguments in ascending
  // order (thumb.h defines no PUSH_ARGS_REVERSED), each computed just before its own store; :1928
  // then stores the stack part of the one argument split between r3 and the stack, which is the
  // area's first words, beneath every word of the first pass; and the loads that follow (:2033
  // `move_block_to_reg` of a by-value struct's register words, `precompute_register_parameters`
  // having left a BLKmode argument in memory at :587-640, and `emit_push_insn`'s load of the split
  // argument's register words) store nothing before the call but reload's spill of the address
  // an indirect call goes through (`prepare_call_address`, after the struct's loads under register
  // pressure), which it loads straight back into that register (`fpspill`). So a store on the way
  // proves no staged word, and the ceiling reads no store at all: it is the stated words of the
  // calls ahead, none for a call nothing sizes, and a read with one ahead gets no event. Re-measurable from the committed
  // probes (`scripts/regen-outgoing-area-probes.ts` → `test/corpus/agbcc-indexed.s`, read by
  // `frame-indexed-probes.test.ts`): `below1`..`below6` load `p[i]` as argument 4 before argument
  // 5 is staged, under `?:` too, with argument 6's read after argument 5's store; `blk1`..`blk3`
  // load a by-value struct's words through `p[i]` after the last stack word is stored.
  //
  // Its RESIDUE is asm whose staged word does not reach its call, or reaches it past another call
  // handed no frame address — hand-written, or from a compiler this is not set on. A store after
  // the call's last staged word is no residue: it raises no ceiling, loaded back or not (`blk1`
  // with a store at [sp,#0x14] before the `bl`, reloaded directly, through a capture in another
  // block, by an `ldm` writeback, or never, declines). Hand-written asm spelling a pointer's read
  // below its array as `add r2, r2, sp` is read as an array at sp: under a declaration leaving a
  // word staged there unstated, it lifts with that word as the array's, faithful to the asm under
  // the declaration where a plain call refuses it. The price is a read with a call nothing
  // sizes ahead of it, the array's words staged for none: it declines, unless that call's callee
  // body reads no stack word (`frontend/thumb.ts` `statedStackEnd`, kl2dct
  // `CommonWaitForNextFrame` under its context). It is no fact of the ISA, so a second compiler of
  // the same ISA states it rather than inheriting it from `escapedFrameAddressNamesALocal`.
  stagedStackWordReachesOnlyItsCall?: boolean;
  // A FRAME ADDRESS FORMED BELOW THE LOCALS IS POINTER ARITHMETIC ON THE OBJECT ABOVE IT. A
  // compiler folds the constant of `a[i - 1]`, `(b - 3)[i]` or a copy's first `stwu` displacement
  // into the base, so the address it forms lies beneath the array, in words no C name owns: the
  // O32 outgoing area (the a0..a3 home and the stack words) and IDO's saved `ra` beneath its
  // locals (ido7.1 bases `a[i - 1]`, `a` at 32, at the `sw ra,28(sp)` word), PPC's outgoing
  // parameter words and the callee's LR-save word at 4(r1) — and below sp itself (mwcc bases
  // `(b - 3)[i]` at -4). The frame-object audit then keeps the locals as one object and rebases such
  // a capture onto it as `(u8 *)obj - k` (frontend/frame-objects.ts `belowRebaseRefusal`), where
  // every constant-displacement access through it lands inside the object, no word between it and
  // the locals is stored to directly, neither an escape of it nor a store at a runtime index through
  // any capture may land in words the area leaves out on declarations alone (gcc's,
  // `declaredWordsFrom`), and every access through a pointer stepped through the frame lands inside
  // the locals where the pointer is lowest. What goes through it is then a runtime index whose reach
  // and width the audit judges per byte, or a pointer stepped up from it (mwcc's
  // update-form copy, `addi r5,r1,4 / stwu r0,8(r5)`; kmc's `*++p` from `a - 1`). An O32 copy of a
  // struct passed by value into the outgoing area steps a pointer too, but from a capture IN that
  // area, so its first store lands beneath the locals and refuses.
  // On Thumb the locals start at sp (agbcc's outgoing words are [sp,#0) up, inside the area the
  // frontend owns), so "below the locals" is below sp, where nothing of the frame lies: `u32 *p =
  // a - 1` with `a` at [sp,#0) is `mov r5, sp / sub r5, #0x4` (thumb.ts `frameAddressDefined`),
  // and past imm8 `a - 70` is `ldr rK, =-0x118 / add rD, rK, sp` (`corpus/agbcc-indexed.s` `sub*`,
  // `subfar*`). A base formed beneath an array higher up, at [sp,#0) or above, is no such capture:
  // it stays with the indexed-read bound (`stagedStackWordReachesOnlyItsCall`), which keeps a K&R
  // call's word staged beside it declined (stkidx_below, `subkr2`/`subkr3`).
  // Absent => such a capture refuses.
  captureBelowLocalsRebases?: boolean;
  // WHERE AN O32 FUNCTION KEEPS ITS LOCALS in the one frame `addiu sp,sp,-N` reserves — the area
  // the MIPS frontend hands the frame-object audit as `ownedLocals`/`declaredLocals`. Below it
  // lies the OUTGOING area, the 16-byte home of a0..a3 every calling function reserves and then
  // the stack words its widest call takes (none in a function that makes no call); the saved
  // registers and the locals share the rest, and which way round is the compiler's:
  //   'above-outgoing-area'   — from the outgoing area's end, rounded up to the 8-byte stack
  //                             alignment, to the lowest saved register;
  //   'above-saved-registers' — from just above the highest saved register (or the outgoing
  //                             area's end, where that is higher) to the frame top N.
  // Spill temps live in the same area on both, so it is the locals' and the spills' together.
  //
  // MEASURED off `corpus/probe-o32-frame.c` (`scripts/regen-o32-frame-probes.ts`, read by
  // `o32-frame-probes.test.ts`): a leaf's array at sp+0 on all three MIPS toolchains; with a call
  // taking no stack word, gcc 2.7.2 (both builds) at sp+16 under the saves and IDO at the frame top
  // above `ra`; with one stack word, gcc at sp+24 (20 rounded) and IDO still at the top; and IDO's
  // spill of a value live across a call between `ra` and the array.
  //
  // Absent ⇒ no partition is claimed, and a captured frame address keeps its refusal.
  o32LocalArea?: 'above-outgoing-area' | 'above-saved-registers';
  // WHERE A FUNCTION THAT PUSHES ONE FRAME KEEPS ITS LOCALS, on a target whose frame starts with a
  // fixed LINKAGE area — the back chain and the callee's link-register save word, which the ABI
  // fixes and the frontend states (`frontend/ppc.ts` `PARAM_AREA_AT`, where the caller's parameter
  // area starts). Above it the OUTGOING area holds the stack words of the widest call (none in a
  // function whose calls take none), and the locals and spill temps share what is left below the
  // lowest saved register:
  //   [linkage + 4 * (stack words of the widest call), lowest saved register)
  // in post-push offsets — O32's `above-outgoing-area` rule (`o32LocalArea`) past a linkage area
  // instead of the a0..a3 home, without the 8-byte rounding (`areaAboveOutgoing`). The PPC
  // frontend hands it to the frame-object audit as `ownedLocals`/`declaredLocals`; a call it
  // lowers takes no stack word, so it refuses one whose declaration may and draws the area from
  // the linkage's end. No object start inside it is fixed: the compiler chooses where in the area
  // each local goes.
  //
  // MEASURED on mwcc 2.3.3, 2.4.2 (at -O4,p and at Mario Party 4's -O0,p) and 2.4.7 off
  // `corpus/probe-mwcc-frame.c` (`scripts/regen-mwcc-frame-probes.ts`, read by
  // `mwcc-frame-probes.test.ts`): every local and every home or spill lies in the area, a leaf
  // with a local still pushes a frame whose area starts at 8, one or two stack words of a call push
  // the locals past them, and the widest call sizes the area for every call. The first local's
  // offset inside it differs per build and per function (8, 12 or 16 on 2.3.3; a homed parameter
  // takes 8 at -O0,p), which is why this is an area and not a start.
  //
  // Absent ⇒ no partition is claimed, and a captured frame address keeps its refusal.
  linkageLocalArea?: 'above-outgoing-area';
}

/** How a CALL and a RETURN cross: register thunks, struct returns and their hidden pointer, structs passed by value,
 *  and what a guessed arity may read off an argument register (frontend/call-plan.ts, frontend/own-struct-return.ts,
 *  frontend/thumb.ts). */
export interface CallBehaviors {
  // THE REGISTER AN INTERWORKING EPILOGUE POPS THE RETURN ADDRESS INTO WHEN THE RETURN TYPE IS 5
  // TO 8 BYTES, which is then a fact the epilogue states about the function's width. agbcc's
  // `thumb_exit` (gcc/thumb.c) picks that register from the SIZE of the return mode, not from
  // liveness — r0 for `void`, r1 up to 4 bytes, r2 up to 8 — so `pop {r2}; bx r2` ends a function
  // returning a `long long`, a `double`, or an 8-byte aggregate (which DImode covers even when it is
  // returned through memory). Read by `frontend/thumb.ts`'s `refuseWordReturns` directly, not by
  // the structurer. Absent ⇒ the epilogue states nothing.
  eightByteReturnScratch?: string;
  // How this compiler calls through a register: `bl <prefix><reg>` enters a runtime thunk that
  // branches to the address in <reg> with every register as the caller left it, so the call is
  // an indirect call through <reg> and the thunk is no function a source names. `regs` are the
  // thunks whose register can hold an address a source computed; a `<prefix>` callee outside them
  // declines.
  //
  // ABSENT ⇒ a `bl` names a function on this target, whatever it is called.
  callThunks?: { readonly prefix: string; readonly regs: readonly string[] };
  // HOW A STRUCT OR UNION RETURNED BY VALUE COMES BACK, which decides whether a call to a function
  // declared to return one hands it a hidden pointer as argument 0 and moves every declared
  // argument one register up (`aggregate.ts` `returnsInMemory`, read by the call lowering every
  // frontend shares, frontend/call-plan.ts).
  //   • 'apcs' — in memory when bigger than a word, when a struct has a second member that is not
  //     a bitfield, or when a union has a member that would be; in the return register otherwise.
  //     agbcc, thumb.c:1423-1493 (compiled: `{u8 a,b,c,d}` through memory; `{u32}`, `{u32 w[1]}`,
  //     `{u32 a:8; u32 b:8;}` and `union {u32; u16;}` in r0).
  //   • 'svr4' — in r3, or r3:r4, when it is 8 bytes or less, whatever its members (a float's
  //     included); in memory otherwise. mwcc_242_81, mwcc_233_163n and mwcc_247_107 alike
  //     (compiled: 1 to 8 bytes, `{float}`, `{double}` and a union come back in r3/r3:r4; a 9- and a
  //     12-byte struct are handed `addi r3,…` ahead of the call).
  //   • 'memory' — always in memory, whatever its size or members. ido7.1, gcc2.7.2kmc and gcc2.7.2
  //     alike (compiled: `{u8}`, `{u16}`, `{u32}`, `{float}`, `{double}`, 4-, 8- and 12-byte
  //     structs, `union {u32; u16;}` and `{u32 a:8; u32 b:8;}` are each handed `addiu a0,sp,N`
  //     ahead of the `jal`, with the declared arguments from a1 on, and the callee returns that
  //     pointer, `move v0,a0`).
  // Under every rule the caller's half is lowered (frontend/call-plan.ts), and a function that
  // itself returns a struct through memory lifts as that struct where its declaration says so and
  // the lift proves the hidden pointer is only its storage (frontend/own-struct-return.ts); it is
  // read as the pointer function it compiles to where nothing declares it, or where a context's
  // declaration does and the proof fails (pipeline.ts `returnOwnStruct`).
  // ABSENT ⇒ unmeasured, and such a call declines.
  aggregateReturn?: 'apcs' | 'svr4' | 'memory';
  // WHETHER A FUNCTION THAT RETURNS A STRUCT THROUGH MEMORY HANDS THE HIDDEN POINTER BACK in the
  // return register — a COMPILER fact, which no rule above implies. `true` for ido7.1, gcc2.7.2kmc
  // and gcc2.7.2 (`move v0,a0`, the O32 rule) and for agbcc (`add r0, r6, #0` after a call, r0
  // left alone in a leaf: compiled `struct S12 f(s32 x)` with and without a call to `fill(t)`).
  // `false` for mwcc_242_81, mwcc_233_163n and mwcc_247_107, whose callee clobbers r3 before the
  // `blr`: the same `struct S12 b4(s32 x)` saves the pointer in r30/r31, stores through it, and
  // returns with r3 = a reload of a frame word. It decides what the proof that a function's own
  // struct return goes through that pointer asks of each `ret` (frontend/own-struct-return.ts):
  // where it is `true` every `ret` must hand back the pointer, and where it is `false` what the
  // return register holds is no part of the function, save a value computed for the return alone
  // (`returnedAlone`). A SECOND READER, for which `true` LIFTS MORE: an undeclared callee's own body
  // (frontend/callee-body.ts `handsBackNoPointer`) is ruled no struct return where some return of
  // it hands back nothing or a constant, which lets the caller read a frame address in argument 0
  // as an out-parameter. So it must be measured before it is set: ABSENT ⇒ unmeasured, which the
  // first reader takes as `true` (it only refuses more) and the second as `false` (it lifts nothing).
  structReturnHandsBackPointer?: boolean;
  // WHETHER A CALLER HANDS ITS OWN DESTINATION POINTER STRAIGHT ON as a callee's hidden
  // struct-return pointer, leaving the first argument register at its incoming value below the
  // arguments it sets up. `true` for ido7.1: `int b3(struct S *p){ *p = sg(1); return 0; }` is
  // `jal sg; li a1,1` with a0 never touched, the bytes of `sg(p, 1)` with its result unused.
  // `false` for gcc2.7.2kmc, gcc2.7.2, agbcc and mwcc_242_81, mwcc_233_163n and mwcc_247_107,
  // which copy through a frame temporary (a0/r0/r3 set to a frame address ahead of the call).
  // Compiled at the canonical flags, `b3` and `void b6(struct S *p, int k){ *p = sg(k, 5); }`.
  // Read by the guessed-arity gap (frontend/call-plan.ts `decideGap`): where it holds, a gap at
  // the first argument register is decided only where the call's result is read, which no
  // forwarded struct return's is (IDO reloads `p` from its home after the call in all five shapes
  // compiled: `return (*p = sg(1)).b`, `return p` and three more). ABSENT ⇒ unmeasured, and read
  // as `true`, which only refuses more.
  forwardsStructReturnDestination?: boolean;
  // A STRUCT PASSED BY VALUE TRAVELS IN CONSECUTIVE ARGUMENT WORDS, the first at the next free
  // argument word, its size rounded up to words (`aggregate.ts` `byValueCallArgs`). agbcc,
  // thumb.h:632-650 (FUNCTION_ARG places by word offset, FUNCTION_ARG_PARTIAL_NREGS splits a
  // BLKmode argument across r3 and the stack, FUNCTION_ARG_ADVANCE rounds its size to a word, and
  // no FUNCTION_ARG_PASS_BY_REFERENCE is defined); compiled, `struct A {u16 a,b,c,d; s8 e,f;}`
  // is `ldr r0..r2` off the frame copy ahead of `bl take2`. O32 too, compiled on ido7.1,
  // gcc2.7.2kmc and gcc2.7.2: `takeQ(s32 k, struct Q {u32 a, b;})` is passed `a1:a2` and a
  // three-word struct `a0..a2` (an 8-aligned one starts at an even word:
  // `evenWordAlignedArgs`); IDO also stores each word into its home slot, which the
  // call owns. ABSENT ⇒ the target passes one some other way or states nothing: mwcc passes the
  // address of a copy (frontend/ppc.ts refuses it).
  byValueAggregateArgWords?: boolean;
  // MAY A DISCARDED READ LAND IN AN ARGUMENT REGISTER, at flags that delete a plain read nobody
  // uses? Where it may, a value a load left in an argument register is no proof that the next
  // call takes it. The discard register is the allocator's first free one, not a fixed register,
  // so a single read on its own says nothing: the probe that decides is one where the usual
  // discard register is busy. `true` for agbcc, which loads a discarded `volatile` read into the
  // lowest free argument register (`*(volatile int *)K; g(s)` is `ldr r1,[r1]; bl g`, the bytes of
  // `g(s, *(int *)K)`). `true` for gcc2.7.2kmc and gcc2.7.2, which discard into v0/v1 until those
  // are busy and then into a1: `int a = ga * 3; *(volatile int *)&gx; *(volatile int *)&gx;
  // ga = a + 1; return logv(s) + 1;` is `lw a1,0(v0); lw v0,0(v0); ... jal logv` (`lw a1,0(v1)` on
  // gcc2.7.2), the bytes of the twin that passes the first read. `true` for mwcc_242_81,
  // mwcc_233_163n and mwcc_247_107, which discard into r0 until it is busy and then into r4: the
  // same function's first read is `lwz r4,gx` on all three, and with three reads mwcc_233_163n's
  // last one is `lwz r4,gx` right before `bl logv`, byte-identical to the twin that passes it.
  // `false` for ido7.1 alone: `lw zero`, `lbu zero`, `lh zero`, and `lw zero` + `lw at` for a
  // doubleword, with four discarded reads stacked under the same pressure too. Compiled at the
  // canonical flags. Read by the guessed-arity gap (frontend/call-plan.ts `decideGap`), which a
  // load decides only where this is `false`. ABSENT ⇒ unmeasured, and read as `true`, which only
  // refuses more.
  discardedReadMayFillArgRegister?: boolean;
  // DOES THIS COMPILER, AT THESE FLAGS, DELETE A RUNTIME HELPER CALL WHOSE RESULT NOTHING READS?
  // agbcc at `-O1` and `-O2` emits a libcall as a const call (optabs.c `emit_libcall_block`), which
  // flow's dead-code pass deletes with its unused value: COMPILED, `int s = a / b; g(); return 0;`
  // and `float s = a * b; g(); return 0;` are `bl g` alone, where `-O0` keeps `bl __divsi3` /
  // `bl __mulsf3`. So at those levels a helper's word result still in the return register at a
  // following call whose arity is guessed, and read by nothing but such calls, IS that call's first argument
  // (`g(a / b)` is `bl __divsi3; bl g`): frontend/call-plan.ts hands it on as one. A FLAG fact on a
  // description: `targetFor` clears it at `-O0`.
  //
  // ABSENT ⇒ a helper's unread result says nothing about the call after it, which the trim reads
  // as the call's own leftover (frontend/call-arity.ts `trimClobberedCallArgs`).
  deletesDeadLibcalls?: boolean;
  // DOES THIS COMPILER, AT THESE FLAGS, DELETE A STORE THAT CHANGES NOTHING IT CAN SEE, at any
  // address? agbcc from `-O1`, in two passes `optimize` turns on: flow deletes a store its own basic
  // block overwrites with nothing between that may alias it (flow.c:2041-2052), and cse deletes a
  // later store of the value the cell already holds in one extended block (cse.c:6690-6714; a
  // `volatile` MEM records no value, cse.c:7138-7149). COMPILED, `p[0] = x; p[0] = y;` and `p[0] = x;
  // if (c) p[0] = x;` through an `orr`-built pointer each keep one store plain and both qualified.
  // So the machine keeping both is the source's qualifier, wherever the address: frontend/
  // device-pins.ts `pinOverwrittenStores` stamps it. A FLAG fact on a description: `targetFor`
  // clears it at `-O0` (`deletesRedundantStoresAt`).
  //
  // ABSENT ⇒ a kept store says nothing of a qualifier; only a device register's, inside the
  // `deviceRegisters` window, is pinned.
  deletesRedundantStores?: boolean;
  // DOES THIS COMPILER, AT THESE FLAGS, LEAVE NO WRITE INTO THE FLOAT RETURN REGISTER THAT NOTHING
  // READS? Then a write into it that only the return reads IS the float result (frontend/fpu.ts
  // `homeWritesOnlyReturned`): in a function returning no float it would be dead. The claim is about
  // the return register alone; a dead float write into another register may stay.
  // COMPILED (`objdump -d`), each body below with no use of its floats, as `void` and as `int …
  // return 3;`: `float d = a; if (a < b) { d = b / a; if (d > b) d = b; }`, `a * b;`, `float d =
  // a + b; float e = d * d;`, `float d = 1.0f; d = d + (float)a;`:
  //   - ido7.1 `-O2`: every float write deleted; a dead `c.lt.s` stays, which writes no register.
  //     `-O1`, and `-g` (which the profile reads as `-O1`): a plain local's value is stored to the
  //     frame (`swc1`), which reads its register, and a dead expression statement is deleted. A
  //     `register float` local is never stored, so its dead write stays unread, but not in `$f0`:
  //     `int q1(float a, float b){ register float y = a * b; return 3; }` is `mul.s $f16,$f12,$f14;
  //     jr ra; li v0,3`. IDO gives a register float `$f12` or `$f14` where free, then `$f16`, `$f18`,
  //     then the frame (twelve register locals, and four beside two float parameters: none in `$f0`).
  //   - gcc2.7.2kmc `-O2` and gcc2.7.2 `-O1`: the whole body deleted (`jr ra`). A local bound to the
  //     register by name (`register float y __asm__("$f0") = 2.5f;`) keeps its set only in an
  //     otherwise empty body, and the float function lifted from that body has the same bytes.
  // A FLAG fact on a description: `targetFor` clears it at `-O0` (`leavesNoUnreadFloatReturnWriteAt`),
  // where every compiler keeps the work.
  //
  // ABSENT ⇒ a write into the float home proves nothing by itself, and `settleReturnHome` weighs the
  // values as before.
  leavesNoUnreadFloatReturnWrite?: boolean;
}

/** What the compiler does with NARROW VALUES and MEMORY READS: how a narrow parameter or store constant shows in the
 *  object, where a read stays or is reloaded, and what becomes of a read nobody uses. Read by raising passes, the
 *  structurer, and the dead-read and device pins. */
export interface LoadBehaviors {
  // WHAT, IN THIS COMPILER'S OBJECT, WITNESSES A NARROW DECLARED PARAMETER — the fact
  // raise/paramwidth.ts needs before it may retype `s32 a0` to `s8 a0`. Three answers, because
  // the compilers measured give three, and the pass refuses wherever the object is silent. Each
  // target below carries its own measurement, and raise/paramwidth.ts's header carries the
  // compiled pairs all three readings rest on.
  //
  //   • `'prologue-extension'` — the extension's POSITION decides it: a narrow-declared
  //     parameter widens at the very top of the function, a body cast widens at its use.
  //   • `'home-store-and-in-place'` — the position decides NOTHING, both spellings leading the
  //     function, and TWO other facts decide it together: the parameter is stored to an argument
  //     home nothing reads back AND widened in its own argument register. Each half alone has a
  //     compiled counterexample, so only the PAIR separates a declaration from a body cast.
  //
  //     THE HOME STORE IS AN `-O2` OBSERVABLE, AND `-g` IS NOT WHAT REMOVES IT. Measured on
  //     `int f(s8 x){ return x; }`: present at `-O2` and at `-O2 -g3`, absent at `-O1`, at `-O0`
  //     and at `-g` (which implies `-O0`). So the 42 real af rows that build at
  //     `-G 0 -non_shared -Wab,-r4300_mul -mips2 -EB -O2 -g3` DO carry it — checked at exactly
  //     those flags — and a target built at `-O1`/`-O0` would have to claim `'none'`. The
  //     in-place widening survives every one of those levels, but on its own it decides nothing,
  //     so the pass refuses there rather than reading half a pair.
  //   • `'none'` — the object does not distinguish the two at all, so no reading of it licenses
  //     the narrowing. It is a MEASUREMENT rather than a withholding wherever a target claims it.
  //
  // A compiler that sets nothing here also refuses, which is the right default for one nobody has
  // compiled the pair with (docs/level-tower.md: claim nothing about an unmeasured behavior).
  narrowParamWitness?: NarrowParamWitness;
  // Commutative load pairs re-spell in def (evaluation) order (structure.ts lowerDef). Absent
  // ⇒ true — verified byte-exact on agbcc and IDO; a compiler whose scheduler is shown
  // re-ordering independent loads opts OUT here.
  defOrderLoadPairs?: boolean;
  // Does a product of a NAMED load (`v = p[0]; ... v * q[3]`) and a fresh load compile to its
  // loads in source operand order, so that `defOrderLoadPairs`' def-order reading holds for it too?
  // agbcc's does for a SIGNED NARROW local (`short v = p[0];`, `s8 v = p[0];`), however often it is
  // read: Thumb sign-extends such a local where it is read as an int, and combine folds the load
  // into that extension, so the load moves down to the first use and is emitted there in operand
  // order (`v0 * a1[3]` loads `ldrsh r6,[r0,#0]` first, `a1[3] * v0` loads `a1[3]` first) while the
  // Thumb `mul rd, rm` is the same either way (sa3 sa2__sub_808399C). An `int` or unsigned narrow
  // local stays at its statement, where both source orders compile to one object (MEASURED: every
  // pairing of a u8/s8/u16/s16/int memory read and local, read once and twice). Only ONE named
  // side: two named values live past a call compile `mov r0, rX; mul r0, rY` with X the LEFT
  // operand, so def order would be wrong there. MEASURED against the same pair at canonical
  // flags: IDO 7.1 keeps the named load at its statement, and gcc 2.7.2 (both builds) and mwcc
  // read the `mult`/`mullw` operand order from the source, which the lift's machine order already
  // reads. Absent ⇒ a named operand keeps the machine order.
  namedLoadOperandInDefOrder?: boolean;
  // Does a commutative op whose operand is an ARITHMETIC subtree (not a load pair, which
  // `defOrderLoadPairs` reads) compile to its operands' subtrees in SOURCE order, so that the order
  // their inline ops sit in the block says how the source spelled it (structure.ts lowerDef
  // `evalOrderReversed`)? The machine operand order is the allocator's: agbcc's table-driven
  // checksum `c = (c >> 8) ^ tab[(u8)(c ^ d[i])]` evaluates the shift first and emits
  // `eor r2, r1` with the table read in the destination, so machine order spells
  // `tab[...] ^ c >> 8`, another object. MEASURED at canonical flags on the pairs `(c >> 8) ^ tab[..]`
  // in a loop, `(a >> 3) + p[a]`, `(a * b) | p[2]`, `(a - b) & p[a]` and `(a >> 3) ^ (b << 2)`
  // against their swaps: two objects on agbcc, and its lift of all ten reads back the source with
  // this set (machine order inverts the loop pair). The same pairs are two objects on gcc 2.7.2, KMC and
  // mwcc too, but there the block order is not the source's: set, the reading re-spells a pair
  // KMC and mwcc lift right (`(a - b) & p[a]`) and fixes none on gcc 2.7.2, so they leave it absent,
  // as IDO does (one object for most pairs). Absent ⇒ machine order.
  evalOrderOperands?: boolean;
  // Does this compiler EMIT a memory read in the block the source SPELLED it in? One direction
  // only: the def-block placement rule (StructureOptions.readsStayWhereWritten) re-spells a read
  // at the block the asm performed it in, which reproduces the asm iff nothing sinks a spelled
  // read past a branch and nothing lifts one to a dominator. The CONVERSE — the asm's read block
  // is where the source read — is FALSE even here, and no default may be declared as if it held.
  //
  // agbcc (gcc 2.9-arm) declares TRUE from its own sources plus compiled pairs: gcc's Makefile
  // SRCS compiles neither sched.c nor reorg.c and toplev.c never mentions flag_schedule_insns, so
  // there is no scheduler; and `s = *g; if (c) A(s); else B(s);` against `if (c) A(*g); else
  // B(*g);` emits one ldrb + one pool word versus one of each PER ARM, moving neither. gcse.c calls
  // one_code_hoisting_pass only `if (optimize_size)`, which toplev.c sets only for -Os, so at -O2
  // the hoister never runs. At -Os it runs, and on `if (c) A(*gp); else B(*gp);` it moves only the
  // pool ADDRESS load above the branch: each arm keeps its own dereference, so the read still
  // stays in the block that spelled it. That pair is committed: `corpus/agbcc-hoist-{O2,Os}.s` from
  // `corpus/probe-agbcc-hoist.c`, regenerated by `scripts/regen-flag-pair-probes.ts`, asserted in
  // hoist-level-probes.test.ts. The two passes that DO move a read between blocks at -O2 — loop
  // invariant motion, and the PRE that makes the converse false — are refusals the rule owes;
  // structure/analysis.ts carries them.
  //
  // ABSENT ⇒ the rule stands down, where ido/kmc-gcc/mwcc sit: each has a scheduler and none has
  // been put through that pair. A compiler opts in on its own evidence, never by inheriting.
  readsStayWhereWritten?: boolean;
  // Does a LOCAL initialised with a memory read its dominating TEST already performed cost this
  // compiler a SECOND load? The pair is the arm of `if (a && (p[1] & 0x7f) == 0x7f) { … }` spelled
  // `u8 v = p[1]; p[2] = v;` against `p[2] = p[1];`, and again with a store and with a call
  // between the local and its use. agbcc loads `p[1]` TWICE for every local spelling and once
  // for the inline one; ido7.1, gcc2.7.2kmc, gcc2.7.2 and mwcc_242_81 load it ONCE for every
  // local spelling, holding the register across the store and across the call. agbcc is the
  // odd one out of five, so the one agbcc-shaped claim that rested on it — raise/shortcircuit.ts's
  // `read-behind-effect`, "a copy analysis.ts spells as a local costs a load" — reads it here
  // rather than running on every target — on mwcc it costs the probe named at PPC_MWCC's value
  // its byte-match.
  // Read off the target by a raising pass (raise/pre-recovery.ts), not by the structurer.
  //
  // ABSENT ⇒ false: the refusal stands down, and a compiler opts IN on its own compiled pair. The
  // three descriptions that measured false (four compilers) set it anyway, so absent means
  // UNMEASURED rather than "no".
  reloadsLocalReread?: boolean;
  // Does this compiler convert a constant to a NARROW lvalue's type before it materializes it
  // for the store? Then the stored register's upper bits say the lvalue's signedness whenever
  // the narrow sign bit is set: `u16 *p; p[6] = -1;` loads 0xffff and `s16 *p; p[6] = 0xFFFF;`
  // loads -1. Measured on every bench compiler at its rows' flags by lifting the probe in
  // packages/cli/test/matching/narrow-store-constant.test.ts and reading the const each store
  // takes. Read by raise/storesign.ts (through raise/pre-recovery.ts).
  //
  // ABSENT ⇒ the seed stands down and a narrow store keeps the unsigned view; a compiler opts IN
  // on its own probe.
  narrowStoreConstantTakesLvalueType?: boolean;
  // Does the constant of a narrow READ-MODIFY-WRITE of one cell (`p->b &= -16`, `|=`, `^=`: a load of
  // the cell, one `and`/`or`/`xor` with a constant, the store back at the same width) carry the
  // cell's signedness? The stored register is the same for both cell types, so the store says
  // nothing; the constant can. agbcc does the op of a SIGNED byte or half (or of a bitfield's byte) in
  // that narrow mode and keeps the constant sign-extended (`mov #16; neg`), while an unsigned one is
  // done over the zero-extended load in SImode, where combine masks the constant to the cell's
  // nonzero bits (`mov #0xf0`; agbcc combine.c `simplify_and_const_int`, `constop &= nonzero`).
  // MEASURED both ways on agbcc at -O2 (s8/u8 `&= -16`, `&= 0xf0`, `|= 0x80`, `^= 0x80`, s16/u16
  // `&= -16`, a 4-bit bitfield store) by packages/cli/test/matching/narrow-store-constant.test.ts.
  // At -O0 and -O1 the signed op is a `mov #15` clear instead, a shape the reader does not take, and
  // `mov #0xf0` still comes from the unsigned cell only. Read by raise/storesign.ts. It is a fact
  // about a SAME-CELL RMW only: `p->b = x & 0xf0` with an int `x` gives `mov #16; neg` for a u8
  // lvalue too.
  //
  // ABSENT ⇒ no reading. Measured absent: gcc2.7.2 and gcc2.7.2kmc give one object for the two
  // types; ido7.1's load (`lb`/`lbu`) already says it. CodeWarrior is refuted on the builds that
  // share PPC_MWCC: at `-O4,p` mwcc_242_81 and mwcc_247_107 give `clrrwi` (-16) for an s8 `&= -16`
  // but `rlwinm 24,27` (0xf0) for an s8 `&= 0xf0` too, and mwcc_233_163n gives `clrrwi` for a u8
  // `&= -16`: the mask follows the literal. (At `-O0,p` all three re-mask with `clrlwi 24`.)
  rmwConstantTakesCellSign?: boolean;
  // Does this compiler load a `volatile` narrow signed read zero-extended and sign-extend it in a
  // register, never in the load itself? agbcc: yes — `*(volatile s16 *)a` is `ldrh; lsl #16; asr
  // #16` and `volatile s8` is `ldrb; lsl; asr`, where the plain `s16` read is `ldrsh`: the
  // sign-extend expander refuses a volatile MEM while expanding (`general_operand`, recog.c:918,
  // under `init_recog_no_volatile`, function.c:5564) and thumb.md:393-409 then extends in a
  // register; compiled at the canonical flags. So a lifted sign-extending narrow load is evidence
  // the source read was plain (`readCouldBeVolatile`): the device pin (frontend/device-pins.ts)
  // leaves it plain, and the `declared` stamp (raise/declared-volatile.ts) leaves it unplaced.
  //
  // ABSENT ⇒ false: a sign-extending load says nothing about the qualifier, and a device read is
  // pinned, and a read of a declared object placed, whatever its extension.
  volatileReadsExtendInRegister?: boolean;
  // Does this compiler RELOAD a cell stored through one spelling and read back through another —
  // two names, or a name and a numeric address, for the same byte? MEASURED at -O2, each probe
  // storing 5 to a word, 7 to one of its bytes, and reading the word back: IDO 7.1 reloads
  // (`D_80100000 = 5; ((u8 *)0x80100000)[1] = 7; return D_80100000;` is `sb; jr ra; lw v0`);
  // agbcc (`sRandCount = 5; ((u8 *)&sUnknown)[4] = 7; return sRandCount;` is `strb; mov r0,
  // #5`) and gcc 2.7.2 (`sb; jr ra; li v0, 5`) forward the stored value. IDO also reloads across
  // two externs, two statics, an array element beside a scalar, and a word-wide literal beside
  // a name. It reloads only a read that FOLLOWS the store: a read placed before a byte store
  // through another name is sunk past it (`v0 = D_80100004; ((u8 *)&D_80100000)[5] = 7;
  // return v0;` is `sb; jr ra; lw v0`). So where it holds, a pair of spellings in one block
  // outside any loop, the store first, is faithful lifted as-is, whether the asm carries both or
  // the map chose one; any other order, and every pair where it does not hold (an asm that went
  // back to memory proves the source did not spell the byte two ways), raise/offsetnames.ts
  // `cellSpelledTwice` declines.
  //
  // ABSENT ⇒ false: the compiler forwards (or is unmeasured, which declines the same pairs).
  reloadsAcrossSpellings?: boolean;
  // Does this compiler, AT THESE FLAGS, keep a plain read whose value nothing uses? A FLAG fact,
  // never written in a description: `targetFor` sets it from the optimisation level
  // (`keepsUnusedReadsAt`), so a target at other flags has it absent. Where it holds, a read
  // the lift finds unused is no evidence of `volatile`, and the dead-read pin
  // (frontend/dead-reads.ts) stamps only one the machine loaded into the register the compiler
  // discards a volatile read into (`discardsUnusedReadsInto`).
  //
  // ABSENT ⇒ false: the compiler deletes every plain read nobody uses, so one still in the target
  // was qualified.
  keepsUnusedReads?: boolean;
  // Does this compiler, AT THESE FLAGS, leave a plain read at a loop-invariant address in a loop
  // that stores nothing and calls nothing, where an optimizing level moves it out ahead of the
  // loop? A FLAG fact, like `keepsUnusedReads`: `targetFor` sets it from the optimisation level
  // (`keepsLoopInvariantReadsAt`), never a description. Where it holds, a read the machine makes
  // each time round says nothing about `volatile`, and the poll-read pin (frontend/poll-reads.ts)
  // stamps none.
  //
  // ABSENT ⇒ false: the compiler moves such a read, so one still made each time round was
  // `volatile` in the source, and the pin stamps it.
  keepsLoopInvariantReads?: boolean;
  // Does this compiler leave a plain read at a loop-invariant address in a loop that also STORES,
  // at a level that moves it out of a loop that does not (`keepsLoopInvariantReads` absent)?
  // COMPILED, mwcc 2.4.2, 2.3.3 and 2.4.7 at `-O4,p`: a store in the loop keeps the plain poll read
  // in it in every probe (`while (*(s32 *)A & 3) ((s32 *)B)[5] = a0;`, a global store, a
  // do-while). agbcc, IDO 7.1 and KMC gcc 2.7.2 move it in some of those shapes (agbcc and IDO by
  // alias analysis the lift cannot see), so they leave it absent, and the poll-read pin
  // (frontend/poll-reads.ts) stamps such a loop's tested reads.
  //
  // ABSENT ⇒ false: a store does not keep the read, and the pin stamps it.
  keepsInvariantReadsBesideStores?: boolean;
  // DOES A STORE KEEP A READ IN ITS LOOP ONLY WHERE THEIR TYPES MAY ALIAS? Strict aliasing: agbcc
  // at `-O2` and `-Os` (toplev.c:3616, `optimize >= 2`; `-Os` forces 2) takes two accesses in
  // disjoint alias sets for apart whatever their addresses (alias.c `true_dependence`,
  // `DIFFERENT_ALIAS_SETS_P`), so a store through a stepped pointer keeps a read at a fixed address
  // only where one of the two is a byte (`while (*(u16 *)0x4000006 != 160) *p++ = 0;` with `s32 *p`
  // loads the register once, ahead of the loop). Read by the poll-read pin (frontend/poll-reads.ts
  // `keptBesideMoving`).
  //
  // ABSENT ⇒ a store at an address the loop moves keeps every read beside it: agbcc at `-O1`, KMC
  // gcc 2.7.2 (which has no alias sets), and IDO 7.1, measured at `-O2` with a `u16`, a `u8` and an
  // `s32` read beside an `s32` and a `u16` stepped store.
  strictAliasing?: boolean;
  // HOW THIS COMPILER MOVES a plain store at a loop-invariant address out of a poll loop (a loop
  // whose test reads memory at a fixed address, pinned `volatile`), which the effect contract
  // refuses to print plain (contracts.ts `sunkPollStore`). COMPILED at the canonical flags:
  //   'sinks'  — agbcc: loop.c `load_mems` keeps the cell in a register and writes it once after
  //              the loop, unless an access the alias pass cannot tell apart from it keeps it;
  //   'hoists' — IDO 7.1 and KMC gcc 2.7.2 at `-O2`: a lone store of a value the loop does not
  //              change, made each time round, is written once ahead of the loop (IDO: `while
  //              (*(vu32 *)A & 3) ((s32 *)B)[5] = a0;`, a global store, a do-while, and past an
  //              unrelated `if`, a `break`, a `return` or a `&&` in the condition; KMC: `while
  //              (*(vu32 *)A & 3) { ((s32 *)B)[1] = 5; s += *q++; }`, `B[1] = gV;` and `gW = a0;`
  //              beside that read, which KMC keeps in the loop without it). A value the loop
  //              computes, a store under an `if`, and a call stay in it on both. Beside a second
  //              cell's store KMC keeps it, and IDO only where it cannot tell the two addresses
  //              apart: `{ ((s32 *)B)[1] = a0; gW = a1; }` writes gW once ahead of the loop, and
  //              `{ gW = a0; p[3] = a1; }` keeps both (contracts.ts `hoistedStore`).
  //   Either only where the level moves loop-invariant code (`keepsLoopInvariantReads` absent):
  //   gcc's loop pass runs from `-O1`, and agbcc `-O0` keeps the store in the loop.
  //
  // ABSENT ⇒ the store stays in the loop: mwcc kept it in every probe, those shapes KMC moves
  // included (mwcc 2.4.2 `-O4,p`).
  pollStoreMotion?: 'sinks' | 'hoists';
  // DOES THIS COMPILER MOVE a plain read at a loop-invariant address out of a loop from PAST one
  // of the loop's branches? COMPILED at `-O2`: IDO 7.1 loads `do { ((s32 *)A)[5] = a0; } while
  // ((*(vu32 *)B & 3) || (*(u32 *)C & 1));`'s C once ahead of the loop; agbcc keeps it
  // (`maybe_never` and Thumb's `may_trap_p`, loop.c), and so do KMC gcc 2.7.2 and mwcc 2.4.2 at
  // `-O4,p`. Read by the poll-read pin (frontend/poll-reads.ts), which then pins a read the loop's
  // exit tests wherever in the loop it is. KMC is left absent on that probe and on
  // `synthetic:retpost_tail`'s plain loop bound, though it moves the read of `while (s < 100) {
  // …; if ((*(u32 *)A & 3) == 0) break; }` (KNOWN GAP: setting it costs that row its match).
  //
  // ABSENT ⇒ false: past the loop's header, only a rotated poll's read and a tested read of a cell
  // the loop's entry reads are the pin's.
  movesReadsPastBranches?: boolean;
  // WHERE DOES THIS COMPILER PUT A READ NOBODY USES, at a level that keeps a plain one
  // (`keepsUnusedReads`)? The register a `volatile` read with no consumer is loaded into, and no
  // plain local is ever homed in. COMPILED at the keeping levels, one statement per line:
  // `*p;`, `s->b;`, `gV;` and `(*p, 1)` through a volatile lvalue load into `r0` on mwcc 2.4.2,
  // 2.4.7 and 2.3.3 at `-O0,p`, and into `$zero` on IDO 7.1 at `-O1` and `-O0`; the plain
  // `x = p[5]; x = 0;` takes a home there instead (`lwz r31`, `lw t6` and a frame store), and so
  // does a `register` local (`lwz r31`, `lw a2`). Over the 409 complete Mario Party 4 units built
  // at `-O0,p`, 924 non-frame loads nothing reads land in r17-r31 and f18-f31, and exactly one in
  // r0: WipeExecAlways's `wipe->type;`, a `volatile u8` member. So a dead load into this
  // register is a qualified read, and the dead-read pin (frontend/dead-reads.ts) stamps it at a
  // keeping level too. mwcc keeps one plain read in r0 as well, a read under an arithmetic or a
  // cast nothing uses (`p[5] + 1;`, `(char)p[5];`), which no real unit holds: that is the pin's
  // residue. A load this register took and an op then wrote to a home (`lwz r0` + `extsb r31,r0`,
  // a plain `s8` local) is not discarded (frontend/dead-reads.ts `leftInDiscardRegister`). One
  // register cannot name a pair: IDO discards a doubleword into zero:at, `lw zero,0(a0)` +
  // `lw at,4(a0)`, which frontend/mips.ts `emitLoad` reads as the pair this register heads.
  //
  // ABSENT ⇒ the compiler has no such register, or it is unmeasured. agbcc, gcc 2.7.2 and KMC
  // gcc 2.7.2 at `-O0` have none: a volatile `*p;` is an `ldr r0`/`lw v0` nothing stores, the
  // same instructions as a `register` local assigned and overwritten, so the pin cannot tell the
  // two apart there and refuses rather than drop the read.
  discardsUnusedReadsInto?: string;
}

/** Which SOURCE SPELLINGS the compiler accepts, and which of them it builds into one object: initializers, pointer
 *  conversions, address arithmetic, far members, a plain `char`'s sign, float products and literals. Read by the
 *  printer, rank.ts and the L3 variations' target gates, and by the passes that pick a declaration's or an access's
 *  spelling. */
export interface SpellingBehaviors {
  // A subscript over a DECLARED ARRAY OBJECT expands its base ahead of the index, where every
  // pointer or cast base expands it last — so the instruction order in the target's own assembly
  // says which of the two the source wrote, and `raise/globalshape.ts` may derive an array shape
  // for a global no symbol map describes. Absent ⇒ the derivation is empty and every indexed
  // global keeps today's `((T *)&gSym)[i]` cast spelling.
  //
  // "Expands it last" is about the SUBSCRIPT, and a second consumer reads the same flag for a
  // question that is not: `orderLicensedGlobals` asks only where the base was materialized, and a
  // pointer LOCAL materializes it in its own initializer STATEMENT, before the subscript runs —
  // so `u16 *p = (u16 *)&gTbl; p[i]` is base-first in the object while `(p = (u16 *)&gTbl)[i]` is
  // index-first, both through this same fork (compiled; raise/globalshape.ts's header carries the
  // four-way table). This flag is therefore NARROWER than that consumer's mechanism — statement
  // ordering needs no fork, only a compiler that does not schedule — so the home variation is denied
  // to ido/kmc/mwcc for a reason that is not its own. Under-reach, unmeasured, and the fix when a
  // row asks for it is a datum of its own rather than a widening of this one.
  //
  // Set on agbcc, where the fork is `gcc/c-typeck.c build_array_ref`'s
  // `TREE_CODE (TREE_TYPE (array)) == ARRAY_TYPE && TREE_CODE (array) != INDIRECT_REF` and both
  // spellings were compiled against the same target. NOT set anywhere else: whether ido, kmc or
  // mwcc distinguish them at all is unmeasured, and `docs/level-tower.md`'s rule for an
  // unmeasured compiler behavior is to claim nothing. Read off the target by a raising pass
  // (`inferGlobalArrays`), and by the options builder, which lays out a context-declared struct
  // array's element only here (structuring-options.ts `contextArrayElementsOf`): `gBgInfo[i].hOfs`
  // is that same declared-array subscript, and every cast spelling of it the pointer sum.
  arrayShapeFromStride?: boolean;
  // Does this compiler's C front end take a DESIGNATED array element in an initializer —
  // `u8 a[16] = { 1, [8] = 2 };`? A fact about the dialect the compiler parses, not about C or
  // C++ as languages: GNU C had it long before C99, and agbcc and gcc 2.7.2 (KMC's build and the
  // plain one) compile the line above, while IDO 7.1's cfe ("Syntax Error") and every mwcc build
  // the benchmark ships, 2.3.3, 2.4.2 and 2.4.7 ("expression syntax error"), refuse it — each
  // compiled. Read by the C-family printer (`SFn.designators`) where a constant image
  // (l3/constinit.ts) leaves elements out: it spells the element after a run of them by index,
  // and without this spells the run as zeros, which a compiler that cannot parse the index takes.
  // Absent ⇒ zeros, the spelling every C compiler parses.
  designatedInitializers?: boolean;
  // Does this compiler's C front end REFUSE the three pointer conversions C makes implicitly — an
  // integer to a pointer, a pointer to an integer, and an object pointer to one of another
  // pointee — as C++ does? Every mwcc build the benchmark ships refuses all three in C, compiled
  // with `-lang=c`: 2.4.2 and 2.4.7 ("illegal implicit conversion" of an `unsigned int` to an
  // `int *`) and 2.3.3 ("cannot convert"). agbcc, IDO 7.1 and both gcc 2.7.2 builds compile the same three
  // calls at their canonical flags. Read by the C-family printer (`SFn.strictConversions`), which
  // then casts an argument to its callee's declared parameter and a pointer of another pointee
  // into a pointer slot exactly as it does for C++ (backend/cfamily.ts `argConversion`,
  // `legalizePointerWrites`), and by the store of an integer into a declared pointer cell
  // (structure/pointer-spelling.ts `intoPtrCell`, which declines that store under C++, where only a
  // cast to the cell's own type converts). Each cast is the conversion the compiler would
  // otherwise have made, so it changes no instruction. Absent ⇒ C's implicit conversions.
  strictPointerConversions?: boolean;
  // The single-add-immediate derivation reach for the /nearbase variation (l3/nearbase.ts):
  // neighbor absolute addresses within this many bytes may share one base local. Thumb's
  // `add rd, #imm8` reaches 255. Absent ⇒ the variation stands down for this target.
  nearBaseSpan?: number;
  // Does this compiler CONSTANT-FOLD a constant SUBSCRIPT into the literal address it
  // materializes for an inline constant-address access? agbcc does: `((u8 *)0x3001100)[3]`
  // emits `.word 0x3001103` + `ldrb [r1]` where `u8 *p = (u8 *)0x3001100; p[3]` keeps
  // `.word 0x3001100` + `ldrb [r1, #0x3]`. True is what lets an offset surviving into the memory
  // operand say anything about the source at all; what l3/basecse.ts's `/basefold` admission
  // does with it — and why that is a differ-refereed candidate rather than a default — is that
  // file's header. A compiler opts in on its own compiled pair and never by inheriting: the MIPS
  // and PPC lanes put the addend in the instruction by construction (`lui`/`%lo`, `lis`/`ori`),
  // so a surviving offset carries no information there. Absent ⇒ the row is never offered.
  foldsConstAddrOffset?: boolean;
  // Does this compiler build a loop compare against a bound the source held in a local apart from
  // the same compare against the literal? True is what makes l3/regspell.ts's `/bound-local` worth
  // a compile. The lift prints both as the literal, and what tells them apart in the object differs
  // per compiler:
  //   - agbcc: combine.c `simplify_comparison` rewrites a literal's `x < C` to `x <= C - 1` before
  //     register allocation, so `while (i < 0x368)` compiles to `ldr =0x367; bls` and only a held
  //     bound compiles to `cmp r1, r4; bcc` (sa3 GetSaveSectorChecksum). A strict compare against
  //     a constant is evidence of the register here.
  //   - gcc 2.7.2 (both builds) and IDO 7.1: a literal that fits the immediate compares through
  //     `sltiu`/`slti`, a held bound through `li s1, C` and `sltu`/`slt` against the register. The
  //     lift erases which, so the candidate is a ranked guess beside the literal, not evidence.
  //     A loop that strength reduction rewrites (a pointer walk at `-O2`) builds one object from
  //     the pair, which costs the candidate's compile and nothing else.
  // MEASURED at canonical flags on `do { h(i); i += 3; } while (i < 0x368);` against the same loop
  // over `n = 0x368`: agbcc, IDO 7.1, gcc 2.7.2 (`-O1` and `-O2`) and KMC gcc (`-O2`) build two
  // objects; mwcc builds one, so it leaves this absent. Absent ⇒ the variation is never offered.
  buildsLocalBoundApart?: boolean;
  // Can a product whose left operand is a parameter copied into a local first (`v = x; v = v * y;`)
  // compile differently from the inline product (`x * y`)? agbcc's can: where a second narrow
  // parameter is extended beside the product, the copy keeps an `add r3, r1, #0` ahead of the
  // parameter's extension and multiplies in place, where the inline product extends the incoming
  // register itself (pokeemerald MathUtil_Mul16Shift). It is a register-allocation outcome rather
  // than a rule: s32 operands, a constant right operand or a lone narrow pair compile to one object.
  // IDO 7.1, gcc 2.7.2 (both builds) and mwcc build one object from the MathUtil_Mul16Shift pair at
  // their canonical flags. True is what makes l3/regspell.ts's `/argmul` a ranked candidate worth
  // compiling. Absent ⇒ the variation is never offered.
  copiesParamIntoProduct?: boolean;
  // Does a STORE to a struct member past the ISA's displacement range compile differently from the
  // same store through a cast of the base (`p->f38 = v` against `*((u8 *)p + 38) = v`)? agbcc's
  // does: expand_assignment (gcc/expr.c) expands only the base of a COMPONENT_REF target (:2535)
  // and evaluates the right-hand side first in store_field (:2624), and it expands a cast target
  // whole (:2689) before the right-hand side (:2747). Measured on agbcc for a loaded, a constant, a
  // computed and a parameter right-hand side: every pair builds two objects, and a hoisted
  // `u8 *d = &p->f38; *d = v;` builds the cast's. True reads a moved store whose right-hand side
  // is computed before its address as struct evidence (raise/structs.ts `memberStoreOrder`).
  // ido, KMC, GCC 2.7.2 and the three mwcc builds put the two spellings in one object, a loaded
  // right-hand side included, so they leave it absent. `/far-cast`, the lift that keeps such a
  // store on its materialised address, is offered on every target and does not read this.
  farMemberStoreOrder?: boolean;
  // Does a member past the displacement range get its OWN materialised base at every access, so
  // that one base read or written at two distinct offsets is a pointer the source held? Stated
  // as the displacement `past` which that holds: a base materialised with a displacement whose
  // magnitude exceeds it was built for one access. agbcc's is 0, every base: `p->f38 + p->f39`
  // compiles to `add r0, #0x26; ldrb [r0]` and `add r1, #0x27; ldrb [r1]`, while
  // `u8 *d = &p->f38; d[0] + d[1]` shares one `add r1, #0x26` between `ldrb [r1]` and
  // `ldrb [r1, #1]`, and only the pointer spelling rebuilds those bytes. ido's is 32767, the
  // `addiu` reach: inside it ido shares one `addiu at, a0, 32767` across adjacent members
  // (`sb a1, 7232(at); sb a2, 7233(at)`), and past it the assembler expands every member access
  // to its own `lui at, 3; addu at, at, a0` while a held `u8 *d = &p->b` (b at 200000) shares one
  // `lui at, 3; addu v0, a0, at` between `sb t6, 3392(v0)` and `sw zero, 3396(v0)`. True refuses
  // raise/structs.ts's displaced-access fold for such a base (`held-pointer-offsets`). The three
  // mwcc builds share one `addis` base across members and a held pointer alike, and KMC and
  // GCC 2.7.2 lift the held pair as members at the same bytes, so they leave it absent. Absent ⇒
  // the fold reads a shared base as members.
  farMemberBasePerAccess?: { past: number };
  // Does a NARROW store (a byte or a halfword) spelled as a struct member compile differently from
  // the same store spelled as a subscript of a narrow pointer (`p->f12 = 0` against `p[6] = 0`)?
  // agbcc's can, at any offset: thumb.h GO_IF_LEGITIMATE_ADDRESS (:810-820) refuses an sp or
  // frame-pointer base for a mode under four bytes, so expr.c init_expr_once (:215-256) leaves
  // `direct_store[QImode]` and `direct_store[HImode]` at 0, and store_field (expr.c:3806,
  // `mode != BLKmode && !direct_store[mode]`) expands a narrow COMPONENT_REF store through
  // store_bit_field, a masked read-modify-write that combine folds back to one `strh`/`strb`. The pseudos
  // it made change which register the stored value and the base live in, and WHICH STORES THAT
  // SHOWS ON IS NOT A PROPERTY OF THE VALUE. Compiled on agbcc, member against subscript: a stored 0
  // or all ones (store_fixed_bit_field, expmed.c:550-607, leaves out the `ior` or the `and`), a
  // halfword constant past 255, an or-ed update (`|= 1`), a byte `x | 1` whose `1` a later store
  // shares, and at a FRAME base two loaded halfwords (`sa3:sub_8060940`, where combine cannot fold
  // the masked store back onto an sp base) each build another object; two small distinct
  // constants, two variables and an increment build one. ido 7.1, KMC, GCC 2.7.2 and the three mwcc
  // builds (at -O0,p and -O4,p) build one object from every pair measured, so they leave it absent.
  // True offers `/narrow-member` (l3/offmember.ts `spellNarrowMembers`). Absent ⇒ never offered.
  narrowMemberStoreDiffers?: boolean;
  // Does this compiler fold a pointer local's OWN ADVANCE back into the memory operand —
  // `*p = a; p = p + 1; *p = b;` → `strh [r3, #0]` + `strh [r3, #2]`, no `add` — so the advanced
  // spelling emits the indexed one's stores wherever the pointee is not volatile? agbcc does, on
  // its own compiled evidence: the four corners in test/advance.test.ts's header, each built
  // through the benchmark's agbcc against `kleod:StreamCmd_SetWindowRegs`'s object, and the pair
  // `TARGET_BEHAVIOR_READINGS` compiles to one object in the matching suite. True ⇒
  // the `advance` registry entry's target gate withholds the UN-QUALIFIED variation, whose spelling this compiler cannot
  // distinguish from the indexed one it already offers; `/advance/volatile` still rides, because
  // `volatile` is what bars the fold and that product is the match on this row. Absent ⇒ falsy ⇒
  // the plain variation ships, which is the conservative reading for a compiler whose pair nobody has
  // compiled — a compiler opts in on its own evidence and never by inheriting.
  foldsPointerAdvance?: boolean;
  // Does this compiler build a word global read through a pointer conversion, or stored a pointer
  // it converts implicitly, into the object of the bare integer spelling? agbcc does: under
  // `extern u32 g;` the pointer spelling of a cell, `g = (void *)((u8 *)g + 4); … (gLimit ^ (u32)g)`,
  // and the integer one, `g = g + 4; … (gLimit ^ g)`, are one object (the pair
  // `TARGET_BEHAVIOR_READINGS` compiles), the implicit conversion costing a warning. True ⇒ the
  // `int-cell` registry entry's target gate withholds that variation, which can only tie the
  // default's bytes here. It does not tie the warning: under -Werror the pointer spelling does not
  // build against the integer declaration and the integer one does, which no gate sees, since the
  // witness and the bench compile without -Werror. IDO builds the pair into two objects and
  // CodeWarrior rejects the pointer store, so both are offered. KMC gcc builds one object too and
  // does not declare it: the matching suite compiles each witness on one compiler. Absent ⇒
  // offered.
  pointerIntConversionIsFree?: boolean;
  // Does this compiler keep the constant addend of a POINTER sum's offset where the source put it,
  // and move an INTEGER sum's out to the base? agbcc does: `(u8 *)((u32)g + ((a << 4) + 772))`
  // computes `(g + 772) + (a << 4)` (fold-const.c:5033-5058, `A + (V + C)` → `(A + C) + V`), while
  // `(u8 *)g + ((a << 4) + 772)` computes `g + ((a << 4) + 772)` (c-typeck.c:2663-2692 distributes
  // the constant, fold-const.c:4997-5011 folds it back), which is what the project's own
  // `g->arr[a]` compiles to. Compiled at each toolchain's canonical flags, with `g` a struct
  // pointer, a `void *` and a `u32`, as a call argument and under a dereference: agbcc,
  // gcc2.7.2kmc and gcc2.7.2 build the two spellings into two objects wherever the offset has a
  // constant addend and into one where it has none; ido7.1 builds one object every time, and
  // mwcc_242_81 is CodeWarrior's index-first order (structure/pointer-spelling.ts, THE INTEGER
  // SUM). Two rules read it. True ⇒ the arithmetic table's value row (ARITH_ROWS) spells an
  // undeclared pointer global plus an integer with a constant term as the pointer sum where the
  // sum is a value rather than an access's address; and the structurer declares `u8 *` a temp
  // holding a pointer global's value that is the base of such a sum (`declaresBytePointer`),
  // which an integer temp would compile as `(t + K) + x`. Through a temp ido7.1 does build two
  // objects, the byte pointer's index first where the integer temp and the struct source keep the
  // base first, and mwcc_242_81 builds one (the cli matching suite's pointer-spelling.test.ts).
  // Absent ⇒ the integer sum and the integer temp.
  keepsPointerSumAddend?: boolean;
  // Does the compiler's constant folder RE-ASSOCIATE a commutative op with a constant operand (a
  // product with a constant factor, and the same for `&`, `|` and `^`), and how does the object say
  // which spelling it came from? gcc 2.x's fold-const.c (`associate:`, through `split_tree`,
  // reached from MULT_EXPR, BIT_AND_EXPR, BIT_IOR_EXPR and BIT_XOR_EXPR alike) builds a source
  // `(A * C) * B` as `A * (B * C)` and a source `A * (B * C)` as `(A * C) * B`, so a machine
  // product `mul(X * C, Y)` printed as the tree it is, `X * C * Y`, recompiles to `X * (Y * C)`:
  // another object. Its inverses are `Y * C * X` (folded to `Y * (X * C)`) and `X * (Y * C)`
  // (folded to `(X * C) * Y`), the same machine tree with the two operands of the outer product in
  // either order, and the object tells them apart:
  //   • `'evaluation-order'` (agbcc): expand evaluates the folded product's first operand first.
  //     A narrow load in `Y` is emitted (with its extension) ahead of `X * C` under `Y * C * X`
  //     and after it under `X * (Y * C)` (pokeemerald CalculatePPWithBonus loads `pp` first).
  //     A word load is deferred to the product, so its address load is the one placed: a global's
  //     `ldr rN, =gW` lands ahead of `X * C` or after it, and a word read off a register base
  //     (`p[1]`) evaluates nothing ahead and builds one object from both spellings. The Thumb
  //     `mul` operand order is the allocator's.
  //   • `'operand-order'` (gcc 2.7.2, both builds): the `mult` operand order is the folded tree's,
  //     `mult Y, X*C` from `Y * C * X` and `mult X*C, Y` from `X * (Y * C)` (gcc 2.7.2 at -O1 builds
  //     both from one object where `Y` is a deferred word load; KMC at -O2 keeps them apart).
  // MEASURED at canonical flags on `p[1] * 20 * ((a & b) >> 3)` and its three re-associations,
  // and on `((a + b) & 0x1f0) & (p[1] >> 3)` for the bitwise ops: IDO 7.1 and mwcc build each
  // spelling as written (no re-association), so they leave this absent, and an absent value
  // prints the machine tree as it is. A round trip (compile, default lift, recompile) of 780
  // generated probes on agbcc and both gcc 2.7.2 builds moved 791 pairs DIFF to MATCH and none
  // MATCH to DIFF. Except a NARROW X: c-typeck shortens `X | C` to X's type, so the folder sees a
  // conversion and leaves the tree as written.
  // The same fold re-associates a SUM with a constant term, `X + (i + K)` against `(X + K) + i`,
  // which `/narrow-range` reads where it declares `i` narrow (l3/narrowdecl.ts
  // `keepAddendAssociation`): COMPILED on agbcc, gcc 2.7.2 and KMC (the synthetic `tlj_skip` loop
  // builds from `X + K + i` and not from `X + (i + K)`), where mwcc builds each sum as written and
  // IDO 7.1 the two alike.
  reassociatesConstantOperand?: 'evaluation-order' | 'operand-order';
  // Whether a plain `char` is signed, read where a context declares a global `char` and the lift
  // asks whether a narrow read of it agrees with that declaration (structure.ts
  // `storageDisagrees`). The compiler's default, with no flag; `targetFor` applies the flags that
  // change it (`-funsigned-char`/`-fsigned-char`, IDO's `-signed`, mwcc's `-char`). MEASURED,
  // `s32 g(void){ return gC; }` over `extern char gC;` at each toolchain's canonical flags: agbcc
  // `ldrb` and ido7.1 `lbu` (unsigned), gcc2.7.2 `lb` (signed; gcc2.7.2kmc's canonical
  // `-funsigned-char` makes it `lbu`), mwcc_242_81 `lbz` + `extsb` (signed). ABSENT ⇒ unmeasured,
  // and a narrow read of a declared plain `char` agrees with neither sign, so it is spelled
  // through its address.
  plainCharSigned?: boolean;
  // Can this compiler CONTRACT a float multiply and the add or subtract that reads it into one
  // fused instruction, which rounds once? mwcc can: `-fp_contract on` (set on some pikmin,
  // marioparty4 and ac-decomp units) turns `a * b + c` into `fmadds` and `-(a * b) + c` into
  // `fnmsubs`, but only within one expression, so the structurer names every such product
  // (StructureOptions.contractsFloatProducts) and the spelling compiles to the unfused pair under
  // either setting. The MIPS targets cannot: MIPS II (ido7.1 `-mips2`) and MIPS III (kmc `-mips3`)
  // have no fused multiply-add, and naming the product there only moves the register allocation
  // off the object (`fpu-lift.test.ts` pins one on ido7.1).
  //
  // ABSENT ⇒ false. A compiler with a fused multiply-add must opt in; the no-FPU targets never
  // compute on a float at all.
  contractsFloatProducts?: boolean;
  // Does this compiler read a double literal's shortest round-trip decimal (`ir/float-bits.ts`
  // `doubleLiteral`) back as the same double? That is how an `fconst` is printed, so its
  // producers run only where this is true. agbcc does: c-lex.c:1308 hands the token to
  // REAL_VALUE_ATOF at DFmode, which is real.c:461 `ereal_atof` → `asctoe53` (:3512) →
  // `asctoeg(s, y, 53)` (:3533), a conversion in extended precision rounded once to 53 bits.
  // `'normal'` is every normal double and the two zeros, and no denormal: COMPILED on mwcc_233_163n,
  // mwcc_242_81 and mwcc_247_107 (`-proc gekko -O4,p`), 598 doubles (0, -0, the largest, 0.1, pi,
  // 2^-16, the two int->float bias constants and 590 random finite normal patterns) spelled by
  // `doubleLiteral` in a `double tbl[]` initializer, each read back from `.data` bit for bit, 598/598
  // on all three; 2.4.2 and 2.4.7 read the least and the largest denormal back as +0.0, and 2.3.3
  // rejects `5e-324` as out of range. `true` on ido7.1 (`-mips2 -O2 -G0`), gcc2.7.2 and
  // gcc2.7.2kmc: COMPILED the same way over 600 doubles, the least and the largest denormal, the
  // least negative one and -0 among them, 600/600 on all three.
  //
  // ABSENT ⇒ unmeasured, and a literal declines.
  roundTripsDoubleLiterals?: true | 'normal';
  // Does this compiler read a SINGLE literal's shortest round-trip decimal with an `f` suffix
  // (`ir/float-bits.ts` `floatLiteral`) back as the same single? That is how an `fconst` into an
  // `f32` is printed, so the MIPS frontend builds one from an `mtc1` of a constant word, and the
  // PowerPC one from a constant pool entry, only where this is true. COMPILED on ido7.1
  // (`-mips2 -O2`), gcc2.7.2kmc (`-mips3 -O2`) and gcc2.7.2 (`-mips3 -O1`): 1000 single patterns
  // (0, -0, the least denormal, the largest denormal and normal, 0.1f, 1.0f, 2^24 + 2, and 983
  // random finite words) spelled by `floatLiteral` in a `float tbl[]` initializer, each read back
  // from `.data` bit for bit, 1000/1000 on all three. IDO warns on a denormal (`Warning 763 …
  // outside range representable for type 'float'`) and stores the right bits. The same 1000
  // patterns, compiled by mwcc_233_163n, mwcc_242_81 and mwcc_247_107 (`-proc gekko -O4,p
  // -sdata 0`), read back 1000/1000 on all three.
  //
  // ABSENT ⇒ unmeasured, and the constant word stays a word, which a float read refuses.
  roundTripsFloatLiterals?: boolean;
}

/** How the compiler SIZES and places declared data: struct and union rounding, member alignment, enums, bitfields, and
 *  function-scope statics (aggregate.ts, raise/structs.ts, structure/local-statics.ts). */
export interface AggregateLayoutBehaviors {
  // A LAYOUT fact rather than a canonicalization one, kept here because it is the COMPILER's:
  // the size, in bytes, it aligns and rounds EVERY struct and union to, whatever its members.
  // agbcc: 4 — `sizeof(struct { u16 h; })` is 4, and `struct { u8 a; union { u16 h; u8 b[2]; } u; }`
  // seats `u` at 4 (gcc 2.9's arm STRUCTURE_SIZE_BOUNDARY). ido7.1, gcc2.7.2kmc and mwcc_242_81
  // answer 2 and 2: the natural layout, 1. Compiled as `return sizeof …` / `return (int)&((T *)0)->m`
  // at each row's flags; gcc2.7.2 (-O1), mwcc_233_163n and mwcc_247_107 answer the same as their
  // descriptions' measured compilers. Read by raise/structs.ts (through raise/pre-recovery.ts),
  // which sizes a recovered UNION member with it, and by raise/struct-arrays.ts, which declines
  // an element struct whose stride it would round (agbcc: a stride-6 `u16 [3]` row is 8 bytes).
  //
  // ABSENT ⇒ unmeasured: the union recovery declines every union narrower than a word, and the
  // struct-array recovery declines every element struct. No value is safe to assume, since one
  // too small mislays the fields after it on agbcc (and mis-strides an element struct) and one
  // too large drops the pad in front of them everywhere else.
  aggregateBoundary?: number;
  // The largest alignment any member of a struct takes, in bytes (BIGGEST_ALIGNMENT): agbcc 4,
  // thumb.h:358, so a `long long` member sits at a word. With `aggregateBoundary` it is what sizes
  // a declared aggregate (`aggregate.ts`). ABSENT ⇒ unmeasured, and no aggregate is sized.
  largestAlignment?: number;
  // The bytes an enum takes as a struct member (`aggregate.ts`). agbcc: 4 — flag_short_enums is 0
  // unless `-fshort-enums` is given (toplev.c:3552-3554 with no DEFAULT_SHORT_ENUMS), so an enum
  // whose values fit an int is an int (c-decl.c:6123-6135); compiled, `sizeof(enum {K0, K1})`
  // and `enum {B0 = 300}` are both 4. `targetFor` drops it under `-fshort-enums`, and an enum
  // declared with an attribute (`packed`), or with a value an int cannot hold, is not sized
  // (proto-context.ts). ABSENT ⇒ unmeasured,
  // and an aggregate with an enum member is not sized.
  enumBytes?: number;
  // How a struct's bitfields are placed (`aggregate.ts`). 'contiguous' — each at the bit after the
  // one before, straddling a byte or a word of its declared type, with the next member that is not
  // a bitfield at the first byte past it that its alignment allows. agbcc: thumb.h defines no
  // PCC_BITFIELD_TYPE_MATTERS, so stor-layout.c:404-405 lays a bitfield at bit alignment and
  // skips the no-straddle rule of :462-481 (compiled: `{u32 a:20; u32 b:20; u8 c;}` puts `c` at
  // 5, `{u32 a:31; u32 b:31; u32 c:2;}` is 8 bytes, `{u8 a:5; u8 b:5; u8 c;}` puts `c` at 2). A
  // zero-width bitfield, which moves the next member to EMPTY_FIELD_BOUNDARY, is not placed.
  // ABSENT ⇒ unmeasured, and an aggregate with a bitfield is not sized.
  bitfieldPacking?: 'contiguous';
  // What `__attribute__((packed))` written as a struct or union's own (proto-context.ts `packs`)
  // does to its layout (`aggregate.ts`). 'byte' — every member is aligned to a byte and the whole
  // is not rounded to `aggregateBoundary`: stor-layout.c:283-288 caps a DECL_PACKED field at
  // BITS_PER_UNIT and :357-359 (a union :642-644) skips STRUCTURE_SIZE_BOUNDARY for a TYPE_PACKED
  // record. A nested aggregate member keeps its own layout, and is placed at the next byte.
  // MEASURED with `.word`s of `sizeof`, `__alignof__` and `&((T *)0)->m`: agbcc -O2 lays
  // `union U { struct { u8 a; u8 b; } __attribute__((packed)) s; u16 all; } __attribute__((packed))`
  // out at 2/1 (4/4 unpacked), `struct P { char c; int i; short s; } __attribute__((packed))` at 7/1
  // with `i` at 1, and `struct { char c; struct P p; char d; }` at 12 with `d` at 8; gcc 2.7.2 -O1
  // and gcc2.7.2kmc -O2 answer the same, with 9 for the last (their boundary is 1). ido7.1's cfe
  // and mwcc_242_81 refuse the attribute (a syntax error; "illegal or unsupported __attribute__").
  // ABSENT ⇒ unmeasured, and a packed aggregate is not sized.
  packedAttribute?: 'byte';
  // How the compiler lays out a FUNCTION-SCOPE STATIC: the least alignment of an array, the
  // alignment of a string-literal initializer, and whether a zero scalar keeps its `.data`. The
  // bytes of a static do not say how the source declared it; these, with the alignment and
  // section the target shows, say which declaration lands it there (structure/local-statics.ts).
  // A LAYOUT fact like `aggregateBoundary`, and the compiler's, read by the structurer.
  //
  // ABSENT ⇒ unmeasured, and a function that defines a static declines: a wrong floor mislays
  // every static after the first, which no score sees.
  staticLayout?: StaticLayout;
}

/** THE SPELLINGS ONE REGISTER HAS in an ISA's asm, as `[number, alias]` pairs — the one place they
 *  are stated. A frontend keys registers by spelling, so a function that names one register two
 *  ways is rewritten to one of them first (frontend/ssa.ts `unifyRegisterSpellings`, which both
 *  frontends hand these tables); and every register list a target states names both spellings of a
 *  pair or neither, which `target-register-aliases.test.ts` checks against these tables. A pair
 *  missing here splits one register into two partition keys: saved as `sl` and written as `r10`, its
 *  writes read as a global's the epilogue undoes. */
export const ARM_REGISTER_ALIASES: readonly (readonly [string, string])[] = [
  ['r9', 'sb'],
  ['r10', 'sl'],
  ['r11', 'fp'],
  ['r12', 'ip'],
];
/** O32's `$30`, which objdump prints `s8` and hand-written asm also writes `fp` (`ARM_REGISTER_ALIASES`). */
export const O32_REGISTER_ALIASES: readonly (readonly [string, string])[] = [['s8', 'fp']];

export const ARMV4T_AGBCC: TargetDescription = {
  id: 'armv4t',
  compiler: 'agbcc',
  argRegs: ['r0', 'r1', 'r2', 'r3'],
  returnReg: 'r0',
  pairWords: { order: 'low-first', returnRegs: ['r0', 'r1'] },
  doubleArgWords: 'high-first',
  // AAPCS passes four in r0-r3, so nothing above them can be an argument. The ATPCS aliases are
  // the spellings this ISA's asm actually uses: censused over the vendored ARM asm, `sb`/`sl`/`ip`/
  // `fp` all occur as operands and no `v<n>`/`a<n>` form does. `sp`, `lr` and `pc` are deliberately
  // absent — sp is the frame, lr is the return address, and neither is a value a source declared.
  nonArgRegs: ['r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12', 'sb', 'sl', 'fp', 'ip'],
  // AAPCS makes r4-r11 callee-saved and leaves r12 (`ip`, the intra-procedure-call scratch) to the
  // caller, so a local in `ip` needs no save and agbcc puts one there: `dma_fill_uninit` compiles to
  // `mov ip, r1` in two switch arms, no save anywhere, and a `mov r0, ip` past a third arm that
  // writes nothing — an uninitialised local by construction.
  scratchRegs: ['r12', 'ip'],
  // MEASURED at the canonical flags, `register int g __asm__("rN")` for each of r4-r11: `f(){ return
  // g; }` is `add r0, r4, #0` / `mov r0, r8` / `mov r0, sl`, and `s(a){ g = a; }` the reverse, with no
  // save. agbcc prints r9 as `r9`, r10 as `sl` and r11 as `fp`; hand-written asm also writes `sb`.
  globalRegisterVariables: {
    regs: {
      ...Object.fromEntries(['r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11'].map((r) => [r, r])),
      sb: 'r9',
      sl: 'r10',
      fp: 'r11',
    },
  },
  // AAPCS: r0-r3 pass arguments and return, r12 (`ip`) is the intra-procedure-call scratch, and lr
  // holds the return address the `bl` itself overwrites. agbcc's own machine description says the
  // same (`thumb.h` CALL_USED_REGISTERS). Both spellings of r12 for the reason `nonArgRegs` carries
  // both: the ATPCS aliases are what this ISA's asm writes.
  callerSaved: ['r0', 'r1', 'r2', 'r3', 'r12', 'ip', 'lr'],
  runtimeHelpers: AGBCC_RUNTIME_HELPERS,
  // GBA hardware, which this target implies: agbcc is the GBA compiler and this is the only
  // armv4t entry, so `armv4t + agbcc` is the platform. Stated because nothing else states it.
  capabilities: {
    endianness: 'little',
    hwDivide: false,
    hwFloat: false,
    flags: true,
    // The four DMA SOURCE registers (DMA0..3 SAD). Every vendored project spells the transfer the
    // same way — `DmaSet(n, src, dest, control)` takes `vu32 *dmaRegs = REG_ADDR_DMA<n>SAD` and
    // writes `dmaRegs[0] = src`, `dmaRegs[1] = dest`, `dmaRegs[2] = control` — so +0 is the address
    // the engine reads from and the destination is 4 bytes above it. Source Address Control has
    // three legal settings (increment, decrement, fixed) and every one of them is a read; the
    // reload mode that could re-arm a transfer exists only on the DESTINATION side.
    //
    // The idiom this exists for is their `DMA_FILL`: `vu16 tmp = value;
    // DmaSet(n, &tmp, dest, … DMA_SRC_FIXED …)`, where the frame local is the source.
    readOnlyAddressSinks: [0x040000b0, 0x040000bc, 0x040000c8, 0x040000d4],
    // DMAnCNT_H, 10 bytes above each SAD: Source Address Control is bits 7-8 (setting 3 is
    // prohibited) and bit 10 selects 32-bit units. `DMA_FILL`'s `DMA_SRC_FIXED` is setting 2.
    readSourceControl: {
      offset: 0xa,
      modeShift: 7,
      modes: ['increment', 'decrement', 'fixed', null],
      wideBit: 0x0400,
      units: [2, 4],
    },
    // The GBA I/O register file — one page from 0x04000000, the last live register being
    // 0x04000301 (HALTCNT). Everything a source reaches through `REG_*` is in here, and nothing
    // else is: IWRAM, EWRAM, palette, VRAM and OAM are ordinary memory a source does not qualify.
    deviceRegisters: [0x04000000, 0x04000400],
    // DMA0..3 CNT_H — the channel-enable halfwords. Writing one with bit 15 set arms the transfer,
    // and the transfer writes ordinary memory at [DMAnDAD]. Every other I/O register on this board
    // is read or written by the CPU alone.
    deviceMemoryWriters: [
      [0x040000ba, 0x040000bc],
      [0x040000c6, 0x040000c8],
      [0x040000d2, 0x040000d4],
      [0x040000de, 0x040000e0],
    ],
    // The BIOS block transfers, SWI 0Bh CpuSet and SWI 0Ch CpuFastSet (GBATEK, "BIOS Memory
    // Copy"): r0 the source, r1 the destination, r2 the control — a count in bits 0-20, bit 24 a
    // FIXED source (a fill, reading one unit of r0), and for CpuSet bit 26 selecting 32-bit units
    // over 16-bit ones; CpuFastSet moves words only, its count rounded up to eight. Neither writes
    // through r0. The names are the SDK's: sa3's and pokeemerald's `libagbsyscall.s` bind
    // `CpuSet: svc #11` and `CpuFastSet: svc #12`, kleod's `CpuSet: svc #0xb`, and each declares
    // `void CpuSet(const void *src, void *dest, u32 control)`.
    blockTransferCalls: {
      CpuSet: {
        source: 0,
        control: 2,
        countMask: 0x1fffff,
        fixedBit: 0x01000000,
        wideBit: 0x04000000,
        units: [2, 4],
        countGranule: 1,
      },
      CpuFastSet: {
        source: 0,
        control: 2,
        countMask: 0x1fffff,
        fixedBit: 0x01000000,
        wideBit: 0,
        units: [4, 4],
        countGranule: 8,
      },
    },
  },
  compilerBehaviors: {
    // a plain in-loop store no access provably keeps is written once after the loop (the field)
    pollStoreMotion: 'sinks',
    // under `-O2`'s alias sets; cleared below it (`strictAliasingAt`)
    strictAliasing: true,
    // at `-O1` and `-O2`; cleared at `-O0` (`deletesDeadLibcallsAt`)
    deletesDeadLibcalls: true,
    // at `-O1` and `-O2`; cleared at `-O0` (`deletesRedundantStoresAt`)
    deletesRedundantStores: true,
    coalesceLoopInit: false,
    // COMPILED: the for / guarded do-while pairs at the field
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    nearBaseSpan: 255,
    volatileReadsExtendInRegister: true,
    foldsConstAddrOffset: true,
    buildsLocalBoundApart: true,
    copiesParamIntoProduct: true,
    farMemberStoreOrder: true,
    farMemberBasePerAccess: { past: 0 },
    narrowMemberStoreDiffers: true,
    foldsPointerAdvance: true,
    pointerIntConversionIsFree: true,
    keepsPointerSumAddend: true,
    readsStayWhereWritten: true,
    namedLoadOperandInDefOrder: true,
    evalOrderOperands: true,
    reassociatesConstantOperand: 'evaluation-order',
    switchBoundCase: 'taken',
    switchArmsFollowLayout: true,
    switchRequiresFrontLoadedTests: true,
    // MEASURED on the probe pairs at the field (gcc 2.x jump.c's cross-jump). Read only where the join
    // is the default (`joinPastReturnsByDefault`), which agbcc leaves out: the join loses 9 of
    // pokeemerald's matches no mark separates.
    crossJumpsReturnTails: true,
    hoistsSingleSetArm: true,
    eightByteReturnScratch: 'r2',
    arrayShapeFromStride: true,
    reloadsLocalReread: true,
    // MEASURED: the probe at the field. A signed constant often lifts as `mov #1; neg` or
    // `mov #0x80; lsl #8`, a `neg`/`shl` the seed does not read. agbcc also materializes one
    // constant ONCE for several narrow stores through the same base, whatever their signedness:
    // `struct { s32 a; s16 b; u16 c; } *p; p->b = -300; p->c = -300;` is one `ldr r1,=0xfed4` for
    // both `strh`. A stamp here then names one store's type, not necessarily each's (the `s16`
    // store is stamped unsigned, which is also the convention).
    narrowStoreConstantTakesLvalueType: true,
    // MEASURED: the RMW bodies of the probe at the field, both directions.
    rmwConstantTakesCellSign: true,
    aggregateBoundary: 4,
    largestAlignment: 4,
    aggregateReturn: 'apcs',
    structReturnHandsBackPointer: true,
    // MEASURED: the probes at the fields.
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    byValueAggregateArgWords: true,
    enumBytes: 4,
    plainCharSigned: false,
    bitfieldPacking: 'contiguous',
    packedAttribute: 'byte',
    roundTripsDoubleLiterals: true,
    // agbcc 2.9 (gcc/varasm.c `assemble_variable`, gcc/thumb.h): an array takes its element's
    // alignment (no DATA_ALIGNMENT); a declaration initialized by a STRING_CST is word-aligned —
    // CONSTANT_ALIGNMENT (thumb.h:361) over DECL_INITIAL (varasm.c:1214-1216), so
    // `static const char s[] = "hi"` is at 4 while `= {'h', 'i', 0}` and an array of strings
    // (whose DECL_INITIAL is a CONSTRUCTOR) are at 1; and `= 0` keeps its `.data`, where only a
    // declaration with no initializer is `.lcomm` (compiled).
    staticLayout: { aggregateAlign: 1, stringAlign: 4, zeroScalar: 'data' },
    narrowParamWitness: 'prologue-extension',
    // agbcc: reload walks pseudos ascending handing each global-alloc loser a fresh slot, a user
    // local's pseudo number is its `expand_decl` position, and the Thumb frame grows UPWARD
    // (FRAME_GROWS_DOWNWARD is commented out in thumb.h). So the earlier-declared spilled local
    // takes the lower offset. The rows that referee it are `synthetic:spillorder` (six `[sp,#k]`
    // operand rows and nothing else, from two locals declared the other way round) and its
    // control `synthetic:spillorder_rev` (the same body in the order asmlift already emits, which
    // must stay a MATCH), plus `synthetic:dma_fill_uninit`, a row this did not author.
    designatedInitializers: true, // agbcc compiles `{ 1, [8] = 2 }` (see the field)
    spillSlotOrder: 'ascending',
    addressTakenArrayOrder: 'ascending', // MEASURED, the probe at the field
    addressTakenArrayAlignment: 4, // MEASURED, the probe at the field
    columnBeforeRowFrameBase: true, // agbcc expr.c, compiled (see the field)
    // agbcc reserves the outgoing area with the rest of the frame (`add sp, sp, #-N` covers both)
    // and stages arguments 5+ into it at [sp,#0] upward — thumb.h's ACCUMULATE_OUTGOING_ARGS.
    stagesOutgoingArgsInFrame: true,
    // …one area for every call, below the locals (thumb.h:573/600-622/628, calls.c:1675), which
    // agbcc re-stages before each call and never reads back after one (agbcc-restage.s).
    localsAboveOutgoingArea: true,
    // …nor loads at all, before a call or after: no REG_PARM_STACK_SPACE (see the field).
    outgoingAreaNeverLoadedFrom: 0,
    // the two producer tables behind this are compiled, at agbcc 2.9-arm-000512 and the rows' own
    // flags, and they are written out where the predicate reads it (`frontend/thumb.ts`)
    oneWordFrameIsTheCapturedObject: true,
    // compiled: the committed probe `test/corpus/agbcc-escape.s` (`scripts/regen-outgoing-area-probes.ts`)
    escapedFrameAddressNamesALocal: true,
    // off calls.c's staging order, measured by `test/corpus/agbcc-indexed.s` `below*` (see the field)
    stagedStackWordReachesOnlyItsCall: true,
    // compiled: `test/corpus/agbcc-indexed.s` `sub*` form `a - 1` as `mov rD, sp / sub rD, #0x4`
    // and `(b - 3)[i]` as an index sum moved down, and `subfar*` form `a - 70` from a literal-pool
    // constant added to sp; every capture below sp rebases (see the field)
    captureBelowLocalsRebases: true,
    // agbcc's `*call_indirect` and `*call_value_indirect` emit `bl _call_via_%0` (gcc/thumb.md:997-1021),
    // and libgcc defines `_call_via_<reg>` as `bx <reg>` for r0-r9, sl, fp, ip, sp and lr
    // (libgcc/lib1thumb.asm:595-633). Neither `sp` (the frame) nor `lr` (which the `bl` itself
    // overwrites) holds a function's address.
    callThunks: {
      prefix: '_call_via_',
      regs: ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'sl', 'fp', 'ip'],
    },
    // agbcc spells a branch past the ±2 KB reach of Thumb `b` as `bl <label>` with this comment,
    // from three patterns: `jump` (`bl %l0\t@ far jump`, gcc/thumb.md:837), and the relays of
    // `*cond_branch` (`.LCB`, :930) and `*cond_branch_reversed` (`.LCBR`, :957), both
    // `bl %l0\t@far jump`. thumb.c `far_jump_used_p` (:715, read at :785 and :1065) makes it push lr
    // in any function that has one. Only the WHOLE comment is the mark: a longer comment that
    // mentions a far jump is not the compiler's.
    farJumpRelay: { comment: /^@\s*far jump\s*$/ },
  },
};

/** MIPS o32's floating-point homes, shared by both compilers that target it (see `fpu`). The odd
 *  halves (`$f13`, `$f15`) carry the other word of a DOUBLE argument, which no frontend lifts. */
const O32_FPU: TargetDescription['fpu'] = {
  argRegs: ['$f12', '$f14'],
  returnReg: '$f0',
  slots: 'leading',
  calleeSaved: ['$f20', '$f22', '$f24', '$f26', '$f28', '$f30'],
  callerSaved: Array.from({ length: 10 }, (_, i) => `$f${2 * i}`),
};

/** O32's register partition, shared by every compiler that targets it (`nonArgRegs` and
 *  `scratchRegs`). Every general register but the four argument registers and the ones that are
 *  never a local's home (`zero`, `k0`/`k1`, `gp`, `sp`, `ra`). `s8` and `fp` are the two spellings
 *  of $30, listed both as `ARMV4T_AGBCC` lists `r12` and `ip`: objdump prints `s8`, and a spelling
 *  nobody listed keeps its existing treatment. */
const O32_NON_ARG_REGS = [
  'at',
  'v0',
  'v1',
  ...Array.from({ length: 10 }, (_, i) => `t${i}`),
  ...Array.from({ length: 8 }, (_, i) => `s${i}`),
  's8',
  'fp',
] as const;
/** Of those, the ones O32 lets a callee use with no save — `at`, `v0`/`v1` and `t0`..`t9`, the
 *  caller-saved registers that pass no argument. MEASURED on GCC_KMC_TOOLCHAIN and the stock gcc
 *  2.7.2 toolchain at their synthetic flags: a leaf homes an uninitialised local in v0
 *  (`uninit_join`: `bgtzl a0,…; sll v0,a0,1; jr ra; ori v0,v0,1`) and in v1 (`uninit_sw`).
 *
 *  Every one of them is also a `hiddenInputRegs` entry, because O32's hand-written asm hands values
 *  over in them: af's famicom_emu routines are handed a value in t0 or v1 (`sw t0,6348(s8)` is
 *  its first instruction), and a label inside a function starts with its registers live.
 *  MEASURED over every function and label symbol of the vendored snowboardkids2 (KMC),
 *  marioparty3 (gcc 2.7.2) and af (IDO) objects, 29,399 in all, the refusal below fires on 17 —
 *  twelve labels, three hand-written routines (two of famicom_emu's and libkmc's `div64_64_1`) and
 *  two data symbols disassembled as code — and on no compiled function. A
 *  compiled local is assigned on some path, so its entry value meets that assignment at a join;
 *  `uninitfirst` also reads one before the switch that assigns it, which a join allows. The join
 *  must take a definition the entry value does not feed, because an input carried round a loop
 *  (`addiu t0,t0,-1; bnez t0,top`) meets only its own next value at the loop header. famicom_emu's
 *  hand-written Yaz0 reader `func_8082E4E0_jp` is NOT that shape:
 *  its t0 is a bit buffer loaded whenever the count runs out (and the count starts at 0), then
 *  shifted each trip, and it lifts with t0 an uninitialised local no path reads before the load.
 *  The cost is a local NO path assigns
 *  (`int r; return r + a;` is `jr ra; addu v0,v0,a0` on gcc, and `int x, y; if (c) x = y;` joins
 *  v0 with v1), which refuses: none of the 29,399 is one.
 *
 *  THE RULE'S BLIND SIDE is a count a hand-written routine is handed and RELOADS on an outer arm
 *  (`… addiu t0,t0,-1; bnez t0,inner; …; bnezl a1,inner; li t0,8`): the outer arm's constant is a
 *  definition of its own at the inner loop's header, so the entry value counts as met and the first
 *  pass reads an undeclared local — the input is dropped. Nothing tells it from compiled
 *  `int t; do { do { … } while (--t); t = 8; } while (--n);`, and none of the 29,399 is either.
 *  The same side holds an input RELOADED FROM MEMORY on one arm and then transformed: hand
 *  func_8082E4E0_jp its count in a2 as well (drop its `move a2,zero`), and the arm that runs when
 *  the count is not 0 reads the caller's bit buffer in t0, but the loop header's join meets the
 *  shift `sll t0,t0,1`, which reaches t0's entry value only through the join the load `lw t0,0(a0)`
 *  also feeds. So the shift is a definition of its own, the routine lifts with `int code;` read on
 *  that first pass, and the caller's t0 is dropped. Nothing tells it from compiled `int code;`
 *  with the bit count a parameter, and none of the 29,399 is that shape: the real routine zeroes
 *  a2 before the loop, so its load runs first. */
const O32_SCRATCH_REGS = ['at', 'v0', 'v1', ...Array.from({ length: 10 }, (_, i) => `t${i}`)] as const;

/** MIPS-II / IDO 7.1 target. IDO is the IRIX C compiler,
 *  statically recompiled to run natively (ido-static-recomp). Unlike agbcc
 *  it emits no textual asm, so asmlift's input is the DISASSEMBLED object (`mips-linux-gnu-
 *  objdump -d`); the arch-agnostic objdiff scorer scores the MIPS object directly. Big-endian,
 *  hardware divide + FPU (N64). */
export const MIPS_IDO: TargetDescription = {
  id: 'mips',
  compiler: 'ido',
  argRegs: ['a0', 'a1', 'a2', 'a3'],
  returnReg: 'v0',
  // MEASURED on ido7.1, gcc2.7.2kmc and gcc2.7.2: the probes at the field.
  evenWordAlignedArgs: true,
  pairWords: { order: 'high-first', returnRegs: ['v0', 'v1'] },
  // O32: at, v0-v1, a0-a3, t0-t9 and ra are all caller-saved. `frontend/mips.ts` reads the rest, and
  // `ra`, as the registers a frame store SAVES.
  callerSaved: [
    'at',
    'v0',
    'v1',
    'a0',
    'a1',
    'a2',
    'a3',
    't0',
    't1',
    't2',
    't3',
    't4',
    't5',
    't6',
    't7',
    't8',
    't9',
    'ra',
  ],
  // O32's partition (`O32_NON_ARG_REGS`). The frontend narrows it to the scratch half and the
  // callee-saved registers its prologue saves (frontend/mips.ts `prologueSavedRegs`).
  nonArgRegs: O32_NON_ARG_REGS,
  scratchRegs: O32_SCRATCH_REGS,
  // Every scratch register, for the measurement at `O32_SCRATCH_REGS`.
  hiddenInputRegs: O32_SCRATCH_REGS,
  kernelRegs: ['k0', 'k1'],
  runtimeHelpers: IDO_RUNTIME_HELPERS,
  // MEASURED with this toolchain's own flags: `float f(float a, float b){ return a + b; }` is
  // `jr ra; add.s $f0,$f12,$f14`, and the `'leading'` rule's two halves are the pair in `fpu`'s note.
  fpu: O32_FPU,
  absoluteValue: {
    f32: { fn: 'fabsf', returns: 32, declared: true },
    f64: { fn: 'fabs', returns: 64, declared: true },
  },
  capabilities: { endianness: 'big', hwDivide: true, hwFloat: true, flags: false },
  // `switchAllowsNeqCase: false` — IDO's switch dispatch uses `==`/`<`, never `!=` cases;
  // leaving it permissive mis-recognises `!=`-rooted if-else chains as switches.
  compilerBehaviors: {
    // a plain store of an invariant value in a poll loop is written once ahead of it (the field)
    pollStoreMotion: 'hoists',
    // a loop bound held in a local compares through `slt`/`sltu`, the literal through the immediate (the field)
    buildsLocalBoundApart: true,
    // and a read past one of the loop's branches is loaded once ahead of it (the field)
    movesReadsPastBranches: true,
    plainCharSigned: false,
    contractsFloatProducts: false,
    // COMPILED: the 1000 single patterns at the field
    roundTripsFloatLiterals: true,
    // COMPILED: the 600 double patterns at the field, denormals included
    roundTripsDoubleLiterals: true,
    // at `-O1` and `-O2` (the field); cleared at `-O0` (`leavesNoUnreadFloatReturnWriteAt`)
    leavesNoUnreadFloatReturnWrite: true,
    coalesceLoopInit: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    switchAllowsNeqCase: false,
    // MEASURED — the pair at the field compiles to one load of `p[1]` for every local spelling.
    reloadsLocalReread: false,
    // MEASURED: the probe at the field (`lw v0` after the byte store).
    reloadsAcrossSpellings: true,
    // MEASURED: the probe at the field.
    narrowStoreConstantTakesLvalueType: true,
    aggregateBoundary: 1,
    // MEASURED on all three O32 toolchains (ido7.1, gcc2.7.2kmc, gcc2.7.2): `struct {char c; double d;}`
    // and its `long long` twin put the member at 8 and size 16 (`sizeof` and the member's offset
    // compiled into `.data`).
    largestAlignment: 8,
    // MEASURED on all three O32 toolchains: the probes at the field.
    aggregateReturn: 'memory',
    structReturnHandsBackPointer: true,
    byValueAggregateArgWords: true,
    // MEASURED at `-mips2 -O2 -32 -non_shared -G 0`: the `sll` leads the function for BOTH
    // spellings, so the prologue position cannot decide; a narrow DECLARED parameter is the one that
    // is both homed dead AND widened in its own argument register. raise/paramwidth.ts's header has
    // the disassemblies, including the counterexample for each half alone.
    narrowParamWitness: 'home-store-and-in-place',
    // MEASURED `descending` (the earlier-declared spilled local takes the HIGHER offset) and NOT
    // SHIPPED. The probe is COMMITTED — `packages/core/test/corpus/probe-declrank.c` and its
    // reversed-declaration twin, with this compiler's objects beside them — and a test reads the
    // correspondence off it: 16 of 16 spills, and rank → offset unchanged when the declaration
    // list is reversed, which is what separates declaration rank from the order of the
    // assignments. No ido7.1 benchmark row lifts with two or more spilled user locals, so no row
    // can tell a wrong value from a right one here.
    //
    // FLIP CONDITION, and it has TWO parts because the second is easy to miss. (1) The first
    // ido7.1 row that lifts with two spilled locals. (2) `frontend/mips.ts` must first claim a
    // frame partition (`LiveInModel.declaredLocals`); until it does, the shared stamp refuses every
    // MIPS slot, so this value would order nothing — and if the partition were claimed WRONGLY,
    // O32's caller-owned home area `[0,16)` would be read as this function's first four
    // declaration ranks. Shipping a direction before the partition orders by argument index.
    spillSlotOrder: 'unknown',
    addressTakenArrayOrder: 'descending', // MEASURED, the probe at the field
    addressTakenArrayAlignment: 4, // MEASURED, the probe at the field
    // MEASURED, the probe at the field: the local ends at the frame top, above `ra` and the spills.
    o32LocalArea: 'above-saved-registers',
    // MEASURED off the same probe (`twice`, `owns`): O32's outgoing area is the frame bottom, an
    // unchanged argument is staged again before each call, and a callee assigns to its stack
    // parameter in place. Read by the frame-object audit alone here (`storedNeverRead`).
    localsAboveOutgoingArea: true,
    // MEASURED at -O1, -O2, -O2 -g3 and -O0 (`test/corpus/ido71*-outarea.txt`): no load from 16(sp)
    // up, but the a1..a3 home words a by-value aggregate is staged in are loaded back (see the field).
    outgoingAreaNeverLoadedFrom: 16,
    // MEASURED at -O1 and -O0: the note at the field — `lw zero` for a volatile read, a `t6` load
    // and a frame store for a plain dead local, `lw a2` for a `register` one.
    discardsUnusedReadsInto: 'zero',
    // MEASURED: the probes at the fields.
    forwardsStructReturnDestination: true,
    discardedReadMayFillArgRegister: false,
    // MEASURED, the probes at the field: past the `addiu` reach every member access gets its own
    // `lui`/`addu`, and a held pointer shares one.
    farMemberBasePerAccess: { past: 32767 },
    // the O32 ABI's, the field says why (stkidx_five, stkidx_m2, stkidx_bm3)
    captureBelowLocalsRebases: true,
  },
};

/** MIPS + KMC GCC — the SAME ISA as MIPS_IDO, a DIFFERENT compiler: `id:"mips"` reuses the
 *  `mips` frontend verbatim, only `compiler` varies. Same N64 hardware ⇒ identical hardware
 *  capabilities to IDO. */
export const MIPS_GCC: TargetDescription = {
  id: 'mips',
  compiler: 'gcc',
  argRegs: ['a0', 'a1', 'a2', 'a3'],
  returnReg: 'v0',
  // MEASURED on ido7.1, gcc2.7.2kmc and gcc2.7.2: the probes at the field.
  evenWordAlignedArgs: true,
  pairWords: { order: 'high-first', returnRegs: ['v0', 'v1'] },
  // The same O32 convention MIPS_IDO carries, read the same way.
  callerSaved: [
    'at',
    'v0',
    'v1',
    'a0',
    'a1',
    'a2',
    'a3',
    't0',
    't1',
    't2',
    't3',
    't4',
    't5',
    't6',
    't7',
    't8',
    't9',
    'ra',
  ],
  // O32's partition, as at MIPS_IDO.
  nonArgRegs: O32_NON_ARG_REGS,
  scratchRegs: O32_SCRATCH_REGS,
  hiddenInputRegs: O32_SCRATCH_REGS,
  // MEASURED on gcc2.7.2kmc and gcc2.7.2 at their canonical flags: `register int g __asm__("$16");
  // int f(void){ return g; }` is `jr ra; move v0,s0`, and `$23`/`$30` give s7/s8. KMC's `-fno-asm`
  // rejects the bare `asm(` spelling, which is why every target spells `__asm__`. IDO 7.1 has no
  // such declaration (its cfe rejects both spellings), so MIPS_IDO states none.
  globalRegisterVariables: {
    regs: {
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${i}`, `$${16 + i}`])),
      s8: '$30',
      fp: '$30',
    },
  },
  kernelRegs: ['k0', 'k1'],
  runtimeHelpers: MIPS_GCC_RUNTIME_HELPERS,
  // KMC GCC keeps a loop seeded from an argument register IN that register (coalesceLoopInit
  // true, like IDO): test/corpus/gcc-gcd.asm runs its whole loop on a0/a1 with no init copies,
  // and the row it comes from matches only with the parameters as the loop's homes. The other
  // structuring compiler behaviors take the universal default until a KMC fixture says otherwise.
  //
  // THIS IS A COMPILER-WIDE GUESS STANDING IN FOR A PER-FUNCTION OBSERVATION the assembly states
  // outright: whether the compiler kept a loop's induction variable in its argument register. What
  // would say it is "the header param's register key IS the key the entry value already lives in" —
  // known to the SSA builder (`frontend/ssa.ts` `phiKey`) and to this file (`argRegs`), unexposed.
  // Exposing it would replace two booleans (here, and PPC_MWCC's "false until a CW loop fixture
  // says otherwise") with a measurement.
  // NOT the obvious proxy for it, which was built and measured: adopting the entry value's name
  // when the forward predecessor did not WRITE the param's key moves 36 of the 736 synthetic rows
  // and costs four matches net (continueloop, countpos and loopif on mwcc plus dmafill, dmaptrsrc
  // and dmastride on agbcc lost; maxarr and preupdate_exit_call on agbcc gained) — because a pred
  // that computes the initial value INTO the param's own register wrote the key and still
  // coalesces.
  // The same o32 convention, measured on GCC_KMC_TOOLCHAIN at -O2: the fadd pair compiles to the
  // same two instructions IDO's does, and `float f(int a, float b)` moves `b` over with `mtc1 a1`.
  fpu: O32_FPU,
  absoluteValue: { f32: { fn: '__builtin_fabs', returns: 64 }, f64: { fn: '__builtin_fabs', returns: 64 } },
  capabilities: { endianness: 'big', hwDivide: true, hwFloat: true, flags: false },
  compilerBehaviors: {
    // a plain store of an invariant value in a poll loop is written once ahead of it (the field),
    // COMPILED on KMC gcc 2.7.2; Mario Party 3's gcc 2.7.2 is unmeasured, and refusing the store
    // there costs a lift, never a wrong one
    pollStoreMotion: 'hoists',
    // a loop bound held in a local compares through `sltu`, the literal through `sltiu`, on both
    // toolchains this description serves (the field)
    buildsLocalBoundApart: true,
    plainCharSigned: true,
    contractsFloatProducts: false,
    // COMPILED on both toolchains this description serves: the 1000 single patterns at the field
    roundTripsFloatLiterals: true,
    // COMPILED on both: the 600 double patterns at the field, denormals included
    roundTripsDoubleLiterals: true,
    // KMC at `-O2` and gcc 2.7.2 at `-O1` (the field); cleared at `-O0`
    // (`leavesNoUnreadFloatReturnWriteAt`)
    leavesNoUnreadFloatReturnWrite: true,
    coalesceLoopInit: true,
    // COMPILED on both toolchains this description serves: the for / guarded do-while pairs at the field
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    // DECLARED ON A PAIR FROM EACH TOOLCHAIN THIS DESCRIPTION SERVES, never inherited from agbcc's
    // and never from one sibling to the other. This description is keyed per DESCRIPTION while the
    // fact is per TOOLCHAIN (the note at `spillSlotOrder`), and `MIPS_GCC` serves two, so both owe
    // a pair: `corpus/gcc272kmc-sw{frontload,ladder}.asm` from GCC_KMC_TOOLCHAIN at -O2 and
    // `corpus/gcc272-sw{frontload,ladder}.asm` from the Mario Party 3 toolchain at -O1 — one
    // two-case body written each way, regenerated from their committed C bodies by
    // `scripts/regen-switch-spelling-probes.ts`, each carrying a provenance header, and each pair
    // two different objects: the `switch` emits both `beq`s before the first `sw`, while the ladder
    // puts an arm's `sw` above the second test. A test asserts that split off every fixture. The
    // two toolchains come out byte-identical on this body — measured, not assumed, and their
    // declaration-rank probe objects differ, so a sibling pair is not a formality.
    //
    // BOTH TOOLCHAINS EMIT BRANCH-LIKELY on some bodies, and the reading survives it — a property
    // of the pair, not a way the two diverge. `s32 m1(s32 x, s32 *p){ switch (x) { case 6: *p = 1;
    // break; case 7: *p = 2; break; } return 0; }` cross-jumps the two stores into one and compiles
    // instruction for instruction identically at -O1 and at -O2, to `beq` / `beql` with the shared
    // `sw` after both; the same body as an if/else-if ladder puts the first arm's `li v0,1` BETWEEN
    // the two tests. Both spellings get all the way through on both toolchains — the `switch` one
    // recovers a `switch`, the ladder an `if` nest — so what keeps that body out of the fixture set
    // is not a decline. It is that the cross-jumped arms leave no STORE to read the split off: both
    // put their one `sw` after both tests, and the interleaved instruction is the ladder's
    // `li v0,1`. The committed pair keeps its distinct-store arms for that reason. (A THREE-case
    // body says the
    // same more loudly, the balanced tree's `slti` bound test landing ahead of the bodies with the
    // rest, but at three cases neither spelling reaches Regime A on this compiler, so that pair
    // could not also serve as the recovery test.)
    //
    // WHAT IS WEAKER HERE THAN AT agbcc: this compiler HAS a scheduler and fills delay slots, and
    // both fixtures show it — the ladder's `bne` carries the NEXT test's `li` in its slot. What the
    // pair shows is that it moves no BODY above a test, which is the only claim the gate rests on,
    // and the gate's failure direction (switch-recover.ts PRE5) is a lost `switch` spelling, never
    // a wrong answer. A lost spelling is not always a clean ladder: recovery re-runs on the
    // sub-trees a decline leaves, so a NESTED dispatch comes back as an `if` nest around a `switch`
    // over some of its arms.
    switchRequiresFrontLoadedTests: true,
    // MEASURED on BOTH toolchains this description serves, the probe pairs at the field.
    crossJumpsReturnTails: true,
    // MEASURED at -O2 on both toolchains this description serves, the probe pair at the field;
    // gcc2.7.2's canonical -O1 clears it (`targetFor`).
    foldsBranchConstantOnTakenEdge: true,
    // `joinPastReturnsByDefault` LEFT OUT, so the copies are published and the join is ranked as
    // `/ret-join`. On held-out real functions it lost none of the copies' matches on either toolchain
    // this description serves, but on 160 generated functions written with the copies it lost 3 on
    // gcc2.7.2kmc and 1 on gcc2.7.2, which no mark separates (the field's note).
    // MEASURED on BOTH toolchains this description serves (the note above): one load of `p[1]` for
    // every local spelling of the pair at the field, gcc2.7.2kmc at -O2 and gcc2.7.2 at -O1 alike.
    reloadsLocalReread: false,
    // MEASURED on BOTH toolchains this description serves, the probe at the field.
    narrowStoreConstantTakesLvalueType: true,
    // MEASURED on BOTH toolchains this description serves, the pairs at the field.
    keepsPointerSumAddend: true,
    reassociatesConstantOperand: 'operand-order',
    aggregateBoundary: 1,
    // MEASURED on BOTH toolchains this description serves, and on ido7.1: the probe at MIPS_IDO's.
    largestAlignment: 8,
    // MEASURED on BOTH toolchains this description serves: the probes at the field.
    packedAttribute: 'byte',
    // MEASURED on BOTH toolchains this description serves: the probes at the field.
    aggregateReturn: 'memory',
    structReturnHandsBackPointer: true,
    byValueAggregateArgWords: true,
    // MEASURED on BOTH toolchains this description serves: `int f(s8 x){return x;}` and
    // `int f(s32 x){return (s8)x;}` compile to BYTE-IDENTICAL objects, gcc2.7.2kmc at -O2 and
    // gcc2.7.2 at -O1 alike — so the object carries no witness at all and the pass refuses.
    narrowParamWitness: 'none',
    // MEASURED `ascending` on both toolchains this description serves — 7 of 7 spills each, and
    // rank → offset unchanged under a reversed declaration list — and NOT SHIPPED, for the same
    // reason as ido7.1: no row on either tier lifts with two or more spilled user locals. Both
    // probes are COMMITTED beside ido7.1's (`corpus/gcc272kmc-declrank*.txt`,
    // `corpus/gcc272-declrank*.txt`) and a test reads the direction off them.
    //
    // The two agreeing is not a formality. The value is per DESCRIPTION and TWO toolchains map
    // here, so a toolchain whose direction differed from its description's would need a
    // per-toolchain override this bag cannot express — see the note at `compilerBehaviors`.
    designatedInitializers: true, // both gcc 2.7.2 builds compile `{ 1, [8] = 2 }` (see the field)
    spillSlotOrder: 'unknown',
    addressTakenArrayOrder: 'ascending', // MEASURED on both toolchains, the probe at the field
    addressTakenArrayAlignment: 8, // MEASURED on both toolchains, the probe at the field
    // MEASURED on BOTH toolchains this description serves, the probe at the field: identical
    // layouts, the local right above the 8-aligned outgoing area and under the saves.
    o32LocalArea: 'above-outgoing-area',
    // MEASURED on BOTH toolchains this description serves, the probe at `o32LocalArea` (`twice`).
    localsAboveOutgoingArea: true,
    // MEASURED on BOTH toolchains at their rows' levels and at -O0 (`test/corpus/gcc272*-outarea.txt`):
    // no load from 16(sp) up the area; a char-array struct's home words are loaded (see the field).
    outgoingAreaNeverLoadedFrom: 16,
    // MEASURED on BOTH toolchains this description serves: the probes at the fields.
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    // the O32 ABI's, the field says why (stkidx_five, stkidx_m2, stkidx_bm3)
    captureBelowLocalsRebases: true,
  },
};

/** PowerPC (GameCube/Wii) + Metrowerks CodeWarrior. The real GC/Wii matching target is
 *  CodeWarrior `mwcceppc` (not GCC): active decomp projects and decomp.me standardize on it.
 *  `-proc gekko` = the GC Gekko CPU. Big-endian, hardware divide + FPU. `flags: true`: PPC has
 *  condition registers (cr0–cr7), but compare→branch still fuses into a single `cond_br`
 *  (test/ppc-seam.test.ts), so `flags` stays a documented hardware fact, not yet an IR concern —
 *  real flags-as-data is deferred until a fixture reuses/combines a cr field. */
export const PPC_MWCC: TargetDescription = {
  id: 'ppc',
  compiler: 'mwcc',
  // PPC EABI: r3–r10 pass integer/pointer arguments; r3 also returns.
  argRegs: ['r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'],
  returnReg: 'r3',
  // MEASURED on 2.4.2 at the synthetic tier's flags and on 2.3.3 and 2.4.7 at -O4,p:
  // `takeLL(1, gL)` sets r3 and r5:r6 with r4 unset.
  evenWordAlignedArgs: true,
  pairWords: { order: 'high-first', returnRegs: ['r3', 'r4'] },
  // PPC EABI: r0 and r3-r12 are volatile, and lr carries the return address `bl` overwrites. r11
  // and r12 are the linker's stub scratch, r13 is the small-data base and r14 upward are
  // callee-saved.
  callerSaved: ['r0', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12', 'lr'],
  // Every GPR but r1 (the stack pointer, never an SSA register here) and the eight argument
  // registers. The frontend narrows it to `scratchRegs` and the ones the prologue saved
  // (`prologueSavedRegs`). r2 and r13, the small-data bases, never reach that rule: a read of either
  // as a value refuses first (`SMALL_DATA_BASES` in frontend/ppc.ts).
  nonArgRegs: ['r0', 'r2', ...Array.from({ length: 21 }, (_, i) => `r${i + 11}`)],
  // The volatile registers no argument travels in, which a callee may use with no save. MEASURED on
  // 2.4.2 at the synthetic tier's flags and on 2.3.3 at Pikmin's -O4,p (in C): a leaf homes an
  // uninitialised local in each of them, unsaved — `int x; if (s) x = a*3; return x + a;` is
  // `mulli r0,r4,3; add r3,r0,r4`, and with all eight argument registers live two such locals land
  // in r11 and r12. 2.4.7 at MP4's flags puts them in saved registers instead.
  scratchRegs: ['r0', 'r11', 'r12'],
  // r11 is the save routines' frame address and r12 `__ptmf_scall`'s member-function pointer: a
  // read of either that no path's definition joins refuses instead of minting `uninit_r11`.
  hiddenInputRegs: ['r11', 'r12'],
  // MEASURED on 2.4.2 and 2.4.7 at -O4,p: `register int g __asm__("r14"); int f(void){ return g; }`
  // is `mr r3,r14`. They accept r14..r28 only ("supports 15 registers beginning with r14") and no
  // gap among them ("nothing at 'r19' not permitted"), in any declaration order. 2.3.3 refuses the
  // storage class, so `mwcc_233_163n` drops this field.
  globalRegisterVariables: {
    regs: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`r${14 + i}`, `r${14 + i}`])),
    contiguous: Array.from({ length: 15 }, (_, i) => `r${14 + i}`),
  },
  runtimeHelpers: PPC_MWCC_RUNTIME_HELPERS,
  registerSaveRoutines: PPC_MWCC_SAVE_ROUTINES,
  // PPC EABI with `-fp hard`, measured at the synthetic tier's flags: `fadds f1,f1,f2; blr`, a third
  // float argument in f3, and the GPR/FPR order of mixed parameters absent from the object.
  fpu: {
    argRegs: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'],
    returnReg: 'f1',
    slots: 'separate',
    calleeSaved: Array.from({ length: 18 }, (_, i) => `f${14 + i}`),
    callerSaved: Array.from({ length: 14 }, (_, i) => `f${i}`),
  },
  absoluteValue: {
    f32: { fn: '__fabsf', returns: 32 },
    f64: { fn: '__fabs', returns: 64 },
    negated: { fn: '__fnabs', returns: 64 },
  },
  capabilities: { endianness: 'big', hwDivide: true, hwFloat: true, flags: true },
  // CodeWarrior's structuring compiler behaviors are UNKNOWN until fixtures reveal them — safe universal
  // defaults; coalesceLoopInit false until a CW loop fixture says otherwise — the second of the
  // two compiler-wide guesses standing in for the per-function observation named at MIPS_GCC.
  compilerBehaviors: {
    // the PPC ABI's, the field says why (upd_lcopy, stkidx_five, stkidx_m2, stkidx_bm3)
    captureBelowLocalsRebases: true,
    plainCharSigned: true,
    contractsFloatProducts: true,
    // COMPILED: the 1000 single patterns at the field, on all three builds
    roundTripsFloatLiterals: true,
    // COMPILED: the 598 double patterns at the field, on all three builds; a denormal does not
    roundTripsDoubleLiterals: 'normal',
    // a store in a loop keeps its plain poll read in it (the field; poll probes on all three builds)
    keepsInvariantReadsBesideStores: true,
    // MEASURED on all three builds in C: an integer, a pointer and a `u16 *` passed to an `s32 *`,
    // `u32` and `s32 *` parameter each fail to compile, and each compiles once cast (see the field).
    strictPointerConversions: true,
    coalesceLoopInit: false,
    // COMPILED on mwcc_242_81: the for / guarded do-while pairs at the field
    topTestedLoopsDiffer: true,
    preserveDivergentBranchSense: true,
    orderArgCopiesByWriteOrder: true,
    // MEASURED — one load of `p[1]` for every local spelling of the pair at the field, the value
    // held in a callee-saved register across the call. And the rule it turns off pays here:
    // `u8 v = p[3]; if ((v & 0x7f) == 0x7f) { fnA(); p[4] = v; return; }` under an `if (a)`
    // matches only once `read-behind-effect` stops refusing it (3/24 → MATCH 0/22).
    reloadsLocalReread: false,
    // MEASURED on all three builds at -O4,p, and on mwcc_247_107 at -O0,p: the probe at the field.
    narrowStoreConstantTakesLvalueType: true,
    aggregateBoundary: 1,
    // MEASURED on all three builds: `struct {u8 a; double d;}` and its `long long` twin put the
    // member at 8 and size 16
    largestAlignment: 8,
    aggregateReturn: 'svr4',
    // MEASURED on all three builds: r3 holds a reload of a frame word at the `blr` of a struct
    // returner that calls something
    structReturnHandsBackPointer: false,
    // MEASURED on mwcc_242_81 through the `.comment` alignment record: an array or a struct is at
    // 4 at least (`u8[1]`, a struct of two bytes), a scalar at its width; a string-literal
    // initializer gets no more than the array does (`char s[] = "hello!"` and a `u8` list both 4);
    // and a scalar `= 0` moves to bss, where `int q[1] = {0}` stays in `.data`. In both bss
    // sections the moved scalars come first in declaration order. The statics with no initializer
    // follow reversed in `.sbss`; in `.bss` (an object over the `-sdata` threshold: an array over 8
    // bytes, every scalar at `-sdata 0`) they follow in the order the compiler first uses them
    // (`a[i]=1; b[i]=2;` puts a first, the swap b), which neither the source's text
    // (`x = b[i]; a[i] = 1;` puts a first) nor the emitted code (`a[i] = b[i]` reads b first, puts a
    // first) fixes. The other mwcc builds this description serves are not measured.
    staticLayout: {
      aggregateAlign: 4,
      stringAlign: 4,
      zeroScalar: 'bss',
      uninitOrder: { '.sbss': 'reversed', '.bss': 'first-use' },
    },
    // MEASURED on all three builds at -O4,p and -O0,p: the note at the field. The two are one
    // declaration: without the layout gate a relational if-ladder reads as a `switch`. The gate's
    // reach is the committed probes alone — withdrawn, it moves 0 of the 180 PPC benchmark rows
    // that lift — so switch-arms.test.ts holds the pairing over every target instead of a row.
    switchBoundCase: 'either',
    switchRequiresFrontLoadedTests: true,
    // The PowerPC prologue widens a declared narrow parameter with `extsb`/`extsh`, which the
    // frontend lifts to the same `sext` op agbcc's shift pair folds to — the position shape, on
    // another ISA. `synthetic:{sextb,tos8}:mwcc_242_81` are its rows, MATCH through that pass.
    narrowParamWitness: 'prologue-extension',
    // MEASURED on all three builds: the note at the field.
    linkageLocalArea: 'above-outgoing-area',
    // MEASURED off the same probes, on all three builds and at -O0,p (`twice9`, and every outgoing
    // word below the area unread): Mario Party 4's -O0,p homes a parameter in the area and reloads
    // it after a call, which proves the word a local's (`ee`, `synthetic:homecall:mwcc_242_81`).
    localsAboveOutgoingArea: true,
    // MEASURED on all three builds at the rows' flags and -O0,p, and on mwcc_242_81 at -O4,s
    // (`test/corpus/mwcc*-outarea.txt`): no load of the parameter area, which starts at 8(r1).
    outgoingAreaNeverLoadedFrom: 8,
    // NOT MEASURED, and `'unknown'` is therefore the only honest value here rather than a withheld
    // one, as it is at MIPS_IDO and MIPS_GCC. No mwcc row lifts with two or more spilled user
    // locals, and the compiler does not spill the committed declaration-rank probe either: at
    // sixteen locals it homes every one in a register, and at forty it sinks the whole computation
    // past the call so nothing is live across it. And, as at MIPS_IDO, the frame partition comes
    // first: `frontend/ppc.ts` claims no `LiveInModel.declaredLocals`, so the shared stamp records
    // no slot home on this target at all and a direction here would order nothing until it does.
    spillSlotOrder: 'unknown',
    // MEASURED on all three builds at -O0,p: the note at the field — `lwz r0` for a volatile read,
    // an `r31` home for a plain or `register` dead local.
    discardsUnusedReadsInto: 'r0',
    // MEASURED on all three builds: the probes at the fields.
    forwardsStructReturnDestination: false,
    discardedReadMayFillArgRegister: true,
    // MEASURED over held-out real functions at mwcc_242_81 and mwcc_233_163n, at the field;
    // PPC_MWCC_247 leaves it out.
    joinPastReturnsByDefault: true,
  },
};

/** A description's behaviours less `joinPastReturnsByDefault`, for a build that shares the
 *  description but was not measured for that default. */
function withoutJoinDefault(d: TargetDescription): TargetDescription['compilerBehaviors'] {
  const { joinPastReturnsByDefault: _measuredElsewhere, ...behaviors } = d.compilerBehaviors;
  return behaviors;
}

/** CodeWarrior 2.3.3b163n (Pikmin): `PPC_MWCC` but for the one declaration a probe refuted there —
 *  it rejects a global register variable ("illegal storage class"), so it has no spelling for one.
 *  The return-tail default is PPC_MWCC's, measured at this build over Pikmin
 *  (`joinPastReturnsByDefault`). */
export const PPC_MWCC_233: TargetDescription = {
  // Inherits every field of PPC_MWCC, its whole `compilerBehaviors` included; overrides only
  // `globalRegisterVariables`. A change to a PPC_MWCC behavior is a change here too
  // (target-behaviors.test.ts pins both).
  ...PPC_MWCC,
  globalRegisterVariables: undefined,
};

/** CodeWarrior 2.4.7b107 (Mario Party 4's other build): `PPC_MWCC` less the return-tail default no
 *  held-out function measured at this build (`joinPastReturnsByDefault`). */
export const PPC_MWCC_247: TargetDescription = {
  // Inherits every field of PPC_MWCC; overrides only `compilerBehaviors`, with PPC_MWCC's less
  // `joinPastReturnsByDefault`. Every other PPC_MWCC behavior is this build's too
  // (target-behaviors.test.ts pins both).
  ...PPC_MWCC,
  compilerBehaviors: withoutJoinDefault(PPC_MWCC),
};

/** A toolchain: one compiler binary, named as decomp.me names it. Several toolchains may share a
 *  description (`MIPS_GCC` serves two), and each keeps its own evidence. */
export interface ToolchainTarget {
  family: FlagFamily;
  /** The codegen flags every committed probe of this toolchain was compiled with: the flags a
   *  synthetic row compiles at, and the flags a decompile with none given assumes. They are in
   *  normal form (`storedFlags` keeps every word), so the words only the harness needs (`-c`, the
   *  diagnostics) live beside the binary's paths in @asmlift/toolchains.
   *
   *  A toolchain with no SYNTHETIC tier has NONE, and inventing one would be the fiction the field
   *  exists to avoid: nothing about the compiler picks a set, every row names the flags its own
   *  build compiles that unit with, and the probes behind its description are run at those. A
   *  decompile that reaches such a toolchain with no flags from anywhere is refused rather than
   *  resolved against a set nobody chose (`resolveFlags`). */
  canonicalFlags?: readonly string[];
  /** What this compiler does. Every flag set of the toolchain decompiles against it: a profile of a
   *  compiler inherits its declarations until a probe refutes one there. */
  description: TargetDescription;
}

export const TOOLCHAIN_TARGETS = {
  agbcc: {
    family: 'agbcc',
    canonicalFlags: ['-mthumb-interwork', '-O2', '-fhex-asm', '-fprologue-bugfix'],
    description: ARMV4T_AGBCC,
  },
  'ido7.1': {
    family: 'ido',
    canonicalFlags: ['-mips2', '-O2', '-32', '-non_shared', '-G', '0'],
    description: MIPS_IDO,
  },
  'gcc2.7.2kmc': {
    family: 'gcc',
    canonicalFlags: [
      '-mabi=32',
      '-mgp32',
      '-mfp32',
      '-mno-abicalls',
      '-fno-PIC',
      '-G',
      '0',
      '-funsigned-char',
      '-mips3',
      '-EB',
      '-O2',
      '-fno-builtin',
      '-fno-asm',
    ],
    description: MIPS_GCC,
  },
  'gcc2.7.2': {
    family: 'gcc',
    canonicalFlags: ['-G0', '-mips3', '-mgp32', '-mfp32', '-O1', '-Wa,--vr4300mul-off'],
    description: MIPS_GCC,
  },
  mwcc_242_81: {
    family: 'mwcc',
    canonicalFlags: [
      '-proc',
      'gekko',
      '-O4,p',
      '-enum',
      'int',
      '-inline',
      'auto',
      '-fp',
      'hard',
      '-Cpp_exceptions',
      'off',
    ],
    description: PPC_MWCC,
  },
  // The other two CodeWarrior builds the GameCube projects compile with: 2.3.3b163n (Pikmin's whole
  // game tree) and 2.4.7b107 (Mario Party 4's DOL). Both SHARE `PPC_MWCC` (2.3.3 less the global
  // register variables it refuses, `PPC_MWCC_233`), and on their own evidence
  // rather than because they are the same compiler family: `test/matching/ppc-compiler-behaviors.test.ts`
  // re-runs both of its probes on each binary at the flags that build's rows compile at, and each
  // reads as the description says. What moves those readings is the optimisation level — at `-O0,p`
  // the shipped `mwcc_242_81` re-reads the local too — so the difference is one no per-compiler
  // field could carry anyway.
  //
  // NEITHER HAS CANONICAL FLAGS. They have no synthetic tier: every row of theirs is a real one that
  // names its unit's own flags, and Pikmin's `-O4,p -lang=c++` and Mario Party 4's `-O0,p -lang=c`
  // are two different sets, neither of which is "the" one. See `canonicalFlags` above.
  mwcc_233_163n: {
    family: 'mwcc',
    description: PPC_MWCC_233,
  },
  mwcc_247_107: {
    family: 'mwcc',
    description: PPC_MWCC_247,
  },
} as const satisfies Readonly<Record<string, ToolchainTarget>>;

export type ToolchainId = keyof typeof TOOLCHAIN_TARGETS;

/** A toolchain that HAS canonical flags — every toolchain with a synthetic tier. Computed from the
 *  registry, so the set cannot drift from it: a caller that needs a fallback flag set (the
 *  playground's target picker, the benchmark's synthetic rows) takes this instead of `ToolchainId`
 *  and a real-only toolchain is refused where it is named, not where it is used. */
export type CanonicalToolchainId = {
  [K in ToolchainId]: (typeof TOOLCHAIN_TARGETS)[K] extends { canonicalFlags: readonly string[] } ? K : never;
}[ToolchainId];

/** A toolchain's canonical flags, or `undefined` where it has none. The ONE place the optional
 *  field is read: the registry's literal type says which entries carry it, and every caller that
 *  holds a plain `ToolchainId` has to answer for the ones that do not. */
export function canonicalFlagsOf(id: ToolchainId): readonly string[] | undefined {
  const t: ToolchainTarget = TOOLCHAIN_TARGETS[id];
  return t.canonicalFlags;
}

export function isCanonicalToolchainId(id: ToolchainId): id is CanonicalToolchainId {
  return canonicalFlagsOf(id) !== undefined;
}

export function isToolchainId(id: string): id is ToolchainId {
  return Object.hasOwn(TOOLCHAIN_TARGETS, id);
}

/** A toolchain at one flag set. */
export interface ResolvedTarget {
  toolchain: ToolchainId;
  /** the flags the function's target and every candidate compile with */
  cflags: readonly string[];
  /** the description asmlift decompiles against: the toolchain's, less a fact a flag changes */
  target: TargetDescription;
  /** what the flags make the compiler do */
  profile: CodegenProfile;
}

/** Does a compiler of `family`, at optimisation level `level` (the profile's `O` slot), keep a plain
 *  read whose value nothing uses (`compilerBehaviors.keepsUnusedReads`)? COMPILED, `int x; x = p[5];
 *  x = 0; *q = x;` and `int x = p[1];`: mwcc 2.3.3 and 2.4.2 at `-O0` and 2.4.7 at `-O0,p` keep
 *  `lwz r31, 20(r3)` in a register nothing reads; IDO 7.1 at `-O0` and at `-O1` (its default) keeps
 *  `lw t6, 20(a0)`; agbcc and KMC gcc 2.7.2 at `-O0` keep the read and store it to the frame. None
 *  of them does at agbcc/KMC `-O1`, `-O2` or `-O3`, IDO `-O2` or `-O3`, or mwcc 2.4.2 `-O1` through
 *  `-O4,p` and `-O4,s`. A plain expression statement's read (`*p;`) is gone at every level on every
 *  one of them; a volatile one stays, at a keeping level in the register `discardsUnusedReadsInto`
 *  names where the compiler has one.
 *
 *  A LEVEL NO FLAG NAMES (`undefined`) KEEPS. Every family's unflagged compile was measured keeping:
 *  agbcc's and IDO's are their `-O0` and `-O1` (codegen-flags.ts `EFFECTIVE` names them, so they
 *  never reach here unnamed), KMC gcc 2.7.2 with no `-O` emits `-O0`'s object byte for byte, and
 *  mwcc 2.4.2 with no level, with `-opt off` or with `-opt level=0` keeps `x = p[5]; x = 0;`'s
 *  `lwz r31, 20(r3)` as at `-O0`. And the cost runs one way: answering "keeps" where the compiler
 *  deletes withholds a `volatile` outside the discard register (`discardsUnusedReadsInto`): the
 *  read is dropped as plain on mwcc and IDO, and the lift refuses on a compiler with none. Answering
 *  "deletes" where it keeps publishes one the source never wrote, a value this stamp alone decides,
 *  with no candidate to referee it (docs/level-tower.md, A PROFILE OF A COMPILER INHERITS). */
export function keepsUnusedReadsAt(family: FlagFamily, level: string | undefined): boolean {
  if (level === undefined) {
    return true;
  }
  const n = /^\d/.exec(level)?.[0];
  return n === '0' || (family === 'ido' && n === '1');
}

/** Does a compiler of `family`, at optimisation level `level` (the profile's `O` slot), leave a plain
 *  read at a loop-invariant address in a loop that stores nothing and calls nothing
 *  (`compilerBehaviors.keepsLoopInvariantReads`)? COMPILED, `while (*(s32 *)A & 3) ; g();` and
 *  `while (gF == 0) ; g();`, the loop a branch to itself where the read moved: agbcc and KMC gcc
 *  2.7.2 at `-O1` and `-O2` (gcc's loop pass runs from `-O1`), IDO 7.1 at `-O2` and `-O3`, mwcc
 *  2.4.2 at `-O3` and `-O4,p` move it; IDO at `-O1` (its default) and mwcc at `-O1` and `-O2` re-read
 *  it each time round, as every one of them does at `-O0`.
 *
 *  A LEVEL NO FLAG NAMES (`undefined`) KEEPS, and so does a level word the table does not read
 *  (`-Os`). The cost runs the other way from `keepsUnusedReadsAt`'s: answering "moves" where the
 *  compiler keeps the read pins a `volatile` the source never wrote, while answering "keeps" leaves
 *  the read plain. */
export function keepsLoopInvariantReadsAt(family: FlagFamily, level: string | undefined): boolean {
  const n = level === undefined ? undefined : /^\d/.exec(level)?.[0];
  return n === undefined || Number(n) < (family === 'mwcc' ? 3 : family === 'ido' ? 2 : 1);
}

/** Does agbcc at optimisation level `level` (the profile's `O` slot) delete a libcall whose result
 *  nothing reads (`compilerBehaviors.deletesDeadLibcalls`)? At `-O1` and above and at `-Os` (flow's
 *  dead-code pass runs whenever `optimize` is set); not at `-O0`. A profile with no `O` slot is
 *  `-O0`. */
export function deletesDeadLibcallsAt(level: string | undefined): boolean {
  return level !== undefined && (level === 's' || Number(/^\d+/.exec(level)?.[0] ?? 0) >= 1);
}

/** Does a MIPS compiler at optimisation level `level` (the profile's `O` slot) leave no write into
 *  the float return register unread (`compilerBehaviors.leavesNoUnreadFloatReturnWrite`)? At `-O1`
 *  and above, where IDO 7.1, KMC and gcc 2.7.2 were compiled; not at `-O0`, nor where no `O` slot
 *  says a level. */
export function leavesNoUnreadFloatReturnWriteAt(level: string | undefined): boolean {
  return level !== undefined && Number(/^\d+/.exec(level)?.[0] ?? 0) >= 1;
}

/** Does agbcc at optimisation level `level` (the profile's `O` slot) delete a store that changes
 *  nothing it can see (`compilerBehaviors.deletesRedundantStores`)? Wherever flow and cse run, which
 *  is wherever `optimize` is set: the levels `deletesDeadLibcallsAt` answers for its own pass. */
export function deletesRedundantStoresAt(level: string | undefined): boolean {
  return deletesDeadLibcallsAt(level);
}

/** Does agbcc at optimisation level `level` (the profile's `O` slot) keep alias sets
 *  (`compilerBehaviors.strictAliasing`)? From `-O2`, and at `-Os`, which forces `optimize` to 2
 *  (toplev.c:3576-3577, :3616); not at `-O0` or `-O1`. `flag` is the `-fstrict-aliasing` slot, which
 *  `-fno-strict-aliasing` sets `off` and overrides the level. A profile with no `O` slot is `-O0`. */
export function strictAliasingAt(level: string | undefined, flag: string | undefined): boolean {
  if (flag === 'on' || flag === 'off') {
    return flag === 'on';
  }
  return level !== undefined && (level === 's' || Number(/^\d+/.exec(level)?.[0] ?? 0) >= 2);
}

/** The level `keepsUnusedReadsAt` judges a profile at: its `O` slot, or none where a word the table
 *  does not read may set it too — mwcc's `-opt off` and `-opt level=0` compile at `-O0`, and the
 *  table reads neither, so a profile that spells one has a level nothing here knows. */
function unusedReadLevel(profile: CodegenProfile): string | undefined {
  const optWord = profile.family === 'mwcc' && profile.unclassified.some((w) => w.startsWith('-opt'));
  return optWord ? undefined : profile.slots.O;
}

/** The target a function compiled by `toolchain` at `cflags` decompiles against, and the profile
 *  those flags describe. Throws on a level word the toolchain's family cannot read. */
export function targetFor(toolchain: ToolchainId, cflags: readonly string[]): ResolvedTarget {
  const t: ToolchainTarget = TOOLCHAIN_TARGETS[toolchain];
  const profile = parseFlags(t.family, cflags);
  const cpp = dialectOf(profile.slots.lang) === 'c++';
  let target: TargetDescription = cpp ? { ...t.description, dialect: 'c++' } : t.description;
  if (keepsUnusedReadsAt(t.family, unusedReadLevel(profile))) {
    target = { ...target, compilerBehaviors: { ...target.compilerBehaviors, keepsUnusedReads: true } };
  }
  if (keepsLoopInvariantReadsAt(t.family, unusedReadLevel(profile))) {
    target = { ...target, compilerBehaviors: { ...target.compilerBehaviors, keepsLoopInvariantReads: true } };
  }
  if (
    target.compilerBehaviors.strictAliasing === true &&
    !strictAliasingAt(profile.slots.O, profile.slots['-fstrict-aliasing'])
  ) {
    const { strictAliasing: _set, ...behaviors } = target.compilerBehaviors;
    target = { ...target, compilerBehaviors: behaviors };
  }
  if (target.compilerBehaviors.deletesDeadLibcalls === true && !deletesDeadLibcallsAt(profile.slots.O)) {
    const { deletesDeadLibcalls: _set, ...behaviors } = target.compilerBehaviors;
    target = { ...target, compilerBehaviors: behaviors };
  }
  if (target.compilerBehaviors.deletesRedundantStores === true && !deletesRedundantStoresAt(profile.slots.O)) {
    const { deletesRedundantStores: _set, ...behaviors } = target.compilerBehaviors;
    target = { ...target, compilerBehaviors: behaviors };
  }
  if (
    target.compilerBehaviors.leavesNoUnreadFloatReturnWrite === true &&
    !leavesNoUnreadFloatReturnWriteAt(profile.slots.O)
  ) {
    const { leavesNoUnreadFloatReturnWrite: _set, ...behaviors } = target.compilerBehaviors;
    target = { ...target, compilerBehaviors: behaviors };
  }
  if (profile.slots['-fshort-enums'] === 'on') {
    // every enum is the smallest integer its values fit (c-decl.c:6064-6065, :6123; compiled,
    // `sizeof(struct {enum {K0, K1} k[2];})` is 4 under the flag and 8 without), so none is enumBytes
    const { enumBytes: _flagged, ...behaviors } = target.compilerBehaviors;
    target = { ...target, compilerBehaviors: behaviors };
  }
  if (target.compilerBehaviors.foldsBranchConstantOnTakenEdge === true && !cseFollowsJumpsUnder(profile)) {
    target = { ...target, compilerBehaviors: { ...target.compilerBehaviors, foldsBranchConstantOnTakenEdge: false } };
  }
  const charSigned = plainCharSignedUnder(t.family, profile.slots);
  if (charSigned !== 'default' && charSigned !== target.compilerBehaviors.plainCharSigned) {
    const { plainCharSigned: _default, ...behaviors } = target.compilerBehaviors;
    target = {
      ...target,
      compilerBehaviors: charSigned === undefined ? behaviors : { ...behaviors, plainCharSigned: charSigned },
    };
  }
  return { toolchain, cflags, target, profile };
}

/** Does gcc's cse follow jumps at these flags (`compilerBehaviors.foldsBranchConstantOnTakenEdge`)?
 *  Only a jump cse FOLLOWS gets its taken edge's equivalence: `cse_end_of_basic_block` marks a path
 *  branch TAKEN only under `follow_jumps` (cse.c:8192-8211), and the branch around a block that
 *  `skip_blocks` adds is AROUND, whose block is invalidated, not recorded (cse.c:8223, :8545-8548).
 *  toplev.c:3606-3607 sets `flag_cse_follow_jumps` at `optimize >= 2`, and the switch sets or clears
 *  it by name either way, the level's value standing where it is not given. -O0 is answered `true`:
 *  cse does not run there, which is a different compiler again, and a level no table reads keeps
 *  the declaration. (cse.c line numbers are agbcc's gcc 2.9 tree.)
 *
 *  MEASURED on `corpus/probe-rettail-pg` at gcc2.7.2, the copies' `beqz` delay slot: `nop` (unfolded)
 *  at -O1, at `-O1 -fcse-skip-blocks`, at `-O2 -fno-cse-follow-jumps` and at `-O2
 *  -fno-cse-follow-jumps -fno-cse-skip-blocks`; `move v0,zero` at -O2, at `-O2 -fno-cse-skip-blocks`
 *  and at `-O1 -fcse-follow-jumps`. The join is `move v0,zero` under all seven. */
function cseFollowsJumpsUnder(profile: CodegenProfile): boolean {
  if (profile.family !== 'gcc' && profile.family !== 'agbcc') {
    return true;
  }
  if (profile.slots.O === '0') {
    return true;
  }
  const flag = profile.slots['-fcse-follow-jumps'];
  return flag === 'on' ? true : flag === 'off' ? false : profile.slots.O !== '1';
}

/** What the flags say a plain `char` is (`compilerBehaviors.plainCharSigned`): `default` where they
 *  leave it to the compiler. gcc keeps one flag, `flag_signed_char`, that `-fsigned-char` and
 *  `-fno-unsigned-char` set and `-funsigned-char` and `-fno-signed-char` clear, the last one given
 *  winning; the profile keeps the two switches apart, so where both are given and they disagree the
 *  order is lost and the answer is undefined. IDO's `-signed` makes it signed, and mwcc's `-char`
 *  takes `signed` or `unsigned`. */
function plainCharSignedUnder(
  family: FlagFamily,
  slots: Readonly<Record<string, string>>,
): boolean | undefined | 'default' {
  if (family === 'ido') {
    return slots.char === 'signed' ? true : 'default';
  }
  if (family === 'mwcc') {
    return slots.char === 'signed' ? true : slots.char === 'unsigned' ? false : 'default';
  }
  const said = [
    slots['-fsigned-char'] === undefined ? undefined : slots['-fsigned-char'] === 'on',
    slots['-funsigned-char'] === undefined ? undefined : slots['-funsigned-char'] === 'off',
  ].filter((x) => x !== undefined);
  return said.length === 0 ? 'default' : said.every((x) => x === said[0]) ? said[0] : undefined;
}

/** Build the structurer's options for a target: the function's own `returnsVoid` plus every
 *  `compilerBehaviors` field. The ONE place a target's compiler behaviors flow into the
 *  target-agnostic structurer — a new compiler behavior is a field in `compilerBehaviors`, consumed
 *  automatically.
 *
 *  The spread is over the WHOLE bag, so a behavior whose reader is not the structurer rides along
 *  and is simply never read: `hoistsSingleSetArm` is one (its reader is a pre-recovery pass), and
 *  `nearBaseSpan` / `foldsConstAddrOffset` are read off the target by rank.ts. So the field names
 *  are a SUPERSET of StructureOptions', not a bijection, and nothing may derive one from the other
 *  by enumerating keys. */
export function structureOptionsFor(
  t: TargetDescription,
  returnsVoid: boolean,
  prototypes: Prototypes = {},
): StructureOptions {
  // `littleEndian` is the HARDWARE capability the structurer consumes (bitfield extract recognition
  // is LSB-first); everything else is a compiler behavior.
  //
  // ONE FIELD IS NOT A STRAIGHT SPREAD, and this is where the difference belongs. A frame
  // direction has THREE states here — `ascending`, `descending`, and `'unknown'` meaning measured
  // and deliberately not shipped (see `spillSlotOrder` above) — and only TWO downstream: the
  // structurer either has a direction or refuses. `'unknown'` is a fact about what this repo
  // measured, not an instruction to a pass, so it is dropped at the translation rather than
  // carried onto a public option type that would then need a third case nobody branches on.
  //
  // AND ONE IS A TRACKED OPTION: the divergent branch sense reaches the structurer only through
  // `TrackedSettings` (structure/tracked-settings.ts), so it is handed over there, unrecorded, and
  // rank.ts replaces the settings with its own for each structuring it enumerates.
  const { spillSlotOrder, preserveDivergentBranchSense, ...behaviors } = t.compilerBehaviors;
  return {
    returnsVoid,
    tracked: TrackedSettings.fixed({ preserveDivergentBranchSense }),
    declaredArgs: declaredArgTypes(prototypes, t.dialect !== 'c++'),
    declaredReturns: declaredReturnTypes(prototypes),
    ...(t.dialect === 'c++' ? { dialect: 'c++' as const } : {}),
    littleEndian: t.capabilities.endianness === 'little',
    ...behaviors,
    ...(spillSlotOrder === 'ascending' || spillSlotOrder === 'descending' ? { spillSlotOrder } : {}),
  };
}

/** The global a register `globalRegisterVariables` names is lifted as (`asmName` its `__asm__`
 *  name: `greg_r8`, and `greg_r16` for MIPS `$16`). */
export const globalRegisterSymbol = (asmName: string): string => `greg_${asmName.replace(/^\$/, 'r')}`;

/** The candidate prelude: a `typedef` for every name in the scalar vocabulary. PRINTED from
 *  `proto.ts`'s `PRELUDE_TYPEDEFS` rather than spelled out, because the other reader of that
 *  vocabulary decides which type texts asmlift may PRINT into a candidate, and a second copy of
 *  the list is a copy that can disagree — in the direction no test over two lists catches.
 *
 *  The decomp checkouts all define the same names, and the harness keeps typedefs per NAME against
 *  the vendored ctx, so a unit that already has them gets no redefinition. */
export const C_TYPEDEFS = `${[...PRELUDE_TYPEDEFS].map(([name, base]) => `typedef ${base} ${name};`).join('')}\n`;

/** Each declared callee's parameter types, where one can be PRINTED as a cast — the argument
 *  conversions C++ refuses to make implicitly (backend/cfamily.ts `argConversion`), and a pointer
 *  cell's integer arguments (l3/ptrcell.ts). In C (`opaquePointers`), an object pointer to a type
 *  this cannot spell — `struct S *` — is kept too: the printer casts its argument through `void *`,
 *  which C converts to any object pointer implicitly, where a strict front end (mwcc) refuses
 *  `use2(s)` for a `u32 s[2]` the static's bytes were typed as. Any other entry this cannot spell is
 *  `undefined`, and that argument is printed uncast. */
function declaredArgTypes(
  prototypes: Prototypes,
  opaquePointers: boolean,
): Record<string, readonly (ParamType | undefined)[]> {
  const out: Record<string, readonly (ParamType | undefined)[]> = {};
  for (const [name, p] of Object.entries(prototypes)) {
    if (Array.isArray(p.params)) {
      out[name] = declaredArgSpellings(p.params, opaquePointers);
    }
  }
  return out;
}

/** Each declared parameter type a call converts its argument to, `undefined` for one the printer
 *  cannot spell (`declaredArgTypes`); `opaquePointers` keeps an object pointer it cannot spell,
 *  which the argument is converted to through `void *`. A call through a declared pointer reads the
 *  pointer type's own list through this too (l3/ast.ts `pointerParams`). */
export function declaredArgSpellings(
  params: readonly ParamType[],
  opaquePointers: boolean,
): readonly (ParamType | undefined)[] {
  return params.map((t) =>
    (spellableType(t) && declaredWidth(t) !== undefined) || (opaquePointers && objectPointerType(t)) ? t : undefined,
  );
}

/** A pointer to an object, a pointer to a function excluded: `void *` converts to it implicitly in
 *  C, which it does not to a function pointer. */
const objectPointerType = (t: ParamType): boolean => /\*\s*(?:const|volatile|\s)*$/.test(t) && !t.includes('(');

/** Each declared callee's return type as the project spells it, which is never printed: whether a
 *  pointer cell compared with the call meets a pointer (l3/ptrcell.ts). */
function declaredReturnTypes(prototypes: Prototypes): Record<string, ParamType> {
  const out: Record<string, ParamType> = {};
  for (const [name, p] of Object.entries(prototypes)) {
    if (p.returns !== undefined) {
      out[name] = p.returns;
    }
  }
  return out;
}
