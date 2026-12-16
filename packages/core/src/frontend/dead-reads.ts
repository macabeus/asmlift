/** THE DEAD-READ PIN: a memory read the lifted function never uses was `volatile` in the source, so
 *  it is stamped `volatile` (the `device` placement, ir/discipline.ts) before anything can delete
 *  it, and the structurer spells it through a qualified pointer or declines.
 *
 *  The claim is the COMPILER's, and it is the one ir/discipline.ts `spelledWhenDead` already rests
 *  on: an optimizing compiler's dead-code pass deletes every plain read whose value nothing uses.
 *  A pass that runs after it can still leave one behind — a split, a merge, a spill — and the gates
 *  below name each one found. agbcc expands an expression statement with no target (stmt.c
 *  `expand_expr_stmt`) and its flow pass keeps an insn whose result is dead only when
 *  `volatile_refs_p` says it touches a `MEM_VOLATILE_P` cell
 *  (flow.c:1296, rtlanal.c:1628); measured, agbcc at -O2 and -O0, ido 7.1, gcc 2.7.2 (KMC) and
 *  mwcc 2.4.2 each emit no read for `gR; *p; *(int *)0x4000004;` and keep every one of them
 *  qualified. So a read still in the target whose result is overwritten or never consumed is the
 *  `dmaRegs[2];` that ends a DMA macro, a `REG_KEYINPUT;` acknowledge, an `extern volatile` poll
 *  read once for its side effect — whatever the address, symbol or literal or a pointer parameter.
 *  Left plain, the lift's own dead-code pass (pattern/engine.ts `dce`) drops it, and the recompile
 *  loses an access the machine made. This pin is the ONE place that claim is decided: the structurer
 *  spells a read nothing uses only when it is qualified (structure.ts `volatileQualifiable`).
 *
 *  DEAD means what that pass would delete (ir/discipline.ts `deadOps`, the one definition): a
 *  `load`/`aload` whose result reaches no op the pass keeps, through any chain of ops it would delete
 *  with it — an extension of the read nothing reads is as dead as the read. It is decided on the RAW
 *  lift, after the frontend's SSA is final and before any raise rewrite, so a read only asmlift's
 *  own folds orphan is never counted — save one the frontend orphans itself by dropping a spill
 *  nothing reloads, which `spilled` refuses. One use the pass counts is not one here: the operand of the
 *  `ret` of a function its OWN declaration says is void, which the structurer suppresses — the
 *  read-back that ends `void f(int b) { REG = b; REG; }` is in the return register at `bx lr`. Nor
 *  is a join that carries a value nowhere else: `void f(int d) { if (d) { gN = 1; REG; } else gN =
 *  2; }` reaches that `ret` through a block parameter, which nothing but the `ret` reads.
 *
 *  THE READS ARE DECIDED OUTERMOST FIRST. A dead read whose value, through dead ops, is the address
 *  of another dead read waits until that one is decided: kept, it is a use, and the inner read is
 *  live — `*(volatile int *)*pp;` qualifies the read of `*pp`'s target, not the read of `pp`.
 *
 *  The reads the rule must not claim are tabled (`DEAD_READ_GATES`, in this order) and REPORTED: a
 *  caller may hand its own table (`tallying`, l3/gates.ts) to census the refusals.
 *   • a read of a function built at a level where the compiler keeps a plain read nothing uses
 *     (target.ts `keepsUnusedReadsAt`) on a compiler that names the register it discards a
 *     volatile read into (target.ts `discardsUnusedReadsInto`), save one the machine loaded into
 *     that register and left there (`discarded`): mwcc at `-O0` keeps `x = p[5]; x = 0;`'s load in
 *     r31 and IDO at `-O1` in t6, so a read in a home says nothing about `volatile`, where `*p;`
 *     through a volatile pointer is `lwz r0` and `lw zero` — and a level no flag names, or one a
 *     word the flag table cannot read may set (mwcc `-opt off`), is judged as keeping. A load whose
 *     value, or a value computed from it, is written to another register is not discarded
 *     (`leftInDiscardRegister`: mwcc's `lwz r0` + `extsb r31,r0` of `signed char x; x = p[5];
 *     x = 0;`); the second word of IDO's doubleword discard, `lw at,4(a0)` after `lw zero,0(a0)`,
 *     is (frontend/mips.ts `emitLoad`);
 *   • a read of a global the project declares with no volatile byte where it reads (`declared-plain`:
 *     the symbol map where it lays the object out, else the declaration context): the source spelled
 *     the read plain, so the compiler kept it for some other reason — agbcc merges the identical
 *     arms of `if (g.c) x = 0x800; else x = 0x800;` (kleod's `sub_08042024`) after flow has decided
 *     which insns are dead, and the read the deleted branch tested survives, plain. Save a read that
 *     may read a store earlier in its block (`readsStore`), or one that alone makes a conditional arm
 *     (`makesArm`, which no residue of merged arms is, as their branch is gone). The source spelled
 *     those through a volatile cast — `gV[0] = gN; *(vu8 *)((u8 *)gV + 1); gV[0] = 7;`, `*q = gN;
 *     *(vu8 *)gA; *q = 7;`, `gV[0] = gN; if (gS[0]) *(vu8 *)gK; gV[0] = 7;` — and left plain the
 *     read is dropped, and with it the first store, which every compiler measured (agbcc, ido 7.1,
 *     gcc 2.7.2, KMC) keeps for that read and the recompile deletes as dead. `readsStore` does not
 *     tell a residue from a source volatile — one past a store through a pointer meets it (agbcc,
 *     `*p = gN; if (gS[0]) gT = 0x800; else gT = 0x800;` recompiles identical only stamped) — and
 *     stamps both: a qualifier and a cast, where dropping the read may take a store with it;
 *   • a read of the function's own frame object (`laddr`): a local nothing outside the function
 *     observes, whose dead read is a reload, not an access to keep;
 *   • any read of a function that holds an unmodelled instruction (`opaque`, frontend/opaque.ts):
 *     the lift does not know what that instruction reads, so it cannot call a value unused —
 *     mwcc's `lbz r0, 76(r3)` + `rlwimi r0, r4, 7, 24, 24` + `stb` reads the byte it inserts into,
 *     and the opaque standing for the `rlwimi` does not name it;
 *   • a read still held, at a return whose width the lift guessed, in the register that carries
 *     the second word of a two-word return (`unreadPairHalf`): asmlift returns one word where no
 *     declaration pins the width, so a value in the pair's second register is unused by the LIFT,
 *     not by the source — agbcc's leaf `long long k(long long *p) { return *p; }` is
 *     `ldr r1, [r0, #4]; ldr r0, [r0]; bx lr`, and stamping the r1 load would publish a one-word
 *     return that drops the high half beside an invented volatile read of RAM, byte-exact;
 *   • a read still held in an argument register at a call whose arity no declaration states
 *     (call-plan.ts `heldAtUndeclaredCall`): the guess passes what it counts, so a value it leaves
 *     out is unused by the lift, not by the source — agbcc's `g(a, c ? p[1] : p[2])` leaves r0 at
 *     its incoming value, the guess passes nothing, and stamping the r1 loads publishes `g();` beside
 *     two invented volatile reads;
 *   • a read whose value was stored to the function's own stack (`spilled`, ssa.ts `frameWrites`):
 *     each frontend keeps a stack slot as a variable and drops a store nothing reloads, so a read
 *     only that store consumed looks dead because the lift dropped its consumer — KMC's `struct S
 *     s = *p; return s.a;` stores both words to the frame, IDO a `long long` it truncates;
 *   • a read that is the address of a read the pin left plain (`addresses-plain-read`): the outer
 *     read was decided first, and the pointer it read through was the compiler's to compute;
 *   • a read the compiler could not have made of a `volatile` (target.ts `readCouldBeVolatile`): on
 *     a compiler that extends a qualified narrow read in a register, a sign-extending load is a
 *     plain read in the source, the same rule frontend/device-pins.ts applies to a device read;
 *   • `undecided-at-keeping-level`, whose verdict REFUSES THE LIFT instead of leaving the read
 *     plain: a read at a keeping level on a compiler that names no discard register, which none of
 *     the gates above claims. agbcc, gcc 2.7.2 and KMC at `-O0` load a volatile `*p;` into a
 *     register nothing then reads (`ldr r0`, `lw v0`), and a `register` local assigned and
 *     overwritten (`register int x; x = p[5]; x = 0;`) is the same instructions; agbcc's
 *     `if (*vp) {}` is the same `ldr; cmp; beq` as the plain `if (p[0]) {}`. Neither spelling is in
 *     evidence, and either one, published, is a function the machine's source did not write:
 *     dropped, the volatile access is gone; stamped, the plain one gains an access. It sits BEFORE
 *     the two gates below, which rest on an optimiser's premise a keeping level does not keep;
 *   • a read a compare consumed (`compared`, gathered by each frontend that fuses a compare into the
 *     branch that reads it): a compare no branch reads leaves no op, so the read looks dead only
 *     because the lift has no op for its consumer — mwcc 2.3.3 at `-O4,s` keeps
 *     `lwz r0, g; cmpwi r0, 0` for `if (g) { (g != 0); }`;
 *   • a read the machine computed with (`computed`): an op other than an extension or a read
 *     consumes the value, or an extension of it — an op dead in the lift too, but one the compiler
 *     emitted, so it did not judge the value unused there. KMC splits a `long long` sum after flow,
 *     and keeps the high word's `addu` of `v += 3; return (int)v;`.
 *  RESIDUE, untabled: reads stamped with a `volatile` the source did not write, or spelled at
 *  another width. The first four recompile byte-exact and compute the same values; the next two
 *  inherit a wrong input; the last performs the same accesses and does not recompile byte-exact.
 *   • a bare read an inline `asm("" :: "r"(x))` took whole. agbcc leaves the statement as a bare
 *     `.code 16` the Thumb frontend skips, so the read it keeps alive looks dead; where the asm took
 *     an extraction (sa3's `Task_150_80A619C` reads `gPlayers[0].charFlags.character` with
 *     `lsl`/`lsr` first), `computed` leaves it plain;
 *   • the unused half of a DImode move under a declaration that pins a one-word return. agbcc splits
 *     the move into two word loads AFTER flow has deleted dead insns
 *     (`thumb_load_double_from_address`), so `int f(long long *p) { long long v = *p; return
 *     (int)v; }` keeps `ldr r1, [r0, #4]`. With no such declaration the pair gate refuses it on Thumb
 *     and PowerPC; O32 declines the v0:v1 pair before the pin is asked;
 *   • a plain read under an arithmetic or a sign-extending cast nothing uses, at mwcc `-O0`:
 *     `p[5] + 1;` and `(char)p[5];` keep `lwz r0, 20(r3)` (the cast with an `extsb`/`extsh` of r0
 *     where `char` is signed), which is the register the compiler discards a volatile read into,
 *     so the read is stamped. A zero-extending cast (`clrlwi r0,r0,24`: `(unsigned char)`, and
 *     `(char)` under `-char unsigned`, as the 2.4.7 and 2.3.3 projects build) lowers to an `and`,
 *     which `computed` rejects, so that read is left plain. No unit of Mario Party 4's 409 at
 *     `-O0,p` holds one;
 *   • merged identical arms where no declaration is in evidence: the same instructions as `gR;` on an
 *     object nothing declares, and as `*p;` through a pointer parameter;
 *   • a read returned by a getter wrongly declared void: the declaration is trusted, as the pair
 *     gate trusts a declared width;
 *   • hand-written assembly, which is outside the compiler claim: klonoa's m4a `sub_0804FE6C` returns
 *     a byte in r3, which no ABI the lift models reads, so the lift's return model has already lost
 *     that byte and its read is stamped;
 *   • IDO's doubleword discard (`volatile long long`/`double` `*p;`, `lw zero` + `lw at`) is
 *     stamped as two word reads, which recompile to two `lw zero`.
 *  DROPPED, untabled: volatile reads left plain, which the lift's dead-code pass deletes.
 *   • a volatile read assigned to a local nothing reads (`x = *vp; x = 0;`, `int x = *vp;`) at a
 *     keeping level: the same instructions as its plain twin on every compiler measured (mwcc's
 *     r31 home, or `lwz r0` + `extsb r31,r0` for a `char` local, IDO's `t6` and a frame store,
 *     agbcc's and gcc's frame store), so no fact tells the two apart, and the plain one is the
 *     population: of the 925 non-frame loads nothing reads over Mario Party 4's -O0,p units, 924
 *     sit in r17-r31 and f18-f31 homes, and the other is a volatile read in r0;
 *   • a read held in the return pair's second register at a return whose width the lift guessed,
 *     at a keeping level on a compiler with no discard register: agbcc `-O0` keeps
 *     `return (*p, 1);`'s volatile read in r1, and `held-at-word-return` leaves it plain before
 *     the refusal is asked. A declaration that pins the return width sends it to the refusal;
 *   • a read in the discard register that a dead compare or computation consumes, at mwcc `-O0`:
 *     `-*vp;` (`neg r0,r0`), `!*vp;` and `*vp ? 1 : 2;` are the same instructions as their plain
 *     twins, which mwcc keeps too; the volatile bitfield `s->b;` (`lbz r0` + `clrlwi r0,r0,27`) is
 *     not — its plain twin compiles to nothing — and is dropped all the same;
 *   • a read in a home that a dead compare consumes at IDO `-O1`: `if (*vp) {}` and `*vp ? 1 : 2;`
 *     are `lw t6` + `beqz t6`, where the plain twins compile to nothing, so the compare is evidence
 *     of `volatile` there, and no gate reads it (at `-O0` the plain twin is the same code). */
import { globalBaseOf, globalCellOf } from '../ir/alias';
import { type Block, type Op, type Successor, type Value, forwardingTarget } from '../ir/core';
import { deadOps, spelledWhenDead } from '../ir/discipline';
import { OPCODES, type OpSig } from '../ir/opcodes';
import { type Gate, firstRejection } from '../l3/gates';
import { type FnProto, declaresVoidReturn, ownReturnWidth } from '../proto';
import type { ContextGlobals } from '../proto-context';
import { type SymbolInfo, type SymbolMap, declaredPlain, symbolsByName } from '../symbols';
import { type TargetDescription, readCouldBeVolatile } from '../target';
import { FrontendUnsupportedError } from './errors';
import type { SsaBuilder } from './ssa';

/** What a dead-read gate judges: the read, and the facts about it the gates read. */
export interface DeadRead {
  readonly op: Op;
  /** its address is this function's own frame object, an offset of a `laddr` */
  readonly fromFrame: boolean;
  /** the function holds an instruction the lift could not model (an `opaque`) */
  readonly unmodelled: boolean;
  /** its value, or a value only it feeds, is still in the return pair's second register at a return
   *  whose width the lift guessed (`unreadPairHalf`) */
  readonly heldAtWordReturn: boolean;
  /** its value, or a value only it feeds, is still in an argument register at a call whose arity no
   *  declaration states (call-plan.ts `heldAtUndeclaredCall`) */
  readonly heldAtUndeclaredCall: boolean;
  /** its value, or a value only it feeds, is an operand of a compare (`DeadReadFacts.compared`) */
  readonly compared: boolean;
  /** its value, or a value only it feeds, was stored to the function's own stack
   *  (`DeadReadFacts.spilled`) */
  readonly spilled: boolean;
  /** its value, or an extension of it, is an operand of an op that is neither an extension nor a
   *  read (`usesOf`): arithmetic the machine emitted */
  readonly computed: boolean;
  /** its value, or an extension of it, is the address of a read the pin left plain (`usesOf`) */
  readonly addressesPlainRead: boolean;
  /** its address reaches one global, declared with no volatile byte where it reads (`declaredPlain`) */
  readonly declaredPlain: boolean;
  /** it may read a store earlier in its block, with no other effect between, so dropping it may
   *  take that store with it (`readsStore`) */
  readonly readsStore: boolean;
  /** it is the one effectful op of a block a conditional branch reaches: no residue of merged arms,
   *  whose branch is gone (`makesArm`). Dropped, the arm is empty, and a store before the branch and
   *  one after the join may fall in one block, the first dead; this holds with no store at all */
  readonly makesArm: boolean;
  /** the machine loaded it into the register the compiler discards an unused read into
   *  (`DeadReadFacts.discarded`, target.ts `discardsUnusedReadsInto`) */
  readonly discarded: boolean;
  readonly target: TargetDescription;
}

/** The gate whose verdict is a REFUSAL of the lift, not a read left plain: see its entry in the
 *  file header. A table without it (`without`) leaves the read to the gates after it. */
const UNDECIDED = 'undecided-at-keeping-level';

export const DEAD_READ_GATES: readonly Gate<DeadRead>[] = [
  {
    id: 'keeps-unused-reads',
    why: 'at these flags the compiler keeps a plain read nothing uses, and this one is not in the register it discards a volatile read into',
    sound: true,
    guardedBy: 'dead-reads.test.ts: keeps-unused-reads: mwcc -O0 keeps a dead assignment plain',
    rejects: (c) =>
      c.target.compilerBehaviors.keepsUnusedReads === true &&
      c.target.compilerBehaviors.discardsUnusedReadsInto !== undefined &&
      !c.discarded,
  },
  {
    id: 'declared-plain',
    why: 'the declaration of the object read has no volatile byte there, so the source spelled the read plain and the compiler kept it as the residue of merged arms; not one that may read a store before it, whose drop may delete that store, nor one that alone makes an arm, which no residue does',
    sound: false,
    guardedBy: 'dead-reads.test.ts: declared-plain: a dead read of a global declared plain stays deletable',
    rejects: (c) => c.declaredPlain && !c.readsStore && !c.makesArm,
  },
  {
    id: 'frame-object',
    why: 'a dead read of a local of this function is a reload, which nothing outside it observes',
    sound: false,
    guardedBy: 'dead-reads.test.ts: frame-object: a dead read of a frame object stays deletable',
    rejects: (c) => c.fromFrame,
  },
  {
    id: 'unmodelled-instruction',
    why: 'an instruction the lift could not model may be what reads the value, so the read is not proved dead',
    sound: false,
    guardedBy: 'dead-reads.test.ts: unmodelled-instruction: a read an unmodelled instruction may consume stays plain',
    rejects: (c) => c.unmodelled,
  },
  {
    id: 'held-at-word-return',
    why: 'the value may be the second word of a two-word return the lift lowered as one word',
    sound: false,
    guardedBy: 'dead-reads.test.ts: held-at-word-return: a leaf 64-bit return from memory keeps no volatile high word',
    rejects: (c) => c.heldAtWordReturn,
  },
  {
    id: 'held-at-undeclared-call',
    why: 'the value may be an argument a guessed arity left out of the call',
    sound: false,
    guardedBy: 'dead-reads.test.ts: held-at-undeclared-call: a read the guessed arity leaves out stays plain',
    rejects: (c) => c.heldAtUndeclaredCall,
  },
  {
    id: 'spilled',
    why: 'the machine stored the value to its stack; the lift keeps the slot as a variable and drops a store nothing reloads',
    sound: false,
    guardedBy: 'dead-reads.test.ts: spilled: a read whose value was stored to the frame stays plain',
    rejects: (c) => c.spilled,
  },
  {
    id: 'addresses-plain-read',
    why: 'the value is the address of a read left plain, which the compiler used it to make',
    sound: false,
    guardedBy:
      'dead-reads.test.ts: addresses-plain-read: a read that is the address of a read the pin left plain is that read’s use',
    rejects: (c) => c.addressesPlainRead,
  },
  {
    id: 'not-a-volatile-read',
    why: 'a read that extends in a way the compiler never extends a volatile one was plain in the source',
    sound: false,
    guardedBy: 'dead-reads.test.ts: not-a-volatile-read: a dead sign-extending narrow read stays plain on agbcc',
    rejects: (c) => !readCouldBeVolatile(c.target.compilerBehaviors, c.op),
  },
  {
    id: UNDECIDED,
    why: 'at these flags the compiler keeps a plain read nothing uses and has no register of its own for a volatile one, so the lift refuses',
    sound: true,
    guardedBy:
      'dead-reads.test.ts: undecided-at-keeping-level: a keeping level on a compiler with no discard register refuses a read no evidence claims',
    rejects: (c) =>
      c.target.compilerBehaviors.keepsUnusedReads === true &&
      c.target.compilerBehaviors.discardsUnusedReadsInto === undefined,
  },
  {
    id: 'compared',
    why: 'a compare consumed the value; the lift has no op for a compare no branch reads',
    sound: false,
    guardedBy: 'dead-reads.test.ts: compared: a read only a dead compare consumes stays plain',
    rejects: (c) => c.compared,
  },
  {
    id: 'computed',
    why: 'the machine computed with the value, so the compiler did not judge it unused where it emitted that op',
    sound: false,
    guardedBy: 'dead-reads.test.ts: computed: a read a dead add consumes stays plain',
    rejects: (c) => c.computed,
  },
];

/** What a frontend knows about its lift that the IR does not carry, for `pinDeadReads`. */
export interface DeadReadFacts {
  /** the function's own name, for the refusal `undecided-at-keeping-level` makes */
  readonly name?: string;
  /** the function's own declaration: a declared void return's `ret` operand is no use */
  readonly own?: FnProto;
  /** what the return pair's second register may hold at a guessed word return (`unreadPairHalf`) */
  readonly atWordReturn?: ReadonlySet<Value>;
  /** what an argument register may hold at a call of undeclared arity (call-plan.ts) */
  readonly atUndeclaredCall?: ReadonlySet<Value>;
  /** every value a compare consumed, where a compare leaves no op of its own: Thumb's `cmp` and
   *  PowerPC's `cmpw`/`cmpwi`/`cmplw`/`cmplwi` and record forms fuse into the branch that reads
   *  them, and one no branch reads is gone */
  readonly compared?: ReadonlySet<Value>;
  /** every value the machine stored to its own stack, which the lift keeps as a slot variable
   *  (ssa.ts `frameWrites`) */
  readonly spilled?: ReadonlySet<Value>;
  /** every value a load put in the register the compiler discards an unused read into
   *  (target.ts `discardsUnusedReadsInto`): mwcc's `lwz r0`, IDO's `lw zero` */
  readonly discarded?: ReadonlySet<Value>;
  /** where a read's object is declared: the project's symbol map and the declaration context */
  readonly declarations?: Declarations;
}

/** The loads a frontend saw the discard register take (`discarded`) that no write outside that
 *  register carried, which is what `DeadReadFacts.discarded` holds. `written` is every value the
 *  frontend wrote to another register; each is walked back through the ops that computed it, and a
 *  discarded load the walk reaches was put in a home, so it is no read the compiler discarded:
 *  mwcc at -O0,p reads `signed char x; x = p[5]; x = 0;` as `lwz r0,20(r3)` + `extsb r31,r0`, its
 *  `unsigned char` twin as `clrlwi r31,r0,24`, and a volatile twin of either is the same
 *  instructions. Keyed on the write, not on the mnemonics that move or extend, so how a frontend
 *  lowers the op does not decide it. A block parameter ends the walk. An extension the discard
 *  register keeps (`(char)*vp;` is `extsb r0,r0`) stays discarded. */
export function leftInDiscardRegister(
  irBlocks: readonly Block[],
  discarded: ReadonlySet<Value>,
  written: readonly Value[],
): Set<Value> {
  if (discarded.size === 0) {
    return new Set();
  }
  const defOf = new Map<Value, Op>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      op.results.forEach((r) => defOf.set(r, op));
    }
  }
  const seen = new Set<Value>();
  const homed = new Set<Value>();
  const stack = [...written];
  while (stack.length > 0) {
    const v = stack.pop()!;
    if (seen.has(v)) {
      continue;
    }
    seen.add(v);
    if (discarded.has(v)) {
      homed.add(v);
      continue;
    }
    stack.push(...(defOf.get(v)?.operands ?? []));
  }
  return new Set([...discarded].filter((v) => !homed.has(v)));
}

/** The declarations `declared-plain` reads. */
export interface Declarations {
  readonly symbols?: SymbolMap;
  readonly context?: ContextGlobals;
}

/** THE RETURN PAIR'S SECOND REGISTER AT A WORD RETURN, gathered by a frontend as it emits a `ret`
 *  of one word (`held-at-word-return`): every value `pairReg` may hold at the end of block `bi`,
 *  added to `into` — asked through `holdsValue`, which reads no register (a read of one some path
 *  leaves undefined would mint a parameter) and ends a path where a call destroyed it.
 *
 *  Nothing is gathered where the function's own declaration pins the return: a void one, or a
 *  scalar whose width it states. A declared one-word return leaves the pair's second register
 *  unused by the source too, and a declared wider one is refused after the lift (pipeline.ts
 *  `refuseNarrowReturnsOfWideDeclaration`). */
export function unreadPairHalf(
  ssa: Pick<SsaBuilder, 'holdsValue'>,
  own: FnProto | undefined,
  pairReg: string,
  bi: number,
  into: Set<Value>,
): void {
  if (declaresVoidReturn(own) || ownReturnWidth(own) !== undefined) {
    return;
  }
  ssa.holdsValue(pairReg, bi, (v) => {
    into.add(v);
    return false; // keep walking: every path's value, not the first
  });
}

/** Whether a value was COMPUTED ONLY TO BE RETURNED: an op with no effect and no memory read
 *  (`spelledWhenDead` answers no) whose value nothing but a return reads, directly or through the
 *  joins that carry it there, or a join of such values. An entry parameter is the caller's value and
 *  merges nothing, so it never is one. The evidence is the compiler's, the claim `spelledWhenDead`
 *  already rests on: an optimizing compiler deletes a pure computation nobody reads, so one that
 *  survives with a return as its only reader was written for that return. A value no op reads at
 *  all answers yes too, which is what a frontend asks of the value a return home holds where the
 *  `ret` does not read it (frontend/fpu.ts `settleReturnHome`). Read over `blocks` as they stand,
 *  beside `readWithoutOp`: values that may be no source value, none of which answers yes —
 *  PowerPC's int->float bias words, which the machine reads and its conversion op does not name,
 *  and every literal with a bias's bits, which an op may read as well. */
export function computedOnlyToReturn(
  blocks: readonly Block[],
  readWithoutOp: ReadonlySet<Value> = new Set(),
): (v: Value) => boolean {
  const defOp = new Map<Value, Op>();
  const incoming = new Map<Value, Value[]>();
  const uses = new Map<Value, Array<Op | Value | undefined>>();
  const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
    const l = m.get(k);
    if (l) {
      l.push(v);
    } else {
      m.set(k, [v]);
    }
  };
  for (const blk of blocks) {
    for (const op of blk.ops) {
      op.results.forEach((r) => defOp.set(r, op));
      op.operands.forEach((v) => push(uses, v, op));
      for (const s of op.successors) {
        s.args.forEach((v, i) => {
          const p = s.block.params[i] as Value | undefined;
          push(uses, v, p);
          if (p !== undefined) {
            push(incoming, p, v);
          }
        });
      }
    }
  }
  // A join is followed to what it merges, and every value on the way may have only returns, or
  // joins that are themselves read only by returns, as readers. A cycle adds nothing the first
  // visit did not judge.
  const returnOnly = (v: Value, seen: Set<Value>): boolean => {
    if (seen.has(v)) {
      return true;
    }
    seen.add(v);
    return (uses.get(v) ?? []).every(
      (u) => u !== undefined && ('opcode' in u ? u.opcode === 'ret' : returnOnly(u, seen)),
    );
  };
  const computed = (v: Value, seen: Set<Value>): boolean => {
    if (seen.has(v)) {
      return true;
    }
    seen.add(v);
    if (readWithoutOp.has(v) || !returnOnly(v, new Set())) {
      return false;
    }
    const op = defOp.get(v);
    if (op !== undefined) {
      return !spelledWhenDead(op);
    }
    const ins = incoming.get(v);
    return ins !== undefined && ins.every((a) => computed(a, seen));
  };
  return (v) => computed(v, new Set());
}

/** Stamp `volatile` on every read these blocks never use that no gate refuses, outermost first.
 *  `facts` is what the frontend gathered while it filled the blocks.
 *
 *  CALLED BY EACH FRONTEND, at the end of its lift (frontend/finish.ts `finishLift`), and not once in pipeline.ts `liftStamped`: the
 *  pair, call and compare gates need what a return, a call or a compare left in a register no op
 *  reads, which only the frontend's SSA builder answers, and only while it is filling the blocks.
 *  The IR it hands back has no register left to ask. */
export function pinDeadReads(
  irBlocks: readonly Block[],
  target: TargetDescription,
  facts: DeadReadFacts = {},
  gates: readonly Gate<DeadRead>[] = DEAD_READ_GATES,
): void {
  const defOf = new Map<Value, Op>();
  for (const b of irBlocks) {
    for (const op of b.ops) {
      for (const r of op.results) {
        defOf.set(r, op);
      }
    }
  }
  // An offset of a frame object: the `laddr` itself, or a sum or difference with one beside it.
  const fromFrame = (v: Value, depth = 0): boolean => {
    const d = defOf.get(v);
    if (d === undefined || depth > 8) {
      return false;
    }
    if (d.opcode === 'laddr') {
      return true;
    }
    return (d.opcode === 'add' || d.opcode === 'sub') && d.operands.some((o) => fromFrame(o, depth + 1));
  };
  const unmodelled = irBlocks.some((b) => b.ops.some((op) => op.opcode === 'opaque'));
  let byName: Map<string, SymbolInfo> | undefined;
  const plainGlobal = (op: Op): boolean => {
    const sym = globalBaseOf(defOf, op.operands[0]);
    if (sym === null) {
      return false;
    }
    const symbols = facts.declarations?.symbols;
    byName ??= symbols === undefined ? new Map() : symbolsByName(symbols);
    const cell = op.opcode === 'load' ? globalCellOf(defOf, op.operands[0], op.attrs.off as number) : null;
    return declaredPlain(sym, cell?.byte ?? null, byName.get(sym), facts.declarations?.context);
  };
  // Two readings `declared-plain` spares, neither at a level that keeps a plain read nothing uses,
  // where dropping one deletes nothing. `readsStore`: a store earlier in its block, with no call or
  // other effect but a store between, that it may read: a byte of one named global, or a store or
  // read whose address names none (ir/alias.ts `globalCellOf`), which only two named cells apart rule
  // out. Dropping the read takes that store with it. `makesArm`: an arm it alone makes, every other
  // op of its block computing only, which merged arms (the gate's case) never leave, as their branch
  // is gone. Dropped, the branch to that arm chooses nothing, and a store before it and one after the
  // join fall in one block, where the first is dead (`gV[0] = gN; if (gS[0]) *(vu8 *)gK; gV[0] =
  // 7;`, compiled, loses its first store when the arm is lifted empty); with no store, the read is
  // still the source's (`if (gS[0]) *(vu8 *)gK;` recompiles identical only stamped).
  const at = new Map<Op, [Block, number]>();
  const arms = new Set<Block>();
  for (const b of irBlocks) {
    b.ops.forEach((op, i) => at.set(op, [b, i]));
    const t = b.ops[b.ops.length - 1];
    if (t?.opcode === 'cond_br' || t?.opcode === 'switch_br') {
      t.successors.forEach((s) => arms.add(s.block));
    }
  }
  const effects = (o: Op): boolean =>
    (OPCODES[o.opcode as keyof typeof OPCODES] as OpSig | undefined)?.effects === true;
  const cellOf = (o: Op) =>
    o.opcode === 'load' || o.opcode === 'store' ? globalCellOf(defOf, o.operands[0], o.attrs.off as number) : null;
  const placed = (op: Op): [Block, number] | undefined =>
    target.compilerBehaviors.keepsUnusedReads === true ? undefined : at.get(op);
  const makesArm = (op: Op): boolean => {
    const b = placed(op)?.[0];
    return b !== undefined && arms.has(b) && b.ops.every((o) => o === op || !effects(o));
  };
  const readsStore = (op: Op): boolean => {
    const [b, i] = placed(op) ?? [undefined, 0];
    if (b === undefined) {
      return false;
    }
    const cell = cellOf(op);
    for (const o of b.ops.slice(0, i).reverse()) {
      if (o.opcode === 'store' || o.opcode === 'astore') {
        const c = cellOf(o);
        if (
          cell === null ||
          c === null ||
          (c.name === cell.name &&
            c.byte < cell.byte + (op.attrs.width as number) &&
            cell.byte < c.byte + (o.attrs.width as number))
        ) {
          return true;
        }
      } else if (effects(o)) {
        return false;
      }
    }
    return false;
  };
  const voidReturn = declaresVoidReturn(facts.own);
  // A branch whose two edges reach one block with the same arguments chooses nothing, so its
  // condition is no use either: agbcc at -O0 keeps `if (*vp) {}` as `ldr; cmp; beq` to the next
  // instruction, which the structurer would spell `*p == 0;` with the read plain. The edges are
  // compared by DESTINATION (ir/core.ts `forwardingTarget`), not by identity: agbcc keeps
  // `if (*vp) {} else {}` and `*vp ? 1 : 2;` as `beq .L4; b .L4`, whose fallthrough edge reaches
  // the join through a bodyless forwarder. An edge carrying arguments is compared as it stands,
  // since a forwarder past it would drop the values it supplies.
  const destination = (e: Successor): Block => (e.args.length === 0 ? forwardingTarget(e.block) : e.block);
  const choosesNothing = (op: Op): boolean =>
    op.opcode === 'cond_br' &&
    op.successors.length === 2 &&
    destination(op.successors[0]) === destination(op.successors[1]) &&
    op.successors[0].args.length === op.successors[1].args.length &&
    op.successors[0].args.every((a, i) => a === op.successors[1].args[i]);
  const usesOperands = (op: Op): boolean => !(voidReturn && op.opcode === 'ret') && !choosesNothing(op);
  // The joins that carry a value to a void function's `ret`: a block parameter that is its operand,
  // or one passed to such a parameter. None is a use of its arguments unless something else reads
  // it (`deadOps`), and what a gate asks of a value is asked of the values it joins.
  const joinedFrom = new Map<Value, Value[]>();
  const joinsOf = new Map<Value, Value[]>();
  for (const b of irBlocks) {
    for (const op of b.ops) {
      for (const s of op.successors) {
        s.args.forEach((a, i) => {
          const param = s.block.params[i] as Value | undefined;
          if (param !== undefined) {
            joinedFrom.set(param, [...(joinedFrom.get(param) ?? []), a]);
            joinsOf.set(a, [...(joinsOf.get(a) ?? []), param]);
          }
        });
      }
    }
  }
  const toVoidRet = new Set<Value>();
  const carry = (v: Value): void => {
    if (joinedFrom.has(v) && !toVoidRet.has(v)) {
      toVoidRet.add(v);
      joinedFrom.get(v)!.forEach(carry);
    }
  };
  if (voidReturn) {
    irBlocks.forEach((b) => b.ops.forEach((op) => op.opcode === 'ret' && op.operands.forEach(carry)));
  }
  const joinUses = (param: Value): boolean => !toVoidRet.has(param);
  const isRead = (op: Op): boolean => op.opcode === 'load' || op.opcode === 'aload';
  const decided = new Set<Op>();
  for (;;) {
    const dead = deadOps(irBlocks, usesOperands, joinUses);
    // The dead ops whose value reaches one of `values`, through the dead ops it feeds: an extension
    // of the read a register holds is the read held.
    const reaching = (values: ReadonlySet<Value> | undefined): Set<Op> => {
      const out = new Set<Op>();
      const joins = new Set<Value>();
      const walk = (v: Value): void => {
        const d = defOf.get(v);
        if (d !== undefined && dead.has(d) && !out.has(d)) {
          out.add(d);
          d.operands.forEach(walk);
        } else if (toVoidRet.has(v) && !joins.has(v)) {
          joins.add(v);
          joinedFrom.get(v)!.forEach(walk);
        }
      };
      values?.forEach(walk);
      return out;
    };
    const open = [...dead].filter((op) => isRead(op) && !decided.has(op));
    // A read that, through dead ops, computes another open read's address waits for it.
    const feeds = new Set<Op>();
    const fedJoins = new Set<Value>();
    const feed = (v: Value): void => {
      const d = defOf.get(v);
      if (d !== undefined && dead.has(d) && !feeds.has(d)) {
        feeds.add(d);
        if (!isRead(d)) {
          d.operands.forEach(feed);
        }
      } else if (toVoidRet.has(v) && !fedJoins.has(v)) {
        fedJoins.add(v);
        joinedFrom.get(v)!.forEach(feed);
      }
    };
    open.forEach((r) => r.operands.forEach(feed));
    const ready = open.filter((r) => !feeds.has(r));
    if (ready.length === 0) {
      return; // nothing open, or (never in SSA) only reads that wait on each other
    }
    const held = reaching(facts.atWordReturn);
    const atCall = reaching(facts.atUndeclaredCall);
    const compared = reaching(facts.compared);
    const spilled = reaching(facts.spilled);
    const discarded = reaching(facts.discarded);
    // Who consumes a value among the dead ops: an extension passes the read on, any other op the
    // machine computed with it. A read among them was decided before this one (outermost first)
    // and left plain, so the address it took was the compiler's use.
    const usersOf = new Map<Value, Op[]>();
    for (const d of dead) {
      for (const o of d.operands) {
        usersOf.set(o, [...(usersOf.get(o) ?? []), d]);
      }
    }
    // What consumes the value through its extensions: an op that computes with it, and a read it
    // is the address of.
    const usesOf = (v: Value, out = { computed: false, addresses: false }, depth = 0) => {
      for (const u of usersOf.get(v) ?? []) {
        if ((u.opcode === 'zext' || u.opcode === 'sext') && depth < 8) {
          usesOf(u.results[0], out, depth + 1);
        } else if (isRead(u) && u.operands[0] === v) {
          out.addresses = true;
        } else {
          out.computed = true;
        }
      }
      for (const join of joinsOf.get(v) ?? []) {
        if (toVoidRet.has(join) && depth < 8) {
          usesOf(join, out, depth + 1);
        }
      }
      return out;
    };
    for (const op of ready) {
      decided.add(op);
      const uses = usesOf(op.results[0]);
      const read: DeadRead = {
        op,
        fromFrame: fromFrame(op.operands[0]),
        unmodelled,
        heldAtWordReturn: held.has(op),
        heldAtUndeclaredCall: atCall.has(op),
        compared: compared.has(op),
        spilled: spilled.has(op),
        computed: uses.computed,
        addressesPlainRead: uses.addresses,
        declaredPlain: plainGlobal(op),
        readsStore: readsStore(op),
        makesArm: makesArm(op),
        discarded: discarded.has(op),
        target,
      };
      const rejection = firstRejection(gates, read);
      if (rejection === UNDECIDED) {
        throw new FrontendUnsupportedError(
          `cannot lift '${facts.name ?? '?'}': a read nothing uses at a level that keeps plain ones, which ${target.compiler} ` +
            `loads into no register of its own — a volatile read and a register local are the same code here`,
        );
      }
      if (rejection === null) {
        op.attrs = { ...op.attrs, volatile: true };
      }
    }
  }
}
