/** THE FRAME-OBJECT AUDIT, over finished IR and the frame partition a frontend measured.
 *
 *  NOTHING HERE DECODES. A frontend lowers each address it can name as a frame offset to an
 *  `laddr` (Thumb: `mov rD, sp`, `add rD, sp, #k`, a capture moved by a constant) and hands over
 *  what only it can measure — the frame partition, as the same two ranges its `LiveInModel`
 *  carries, the offsets its slot model keyed, the one licence it grants on the text
 *  (`capturedObjectIsTheWholeFrame`), and the captures it moved. The rules that decide whether
 *  those `laddr`s are objects the emitted C can declare are asked of the IR here, the same for
 *  every ISA — the level-tower split for this frame model: the frontend supplies the PARTITION,
 *  the shared pass applies the rule. Messages name the frame base `sp`.
 *
 *  Three frontends call it: Thumb; MIPS, which lowers `addiu rD,sp,k` and `addu rD,sp,rX` to an
 *  `laddr` and hands over the O32 local area as both ranges (`frontend/mips.ts` `measureO32Frame`);
 *  and PPC, which lowers `addi rD,r1,k` and every r1 access inside mwcc's local area the same way
 *  (`frontend/ppc.ts` `measurePpcFrame`).
 *  The worked examples below are agbcc's, because agbcc is the compiler every rule was first
 *  measured against; IDO, gcc 2.7.2 and mwcc reload past every store of another type (strict
 *  aliasing does not reorder there), so the cast and union refusals below are only more cautious on
 *  MIPS and PPC. */
import { constLinkOf } from '../ir/alias';
import { type StridedRange, linearFactor, linearTerms } from '../ir/bits';
import { type Block, type Op, type Value, byValueOperands, calleeName, mkOp, mkValue, successorsOf } from '../ir/core';
import { OPCODES, type OpSig } from '../ir/opcodes';
import { type IrType, T, structSpelling, typeEquals, typeToString, unionViewSigns } from '../ir/types';
import { type Gate, firstRejection } from '../l3/gates';
import { blockCopyRoles } from '../proto';
import type { SymbolMap } from '../symbols';
import {
  type TargetDescription,
  blockTransferRead,
  pollStoreMotionAt,
  sourceControlRead,
  sourceReach,
} from '../target';
import type { CallDeclarations } from './call-plan';
import { type DevicePins, type LiteralAddresses, literalAddresses } from './device-pins';
import { FrontendUnsupportedError } from './errors';
import { PURE_ADDRESS_OPS, callFreeLoops } from './poll-reads';
import { type LiveInModel, slotKeyOffset } from './ssa';

export interface FrameObjectAudit {
  name: string;
  irBlocks: Block[];
  /** the frame this function owns (`LiveInModel.ownedLocals`): every local lies inside it, and
   *  every word of it is an object, a slot, or storage nothing here describes */
  ownedLocals: NonNullable<LiveInModel['ownedLocals']>;
  /** where its locals are declared (`LiveInModel.declaredLocals`): `ownedLocals` less the outgoing
   *  stack-argument block staged at its bottom, which is where an untyped object claims to start */
  declaredLocals: NonNullable<LiveInModel['declaredLocals']>;
  /** WHERE THE AREA'S START RESTS ON DECLARATIONS: the lowest frame word a callee's declared stack
   *  words may claim, where the frontend draws `ownedLocals.from` past them (gcc2.7.2's
   *  `above-outgoing-area`, 16). A callee declared with more stack words than its call passes then
   *  leaves a local in `[declaredWordsFrom, ownedLocals.from)`, which a store through a capture
   *  below the locals may be writing (`belowRebaseRefusal`). Absent where the start rests on the
   *  code alone (IDO's saves, PPC, which refuses a call that takes stack words). */
  declaredWordsFrom?: number;
  usedSlotOffsets: ReadonlySet<number>;
  /** THE FRONTEND'S LOADED-WORD BOUND, present where the target states `outgoingAreaNeverLoadedFrom`:
   *  `from` is that offset and `bound` the lowest frame word, in this audit's offsets, the frontend
   *  saw the function load from `from` up, or `Infinity`. The frontend reads it ONCE off its
   *  instructions — slot reloads, the epilogue's restores and plain loads alike, which the IR does
   *  not all show — and its own stack-argument refusals take the same number, so one lift answers
   *  the premise once (`storedNeverRead` adds only the loads it alone sees, through a captured
   *  address). Absent where the target states no such offset. */
  loadedWords?: { readonly from: number; readonly bound: number };
  capturedObjectIsTheWholeFrame: boolean;
  /** the frame offsets whose escape the frontend's outgoing-argument verdict leans on — each one
   *  re-proven here (`recheckEscapesReliedOn`). Absent or empty where it leans on none. */
  escapesReliedOn?: ReadonlySet<number>;
  /** every capture the add arm re-minted at a constant offset from it */
  movedCaptures: ReadonlySet<Value>;
  /** the `laddr`s the frontend minted for a DIRECT frame access (`off(sp)` inside its local area)
   *  rather than for a captured address: a word reached only through them is one its slot model
   *  lifts again outside a relift's bytes (`reliftRange`). Thumb, which lifts a direct word access
   *  as a slot, has none. */
  directAccesses?: ReadonlySet<Value>;
  /** whether a callee's declaration rules out a struct returned through a hidden pointer at
   *  argument 0 (aggregate.ts `returnsWithoutHiddenPointer`), asked of the frontend's call
   *  declarations */
  returnsWithoutHiddenPointer: CallDeclarations['returnsWithoutHiddenPointer'];
  symbols: SymbolMap | undefined;
  target: TargetDescription;
  /** the retraction rules an escape is judged by; `FRAME_ESCAPE_GATES` when absent, and a
   *  census or an ablation hands in its own (`FRAME_OBJECT_AUDIT`) */
  gates?: readonly Gate<FrameEscape>[];
  /** the rules that keep a frame's end word in the one object (`reliftRange`);
   *  `RELIFT_HAND_BACK_GATES` when absent, and a census or an ablation hands in its own */
  reliftGates?: readonly Gate<HandBack>[];
  /** the rules that read a word of the one object as a spill slot only its own capture is stored
   *  to (`selfHeldSlots`); `SELF_HELD_SLOT_GATES` when absent, and a census or an ablation hands in
   *  its own */
  spillGates?: readonly Gate<SelfHeldSlot>[];
  /** THE ARGUMENT HOMES THE FRONTEND KEPT FROM THE SLOT MODEL FOR THE ONE-OBJECT ANSWER ALONE: frame
   *  words an incoming argument register is stored to on entry, whose narrow reloads the frontend
   *  left as captures rather than reading them as the word narrowed, because a by-value struct
   *  parameter's home recompiles as that one object (Thumb `argumentHomes`). Where that answer is
   *  withheld and the audit refuses, it asks for a relift with them released
   *  (`FrameObjectRelift.homesReleased`) rather than refusing, and a relift that declines reports
   *  this refusal first. Absent or empty where none was kept. */
  releasableHomes?: ReadonlySet<number>;
  /** the bytes a first audit asked to have kept as ONE object in memory (`FrameObjectRelift`):
   *  the frontend routes every access inside them through an `laddr`, and the audit declares
   *  them one object rather than judging each offset on its own */
  oneObject?: FrameRange;
}

export interface FrameRange {
  readonly from: number;
  readonly to: number;
}

/** THE LOCAL AREA ABOVE A FRAME'S OUTGOING AREA, `[from, to)` in post-push stack-pointer offsets:
 *  from where the outgoing words end (`outgoingEnd`, rounded up to `align`) to the lowest register
 *  save at or above that, or the frame's top. The rule O32's `above-outgoing-area` compilers
 *  (frontend/mips.ts `o32LocalArea`) and mwcc (frontend/ppc.ts, `compilerBehaviors.linkageLocalArea`)
 *  both keep; each frontend measures the numbers it is applied to. Null where nothing is left. */
export function areaAboveOutgoing({
  frameSize,
  outgoingEnd,
  saves,
  align,
}: {
  frameSize: number;
  outgoingEnd: number;
  saves: readonly number[];
  align: number;
}): FrameRange | null {
  const from = Math.ceil(outgoingEnd / align) * align;
  const area = { from, to: Math.min(frameSize, ...saves.filter((o) => o >= from)) };
  return area.from < area.to ? area : null;
}

/** Whether a `width`-byte frame access at post-push offset `at` lands on a byte of `area`. A
 *  frontend that routes accesses into the area by their post-push offset asks it of every access
 *  made at ANOTHER depth, which that routing would misname, and draws no area where one does. */
export const landsOnArea = (area: FrameRange, at: number, width: number): boolean =>
  at < area.to && at + width > area.from;

/** Whether a `width`-byte access at `at` inside a frontend's local area is MEMORY in a relift that
 *  keeps `kept` as one object: inside it, yes; wholly outside, no — a word the first audit handed
 *  back to the slot model (`reliftRange`); across its edge, refused, half memory and half slot. */
export function keptInRelift(kept: FrameRange, at: number, width: number, what: () => string, name: string): boolean {
  if (at >= kept.from && at + width <= kept.to) {
    return true;
  }
  if (at >= kept.to || at + width <= kept.from) {
    return false;
  }
  throw new FrontendUnsupportedError(
    `cannot lift '${name}': address-taken stack local — ${what()} reaches across an edge of the bytes ` +
      `[sp,#${kept.from}) to [sp,#${kept.to}) kept as one object — part memory, part slot`,
  );
}

/** What an audit answers instead of a refusal. Where a device may read the frame, or a callee write
 *  it, without bound: lift again with `oneObject` set to these bytes. Where the one-object answer is
 *  withheld and the audit refuses a frame with an argument home the frontend kept out of the slot
 *  model for that answer alone (`FrameObjectAudit.releasableHomes`): lift again with `oneObject`
 *  unset and `homesReleased`, so the frontend reads those homes as the slots they are. */
export interface FrameObjectRelift {
  readonly oneObject: FrameRange | undefined;
  /** with `homesReleased`, the first audit's refusal, which a relift that declines again reports
   *  first: the frame as the first lift read it, followed by the second lift's own refusal where it
   *  differs (`bothRefusals`) */
  readonly homesReleased?: { readonly refusal: FrontendUnsupportedError };
}

/** THE RELIFT PROTOCOL, AT MOST TWICE, the one copy every frontend that runs the audit calls: lift,
 *  and where the audit answers with a relift (`FrameObjectRelift`), lift once more as it asks —
 *  bytes to keep as one object routed through an `laddr`, or argument homes released to the slot
 *  model. The second audit judges the frame as asked and refuses rather than asking again, so a
 *  second request is an internal error, not a third lift. A second lift with homes released that
 *  declines reports the first audit's refusal (`homesReleased.refusal`), then its own where that
 *  differs. A frontend that hands the audit no `releasableHomes` is never asked to release one. */
export function liftWithRelift<F>(
  name: string,
  liftOnce: (oneObject: FrameRange | undefined, homesReleased: boolean) => F | FrameObjectRelift,
): F {
  const first = liftOnce(undefined, false);
  if (!isRelift(first)) {
    return first;
  }
  const released = first.homesReleased;
  let again: F | FrameObjectRelift;
  try {
    again = liftOnce(first.oneObject, released !== undefined);
  } catch (e) {
    if (released !== undefined && e instanceof FrontendUnsupportedError) {
      throw bothRefusals(name, released.refusal, e);
    }
    throw e;
  }
  if (isRelift(again)) {
    throw new Error(`internal: the frame-object audit of '${name}' asked for a second relift`);
  }
  return again;
}

/** A released relift's decline, worded as both lifts read the frame: the first audit's refusal of
 *  the frame with the homes held, then the second's with them released, which may name another
 *  obstacle (an escape the first refusal stopped short of). The first leads, so a message that
 *  only the first lift's refusal explains reads as it would with no release; the second is
 *  appended only where it says something else. */
function bothRefusals(
  name: string,
  first: FrontendUnsupportedError,
  second: FrontendUnsupportedError,
): FrontendUnsupportedError {
  const lead = `cannot lift '${name}': `;
  const reason = second.message.startsWith(lead) ? second.message.slice(lead.length) : second.message;
  return first.message.endsWith(reason)
    ? first
    : new FrontendUnsupportedError(`${first.message}; with the argument home released: ${reason}`);
}

const isRelift = <F>(x: F | FrameObjectRelift): x is FrameObjectRelift =>
  typeof x === 'object' && x !== null && 'oneObject' in x;

/** What an audit answers: lift again (`FrameObjectRelift`), the device pin the accepted function
 *  owes (`DevicePins`, applied by `pinDeviceAccesses`), or nothing, when no frame address was
 *  taken. */
export type FrameObjectVerdict = FrameObjectRelift | DevicePins | undefined;

/** One escaped object, as the rules an escape retracts read it: what it may reach, `[lo, hi)`
 *  from its own offset, whether it may write, and the first other object, keyed slot and
 *  unaccounted frame word inside that reach — so a refusal names the fact its gate tested. */
export interface FrameEscape {
  readonly off: number;
  readonly lo: number;
  readonly hi: number;
  readonly writes: boolean;
  /** how the address left, as the refusal words it */
  readonly how: string;
  readonly objectReached: number | undefined;
  readonly slotReached: { readonly slot: number; readonly above: boolean } | undefined;
  /** the lowest frame slot inside that reach the function holds an `undef` of */
  readonly undefReached: number | undefined;
  /** the lowest owned word inside that reach that no object and no slot accounts for */
  readonly unaccountedWord: number | undefined;
}

// WHAT AN ESCAPE COSTS. The audit bounds what WE access through an object, never what a callee
// does with the address it was handed — and a callee may write any offset from it. So an escape
// retracts four claims, each over the bytes it may reach (`readWindow`): the whole frame for a
// writer nothing bounds. They are
// a table (`l3/gates.ts`), taken as `FrameObjectAudit.gates` so a census or an ablation can reach
// them; the rest of the audit — the split, the use classification, the premise re-check, the
// shape and overlap checks — decides what the objects ARE, in the stages `auditFrameObjects` runs.
export const FRAME_ESCAPE_GATES: readonly Gate<FrameEscape>[] = [
  // The first is that the other ADDRESS-TAKEN objects are private, and it keys on the REACH, not
  // on `mayWrite`. Its argument is about LAYOUT, and layout is symmetric: two objects are two
  // separate C locals with no guaranteed adjacency, so a device that READS past the one it was
  // given is as wrong as a callee that writes past it. `DmaCopy` with a count of two halfwords
  // off `&sp0` transfers `[sp,#2]` too, and the emitted source transfers whatever the recompiler
  // put after `sp0`, and the second object's own store is whatever the recompiler made of it.
  // Marking both volatile would not repair that: the locals are still placed independently. A
  // read the control word bounds to the object's own bytes reaches no neighbour, whatever its
  // placement: two fixed-source DMA fills in one function, each off its own `volatile` local.
  //
  // It counts `laddr` objects. A neighbour SPILLED to an SSA slot is the slot rule's below.
  {
    id: 'reaches-another-object',
    why: 'two locals have no guaranteed adjacency, so a reach past one lands on whatever the recompile put there',
    sound: true,
    guardedBy: 'thumb-frontend.test.ts: an incrementing fill reads the object above its own',
    rejects: (e) => e.objectReached !== undefined,
  },
  // The second is `undef`, which rests on this function's own stores being the ONLY writer of
  // its frame. A wider real object (`struct P p; g(&p);` where only `p.x` is read here) has its
  // later words written by `g` and read back at a slot no store of ours reaches — declaring
  // those uninitialised spells the callee's value as garbage. The extents here are inferred
  // from OUR accesses, which is the number that is too small in this shape.
  //
  // On an escape and not on "a laddr exists": an address dereferenced only in-function cannot
  // be written by anyone else, and the audit's overlap checks cover its aliasing.
  //
  // FRAME undefs only. A register-keyed one says a local lives in a register the ABI does not
  // pass arguments in, and no address reaches a register — the escape this retraction is about
  // cannot touch it, and counting it would refuse the whole function for an unrelated escape.
  //
  // …and only the frame slots inside the writer's reach. A callee handed only its own return
  // storage writes the struct it returns and nothing else, so a slot outside that struct has no
  // writer but this function: `if (a) x = gF(h); r = mk8(b); g4(i, j, x, a);` spills `x` beside
  // `r`'s temp, unstored on one path, and that slot is still uninitialised there.
  {
    id: 'writer-over-undef',
    why: 'an unstored frame slot is uninitialised only while this function is its sole writer',
    sound: true,
    guardedBy: 'thumb-frontend.test.ts: an ESCAPED frame address retracts the undef argument',
    rejects: (e) => e.writes && e.undefReached !== undefined,
  },
  // …and the SLOT MODEL is the third claim an escape retracts — the undef rule's argument
  // taken one step further. The audit's extents are inferred from OUR accesses, so an object
  // wider in the SOURCE than the bytes this function touches has its later words written by
  // the callee — and any of those modelled as an SSA slot is a value the slot model forwards
  // ACROSS the call that overwrote it.
  //
  // The object has to be reached ONLY through the captured pointer (an `[sp,#0]` access of its own collides with the slot model and
  // declines at the overlap check), which is what four corpus functions do:
  //
  //     mov r2, sp / str r0, [r2]   @ the object, written through the captured address
  //     str r1, [sp, #0x4]          @ a word the slot model keys
  //     mov r0, r2 / bl g           @ the base escapes; `g` may write [sp,#4]
  //     ldr r0, [sp, #0x4]          @ …and the machine RELOADS it after the call
  //
  // and lifted, the reload is the value from BEFORE the call, the callee's write dropped, no
  // diagnostic. Exactly the silent-wrong-answer trade the sp guards exist to prevent, so it refuses.
  //
  // WHAT IT COSTS: it refuses every word slot the escape may reach, which is blunter than the
  // hazard it names. Narrowing it needs the object's real extent, and this model does not carry
  // one: `extent` is a single width from a single access. The asm sometimes cannot
  // supply it either — the compiled twin at `capturedObjectIsTheWholeFrame` is exactly this
  // rule's shape, a slot THIS FUNCTION stores and reloads, undecidable between a spill and a
  // member.
  //
  // A callee is not the only writer. `struct M { u8 b; u8 pad[3]; s32 t; }; gp = &m; g2();
  // use2(m.t);` PUBLISHES the base to an ordinary global and the machine reloads [sp,#4] after
  // `bl g2` — `g2` writes through `gp`, which points here: the same hazard as the call shape, one
  // escape over.
  //
  // …and a writer is not the only hazard, so the rule keys on `escaped`, not `mayWrite`. A
  // device that only READS through the address reads the slot's bytes from memory, where the
  // slot model never put them: `struct P { u32 a, b; } s; s.a = x; s.b = y; REG_DMA3SAD =
  // (u32)&s;` above an outgoing block is `str r4, [sp, #0x4] / str r5, [sp, #0x8] / add r1, sp,
  // #0x4 / str r1, [DMA3SAD]`, where the slot model would keep `s.b` in a register and drop its
  // store as dead while the DMA reads that word. The asm cannot tell that second word from a
  // neighbour spilled beside the object, so what bounds the read is the transfer's own control
  // word, `readWindow`.
  //
  // …and BELOW the object as well as above it. A C object extends upward from its base, but a
  // captured address need not BE a base: `add r0, sp, #0x4` is `&buf[1]` as readily as `&b`, and
  // `buf[0]` at [sp,#0] is then read or written through `p[-1]`. Only down to the outgoing
  // block, whose words are the callee's arguments and never part of a local.
  {
    id: 'reaches-a-slot',
    why: 'the slot model keeps a slot in a register, so a write or read through the frame misses it',
    sound: true,
    guardedBy: 'thumb-frontend.test.ts: above: a word a device may read past the object',
    rejects: (e) => e.slotReached !== undefined,
  },
  // …and the FOURTH claim an escape retracts is the object's TOP, which the three rules above
  // leave to whatever this function happened to touch. `extent` is one width from one access,
  // so an object wider in the SOURCE than those bytes is declared too small — and a callee
  // holding its address writes frame bytes the emitted C never allocated. Compiled:
  //
  //     u8 buf[12]; buf[0] = x; garr(buf); use2(buf[0]);
  //       → add sp,sp,#-0xc / mov r1,sp / strb r0,[r1] / mov r0,sp / bl garr
  //
  // lifted as `u8 sp0; garr(&sp0); use2(sp0)` — a 12-byte object declared one byte, in a frame
  // the recompile makes 4 bytes wide, with `garr` writing the other 8 into the caller's. The
  // three rules above all pass it: one object, no `undef` op, no slot above it.
  //
  // What licenses an answer is the frame being ACCOUNTED FOR, word by word. Every word of the
  // reserved local area the escape reaches has to be an object this audit modelled or a slot the
  // slot model keys; a word that is neither is storage nothing here describes, so the emitted C
  // reserves less than the machine did and the writer reaches past what it allocated. A writer
  // that may write anywhere through the address reaches the whole local area, below the object as
  // well as above it; a callee handed only its own return storage writes the struct it returns
  // and nothing else (`readWindow`), so a word outside that struct is one it never reaches. Word
  // granularity, not byte — the stack is word-aligned, so a halfword object owns its word and the
  // padding beside it is not a second local.
  //
  // …and on a READER as far as it reads, since a read past the object copies frame bytes the
  // source reserved and the recompile does not. `u16 buf[8]; buf[0] = x; CpuSet(buf, gDst, 8);`
  // reads the sixteen bytes its control word names, and a DMA copy incrementing from `buf` reads
  // every word above it; lifted as `u16 sp0`, the recompile's frame is four bytes wide and the
  // transfer copies the saved `lr` and the caller's frame out with it. A read unbounded both ways,
  // and a callee's write, meet this rule only beside a writer the one-object answer cannot hold
  // (`writerNotKept`): otherwise the audit keeps the local area as one object instead.
  //
  // WHAT IT LEAVES, since this is the extent question the gate comment above is about: an escape
  // is accepted only where the modelled objects and the keyed slots tile the reserved area it
  // reaches — a word above the object is a slot (refused above), a second object (refused above),
  // or unaccounted (refused here). That is not a wider extent model; it is the same one-scalar
  // `extent`, made to say when it does not fit. An object of two words cannot be built here at
  // all — the second access that would reach it is a `[+4]` the `scalar()` guard refuses — so no
  // widening of the frame licence admits a shape this rule would then have to judge.
  //
  // AND IT IS THE SCALAR ARM THIS BOUNDS. An UNTYPED object is the whole DECLARED area by
  // construction — `notTheWholeArea` accepts nothing else — and every word below the declared
  // area is the licensed outgoing block, whose argument words the slot model keys. The object and
  // those slots together account for every word this walk asks about, so no input makes the rule
  // fire on that path; `accountedWords` needs its slot term for that as much as its object term.
  // What bounds THAT path is `notTheWholeArea`'s own live clauses — a second object, an object
  // that does not start at the bottom of the declared area, an address that reaches memory rather
  // than a callee, and the callee's declared return — and `overSlot`, which refuses a slot keyed
  // inside the declared area.
  {
    id: 'reaches-an-unaccounted-word',
    why: 'an escape reaching a frame word no declaration covers reaches past what the recompile allocates',
    sound: true,
    guardedBy: [
      'thumb-frontend.test.ts: an array whose top nothing bounds declines rather than shrinking the frame',
      'thumb-frontend.test.ts: a copy that reads past its object into a word nothing accounts for declines',
    ],
    rejects: (e) => e.unaccountedWord !== undefined,
  },
];

/** FRAME-OBJECT AUDIT. Every `laddr` the frontend emitted is only a CLAIM that the address it
 *  names is used as "the address of one local object"; this proves it, over the finished function,
 *  the same boundary-total style as the slot-escape assert in finish(). The address may flow
 *  anywhere as a VALUE — into an MMIO register (the DMA-fill idiom), a call, a phi — and it is
 *  judged in one of two models, chosen before any shape is:
 *   - PER OBJECT, the default: every MEMORY access through it must be at offset 0, with one agreed
 *     width and one agreed extension, or a read or write through a runtime index into storage
 *     nothing else types — bytes, or ONE wider width, read through a cast on the bytes
 *     (`indexedWidth`) — and its bytes must belong to nothing else in the frame;
 *   - ONE OBJECT, where a device reads or a callee writes without bound and every writer is one
 *     that answer can hold (`writerNotKept`), or where no address escapes at all and the
 *     per-object model refuses (`oneObject`, which this answers and the frontend lifts again
 *     with): the local area is one `u8` array in memory, every fixed-offset access in it is a
 *     member at its own offset, a runtime index may reach it at a byte or at ONE wider
 *     width (`indexedWidth`), and two widths at one byte are the views of one union
 *     (`unionViews`), or refuse where no view names them (`unionRefusal`).
 *  In either model, a store through a capture that reaches a call unread on every path, beneath
 *  every word a load proves a local's, declines: it may be that call's stack argument
 *  (`storedNeverRead`). Which load proves it is the compiler's premise: one after a call under
 *  `localsAboveOutgoingArea`, and any load from the offset up under `outgoingAreaNeverLoadedFrom`.
 *  Any use the audit cannot vouch for declines the whole function loudly. Nothing here guesses: a
 *  scalar's declared type is exactly the access type the machine used, and an object NO access
 *  reaches is sized by the frame reservation and left untyped.
 *
 *  Takes its inputs explicitly rather than closing over `lift`. Every one of them is READ, none is
 *  reassigned, and the only mutations are to the ops reachable through `irBlocks`: an `add` of a
 *  capture and a constant is re-minted as the `laddr` it names, a moved-from capture nothing reads
 *  is dropped, a capture addressed through at fixed offsets is split into the objects its accesses
 *  name, and each surviving `laddr` is stamped with its width, signedness, count and `volatile`.
 *  One object mutates more: every access through a member is re-based onto one minted `laddr`,
 *  and the member `laddr`s are deleted or re-minted as that one moved by a `const`. An accepted
 *  function is answered with the device pin it owes, under the model it was accepted in
 *  (frontend/device-pins.ts).
 *
 *  STAGED, and the order the stages run in is the refusal order: the first stage to refuse names
 *  the decline. Three things cross stages besides their returned records: `irBlocks`, rewritten by
 *  the fold, the split, the one-object answer and the stamp; `foldedHere`, which the split adds to
 *  and the slot-overlap refusal reads; and `ModelChoice.refused`, which the model choice and the
 *  shape stage set and the relift test reads. */
export function auditFrameObjects(audit: FrameObjectAudit): FrameObjectVerdict {
  // AN ARGUMENT HOME HELD FOR AN ANSWER THAT DID NOT COME. The frontend keeps a by-value struct
  // parameter's home out of the slot model (`releasableHomes`) so the one-object answer can take it
  // whole. Where this audit declines instead, that answer withheld (an address escapes to a writer
  // it cannot hold, such as a struct-return temp), the decline becomes a relift with the homes
  // released. The hold is for byte-exactness, not soundness: a home's narrow reload read as the
  // word narrowed is the value the entry stored, and the second audit judges the frame whole, so
  // the release is value-sound whichever refusal fired. Asked of the first lift alone: a relift
  // that keeps one object has already had the answer the homes were held for.
  const { oneObject, releasableHomes } = audit;
  if (oneObject !== undefined || releasableHomes === undefined || releasableHomes.size === 0) {
    return auditFrame(audit);
  }
  try {
    return auditFrame(audit);
  } catch (e) {
    if (e instanceof FrontendUnsupportedError) {
      return { oneObject: undefined, homesReleased: { refusal: e } };
    }
    throw e;
  }
}

function auditFrame({
  name,
  irBlocks,
  ownedLocals: owned,
  declaredLocals: declared,
  declaredWordsFrom,
  usedSlotOffsets,
  loadedWords,
  capturedObjectIsTheWholeFrame,
  escapesReliedOn = new Set(),
  movedCaptures,
  directAccesses = new Set(),
  returnsWithoutHiddenPointer,
  symbols,
  target,
  gates = FRAME_ESCAPE_GATES,
  reliftGates = RELIFT_HAND_BACK_GATES,
  spillGates = SELF_HELD_SLOT_GATES,
  oneObject,
}: FrameObjectAudit): FrameObjectVerdict {
  const { laddrs: captures, foldedHere, rebasedSums } = foldMovedCaptures(irBlocks, movedCaptures);
  // …and the audit runs for a licensed acceptance with no object at all, so the premise re-check
  // is total rather than resting on "the capture always survives into the IR".
  if (captures.length === 0 && !capturedObjectIsTheWholeFrame && escapesReliedOn.size === 0) {
    return undefined;
  }
  const fail = frameRefusal(name);
  if (captures.length === 0 && escapesReliedOn.size > 0) {
    recheckEscapesReliedOn(escapesReliedOn, undefined, owned.from, fail);
  }
  const facts = frameAddressFacts(irBlocks, symbols, target);
  const { laddrs, splitRefusal } = splitAddressingCopies(irBlocks, captures, foldedHere, declaredStructs(irBlocks));
  const rebasesBelow = target.compilerBehaviors.captureBelowLocalsRebases === true;
  const objects = frameObjects(laddrs, owned, fail, rebasesBelow);
  const classify = (spills: SelfHeldSpills = NO_SPILLS): { flow: AddressFlow; uses: FrameUses } => {
    const flow = addressFlow(irBlocks, objects, facts, spills.reloads);
    const uses = classifyFrameUses({
      irBlocks,
      objects,
      flow,
      facts,
      splitRefusal,
      oneObject,
      spillStores: spills.stores,
      target,
      fail,
    });
    return { flow, uses };
  };
  // The frame is judged with its self-held slots (`selfHeldSlots`), and once more without them
  // where that reading is not the one object's (below).
  const judge = ({ flow, uses }: { flow: AddressFlow; uses: FrameUses }): FrameObjectVerdict => {
    const windows = escapeWindows(irBlocks, uses, flow, facts, target);
    const model = chooseFrameModel({
      oneObject,
      uses,
      merges: flow.merges,
      windows,
      returnsWithoutHiddenPointer,
      fail,
    });
    // A CAPTURE BELOW THE LOCALS (`captureBelowLocalsRebases`) is no object of its own: only the one
    // object holds it, rebased (`keepAsOneObject`), so the per-object model refuses it — and so does
    // the audit, wherever `belowRebaseRefusal` finds it may reach a word C names beneath the locals.
    const below = new Set([...objects.keys()].filter((off) => off < owned.from));
    for (const off of below) {
      const why = belowRebaseRefusal(off, {
        owned,
        declaredWordsFrom,
        uses,
        flow,
        irBlocks,
        usedSlotOffsets,
        rebasesBelow,
      });
      if (why !== null) {
        fail(why);
      }
      if (oneObject === undefined) {
        model.shapeRefused(belowLocalArea(off, owned));
      }
    }
    if (capturedObjectIsTheWholeFrame) {
      recheckWholeFramePremise({ uses, returnsWithoutHiddenPointer, fail });
    }
    recheckEscapesReliedOn(escapesReliedOn, uses, owned.from, fail);
    storedNeverRead(irBlocks, uses, loadedWords, target, fail);
    // The device pin's trigger: the `readOnlyAddressSinks` registers a frame address was stored to.
    const sinks = [...new Set([...uses.sourceStores.values()].flat().map((s) => s.sink))];
    if (oneObject !== undefined) {
      keepAsOneObject({
        oneObject,
        irBlocks,
        objects,
        below,
        uses,
        usedSlotOffsets,
        returnsWithoutHiddenPointer,
        arrayOrder: target.compilerBehaviors.addressTakenArrayOrder,
        arrayAlignment: target.compilerBehaviors.addressTakenArrayAlignment,
        bigEndian: target.capabilities.endianness === 'big',
        storeMotion: pollStoreMotionAt(target.compilerBehaviors),
        rowWitness: target.compilerBehaviors.columnBeforeRowFrameBase === true ? rebasedSums : undefined,
        fail,
      });
      return { policy: 'one-object', sinks };
    }
    const shapes = objectShapes({
      objects,
      uses,
      owned,
      declared,
      usedSlotOffsets,
      returnsWithoutHiddenPointer,
      model,
      fail,
    });
    const escapes = frameEscapes({ irBlocks, uses, windows, shapes, owned, declared, usedSlotOffsets });
    // THE ONE-OBJECT ANSWER, where it is on offer (`chooseFrameModel`: one escape reaches without
    // bound and every writer is one it can hold, or no address escapes at all) and the per-object
    // model does not describe the frame: it refused a shape, an object sits over a slot, or the
    // unbounded reach meets another object, a slot or a word nothing accounts for. Then what the
    // device may read or the callee may write — or, with no escape, only this function's own
    // accesses — is kept rather than refused: lift again with the local area as one object in memory
    // (`keepAsOneObject`). Below the local area are the outgoing arguments and above it the saved
    // registers, neither of them an object. Where the per-object model does describe the frame —
    // one object and nothing else in reach — it stands, and the object keeps its own type.
    // An escape `misses` bounded is asked as the unbounded read it was without that proof
    // (`ModelChoice.unboundedAt`): the proof may add a per-object lift, never take the one-object one.
    const answered = (e: FrameEscape): boolean =>
      model.unboundedAt.has(e.off) &&
      (e.objectReached !== undefined || e.slotReached !== undefined || e.unaccountedWord !== undefined);
    if (model.onOffer && (model.refused || shapes.overSlot.length > 0 || escapes.some(answered))) {
      return {
        oneObject: reliftRange({
          declared,
          objects,
          uses,
          usedSlotOffsets,
          directAccesses,
          splits: splitsOneObject(target),
          gates: reliftGates,
        }),
      };
    }
    // A SELF-HELD SLOT IS READ ONLY IN THE ONE OBJECT: declared as a local of its own, the slot is a
    // scalar whose address nothing takes, so the recompile forwards the capture to every reload — what
    // a writer that may reach the slot makes unsound, and what nothing here re-proves for a per-object
    // frame. So where the model is per-object, the frame is judged again with every slot read as the
    // published word it was (`selfHeldSlots`), whose verdict stands, a refusal or a lift.
    if (uses.spilledInto.size > 0) {
      return judge(classify());
    }
    const failWithheld: Refuse = (why) => fail(model.withheld(why));
    for (const [off, width] of shapes.overSlot) {
      failIfSlotKeysIt(off, width, { usedSlotOffsets, objects, foldedHere, fail: failWithheld });
    }
    // RULE-MAJOR, not escape-major: every escape is asked a rule before any is asked the next, so
    // the refusal a function reports does not turn on the order its escapes were found in.
    for (const gate of gates) {
      const hit = escapes.find((e) => gate.rejects(e));
      if (hit !== undefined) {
        (answered(hit) ? failWithheld : fail)(escapeRefusal(gate.id, hit));
      }
    }
    stampObjects(objects, shapes, uses);
    return { policy: 'per-object', sinks };
  };
  return judge(selfHeldSlots({ irBlocks, objects, facts, classify, reliftGates, gates: spillGates }));
}

/** THE BYTES THE ONE-OBJECT RELIFT KEEPS: the declared local area, less the words at either end
 *  that are a scalar's and nothing else's — a word the slot model keys and no access names, or one
 *  the frontend reached only by direct whole-word accesses (`directAccesses`), which escapes
 *  nowhere — and, past such a word, words nothing touches at all. The frontend lifts a word
 *  outside the range with its slot model (Thumb `isFrameObjectAccess`, MIPS `keptInRelift`; PPC
 *  is never handed a narrowed range, `no-split-follows`), so the one object is the bytes its
 *  escapes and accesses reach, and `provenParts` can split it where they tile: agbcc's reload puts
 *  spill slots ABOVE the arrays (the Thumb frame grows up, thumb.h:569/573, reload1.c:2274),
 *  ido7.1 puts them below, and gcc 2.7.2 leaves a pad word between (each array starts at a
 *  multiple of 8); kept in the one object, such a word joins the part beside it.
 *
 *  A word is handed back only where no rule of `RELIFT_HAND_BACK_GATES` keeps it: a reach through
 *  the object, or no split to follow. What makes a word a scalar's (`scalarWord`) is not tabled,
 *  and its clauses are not each measured for soundness: a word it gets wrong meets the second
 *  audit's refusals where an object or an access lands outside the kept bytes (`keepAsOneObject`).
 *
 *  The copies do NOT tell a spill from a struct member only stored (`struct { u8 a[16], b[16];
 *  u32 y; }` with `s.y = x` and nothing reading it): that member is handed back too, and its store
 *  drops. No value changes, since nothing reads the word through the object (an index or an
 *  escape reaching it keeps it); what is lost is one store the target made. */
function reliftRange({
  declared,
  objects,
  uses,
  usedSlotOffsets,
  directAccesses,
  splits,
  gates,
}: {
  declared: FrameRange;
  objects: ReadonlyMap<number, readonly Op[]>;
  uses: FrameUses;
  usedSlotOffsets: ReadonlySet<number>;
  directAccesses: ReadonlySet<Value>;
  splits: boolean;
  gates: readonly Gate<HandBack>[];
}): FrameRange {
  const whole = { from: declared.from, to: declared.to };
  const reaches = frameReaches(uses);
  const fills = copyStarts(reaches);
  const kept = (word: number): boolean => firstRejection(gates, { word, reaches, fills, splits }) !== null;
  const scalarWord = (w: number, pastScalar: boolean): boolean => {
    const touching = uses.fixed.filter((f) => overlaps(f.at, f.width, w, 4));
    const owners = [...objects.keys()].filter((o) => overlaps(o, 1, w, 4));
    if ([...usedSlotOffsets].some((s) => s !== w && overlaps(s, 4, w, 4))) {
      return false;
    }
    if (usedSlotOffsets.has(w) || touching.length === 0) {
      // …and past one, a word nothing touches: no value lives in it either way
      return owners.length === 0 && touching.length === 0 && (usedSlotOffsets.has(w) || pastScalar);
    }
    return (
      owners.length === 1 &&
      owners[0] === w &&
      !uses.escaped.has(w) &&
      uses.useCount.get(w) === (uses.accesses.get(w)?.length ?? 0) &&
      touching.every((f) => {
        const by = uses.accessOps.get(f.op);
        return f.at === w && f.width === 4 && by?.off === w && directAccesses.has(by.through);
      })
    );
  };
  const handedBack = (w: number, pastScalar: boolean): boolean => !kept(w) && scalarWord(w, pastScalar);
  let { from, to } = whole;
  while (to - from > 4 && handedBack(to - 4, to < whole.to)) {
    to -= 4;
  }
  while (to - from > 4 && handedBack(from, from > whole.from)) {
    from += 4;
  }
  return { from, to };
}

/** Whether `keepAsOneObject` may split the one object on this target at all: where it places
 *  address-taken arrays in a known order and at a known alignment. */
function splitsOneObject(target: TargetDescription): boolean {
  return (
    target.compilerBehaviors.addressTakenArrayOrder !== undefined &&
    target.compilerBehaviors.addressTakenArrayAlignment !== undefined
  );
}

/** What `RELIFT_HAND_BACK_GATES` asks of one end word of the local area: the word, and every
 *  escape and runtime index of the frame as the bytes each may reach (`frameReaches`). */
export interface HandBack {
  readonly word: number;
  /** every escape and runtime index, with the bytes each may reach */
  readonly reaches: readonly OwnedReach[];
  /** where a bounded copy writes into the frame */
  readonly fills: ReadonlySet<number>;
  /** the target may split the one object (`splitsOneObject`) */
  readonly splits: boolean;
}

/** WHAT KEEPS AN END WORD IN THE ONE OBJECT (`reliftRange`): a reach through the object that may
 *  land on it, or no split to gain by handing it back. A word handed back is a local whose address
 *  nothing takes, so the recompile keeps it in a register or drops its store, and whatever reached
 *  it through the object in the source reads or writes another byte. */
export const RELIFT_HAND_BACK_GATES: readonly Gate<HandBack>[] = [
  // `struct S { u8 a[16], b[16]; u32 y; } s; … s.y = x; h(s.a, 16); g(s.b); return s.y + s.a[3];`
  // on agbcc: `g` may write `s.y` through the address it was handed, and the target reads it back
  {
    id: 'escape-without-bound',
    why: 'a callee handed an address nothing bounds may reach any byte of the frame from it',
    sound: true,
    guardedBy: 'frame-audit-stages.test.ts: keeps every word where an escape no literal count bounds may reach it',
    rejects: (c) => c.reaches.some((r) => r.by === 'escape' && r.reach === null),
  },
  // `memcpy(s + 4, src, 8)` over a slot keyed at 8 writes the word the slot model would keep
  {
    id: 'copy-reaches-word',
    why: 'a block copy into or out of the frame names the bytes it moves, and this word is one of them',
    sound: true,
    guardedBy: 'frame-audit-stages.test.ts: keeps a word a bounded copy reaches',
    rejects: (c) => c.reaches.some((r) => r.by === 'escape' && r.reach !== null && mayTouch(r.reach, c.word, 4)),
  },
  // An index nothing bounds reaches every byte of the object it is based in, so no split follows
  // it (`provenParts` keeps the one object whole), and a word handed back would only leave the
  // bytes the index may reach. `*(u32 *)(s + 32) = x; return s[16 + i];` on agbcc is spelled
  // exactly as a spill slot beside an index is. An index whose range is proven (its `reach`:
  // `s[16 + (i & 7) * 2]`) reaches only the bytes it names, so a word outside every such reach is
  // read through no index, and handing it back loses nothing an index could read.
  {
    id: 'runtime-index',
    why: 'a runtime index may reach this word: nothing bounds it, or its bounded reach covers it',
    sound: true,
    guardedBy: 'thumb-frontend.test.ts: a word a runtime index may reach is not handed back to the slot model',
    rejects: (c) => c.reaches.some((r) => r.by === 'index' && mayTouch(r.reach, c.word, 4)),
  },
  // Handing back buys a split and nothing else: two or more copies with a literal count must fill
  // the area, on a target that splits at all (PPC_MWCC places address-taken arrays in no order
  // `target.ts` records). Elsewhere it would only cost a stored-only member's store.
  {
    id: 'no-split-follows',
    why: 'a word is handed back only so that the copies can split the one object',
    sound: false,
    guardedBy: 'frame-audit-stages.test.ts: keeps every word where no split could follow',
    rejects: (c) => c.fills.size < 2 || !c.splits,
  },
];

/** A FRAME ADDRESS SPILLED INTO THE ONE OBJECT ITSELF. A pointer set to a frame address and live
 *  across a loop that needs every register gets no hard register, and reload spills it into a word
 *  of the frame — above the locals on agbcc (`mov r1, sp / adds r1, #0x14 / str r1, [sp,#0xc4]` …
 *  `ldr r0, [sp,#0xc4] / adds r0, r4 / strb r1, [r0]`), beside them on KMC gcc 2.7.2 (`addu $8,
 *  $sp,40 / sw $8,244($sp)` … `lw $8,244($sp)`). The source is `u8 a[20], b[156]; … b[k] = i;`,
 *  or a static helper inlined on `&x, &y`. Kept as one object, that word is a member like any
 *  other, and the store reads as publishing the address to memory nothing declares a reader of
 *  (`wholeAreaEscapeRefusal`). But the C the one object emits already does what the machine does
 *  — the store and every reload stay in memory, `((s32 *)sp0)[49] = (u32)sp0 + 20; … *(u8 *)
 *  (((s32 *)sp0)[49] + i)` — so what the AUDIT needs is who reads the address: only this
 *  function's reloads of the slot.
 *
 *  So a word is a SELF-HELD SLOT where every fixed store that overlaps it is a whole-word store of
 *  one capture, every fixed load that overlaps it is a whole-word load of it, and no reload runs
 *  on a path from the entry that has not stored it (`reload-before-store`). Then the store
 *  publishes nothing (`classifyFrameUses` `spillStores`), and each reload is read AS THE CAPTURE
 *  for the audit (`addressFlow` `reloads`): its accesses and its escapes are the capture's, judged
 *  with the rest — a reload handed to `memcpy` is the capture passed to it. NOTHING IS FORWARDED:
 *  the emitted reload still reads the slot, so a value some other writer left there is the value
 *  the recompile reads too.
 *
 *  That other writer is why reading a reload as the capture needs more where one may reach the
 *  slot — a runtime index that STORES and whose reach covers it (`b[k] = i` with `k` up to 255
 *  covers a slot at 196), an escape nothing bounds, a block copy over it, as
 *  `RELIFT_HAND_BACK_GATES`'s sound rules ask of a word. On the path where such a writer hit the
 *  slot the reload is no frame address at all, and the accesses booked to the capture's bytes
 *  land elsewhere. Only an access a CHARACTER type makes is safe to have misplaced: it shares
 *  alias set 0 with every type (c-common.c:1962), so no read moves past it whichever bytes it
 *  lands on, and the bytes it lands on are the machine's. So there every use of every reload
 *  must be the base of a byte access, directly or through a runtime index, and nothing else — no
 *  wider access, no escape, no phi. A slot a rule refuses is read as a member like any other,
 *  and its store publishes the address.
 *
 *  A runtime index that only LOADS is no writer (`s += b[(u8)(k % 64)]` beside a spill whose
 *  reload goes to `memcpy`): it writes no byte, and the bytes it reads at the slot are the
 *  capture's, which the one object keeps stored there. Unless what it read leaves the function
 *  while it runs (`readLeaves`): `h(((u32 *)b)[k])` may read the capture out of the slot and hand
 *  it to a callee that keeps it, so that index is asked as a writer like a store.
 *
 *  Nothing here tells a reload spill from a word the source wrote itself: a pointer local set to a
 *  frame array and handed to a callee by its address (`q = buf; g(&q); return q[i];`, or a struct
 *  holding it, `take(&s)`) is the same word on every toolchain, and the callee that may rewrite it
 *  is one more writer that may reach the slot, under the same rules. It may READ the slot too, and
 *  keep the address it finds there, so a slot an escape may reach still publishes its capture to a
 *  writer (`publishedToEscapes`). */
export interface SelfHeldSlot {
  /** the slot's frame offset */
  readonly slot: number;
  /** the offset of the capture stored there */
  readonly capture: number;
  /** a fixed access at the slot's bytes other than a whole-word store of the capture or a
   *  whole-word load of the slot */
  readonly otherAccess: boolean;
  /** some reload runs on a path from the entry that stores nothing to the slot */
  readonly unstoredReload: boolean;
  /** the sound rule of `RELIFT_HAND_BACK_GATES` that says another writer may reach the slot, or
   *  null where none may — asked of every reach but a runtime index that only loads a value that
   *  stays in this function (`readLeaves`) */
  readonly writer: string | null;
  /** some reload is the base of an access wider than a byte */
  readonly wideUse: boolean;
  /** some reload, or a runtime index into it, is used as anything but an access's address */
  readonly otherUse: boolean;
}

/** THE RULES A SELF-HELD SLOT IS READ BY (`selfHeldSlots`), each one a reason to read the slot's
 *  store as a publication. A reload this table admits that `classifyFrameUses`
 *  cannot classify as the capture (a compare, say) is not tabled: the whole reading is dropped and
 *  the audit runs without the slots. */
export const SELF_HELD_SLOT_GATES: readonly Gate<SelfHeldSlot>[] = [
  {
    id: 'other-access-at-slot',
    why: 'the slot holds the capture only while nothing else reads or writes its bytes',
    sound: true,
    guardedBy: 'frame-audit-stages.test.ts: a spill slot another access touches keeps its store a publication',
    rejects: (c) => c.otherAccess,
  },
  // the spill store moved past both reloads (`s.p[i & 7] = 1; … s.p = s.buf;`): what the reloads
  // read is whatever the frame held, which C that reads an uninitialised pointer compiles to too
  {
    id: 'reload-before-store',
    why: 'a reload holds the capture only on a path that stored it to the slot first',
    sound: true,
    guardedBy: 'frame-audit-stages.test.ts: a reload no spill store reaches first keeps the store a publication',
    rejects: (c) => c.unstoredReload,
  },
  {
    id: 'wide-access-under-writer',
    why: 'where another writer may reach the slot, a reload may point anywhere, and only a byte access is safe misplaced',
    sound: true,
    guardedBy:
      'frame-audit-stages.test.ts: a reload of a slot an index may reach is not read as the capture under a wide access',
    rejects: (c) => c.writer !== null && c.wideUse,
  },
  {
    id: 'escape-under-writer',
    why: 'where another writer may reach the slot, a reload may point anywhere, so it may not leave as the capture',
    sound: true,
    guardedBy:
      'frame-audit-stages.test.ts: a reload of a slot an index may reach is not read as the capture when it escapes',
    rejects: (c) => c.writer !== null && c.otherUse,
  },
];

/** The stores and reloads of the slots read as self-held (`SelfHeldSlot`). */
interface SelfHeldSpills {
  readonly stores: ReadonlySet<Op>;
  /** each reload's result, with the capture it is read as */
  readonly reloads: ReadonlyMap<Value, number>;
}

const NO_SPILLS: SelfHeldSpills = { stores: new Set(), reloads: new Map() };

/** The flow and the uses of the one object's frame, with every self-held slot (`SelfHeldSlot`)
 *  read as such: the candidates are the words a whole-word store of an exact capture and a
 *  whole-word load both name, and a candidate a rule of `gates` refuses is dropped and the rest
 *  judged again, since its store publishes the capture once more — which may be the writer that
 *  reaches another. Where the classification with the slots refuses, it runs without them, so
 *  every function this reads differently is one it read with its slots as published words. */
function selfHeldSlots({
  irBlocks,
  objects,
  facts,
  classify,
  reliftGates,
  gates,
}: {
  irBlocks: readonly Block[];
  objects: ReadonlyMap<number, readonly Op[]>;
  facts: FrameAddressFacts;
  classify: (spills?: SelfHeldSpills) => { flow: AddressFlow; uses: FrameUses };
  reliftGates: readonly Gate<HandBack>[];
  gates: readonly Gate<SelfHeldSlot>[];
}): { flow: AddressFlow; uses: FrameUses } {
  const memberAt = new Map<Value, number>();
  for (const [off, ops] of objects) {
    ops.forEach((op) => memberAt.set(op.results[0], off));
  }
  const accessAt = (op: Op): number | undefined => {
    const base = memberAt.get(op.operands[0]);
    return base === undefined ? undefined : base + (op.attrs.off as number);
  };
  const candidates = new Map<number, { capture: number; stores: Op[]; reloads: Op[] }>();
  const refused = new Set<number>();
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    const at = op.opcode === 'store' || op.opcode === 'load' ? accessAt(op) : undefined;
    if (at === undefined || (op.attrs.width as number) !== 4) {
      continue;
    }
    const c = candidates.get(at) ?? { capture: NaN, stores: [], reloads: [] };
    candidates.set(at, c);
    if (op.opcode === 'load') {
      c.reloads.push(op);
      continue;
    }
    const stored = memberAt.get(op.operands[1]);
    if (stored === undefined || (c.stores.length > 0 && stored !== c.capture)) {
      refused.add(at);
    }
    c.capture = stored ?? NaN;
    c.stores.push(op);
  }
  let slots = [...candidates].filter(([at, c]) => !refused.has(at) && c.stores.length > 0 && c.reloads.length > 0);
  const sound = reliftGates.filter((g) => g.sound);
  for (;;) {
    if (slots.length === 0) {
      return classify();
    }
    const spills: SelfHeldSpills = {
      stores: new Set(slots.flatMap(([, c]) => c.stores)),
      reloads: new Map(slots.flatMap(([, c]) => c.reloads.map((op) => [op.results[0], c.capture] as const))),
    };
    let got: { flow: AddressFlow; uses: FrameUses };
    try {
      got = classify(spills);
    } catch (e) {
      if (e instanceof FrontendUnsupportedError) {
        return classify();
      }
      throw e;
    }
    const reaches = frameReaches(got.uses);
    const fills = copyStarts(reaches);
    const leaking = reaches.filter((r) => r.read !== null && readLeaves(irBlocks, r.read, got.uses.fixed, reaches));
    const writing = reaches.filter((r) => r.read === null || leaking.includes(r));
    const kept = slots.filter(([slot, c]) => {
      const own = new Set<Op>([...c.stores, ...c.reloads]);
      const reloadUses = c.reloads.map((op) => reloadUse(irBlocks, op.results[0], facts, got.flow.taint));
      const at: SelfHeldSlot = {
        slot,
        capture: c.capture,
        otherAccess: got.uses.fixed.some((f) => overlaps(f.at, f.width, slot, 4) && !own.has(f.op)),
        unstoredReload: reachedUnstored(irBlocks, new Set(c.stores), new Set(c.reloads)),
        writer: firstRejection(sound, { word: slot, reaches: writing, fills, splits: true }),
        wideUse: reloadUses.some((u) => u.wide),
        otherUse: reloadUses.some((u) => u.other),
      };
      return firstRejection(gates, at) === null;
    });
    if (kept.length === slots.length) {
      const holders = [...reaches.filter((r) => r.by === 'escape'), ...leaking];
      return { flow: got.flow, uses: publishedToEscapes(got.uses, slots, holders) };
    }
    slots = kept;
  }
}

/** A SELF-HELD SLOT AN ESCAPE MAY REACH STILL PUBLISHES ITS CAPTURE, to whatever that escape
 *  reaches: a callee handed an address whose reach covers the slot may read the capture there and
 *  keep it — a source pointer store, `s.p = s.buf; take(&s); while (*(vu8 *)&s.buf[0] == 0) n++;`
 *  with `take` handing `s->p` to an interrupt. So the capture is published to a writer, as an unread
 *  slot's store would be (`publishedToWriter`): the qualifier stays on every
 *  access (`keepAsOneObject`), and the union refusal with it, while the reloads are still read as
 *  the capture. Unqualified, agbcc compiles that poll to a test of a register that never re-reads
 *  the byte. A runtime index whose load leaves the function (`readLeaves`) is a holder the same
 *  way: `h(((u32 *)b)[k])` may read the capture out of the slot and hand it on. A slot only other
 *  runtime indexes may reach is no holder's: each stores a value there, or reads one that stays in
 *  this function, so nothing hands the address on but this function's reloads. */
function publishedToEscapes(
  uses: FrameUses,
  slots: readonly (readonly [number, { readonly capture: number }])[],
  holders: readonly OwnedReach[],
): FrameUses {
  const held = slots.filter(([slot]) => holders.some((r) => mayTouch(r.reach, slot, 4)));
  if (held.length === 0) {
    return uses;
  }
  return { ...uses, publishedToWriter: new Set([...uses.publishedToWriter, ...held.map(([, c]) => c.capture)]) };
}

/** Whether the value a load read may leave the function while it runs: it, or anything computed
 *  from it or carried by a phi, is an operand of an op with an effect (`OPCODES` `effects`: a
 *  call, a store through it) or of an op the table does not know. A store of it to a fixed frame
 *  word no escape may reach keeps it here — a loop accumulator agbcc spills (`str r7, [sp,#0x84]`
 *  in bcpyx_comb) — and every load of those bytes, fixed or through a runtime index, carries it on;
 *  a call that reads them as a by-value argument hands it out. A return is no way out: the frame
 *  it could name is gone. */
function readLeaves(
  irBlocks: readonly Block[],
  read: Value,
  fixed: FrameUses['fixed'],
  reaches: readonly OwnedReach[],
): boolean {
  const users = new Map<Value, Op[]>();
  const params = new Map<Value, Value[]>();
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    for (const x of new Set(op.operands)) {
      users.set(x, [...(users.get(x) ?? []), op]);
    }
    for (const s of op.successors ?? []) {
      s.args.forEach((x, i) => params.set(x, [...(params.get(x) ?? []), s.block.params[i]]));
    }
  }
  const fixedAt = new Map(fixed.map((f) => [f.op, f]));
  const seen = new Set<Value>();
  const work: Value[] = [];
  const carry = (vs: readonly Value[]): void => {
    for (const x of vs.filter((x) => !seen.has(x))) {
      seen.add(x);
      work.push(x);
    }
  };
  carry([read]);
  for (let v = work.pop(); v !== undefined; v = work.pop()) {
    carry(params.get(v) ?? []);
    for (const op of users.get(v) ?? []) {
      const word = fixedAt.get(op);
      if (word?.frameOnly === true && op.opcode === 'store' && op.operands[0] !== v) {
        if (reaches.some((r) => r.by === 'escape' && mayTouch(r.reach, word.at, word.width))) {
          return true;
        }
        const readers = fixed.filter((f) => f.isLoad && overlaps(f.at, f.width, word.at, word.width));
        if (readers.some((f) => f.op.opcode !== 'load')) {
          return true;
        }
        carry(readers.map((f) => f.op.results[0]));
        carry(reaches.flatMap((r) => (r.read !== null && mayTouch(r.reach, word.at, word.width) ? [r.read] : [])));
        continue;
      }
      const sig = (OPCODES as Readonly<Record<string, OpSig | undefined>>)[op.opcode];
      if (sig === undefined || sig.effects === true) {
        return true;
      }
      carry(op.results);
    }
  }
  return false;
}

/** Whether some op of `reloads` runs on a path from the entry that passes no op of `stores`. */
function reachedUnstored(irBlocks: readonly Block[], stores: ReadonlySet<Op>, reloads: ReadonlySet<Op>): boolean {
  const seen = new Set<Block>();
  const work = irBlocks.slice(0, 1);
  for (let b = work.pop(); b !== undefined; b = work.pop()) {
    if (seen.has(b)) {
      continue;
    }
    seen.add(b);
    const first = b.ops.find((op) => stores.has(op) || reloads.has(op));
    if (first !== undefined && reloads.has(first)) {
      return true;
    }
    if (first === undefined) {
      work.push(...successorsOf(b));
    }
  }
  return false;
}

/** How a reload is used as an address: the base of an access wider than a byte (`wide`), directly
 *  or through a runtime index added to it, and anything else (`other`) — an escape, a constant
 *  move, a phi, a value stored. */
function reloadUse(
  irBlocks: readonly Block[],
  reload: Value,
  { constOf }: FrameAddressFacts,
  taint: ReadonlyMap<Value, number>,
): { wide: boolean; other: boolean } {
  let wide = false;
  let other = false;
  const asAddress = (v: Value, indexed: boolean): void => {
    for (const op of irBlocks.flatMap((b) => b.ops)) {
      if ((op.successors ?? []).some((sx) => sx.args.includes(v))) {
        other = true;
      }
      op.operands.forEach((x, i) => {
        if (x !== v) {
          return;
        }
        if ((op.opcode === 'load' || op.opcode === 'store') && i === 0) {
          wide ||= (op.attrs.width as number) !== 1;
          return;
        }
        const by = op.opcode === 'add' && op.operands.length === 2 ? op.operands[1 - i] : undefined;
        if (!indexed && by !== undefined && constOf(by) === undefined && !taint.has(by)) {
          asAddress(op.results[0], true);
          return;
        }
        other = true;
      });
    }
  };
  asAddress(reload, false);
  return { wide, other };
}

/** Refuses the whole function, naming the address-taken local as what it cannot lift. */
type Refuse = (why: string) => never;

function frameRefusal(name: string): Refuse {
  return (why) => {
    throw new FrontendUnsupportedError(`cannot lift '${name}': address-taken stack local — ${why}`);
  };
}

/** THE FRAME BYTES A DECLARATION TYPES AS ONE STRUCT: a call's return storage (`sret`) and a
 *  struct passed by value (`byValue`, call-plan.ts `foldByValueArgs`), where the operand is an
 *  `laddr`. */
function declaredStructs(irBlocks: readonly Block[]): FrameRange[] {
  const laddrOff = new Map<Value, number>();
  for (const b of irBlocks) {
    for (const op of b.ops) {
      if (op.opcode === 'laddr') {
        laddrOff.set(op.results[0], op.attrs.off as number);
      }
    }
  }
  const out: FrameRange[] = [];
  for (const b of irBlocks) {
    for (const op of b.ops) {
      if (op.opcode !== 'call') {
        continue;
      }
      const t = op.results[0]?.type;
      const from = laddrOff.get(op.operands[0]);
      if (op.attrs.sret === true && from !== undefined && t?.kind === 'struct' && t.size !== undefined) {
        out.push({ from, to: from + t.size });
      }
      for (const { at } of byValueOperands(op)) {
        const v = op.operands[at];
        const off = laddrOff.get(v);
        const t = v?.type.kind === 'ptr' ? v.type.to : undefined;
        if (off !== undefined && t?.kind === 'struct' && t.size !== undefined) {
          out.push({ from: off, to: off + t.size });
        }
      }
    }
  }
  return out;
}

/** A CAPTURE MOVED BY A CONSTANT IS THE CAPTURE AT THE SUM, and here the constant is exact: an
 *  `add` of a `laddr` and a `const` — a register the lift could not see through, `mov r0, sp /
 *  movs r2, #0 / ldrsh r1, [r0, r2]`, or a move the pre-lift walk does not follow — is re-minted
 *  as the `laddr` it names. The walk still decides which `[sp,#k]` words are routed to an object
 *  rather than keyed as slots, so a fold it did not make is remembered (`foldedHere`): an object it
 *  lands on a keyed slot is refused as the move, the capability that is missing
 *  (`failIfSlotKeysIt`).
 *
 *  AN INDEX INTO A CAPTURE, MOVED BY A NONZERO CONSTANT, IS THE SAME INDEX INTO THE CAPTURE AT THE
 *  SUM. agbcc spells `a[i]` on a local at [sp,#k) as the frame base plus the index, moved after:
 *  `mov r0, sp / add r0, r0, r4 / add r0, #0x4` or `add r0, r0, sp / add r0, #0x4` — the bytes
 *  `add r0, sp, #0x4 / add r0, r0, r4` reach, so `add(add(laddr@a, i), k)` is re-minted as
 *  `add(laddr@(a+k), i)`, and the inner sum and capture are dropped when nothing else reads them.
 *  The object at [sp,#a) is often the outgoing-argument word (a 5-argument call beside
 *  the array), which the index never touches. Zero is left alone: `add(sum, 0)` is agbcc's
 *  `mov r1, #0x0 / ldrsb r0, [r0, r1]`, which `indexedAccess` judges where the register put it.
 *  The rebased object is held to every rule an object at a+k is held to, so a displaced FIELD of a
 *  struct element — no object of its own at a+k, the struct's other bytes at a — lands as a second
 *  object beside the first and is refused or lifted as one object by the same rules. A load or
 *  store's own nonzero displacement on the sum is the same move: `ldrb r0, [r0, #0x1]` (the field
 *  agbcc reads unsigned) and `mov r1, #0x1 / ldrsb r0, [r0, r1]` (signed) reach the same byte, so
 *  the access is re-pointed at `add(laddr@(a+d), i)` with displacement 0, and the verdict does not
 *  depend on where the literal sits.
 *
 *  A `sub` of a `const` from a capture or such a sum is the same move by the negated constant:
 *  agbcc prints `(plus rD (const_int -k))` as `sub rD, #k` (thumb.md addsi3), so `u32 *p = a - 1`
 *  is `mov r2, sp / sub r2, #0x4` and `(b - 3)[i]` with `b` at [sp,#8) is `add r1, sp, #0x8 / add
 *  r1, r0, r1 / sub r1, #0xc`, a capture and an index at [sp,#-4). Where that lands is the
 *  objects' rules' question (`belowRebaseRefusal`), not this fold's.
 *
 *  Returns every `laddr` that survives, in block order. */
function foldMovedCaptures(
  irBlocks: Block[],
  movedCaptures: ReadonlySet<Value>,
): { laddrs: Op[]; foldedHere: Set<Op>; rebasedSums: Set<Value> } {
  const moved = new Set<Value>(movedCaptures);
  const foldedHere = new Set<Op>();
  const constOf = new Map<Value, number>();
  const laddrOf = new Map<Value, Op>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      if (op.opcode === 'const') {
        constOf.set(op.results[0], op.attrs.value as number);
      } else if (op.opcode === 'laddr') {
        laddrOf.set(op.results[0], op);
      }
    }
  }
  // the `add` of a capture and a runtime value that defines each value, for the index rebase
  const indexOf = new Map<Value, { base: Op; index: Value; sum: Op }>();
  const rebased = new Set<Op>();
  // …and the sums a rebase made, each a constant the machine added AFTER the index
  const rebasedSums = new Set<Value>();
  for (let changed = true; changed;) {
    changed = false;
    for (const blk of irBlocks) {
      blk.ops = blk.ops.flatMap((op) => {
        const [x, y] = op.operands;
        const sum0 = (op.opcode === 'load' || op.opcode === 'store') && x !== undefined ? indexOf.get(x) : undefined;
        const disp = (op.attrs.off as number | undefined) ?? 0;
        if (sum0 !== undefined && disp !== 0) {
          const object = mkOp('laddr', {
            results: [mkValue(sum0.base.results[0].type)],
            attrs: { off: ((sum0.base.attrs.off as number) + disp) | 0 },
          });
          const moves = mkOp('add', {
            results: [mkValue(x.type)],
            operands: [object.results[0], sum0.index],
            attrs: sum0.sum.attrs,
          });
          laddrOf.set(object.results[0], object);
          indexOf.set(moves.results[0], { base: object, index: sum0.index, sum: moves });
          rebasedSums.add(moves.results[0]);
          moved.add(sum0.base.results[0]);
          foldedHere.add(object);
          rebased.add(sum0.sum);
          op.operands[0] = moves.results[0];
          op.attrs = { ...op.attrs, off: 0 };
          changed = true;
          return [object, moves, op];
        }
        if ((op.opcode !== 'add' && op.opcode !== 'sub') || op.operands.length !== 2) {
          return [op];
        }
        // moved by a constant, `constDisplacementOf`'s per-link rule (only a minuend moves)
        const link = constLinkOf(op, (v) => constOf.get(v) ?? null);
        const base = link === null ? undefined : laddrOf.get(link.from);
        if (link !== null && base !== undefined) {
          const off = ((base.attrs.off as number) + link.k) | 0;
          const object = mkOp('laddr', { results: op.results, attrs: { off } });
          laddrOf.set(op.results[0], object);
          moved.add(base.results[0]);
          foldedHere.add(object);
          changed = true;
          return [object];
        }
        const indexed = op.opcode === 'add' && link === null ? (laddrOf.get(x) ?? laddrOf.get(y)) : undefined;
        const index = laddrOf.has(x) ? y : x;
        if (indexed !== undefined && !laddrOf.has(index)) {
          // a sum first seen here takes another pass: a use laid out in an EARLIER block was
          // visited before the sum was known, and is moved only on the next one
          if (!indexOf.has(op.results[0])) {
            indexOf.set(op.results[0], { base: indexed, index, sum: op });
            changed = true;
          }
          return [op];
        }
        const sum = link === null ? undefined : indexOf.get(link.from);
        if (link === null || sum === undefined || link.k === 0) {
          return [op];
        }
        const k = link.k;
        const object = mkOp('laddr', {
          results: [mkValue(sum.base.results[0].type)],
          attrs: { off: ((sum.base.attrs.off as number) + k) | 0 },
        });
        const moves = mkOp('add', { results: op.results, operands: [object.results[0], sum.index], attrs: op.attrs });
        laddrOf.set(object.results[0], object);
        indexOf.set(op.results[0], { base: object, index: sum.index, sum: moves });
        rebasedSums.add(moves.results[0]);
        moved.add(sum.base.results[0]);
        foldedHere.add(object);
        rebased.add(sum.sum);
        changed = true;
        return [object, moves];
      });
    }
  }
  // A capture MOVED by a constant and nothing else reads names no object — the moved one does —
  // so it is dropped rather than judged as an object with no use, and so is a fold nothing reads:
  // the write-back of `stmia r1!, {r2, r3, r4}` through a capture is `add r1, r1, #12`, a pointer
  // to the end of what was copied that the machine never uses. Only those: an unused `mov rD, sp`
  // of the machine's own is still a capture, and is judged.
  const readNow = (): Set<Value> => {
    const read = new Set<Value>();
    for (const blk of irBlocks) {
      for (const op of blk.ops) {
        op.operands.forEach((v) => read.add(v));
        (op.successors ?? []).forEach((s) => s.args.forEach((v) => read.add(v)));
      }
    }
    return read;
  };
  // …and an index sum a rebase moved off, once nothing reads it, goes the same way first
  if (rebased.size > 0) {
    const before = readNow();
    for (const blk of irBlocks) {
      blk.ops = blk.ops.filter((op) => !rebased.has(op) || before.has(op.results[0]));
    }
  }
  const read = readNow();
  const laddrs: Op[] = [];
  for (const blk of irBlocks) {
    blk.ops = blk.ops.filter(
      (op) => op.opcode !== 'laddr' || read.has(op.results[0]) || !(moved.has(op.results[0]) || foldedHere.has(op)),
    );
    for (const op of blk.ops) {
      if (op.opcode === 'laddr') {
        laddrs.push(op);
      }
    }
  }
  return { laddrs, foldedHere, rebasedSums };
}

/** What the audit reads a value as: its defining op, its constant, the literal address it denotes,
 *  and the read-only device registers a store hands it to. Read off the IR as the fold left it, so
 *  `defOf` names no `laddr` the split mints after. */
interface FrameAddressFacts extends LiteralAddresses {
  /** the registers this store hands the WHOLE address to, when each is one a device only reads
   *  through, else none */
  readsThrough(op: Op): readonly number[];
}

function frameAddressFacts(
  irBlocks: readonly Block[],
  symbols: SymbolMap | undefined,
  target: TargetDescription,
): FrameAddressFacts {
  const readOnlySinks = new Set(target.capabilities.readOnlyAddressSinks ?? []);
  const addresses = literalAddresses(irBlocks, symbols);
  const { defOf, literalAddrOf } = addresses;
  // The spacing of the read-only registers: a runtime index that is a multiple of it, from one
  // of them, names one of them and never a register between — the channel stride.
  const sinkSpacing = [...readOnlySinks].reduce((g, s, _, all) => gcd(g, s - all[0]), 0);
  // Word stores only: a `strh` to a source register hands over half an address, so the device's
  // source is not this object. A literal base names one register; a literal plus a runtime index —
  // `(vu32 *)(0x40000B0 + ch * 12)`, a channel chosen at run time — names every read-only register
  // its stride reaches, and only when that stride is a multiple of their spacing, so no index lands
  // between them. A base this cannot resolve — computed, register-offset, merged by a phi — is the
  // conservative answer.
  const readsThrough = (op: Op): readonly number[] => {
    if (readOnlySinks.size === 0 || (op.attrs.width as number) !== 4) {
      return [];
    }
    const off = op.attrs.off as number;
    const base = literalAddrOf(op.operands[0]);
    if (base !== undefined) {
      return readOnlySinks.has(base + off) ? [base + off] : [];
    }
    const d = defOf.get(op.operands[0]);
    if (d?.opcode !== 'add' || d.operands.length !== 2 || sinkSpacing === 0) {
      return [];
    }
    for (const [lit, index] of [d.operands, [...d.operands].reverse()]) {
      const from = literalAddrOf(lit);
      const stride = from === undefined ? 0 : linearFactor({ defs: defOf, constOf: addresses.constOf }, index);
      if (from !== undefined && readOnlySinks.has(from + off) && stride > 0 && stride % sinkSpacing === 0) {
        return [...readOnlySinks].filter((s) => (s - (from + off)) % stride === 0);
      }
    }
    return [];
  };
  return { ...addresses, readsThrough };
}

/** A FRAME BASE ADDRESSED THROUGH IS NOT A CAPTURE. Thumb-1 gives `ldr`/`str` an `[sp,#imm]`
 *  encoding and gives the sub-word forms none, so a byte or halfword spill can only be spelled
 *  by copying sp into a register and addressing through the copy:
 *
 *      mov  r2, sp
 *      strh r3, [r2, #0x30]
 *
 *  That is an ADDRESSING MODE. The copy never becomes a value, and the access is the
 *  `[sp,#0x30]` the instruction set cannot spell — so what the machine named is one object at
 *  frame offset 48, not a `[+48]` reach through the frame base.
 *
 *  A captured address whose every use is a fixed-offset sub-word ACCESS is that shape, and
 *  each of its accesses names its own object: re-root them onto a `laddr` at their own offset,
 *  read at 0, and the rest of this audit judges the objects. A capture with ANY other use is a
 *  real capture and keeps the frame base.
 *
 *  What makes that judgement total is that the walk below enumerates every ROLE a value can
 *  appear in — every operand of every op, and every edge argument — instead of asking what an
 *  instruction looks like. One instruction can hold two roles: `str rD, [rD, #k]` stores the
 *  frame address through itself, a base use AND an escape, and the escape is what stops the
 *  split.
 *
 *  Returns the `laddr`s left to judge, and why a capture was NOT split, when the reason is one no
 *  later message carries — the `slotsOffReason` idiom: a refusal reported as the wrong capability
 *  sends the improvement loop to build the wrong thing. Per CAPTURE and not per offset: every
 *  direct `[sp,#k]` word access is a capture of its own at k, refused here for its width, and a
 *  different capture at k whose access is refused for another reason must not be handed that one. */
function splitAddressingCopies(
  irBlocks: Block[],
  laddrs: Op[],
  foldedHere: Set<Op>,
  structs: readonly FrameRange[] = [],
): { laddrs: Op[]; splitRefusal: Map<Value, string> } {
  const splitRefusal = new Map<Value, string>();
  const uses = new Map<Value, { op: Op; idx: number; blk: Block }[]>();
  const record = (v: Value, op: Op, idx: number, blk: Block) =>
    (uses.get(v) ?? uses.set(v, []).get(v)!).push({ op, idx, blk });
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      op.operands.forEach((v, idx) => record(v, op, idx, blk));
      // An EDGE ARGUMENT is a use role too, and never an access: a capture that reaches a
      // block parameter is live past this block, so the taint closure (`addressFlow`) is what
      // judges it. Recorded at index -1 so it can never be counted as an access — a split there
      // would delete a capture the successor argument still names.
      for (const succ of op.successors ?? []) {
        for (const a of succ.args) {
          record(a, op, -1, blk);
        }
      }
    }
  }
  const minted: Op[] = [];
  const consumed = new Set<Op>();
  for (const capture of laddrs) {
    const at = uses.get(capture.results[0]) ?? [];
    const accesses = at.filter((u) => (u.op.opcode === 'load' || u.op.opcode === 'store') && u.idx === 0);
    // SUB-WORD ONLY, because that is the whole of what the encoding gap forces: `ldr`/`str` DO
    // have an `[sp,#imm]` form, so a WORD access through a copy is some other shape and must
    // not be read as this one. It is also what keeps the outgoing-argument area safe — that
    // guard reads `[sp,#k]` accesses (spMemAccess), which an access through a copy is not, and
    // agbcc stages arguments 5+ there with `str`.
    const subWord = accesses.every((u) => (u.op.attrs.width as number) < 4);
    // A use that is not an access leaves the capture naming the frame base, and the judgement
    // after reports that use itself — an escape, a phi, arithmetic — so it needs no reason
    // here. The WIDTH does: nothing downstream mentions it, so a refused word access would be
    // reported as "a store at [+4]" and the histogram would be asked for the wrong capability.
    if (at.length === 0 || accesses.length !== at.length) {
      continue;
    }
    // AN ADDRESS STRICTLY INSIDE A DECLARED STRUCT, ONLY ACCESSED, IS A MEMBER ACCESS OF THAT
    // STRUCT. A word store into a struct passed by value goes straight to `[sp,#k]` — `x.c = w` is
    // `str r1, [sp, #0x4]` over `struct F {u16 a,b; u32 c; s8 e,f;}` at [sp,#0) — and the frontend
    // mints that access its own `laddr` at k. The declaration says those bytes are the struct's,
    // so the address is re-rooted on the struct's base with the displacement on the access, and
    // the audit judges one object rather than two that overlap. Any use that is not an access —
    // `&x.c` handed on — is an interior pointer, which is not this shape and is left to refuse.
    const off = capture.attrs.off as number;
    const holders = structs.filter((r) => r.from < off && off < r.to);
    const holder = holders[0];
    const inHolder = (u: { op: Op }): boolean =>
      off + (u.op.attrs.off as number) >= holder!.from &&
      off + (u.op.attrs.off as number) + (u.op.attrs.width as number) <= holder!.to;
    if (
      holder !== undefined &&
      holders.every((r) => r.from === holder.from && r.to === holder.to) &&
      accesses.every(inHolder)
    ) {
      for (const u of accesses) {
        u.op.attrs = { ...u.op.attrs, off: off - holder.from + (u.op.attrs.off as number) };
      }
      capture.attrs = { ...capture.attrs, off: holder.from };
      continue;
    }
    if (!subWord) {
      splitRefusal.set(capture.results[0], 'a WORD access through the copy, and `ldr`/`str` have an `[sp,#imm]` form');
      continue;
    }
    // Nothing to split when the capture already names ONE object: every access at offset 0 is
    // the frame base itself, which is what the DMA-fill idiom captures — or every access lands in
    // the declared struct the capture is the start of (`declaredStructs`), whose members they are.
    const base = capture.attrs.off as number;
    const into = (r: FrameRange): boolean =>
      base === r.from &&
      accesses.every((u) => base + (u.op.attrs.off as number) + (u.op.attrs.width as number) <= r.to);
    if (accesses.every((u) => u.op.attrs.off === 0) || structs.some(into)) {
      continue;
    }
    for (const u of accesses) {
      const res = mkValue(T.unk(32));
      const at = (capture.attrs.off as number) + (u.op.attrs.off as number);
      const object = mkOp('laddr', { results: [res], attrs: { off: at } });
      u.blk.ops.splice(u.blk.ops.indexOf(u.op), 0, object);
      minted.push(object);
      if (foldedHere.has(capture)) {
        foldedHere.add(object);
      }
      // The ADDRESS operand only — the stored value (operand 1) is passed through
      // untouched, so no slot home moves (ir/core.ts `SlotHomes`). These accesses go through
      // a COPY of `sp` rather than the `[sp,#k]` keys the stamp reads, so none of them
      // carried one to begin with.
      u.op.operands = [res, ...u.op.operands.slice(1)];
      u.op.attrs = { ...u.op.attrs, off: 0 };
    }
    consumed.add(capture);
  }
  if (consumed.size === 0) {
    return { laddrs, splitRefusal };
  }
  for (const blk of irBlocks) {
    blk.ops = blk.ops.filter((op) => !consumed.has(op));
  }
  return { laddrs: [...laddrs.filter((op) => !consumed.has(op)), ...minted], splitRefusal };
}

/** ONE OBJECT PER FRAME OFFSET. Two `laddr` at the same offset name the same storage; two at
 *  different offsets are different objects, so width, signedness, escape and the overlap
 *  window are decided per offset — one width shared by every capture in the function would
 *  declare a halfword spill and a word spill as one object. */
function frameObjects(laddrs: readonly Op[], owned: FrameRange, fail: Refuse, rebasesBelow = false): Map<number, Op[]> {
  const objects = new Map<number, Op[]>();
  for (const op of laddrs) {
    const off = op.attrs.off as number;
    (objects.get(off) ?? objects.set(off, []).get(off)!).push(op);
  }
  // A LOCAL STARTS INSIDE THE RESERVED AREA. Above it are the registers the prologue saved and
  // then the caller's outgoing block, so an address there is an incoming stack argument's or a
  // saved register's — `g(&e)` for a fifth parameter `e` is `add r0, sp, #0x8` over a one-word
  // local area — and no other rule of the audit is about that gap. The TOP itself is also C's
  // one-past-the-end pointer, `g(buf, buf + 8)` over an 8-byte array, and the refusal names both
  // readings. BELOW IT is the outgoing block a call's stack words are staged in, and on O32 also
  // the saves IDO keeps under its locals: an address there is no local's either — and where the
  // target says so, pointer arithmetic on the object above it, which `belowRebaseRefusal` judges
  // once the uses are known. Every object's extent is held to the area again below; this says why,
  // for the frontend that supplied it.
  for (const off of objects.keys()) {
    if (off < owned.from && !rebasesBelow) {
      fail(belowLocalArea(off, owned));
    }
    if (off === owned.to) {
      fail(
        `the captured address at [sp,#${off}) is the top of the reserved local area of ${owned.to - owned.from} bytes — ` +
          'one past the end of a local array, or an incoming stack argument, neither of which is modelled',
      );
    }
    if (off > owned.to) {
      fail(
        `the captured address at [sp,#${off}) is above the reserved local area of ${owned.to - owned.from} bytes — ` +
          'an incoming stack argument or a saved register, whose address is not modelled',
      );
    }
  }
  return objects;
}

function belowLocalArea(off: number, owned: FrameRange): string {
  return (
    `the captured address at [sp,#${off}) is below the reserved local area, which starts at [sp,#${owned.from}) — ` +
    'an outgoing stack argument word or a saved register, whose address is not modelled'
  );
}

/** Why a capture at `off`, below the reserved local area, is not pointer arithmetic on the object
 *  above it (`captureBelowLocalsRebases`), or null where it is. The words beneath the locals are no
 *  C name's, so the capture is that object's address moved down only where nothing it reaches
 *  could be one of those words in the C:
 *  - it escapes nowhere where the area leaves words out on declarations alone (gcc's
 *    `declaredWordsFrom`): what receives it may reach a local a callee declared with more stack
 *    words than its call passes pushed beneath the area (`fill(s.c)` with `s.c` at 20 under a
 *    five-word `four(1, 2, 3, 4)`). Elsewhere nothing C names lives beneath the locals, and handing
 *    the base on is the same pointer arithmetic as indexing it;
 *  - no access through it at a constant displacement lands beneath the locals (a copy into the
 *    outgoing area is exactly that);
 *  - no slot between it and the locals is stored to directly. Such a word is a staged stack
 *    argument the index could reach, or a local the area does not hold because a callee is
 *    declared with more stack words than its call passes (gcc's `above-outgoing-area` sizes the
 *    outgoing block by the declarations), and either way the index's reach is no longer the one
 *    object's;
 *  - no store at a runtime index, through it or through any other capture, may land in the words
 *    the area leaves out on those declarations: `struct { s32 h; u32 c[3]; } s` at 16 under a
 *    five-word `four(1, 2, 3, 4)` puts gcc's area at 24, and the loop filling `s.c[k]` writes
 *    `s.c[0]` at 20 through the base at 20 — or through `p = &s.c[1]` at 24 as `p[k]` from -1, and
 *    gcc folds `s.c[j + 1]`'s `+ 1` into a base at 24 too. Elsewhere the words beneath the locals
 *    hold no local, and a store there is one the C's own index puts outside its array;
 *  - every access through a pointer stepped through the frame, from any capture, lands inside the
 *    locals where the pointer is lowest (`AddressFlow.floor`): on its first trip for one stepped up
 *    from a capture beneath them, which is how a copy of a by-value struct into the O32 outgoing
 *    area starts (kmc's `addiu a3,sp,16`), and never for one stepped down (kmc fills the `s.c`
 *    above down a pointer from 24, whose last trip stores 20).
 *  What is left is an access at a runtime index or through a pointer stepped up from it, whose
 *  reach and width the one object's rules judge like any other. Each refusal names its clause. */
function belowRebaseRefusal(
  off: number,
  {
    owned,
    declaredWordsFrom,
    uses,
    flow,
    irBlocks,
    usedSlotOffsets,
    rebasesBelow,
  }: {
    owned: FrameRange;
    declaredWordsFrom: number | undefined;
    uses: FrameUses;
    flow: AddressFlow;
    irBlocks: readonly Block[];
    usedSlotOffsets: ReadonlySet<number>;
    rebasesBelow: boolean;
  },
): string | null {
  if (!rebasesBelow) {
    return belowLocalArea(off, owned);
  }
  const why = (clause: string): string =>
    `the captured address at [sp,#${off}) is below the reserved local area, which starts at [sp,#${owned.from}), ` +
    `and is no pointer arithmetic on the object above it: ${clause}`;
  const handedOver =
    uses.escaped.has(off) ||
    uses.sourceStores.has(off) ||
    uses.published.has(off) ||
    uses.passedToCallee.has(off) ||
    uses.calleeReads.has(off) ||
    uses.filledFrom.has(off) ||
    uses.byValueReads.has(off) ||
    uses.returnTemps.has(off);
  // the words beneath the locals a misdeclared callee may have pushed a local into
  const misplaced = declaredWordsFrom === undefined ? 0 : owned.from - Math.max(off, declaredWordsFrom);
  if (handedOver && misplaced > 0) {
    return why(
      `it is handed on, where what receives it may reach the words from [sp,#${owned.from - misplaced}) to the locals, ` +
        'which the area leaves out on the stack words its calls are declared with — a local, where a callee is ' +
        'declared with more stack words than its call passes',
    );
  }
  const fixed = uses.fixed.find((f) => f.at < owned.from);
  if (fixed !== undefined) {
    return why(`an access through it at a constant displacement lands beneath the locals, at [sp,#${fixed.at})`);
  }
  const slot = [...usedSlotOffsets].sort((a, b) => a - b).find((s) => overlaps(s, 4, off, owned.from - off));
  if (slot !== undefined) {
    return why(
      `the word at [sp,#${slot}) between it and the locals is stored to directly — a staged stack argument ` +
        'its index may reach, or a local the area misses because a callee is declared with more stack words than its call passes',
    );
  }
  for (const [op, { index }] of uses.accessOps) {
    if (
      misplaced > 0 &&
      op.opcode === 'store' &&
      index !== undefined &&
      !flow.stepped.has(op.operands[0]) &&
      mayTouch(index.reach, owned.from - misplaced, misplaced)
    ) {
      return why(
        `a store at a runtime index may land in the words from [sp,#${owned.from - misplaced}) to the ` +
          'locals, which the area leaves out on the stack words its calls are declared with — a local, where a ' +
          'callee is declared with more stack words than its call passes',
      );
    }
  }
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      if ((op.opcode !== 'load' && op.opcode !== 'store') || !flow.stepped.has(op.operands[0])) {
        continue;
      }
      const at = (flow.floor.get(op.operands[0]) ?? -Infinity) + ((op.attrs.off as number | undefined) ?? 0);
      if (at < owned.from) {
        return why(
          `a ${op.opcode} through a pointer stepped through the frame may land beneath the locals where the pointer is lowest` +
            (Number.isFinite(at) ? `, at [sp,#${at})` : ', at no displacement known'),
        );
      }
    }
  }
  return null;
}

/** Where each frame address may flow: `taint`, the object a value may hold the address of on SOME
 *  path, and `frameOnEveryPath`, the values that hold a frame address on EVERY path. */
interface AddressFlow {
  readonly taint: ReadonlyMap<Value, number>;
  readonly frameOnEveryPath: ReadonlySet<Value>;
  /** the values that hold an address INTO the object at their offset, at no one displacement from
   *  it: a pointer stepped through the frame (`steppedPointers`) */
  readonly stepped: ReadonlyMap<Value, number>;
  /** the lowest frame byte each `stepped` value may hold, -Infinity where nothing bounds it from
   *  below (a runtime start, a runtime move, a step down) */
  readonly floor: ReadonlyMap<Value, number>;
  /** why one value may hold the address of two objects: a pointer into the one object at no one
   *  member, which only that answer declares (`chooseFrameModel`) */
  readonly merges: string | undefined;
  /** the values that may hold two objects: a phi `taint` sees meet two or carry such a phi, and the
   *  values `steppedPointers` finds over two (`twoObjects`). Where one is `stepped` every use of it
   *  but an access refuses as the merge; otherwise every use refuses */
  readonly merged: ReadonlySet<Value>;
}

function addressFlow(
  irBlocks: readonly Block[],
  objects: ReadonlyMap<number, readonly Op[]>,
  facts: LiteralAddresses,
  reloads: ReadonlyMap<Value, number> = new Map(),
): AddressFlow {
  const { defOf, constOf } = facts;
  // Taint maps a value to the OBJECT whose address it may hold, closed over phis: a tainted
  // edge arg taints the receiving block param. A phi that merges two objects has no single
  // answer, and picking one would put an access on the wrong storage: `p = c ? a : b; p[i]` is
  // agbcc's `mov r1, sp / bne / add r1, r2, #0 / add r0, r1, r3 / ldrb r0, [r0]`. It keeps the
  // lower object and is `merged`: where every value it carries is this frame's it is a pointer
  // into the frame at no one object (`steppedPointers`), which only the one object declares, and
  // the per-object model refuses it (`merges`); otherwise every use of it refuses.
  const taint = new Map<Value, number>();
  const merged = new Set<Value>();
  let merges: string | undefined;
  for (const [off, ops] of objects) {
    for (const op of ops) {
      taint.set(op.results[0], off);
    }
  }
  // …and a reload of a self-held capture slot (`selfHeldSlots`) holds the capture it reloads
  for (const [v, off] of reloads) {
    taint.set(v, off);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const blk of irBlocks) {
      for (const op of blk.ops) {
        for (const s of op.successors ?? []) {
          s.args.forEach((arg, i) => {
            const from = taint.get(arg);
            const param = s.block.params[i];
            if (from === undefined || param === undefined) {
              return;
            }
            const had = taint.get(param);
            if (((had !== undefined && had !== from) || merged.has(arg)) && !merged.has(param)) {
              const [lo, hi] = had === undefined ? [from, from] : [Math.min(had, from), Math.max(had, from)];
              merges ??= `a phi merges the frame objects at [sp,#${lo}] and [sp,#${hi}] — one value, two objects`;
              merged.add(param);
              changed = true;
            }
            if (had !== undefined && had <= from) {
              return;
            }
            taint.set(param, from);
            changed = true;
          });
        }
      }
    }
  }
  // …and the values that hold a frame address on EVERY path, where `taint` answers "on some
  // path": a `laddr`, a phi whose every incoming value is one, or one of those moved by a
  // constant. `p = cnt ? cnt : &o` is tainted and not in here: it may be `cnt`, which may be
  // anything, and reading it as this frame is how a store through it goes unseen.
  const frameOnEveryPath = new Set<Value>(taint.keys());
  const incoming = new Map<Value, Value[]>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      if (op.opcode === 'add' && op.operands.length === 2 && op.operands.some((v) => constOf(v) !== undefined)) {
        frameOnEveryPath.add(op.results[0]);
      }
      for (const s of op.successors ?? []) {
        s.args.forEach((arg, i) => {
          const param = s.block.params[i];
          if (param !== undefined) {
            (incoming.get(param) ?? incoming.set(param, []).get(param)!).push(arg);
          }
        });
      }
    }
  }
  const objectValues = new Set([...objects.values()].flat().map((op) => op.results[0]));
  const holdsFrame = (v: Value): boolean => {
    const d = defOf.get(v);
    if (objectValues.has(v) || reloads.has(v)) {
      return true;
    }
    if (d?.opcode === 'add') {
      return d.operands.some((x) => constOf(x) === undefined && frameOnEveryPath.has(x));
    }
    const ins = incoming.get(v);
    return d === undefined && ins !== undefined && ins.every((a) => frameOnEveryPath.has(a));
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const v of frameOnEveryPath) {
      if (!holdsFrame(v)) {
        frameOnEveryPath.delete(v);
        changed = true;
      }
    }
  }
  // a pointer `steppedPointers` finds over two objects is merged too: its second object may arrive
  // as an index sum (`c ? a : b + n`), which taint, seeing no exact value of `b`, does not call a
  // merge, and it may be a loop phi or a move of the phi that merges them, which taint does not follow
  const stepped = steppedPointers(irBlocks, objects, taint, incoming, facts);
  for (const p of stepped.twoObjects) {
    merged.add(p);
  }
  return {
    taint,
    frameOnEveryPath,
    stepped: stepped.stepped,
    floor: stepped.floor,
    merges: merges ?? stepped.merges,
    merged,
  };
}

/** A POINTER STEPPED THROUGH THE FRAME. Strength reduction turns `for (i = 0; i < n; i++)
 *  use(a[i])` over a local array into a pointer that starts at the array and moves by the element
 *  size each trip — kmc's `addiu s1,sp,16 / lw a0,0(s1) / … / addiu s1,s1,4`, mwcc's `addi r31,r1,8
 *  / lwz r3,0(r31) / addi r31,r31,4`, agbcc's `mov r5, sp / ldmia r5!, {r0}` — and `u16 *p = buf + n;
 *  *p-- = v` starts it at a runtime index. Such a value is a phi whose every incoming value is
 *  this frame's address: the object's own (`exact`, a phi of nothing else included), a runtime
 *  index into it (`indexedAccess` judges the sum), or the phi itself, or another such pointer,
 *  moved by a constant or by a runtime value. It names a different byte on each trip, so an access
 *  through it is an access through a runtime index nothing bounds (`classifyFrameUses`): in C it is
 *  `p` walking the array it was set from, which stays inside that array.
 *
 *  A GREATEST FIXPOINT, because the step feeds the phi it steps: a phi or an `add`/`sub` is a
 *  candidate once one value it carries or moves names the object, and one is struck while an
 *  incoming value is no frame address — a pointer from outside the frame (`p = cnt ? cnt : a`), a
 *  load. A phi of two objects (`p = c ? a : b`, or `c ? a : b + n`) points into the lower one, and
 *  so does every pointer stepped or moved from it, each carrying the higher one too: such a value
 *  is named in `merges` — only the one object, where both are its bytes, declares it — and is
 *  returned in `twoObjects`, which `addressFlow` adds to `merged`, so every use but an access
 *  refuses as that merge. A phi of one object on every path (`mergedFrameAddresses`) is no stepped
 *  pointer but that object's address, whose constant move is named before the audit
 *  (`nameMergedFrameAddresses`). */
function steppedPointers(
  irBlocks: readonly Block[],
  objects: ReadonlyMap<number, readonly Op[]>,
  taint: ReadonlyMap<Value, number>,
  incoming: ReadonlyMap<Value, readonly Value[]>,
  { defOf, constOf }: LiteralAddresses,
): {
  stepped: Map<Value, number>;
  merges: string | undefined;
  twoObjects: ReadonlySet<Value>;
  floor: ReadonlyMap<Value, number>;
} {
  // the object values, and the phis that carry exactly one of them on every path
  const exact = new Map<Value, number>();
  for (const [off, ops] of objects) {
    for (const op of ops) {
      exact.set(op.results[0], off);
    }
  }
  const phis = [...incoming.keys()].filter((p) => !defOf.has(p));
  const exactPhis = new Map(
    [...mergedFrameAddresses(irBlocks)].flatMap(([p, offs]) => (offs.size === 1 ? [[p, [...offs][0]] as const] : [])),
  );
  const exactOf = (v: Value): number | undefined => exact.get(v) ?? exactPhis.get(v);
  // the runtime index sums `indexedAccess` judges: an exact value plus a value that is no constant
  const indexSum = (v: Value): number | undefined => {
    const d = defOf.get(v);
    if (d?.opcode !== 'add' || d.operands.length !== 2) {
      return undefined;
    }
    const [x, y] = d.operands;
    const off = exactOf(x) ?? exactOf(y);
    const other = exactOf(x) !== undefined ? y : x;
    return off !== undefined && !taint.has(other) && constOf(other) === undefined ? off : undefined;
  };
  // the candidates, each with the object it would point into, from a value it carries or moves
  const stepped = new Map<Value, number>();
  const moves: Op[] = [];
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      if ((op.opcode === 'add' || op.opcode === 'sub') && op.operands.length === 2 && op.results.length === 1) {
        moves.push(op);
      }
    }
  }
  // …and a move of an index sum, where what it moves to is handed to a phi: one used any other way
  // is the indexed element at a displacement, which `indexedAccess` judges
  const handed = new Set([...incoming.values()].flat());
  const startOf = (v: Value, r: Value): number | undefined =>
    stepped.get(v) ?? (handed.has(r) ? indexSum(v) : undefined);
  // the pointer a move moves, and what it is moved by
  const moved = (op: Op): { from: Value; by: Value } | undefined => {
    const [x, y] = op.operands;
    const r = op.results[0];
    const tx = startOf(x, r) !== undefined;
    const ty = op.opcode === 'add' && startOf(y, r) !== undefined;
    return tx === ty ? undefined : tx ? { from: x, by: y } : { from: y, by: x };
  };
  // what a value a phi carries points into: a phi over two objects points into the LOWER one, at
  // no one displacement from it, like a pointer stepped from it (`p = c ? a : b`)
  const frameOf = (a: Value): number | undefined => stepped.get(a) ?? exactOf(a) ?? indexSum(a);
  const lowest = (offs: readonly (number | undefined)[]): number | undefined => {
    const known = offs.filter((o): o is number => o !== undefined);
    return known.length === 0 ? undefined : Math.min(...known);
  };
  // the offset only ever moves down, to the lowest object a value may carry, so this ends
  let changed = true;
  const lower = (v: Value, off: number | undefined): void => {
    const had = stepped.get(v);
    if (off !== undefined && (had === undefined || off < had)) {
      stepped.set(v, off);
      changed = true;
    }
  };
  while (changed) {
    changed = false;
    for (const p of phis) {
      if (!exactPhis.has(p)) {
        lower(p, lowest(incoming.get(p)!.map(frameOf)));
      }
    }
    for (const op of moves) {
      const m = moved(op);
      const r = op.results[0];
      if (m === undefined || taint.has(m.by) || stepped.has(m.by) || exactOf(m.by) !== undefined) {
        continue;
      }
      // an exact value moves to no pointer here: by a constant it is a capture at the sum
      // (`nameMergedFrameAddresses`), and plus a runtime value it is an index sum
      lower(r, stepped.get(m.from) ?? (constOf(m.by) !== undefined ? startOf(m.from, r) : undefined));
    }
  }
  for (let struck = true; struck;) {
    struck = false;
    for (const [v, off] of stepped) {
      const d = defOf.get(v);
      const m = d === undefined ? undefined : moved(d);
      const offs = d === undefined ? incoming.get(v)!.map(frameOf) : [];
      const holds =
        d === undefined
          ? offs.every((o) => o !== undefined) && lowest(offs) === off
          : m !== undefined && startOf(m.from, v) === off;
      if (!holds) {
        stepped.delete(v);
        struck = true;
      }
    }
  }
  // …and the HIGHEST object each surviving value may carry, raised through the same phis and moves
  // the lowest went down through: a value whose highest is not its lowest holds two objects — the
  // phi `p = c ? a : b + n` itself, the loop phi it feeds, `p + 1` of it — and names the merge
  // only the one-object answer declares; a value not raised carries its one object, so a phi over
  // pointers each stepped through its own object (`p = a; do p++` on one path, `p = b` on the other)
  // holds both
  const highest = new Map<Value, number>();
  const highOf = (a: Value): number | undefined => highest.get(a) ?? frameOf(a);
  for (let raised = true; raised;) {
    raised = false;
    for (const [v, off] of stepped) {
      const d = defOf.get(v);
      const hi = Math.max(
        off,
        ...(d === undefined ? incoming.get(v)!.map((a) => highOf(a) ?? off) : [highOf(moved(d)!.from) ?? off]),
      );
      if (hi > (highest.get(v) ?? off)) {
        highest.set(v, hi);
        raised = true;
      }
    }
  }
  let merges: string | undefined;
  const twoObjects = new Set<Value>();
  for (const [v, hi] of highest) {
    merges ??= `a phi merges the frame objects at [sp,#${stepped.get(v)}] and [sp,#${hi}] — one value, two objects`;
    twoObjects.add(v);
  }
  // …and the LOWEST FRAME BYTE each surviving value may hold, lowered through the same phis and
  // moves: an object's own address is its offset, a phi the least of what it carries, a move by a
  // constant `k` its pointer's floor plus (`add`) or less (`sub`) `k`. A runtime index sum, a move by
  // a runtime value, and a cycle that keeps lowering it (a step down) have none: -Infinity. A
  // shortest path uses no cycle, so a value still lowering after `stepped.size` rounds is on or past
  // a step down.
  const floor = new Map<Value, number>();
  const floorOf = (a: Value): number => floor.get(a) ?? exactOf(a) ?? (stepped.has(a) ? Infinity : -Infinity);
  const nextFloor = (v: Value): number => {
    const d = defOf.get(v);
    if (d === undefined) {
      return Math.min(...incoming.get(v)!.map(floorOf));
    }
    const { from, by } = moved(d)!;
    const k = constOf(by);
    return k === undefined ? -Infinity : floorOf(from) + (d.opcode === 'add' ? k : -k);
  };
  for (let round = 0, lowered = true; lowered; round++) {
    lowered = false;
    for (const v of stepped.keys()) {
      const n = nextFloor(v);
      if (n < floorOf(v)) {
        floor.set(v, round > stepped.size ? -Infinity : n);
        lowered = true;
      }
    }
  }
  return { stepped, merges, twoObjects, floor };
}

/** One fixed-offset access at an object's own address. */
interface FrameAccess {
  readonly width: number;
  readonly signed: boolean;
  readonly isLoad: boolean;
}

/** A load or store judged an access to the object at `off`, and the address value it reaches the
 *  object through: a capture, or a phi that carries one — for a runtime index, the indexed one,
 *  and then `index` is the access as `FrameUses.indexed` records it. Without `index` the access
 *  is at its own displacement from `through`. */
interface FrameAccessOp {
  readonly off: number;
  readonly through: Value;
  readonly index?: IndexedAccess;
}

/** THE FRAME BYTES `[lo, hi)` ONE USE MAY TOUCH, or `null` where nothing bounds it, which is every
 *  byte: a runtime index's reach (`FrameUses.indexed`) and an escape's extent
 *  (`FrameUses.escapeExtents`) are each one. */
type FrameReach = { readonly lo: number; readonly hi: number } | null;

/** Whether a use reaching `r` may touch any of the `width` bytes at `lo`: every byte where
 *  nothing bounds it. */
function mayTouch(r: FrameReach, lo: number, width: number): boolean {
  return r === null || overlaps(lo, width, r.lo, r.hi - r.lo);
}

/** Whether two reaches may share a byte. */
function mayShare(a: FrameReach, b: FrameReach): boolean {
  return b === null || mayTouch(a, b.lo, b.hi - b.lo);
}

/** One reach through the frame, with the object whose address it starts from (`owner`), what
 *  makes it (`by`: an escape of that address, or a runtime index into it), `into` where it is
 *  a bounded block copy that WRITES the bytes (the address is its destination), and `read` where
 *  it is a runtime index that only reads them, the value it loads (`IndexedAccess`). */
interface OwnedReach {
  readonly owner: number;
  readonly by: 'escape' | 'index';
  readonly reach: FrameReach;
  readonly into: boolean;
  readonly read: Value | null;
}

/** EVERY REACH THROUGH THE FRAME, the one list the split of the one object (`provenParts`) and
 *  the words handed back to the slot model (`reliftRange`) read: each escape's extent, and each
 *  runtime-indexed access's reach. */
function frameReaches(uses: FrameUses): OwnedReach[] {
  return [
    ...[...uses.escapeExtents].flatMap(([owner, extents]) =>
      extents.map((e): OwnedReach => ({
        owner,
        by: 'escape',
        reach: e === null ? null : { lo: e.lo, hi: e.hi },
        into: e?.into === true,
        read: null,
      })),
    ),
    ...[...uses.indexed].flatMap(([owner, accesses]) =>
      accesses.map((x): OwnedReach => ({ owner, by: 'index', reach: x.reach, into: false, read: x.read })),
    ),
  ];
}

/** Where a bounded block copy writes into the frame: the start of each copy's destination. */
function copyStarts(reaches: readonly OwnedReach[]): Set<number> {
  return new Set(reaches.flatMap((r) => (r.into && r.reach !== null ? [r.reach.lo] : [])));
}

/** One access through a runtime index: its width and signedness, the bytes it may touch, and
 *  the value it loads where it is a load (`read`), which writes none of them. */
interface IndexedAccess {
  readonly width: number;
  readonly signed: boolean;
  readonly reach: FrameReach;
  readonly read: Value | null;
}

/** Every use of every frame object, by offset — what each later stage reads. Each field is
 *  declared, with the question it answers, where `classifyFrameUses` builds it. */
interface FrameUses {
  readonly accesses: ReadonlyMap<number, readonly FrameAccess[]>;
  readonly accessOps: ReadonlyMap<Op, FrameAccessOp>;
  readonly escaped: ReadonlySet<number>;
  readonly sourceStores: ReadonlyMap<number, readonly { readonly op: Op; readonly sink: number }[]>;
  readonly calleeReads: ReadonlyMap<number, { readonly lo: number; readonly hi: number }>;
  readonly filledFrom: ReadonlySet<number>;
  readonly passedToCallee: ReadonlySet<number>;
  readonly passedToWriter: ReadonlySet<number>;
  readonly published: ReadonlySet<number>;
  /** the captures stored into a self-held slot (`selfHeldSlots`), which publish nothing */
  readonly spilledInto: ReadonlySet<number>;
  readonly publishedOutward: ReadonlySet<number>;
  readonly publishedToWriter: ReadonlySet<number>;
  readonly arg0Callees: ReadonlyMap<number, ReadonlySet<string | null>>;
  readonly returnTemps: ReadonlyMap<number, readonly Op[]>;
  /** the calls each object is passed to BY VALUE (`foldByValueArgs`), with the struct each passes */
  readonly byValueReads: ReadonlyMap<number, readonly { readonly op: Op; readonly type: IrType }[]>;
  readonly useCount: ReadonlyMap<number, number>;
  /** every runtime-indexed access of each object, with the frame bytes `[lo, hi)` it may touch
   *  (`reach`, `indexedAccess`), or `null` where nothing bounds the index */
  readonly indexed: ReadonlyMap<number, readonly IndexedAccess[]>;
  readonly members: readonly { readonly at: number; readonly width: number }[];
  readonly memberRefusal: string | undefined;
  /** every escape of each object's address, as the frame bytes it may reach: `[lo, hi)` where a
   *  literal-count block copy proves them (`boundedCopy`), `null` where nothing does, and `into`
   *  where the copy WRITES them (the address is its destination, not its source). Only the split
   *  of the one object reads this (`provenParts`); the escape windows keep the copy as an
   *  unbounded writer, which is what puts that one object on offer at all (`chooseFrameModel`). */
  readonly escapeExtents: ReadonlyMap<
    number,
    readonly ({ readonly lo: number; readonly hi: number; readonly into: boolean } | null)[]
  >;
  readonly fixed: readonly {
    readonly op: Op;
    readonly at: number;
    readonly width: number;
    readonly isLoad: boolean;
    readonly frameOnly: boolean;
  }[];
}

/** Did the address at `off` reach something that may write the frame back: a callee that is not a
 *  bounded block transfer reading through it, or memory a writer may hold. */
function mayWrite(uses: FrameUses, off: number): boolean {
  return uses.passedToWriter.has(off) || uses.publishedToWriter.has(off);
}

/** Judges every use of a tainted value, against the object it names. */
function classifyFrameUses({
  irBlocks,
  objects,
  flow: { taint, frameOnEveryPath, stepped, merges, merged },
  facts,
  splitRefusal,
  oneObject,
  spillStores = new Set(),
  target,
  fail,
}: {
  irBlocks: readonly Block[];
  objects: ReadonlyMap<number, readonly Op[]>;
  flow: AddressFlow;
  facts: FrameAddressFacts;
  splitRefusal: ReadonlyMap<Value, string>;
  oneObject: FrameRange | undefined;
  /** the stores that spill a capture into a self-held slot (`selfHeldSlots`): the value each
   *  stores is no escape, since only this function's reloads of the slot read it */
  spillStores?: ReadonlySet<Op>;
  target: TargetDescription;
  fail: Refuse;
}): FrameUses {
  const { defOf } = facts;
  const accesses = new Map<number, FrameAccess[]>();
  // …and every load and store judged an access, by the object it reaches: through a capture, a
  // phi that carries one, or a runtime index into one. A later stage that rewrites or qualifies
  // "the accesses to the object" reads this list rather than recognizing them again, since a
  // narrower recognizer misses exactly the phi-carried ones `taint` admits.
  const accessOps = new Map<Op, FrameAccessOp>();
  // TWO QUESTIONS, not one. `escaped` asks whether the address LEFT the function, in the order the
  // escapes were found — the order windows and refusals are read in. Whether it reached something
  // that could write the frame BACK — what every "a callee may write any frame offset" refusal
  // rests on — is `mayWrite`, read off the splits below. A store into a device's SOURCE register
  // answers yes to the first and no to the second: the hardware reads the object, and the
  // DMA-fill idiom this capability was built for (`vu16 tmp; DmaSet(n, &tmp, …)`) is exactly
  // that shape.
  const escaped = new Set<number>();
  // …and for the others, the stores that handed the address to a source register, which is
  // where `readWindow` reads how far the device reads
  const sourceStores = new Map<number, { op: Op; sink: number }[]>();
  // …and a CALL that only reads is the same answer: the address handed to a block transfer
  // (`blockTransferCalls`) as its source, with a literal control word, is read `[lo, hi)` from
  // the object and written by nobody. `CPU_FILL`'s `vu32 tmp = v; CpuSet(&tmp, dest, …)` is the
  // shape. A control word this cannot read, or any other argument position, is a callee that
  // may write.
  const calleeReads = new Map<number, { lo: number; hi: number }>();
  // …and of those, the objects a transfer FILLS from — a fixed source, the `tmp` of every fill
  // macro — which the `volatile` stamp keys on beside `published`
  const filledFrom = new Set<number>();
  // …and the two escapes SPLIT, because each decides something the other does not.
  // `passedToCallee` is the address handed to a callee as an argument — the one escape whose
  // writer this frontend can name, which is what the struct-return premise re-check rests on, and
  // what tells a refusal message which escape it is talking about. `published` is the address
  // WRITTEN TO MEMORY, how the DMA idiom hands the object to hardware, and what `volatile` at the
  // stamp keys on. Reading either off `escaped` gets the other one wrong.
  const passedToCallee = new Set<number>();
  // …and of those, the callees that may WRITE through it: every one but a bounded block transfer
  // reading its source (`calleeReads`), which names no writer
  const passedToWriter = new Set<number>();
  const published = new Set<number>();
  // …and apart from it, the captures spilled into a self-held slot: stored, read back only here
  const spilledInto = new Set<number>();
  // …and `published` SPLITS AGAIN, because it answers two questions of different strengths and
  // the weaker one may not be read as the stronger. "Did the address reach memory at all" is
  // what `volatile` keys on: a halfword of it written anywhere is still a write this function
  // does not own, and the qualifier has to survive it. "Did the address reach memory OUTSIDE
  // this frame, whole" is what the licence is re-proven against (`recheckWholeFramePremise`), and
  // it is strictly narrower — a store back into the object's own bytes publishes the address to
  // nobody, and half an address is not the address. The pre-lift scan that grants the licence
  // (`frameBasePublishedToMemory`) admits exactly the narrow one, so the re-proof must too: an
  // audit that re-proves a WEAKER premise than the licence it audits is not a containment, it
  // is a second, wider door into the same acceptance.
  const publishedOutward = new Set<number>();
  // …and the third question `published` answers, of what HOLDS the address it wrote: anything but
  // a device's read-only source register (`facts.readsThrough`) may write through it — an
  // interrupt reading a global, a device writing its destination — at any point in this function,
  // so a re-read of the object is a read the recompile must make too.
  const publishedToWriter = new Set<number>();
  // …and WHICH CALLEE took it at ARGUMENT 0, because that is the one position a hidden
  // struct-return pointer can occupy and that callee's declared RETURN TYPE is the one fact that
  // tells an out-parameter from one. A `call`'s operand index IS the argument index here (the
  // `bl` arm reads r0..r<argc-1> in order), so an address that appears in no entry of this map
  // was handed over at r1 or above every time — an argument the source wrote. `null` is the
  // narrowing of an unstamped `target` attr — the `bl`/`blx` lowering always stamps one — and
  // reads as a callee nothing can be declared about, so it refuses.
  const arg0Callees = new Map<number, Set<string | null>>();
  // …except where the call's own declaration says argument 0 IS the hidden pointer (the frontend
  // stamps `sret` on a call to a callee declared to return a struct through memory): that object
  // is the callee's return storage, a local of the declared type. `useCount` counts every use of
  // each object, so a return temp this function does anything else with is told apart.
  const returnTemps = new Map<number, Op[]>();
  // …and a call's operand its lowering passes BY VALUE (`foldByValueArgs`) is no escape: the
  // callee receives a copy of the whole struct, so it is a read of the object's bytes at the call
  const byValueReads = new Map<number, { op: Op; type: IrType }[]>();
  const useCount = new Map<number, number>();
  // The accesses through a runtime-indexed address, per object — kept apart from `accesses`,
  // which types the object at its own offset: `a[i]` says what one ELEMENT is, not what sits at
  // `a`.
  const indexed = new Map<number, IndexedAccess[]>();
  for (const off of objects.keys()) {
    accesses.set(off, []);
  }
  // …and with `oneObject`, every fixed-offset access as the frame bytes it touches, since then an
  // access at [+k] through a capture is a member of the one object rather than a second object
  const members: { at: number; width: number }[] = [];
  // …and without it, the first such access, which the per-object model refuses once the model is
  // chosen (`chooseFrameModel`) — save one of a call's return storage or of a struct passed by
  // value, whose members are the struct's declared ones (`objectShapes`)
  const memberRefusals: [number, string][] = [];
  const escapeExtents = new Map<number, ({ lo: number; hi: number; into: boolean } | null)[]>();
  // …and every value something reads, since a copy whose returned destination is read hands the
  // address on to a use nothing here follows
  const readValues = new Set<Value>(
    irBlocks.flatMap((b) => b.ops.flatMap((op) => [...op.operands, ...(op.successors ?? []).flatMap((sx) => sx.args)])),
  );
  // …and in either model, every fixed-offset access as the op that makes it, the frame bytes it
  // touches, whether it reads them, and whether its address is this frame's on every path — what
  // `storedNeverRead` asks of a frame that makes a call
  const fixed: { op: Op; at: number; width: number; isLoad: boolean; frameOnly: boolean }[] = [];
  const scalar = (kind: string, op: Op, off: number, v: Value): void => {
    fixed.push({
      op,
      at: off + (op.attrs.off as number),
      width: op.attrs.width as number,
      isLoad: kind === 'load',
      frameOnly: frameOnEveryPath.has(v),
    });
    if (oneObject !== undefined) {
      members.push({ at: off + (op.attrs.off as number), width: op.attrs.width as number });
      return;
    }
    if ((op.attrs.off as number) !== 0) {
      memberRefusals.push([
        off,
        `a ${kind} at [+${op.attrs.off}] through the captured address — ` +
          (splitRefusal.get(v) ?? 'only a scalar at the captured address is modelled'),
      ]);
    }
  };
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      for (const [idx, v] of op.operands.entries()) {
        const off = stepped.get(v) ?? taint.get(v);
        if (off === undefined) {
          continue;
        }
        useCount.set(off, (useCount.get(off) ?? 0) + 1);
        if (stepped.has(v)) {
          steppedUse(
            op,
            idx,
            { off, through: v },
            { indexed, accessOps },
            stepped,
            merged.has(v) ? merges : undefined,
            fail,
          );
          continue;
        }
        // a value that may hold either of two objects, or a pointer from outside the frame
        if (merged.has(v) && merges !== undefined) {
          fail(merges);
        }
        if (op.opcode === 'load' && idx === 0) {
          scalar('load', op, off, v);
          accessOps.set(op, { off, through: v });
          accesses.get(off)!.push({
            width: op.attrs.width as number,
            signed: (op.attrs.signed as boolean) ?? false,
            isLoad: true,
          });
          continue;
        }
        if (op.opcode === 'store' && idx === 0) {
          scalar('store', op, off, v);
          accessOps.set(op, { off, through: v });
          accesses.get(off)!.push({ width: op.attrs.width as number, signed: false, isLoad: false });
          continue;
        }
        if (byValueOperands(op).some((b) => b.at === idx)) {
          // the fold types the operand a pointer to the struct passed (call-plan.ts `foldByValueArgs`)
          const type = v.type.kind === 'ptr' ? v.type.to : undefined;
          if (type?.kind !== 'struct' || type.size === undefined) {
            throw new Error(`internal: a by-value operand of a call to '${calleeName(op)}' has no declared struct`);
          }
          (byValueReads.get(off) ?? byValueReads.set(off, []).get(off)!).push({ op, type });
          fixed.push({ op, at: off, width: type.size, isLoad: true, frameOnly: frameOnEveryPath.has(v) });
          continue;
        }
        if (op.opcode === 'store' && idx === 1 && spillStores.has(op)) {
          spilledInto.add(off);
          continue;
        }
        if ((op.opcode === 'store' && idx === 1) || op.opcode === 'call') {
          escaped.add(off); // the address ESCAPES as a value — the point of the capability
          const copied = op.opcode === 'call' ? boundedCopy(op, idx, facts, readValues) : undefined;
          (escapeExtents.get(off) ?? escapeExtents.set(off, []).get(off)!).push(
            copied === undefined ? null : { lo: off + copied.lo, hi: off + copied.hi, into: copied.into },
          );
          const handedTo = op.opcode === 'store' ? facts.readsThrough(op) : [];
          const read = op.opcode === 'call' ? transferRead(op, idx, off, target, facts) : undefined;
          if (read !== undefined) {
            const had = calleeReads.get(off) ?? read;
            calleeReads.set(off, { lo: Math.min(had.lo, read.lo), hi: Math.max(had.hi, read.hi) });
            if (read.fill) {
              filledFrom.add(off);
            }
          } else if (handedTo.length === 0) {
            if (op.opcode === 'store') {
              publishedToWriter.add(off);
            }
          } else {
            const stores = sourceStores.get(off) ?? sourceStores.set(off, []).get(off)!;
            handedTo.forEach((sink) => stores.push({ op, sink }));
          }
          if (op.opcode === 'call') {
            passedToCallee.add(off);
            if (read === undefined) {
              passedToWriter.add(off);
            }
            if (idx === 0 && op.attrs.sret === true) {
              (returnTemps.get(off) ?? returnTemps.set(off, []).get(off)!).push(op);
            } else if (idx === 0) {
              const t = op.attrs.target;
              const cs = arg0Callees.get(off) ?? new Set<string | null>();
              cs.add(typeof t === 'string' ? t : null);
              arg0Callees.set(off, cs);
            }
          } else {
            published.add(off); // written to memory — the DMA idiom's `*dmaReg = &tmp`
            // The licence's two conditions, asked of the IR: the WHOLE address (a word), and a
            // destination that is not this frame. `taint` answers the second exactly — it holds
            // every value that may carry one of this function's frame addresses, which is both
            // spellings the pre-lift scan excludes by name (`str rS, [sp]` and a store through
            // another held capture, since at a one-word frame [sp,#0] IS the object).
            if ((op.attrs.width as number) === 4 && taint.get(op.operands[0]) === undefined) {
              publishedOutward.add(off);
            }
          }
          continue;
        }
        // A RUNTIME INDEX into the object: `mov r1, sp / add r0, r1, r4 / ldrb r0, [r0]` is
        // agbcc's `a[i]` on a `u8 a[n]` local. The sum names no fixed offset, so it is not a
        // capture of its own; what it may do is judged here, whole, and the object it indexes is
        // judged with the rest (`objectShapes`).
        const other = op.opcode === 'add' && op.operands.length === 2 ? op.operands[1 - idx] : undefined;
        if (other !== undefined && taint.get(other) === undefined && defOf.get(other)?.opcode !== 'const') {
          indexedAccess(
            irBlocks,
            { indexed, accessOps },
            { off, through: v },
            { sum: op.results[0], range: facts.addressRangeOf(other, blk, 'narrowest') },
            { constOf: facts.constOf, stepped },
            fail,
          );
          continue;
        }
        // A CONSTANT move left after the fold (`foldMovedCaptures`) moves a capture a phi carried.
        // When the phi also carries a pointer from outside the frame — `if (!info) info = &local;
        // info->x` — the missing capability is that merge, not a walk through the frame.
        if (other !== undefined && defOf.get(other)?.opcode === 'const' && !frameOnEveryPath.has(v)) {
          fail(
            `the captured address at [sp,#${off}) reaches a phi that merges it with a pointer from outside the ` +
              'frame, and is then moved by a constant — a field of what may or may not be a local is not modelled',
          );
        }
        // …and when every value the phi carries is this frame's, it is a pointer stepped through
        // the frame, which names a different object on each trip.
        if (other !== undefined && defOf.get(other)?.opcode === 'const') {
          fail(
            `the captured address at [sp,#${off}) reaches a phi and is then moved by a constant — ` +
              'a pointer stepped through the frame names no one object',
          );
        }
        fail(`the captured address flows into \`${op.opcode}\` — not an access, an escape, or a phi`);
      }
    }
  }
  return {
    accesses,
    accessOps,
    escaped,
    sourceStores,
    calleeReads,
    filledFrom,
    passedToCallee,
    passedToWriter,
    published,
    spilledInto,
    publishedOutward,
    publishedToWriter,
    arg0Callees,
    returnTemps,
    byValueReads,
    useCount,
    indexed,
    members,
    memberRefusal: memberRefusals.find(([off]) => !returnTemps.has(off) && !byValueReads.has(off))?.[1],
    escapeExtents,
    fixed,
  };
}

// The bytes, relative to the address at operand `idx`, that a call of a standard block copy with
// a literal, positive count reaches through it, and whether it writes them (`idx` is its
// destination) — or `undefined` for any other callee, operand or count, which this does not
// bound, and for a copy whose result (`memcpy` returns its destination) anything in `read` uses.
function boundedCopy(
  op: Op,
  idx: number,
  facts: LiteralAddresses,
  read: ReadonlySet<Value>,
): { lo: number; hi: number; into: boolean } | undefined {
  const roles = blockCopyRoles(op.attrs.target);
  if (
    roles === undefined ||
    (idx !== roles.dst && idx !== roles.src) ||
    op.operands.length <= roles.n ||
    op.results.some((r) => read.has(r))
  ) {
    return undefined;
  }
  const n = facts.constOf(op.operands[roles.n]);
  return n !== undefined && Number.isInteger(n) && n > 0 ? { lo: 0, hi: n, into: idx === roles.dst } : undefined;
}

// The bytes a block transfer that took the address at `idx` reads, when `idx` is its source and
// its control word is a literal.
function transferRead(
  op: Op,
  idx: number,
  off: number,
  target: TargetDescription,
  facts: LiteralAddresses,
): { lo: number; hi: number; fill: boolean } | undefined {
  const callee = op.attrs.target;
  const calls = target.capabilities.blockTransferCalls;
  const call = typeof callee === 'string' && calls && Object.hasOwn(calls, callee) ? calls[callee] : undefined;
  const control = call === undefined || idx !== call.source ? undefined : op.operands[call.control];
  const word = control === undefined ? undefined : facts.constOf(control);
  if (call === undefined || word === undefined) {
    return undefined;
  }
  const read = blockTransferRead(call, word);
  return { ...sourceReach(read, off), fill: read.walk === 'fixed' };
}

// Records every access through `sum`, a runtime index into the object at `off`.
//
// A SUM MOVED BY A LITERAL IS THE SAME INDEX, DISPLACED. Thumb has no `ldrsb`/`ldrsh` with an
// immediate, so agbcc loads the whole displacement into a register (thumb.md:411-505, `mov %0,%2 ;
// ldrs[bh] %0,[%1,%0]`) and the frontend lowers that register-offset load as `add` + load@0:
// `add r0, r1, r4 / mov r1, #0x0 / ldrsb r1, [r0, r1]` is `a[i]` on an `s8 a[n]` local. So the
// uses of an `add` of the sum and a `const` are judged at that displacement. One `add` deep: agbcc
// emits one `mov` per load, and no other compiler emits a literal index register. Only
// displacement 0 is the indexed element. A nonzero `const` on a sum whose base is a capture never
// arrives here: `foldMovedCaptures` has already moved the index to the object at the sum, which is
// what agbcc's `mov r0, sp / add r0, r0, r4 / add r0, #0x4` is (an array above the outgoing word),
// and what `mov r1, #0x3 / ldrsb r1, [r0, r1]` and a load's own displacement, `ldrb r0, [r0,
// #0x1]` (a field of an element struct, or `a[i + 1]`), reach. What is left nonzero — a constant
// computed rather than loaded as a `const`, a literal or a displacement on an index into a capture
// a phi carries, or a displacement on top of the zero literal, which no compiler emits — refuses
// naming the displacement.
//
// The element is judged here and left where the register put it, so it is spelled with the
// literal: `*(s16 *)((u32)sp0 + (a0 << 1) + 0)`. Re-pointing it at the sum spells
// `((s16 *)sp0)[a0]`, an index through a cast on the `u8` storage (`objectShapes`), which agbcc
// compiles to `add r4, r4, sp` and the source's `mov r1, sp / add r0, r1, r4` does not: the `u16`
// twin `((u16 *)sp0)[a0]` misses the same way. Left raw, the access compiles to the source's
// bytes with or without the `+ 0`.
//
// WHAT IT MAY REACH is the object's offset plus every value the index may hold (`range`, ir/bits.ts
// `stridedRange`, asked at the sum's block): a mask, a zero-fill shift, an unsigned narrow load or a
// `zext` — by its width, or by its operand's range where that is narrower (`(u8)k` of a counter in
// [0, 7]); a compare on the way to the access (`if (i < 8) a[i]`); a loop counter its latch bounds,
// by induction where the latch bounds one side; and linear forms of them. The range is widened by
// the access's width — the stride is dropped, so the bytes are a superset of the ones reached.
// Every element is at displacement 0 from the sum (above), so the address is exactly the capture
// plus the index. An index nothing bounds, or one whose sum could wrap past the top of the address
// space back below the object, reaches every byte (`null`).
function indexedAccess(
  irBlocks: readonly Block[],
  { indexed, accessOps }: { indexed: Map<number, IndexedAccess[]>; accessOps: Map<Op, FrameAccessOp> },
  object: FrameAccessOp,
  { sum, range }: { sum: Value; range: StridedRange | undefined },
  { constOf, stepped }: { constOf: (v: Value) => number | undefined; stepped: ReadonlyMap<Value, number> },
  fail: Refuse,
): void {
  const { off } = object;
  const got = indexed.get(off) ?? indexed.set(off, []).get(off)!;
  const reach = (width: number): FrameReach => {
    const starts = range === undefined ? null : displaced(range, off, width);
    return starts === null ? null : { lo: starts.lo, hi: starts.hi + width };
  };
  const judge = (at: Value, by: number): void => {
    for (const blk of irBlocks) {
      for (const op of blk.ops) {
        // …save the start of a pointer stepped from the indexed element (`steppedPointers`), whose
        // own accesses are judged where it is used. A phi that also carries a lower object is
        // stepped from that one, and is the merge only the one object declares (`merges`)
        const roles = [
          ...op.operands.flatMap((v, i) => (v === at ? [i] : [])),
          ...(op.successors ?? []).flatMap((s) =>
            s.args.some((a, i) => a === at && !(by === 0 && (stepped.get(s.block.params[i]) ?? Infinity) <= off))
              ? [-1]
              : [],
          ),
        ];
        for (const i of roles) {
          if (i >= 0 && by === 0 && op.results.length === 1 && stepped.get(op.results[0]) === off) {
            continue;
          }
          const k =
            at === sum && op.opcode === 'add' && op.operands.length === 2 && i >= 0
              ? constOf(op.operands[1 - i])
              : undefined;
          if (k !== undefined) {
            judge(op.results[0], k);
            continue;
          }
          const access = (op.opcode === 'load' || op.opcode === 'store') && i === 0;
          if (!access) {
            fail(
              `a runtime index into the object at [sp,#${off}) flows into \`${i === -1 ? 'a phi' : op.opcode}\` — ` +
                'only a load or store at the indexed address is modelled',
            );
          }
          const at0 = (by + (op.attrs.off as number)) | 0;
          if (at0 !== 0) {
            fail(
              `a runtime index into the object at [sp,#${off}) is accessed at displacement ${at0} from the indexed element — ` +
                'only a load or store at the indexed address is modelled',
            );
          }
          const width = op.attrs.width as number;
          const index = {
            width,
            signed: op.opcode === 'load' && op.attrs.signed === true,
            reach: reach(width),
            read: op.opcode === 'load' ? op.results[0] : null,
          };
          got.push(index);
          accessOps.set(op, { ...object, index });
        }
      }
    }
  };
  judge(sum, 0);
}

/** One use of a pointer stepped through the frame object at `off` (`steppedPointers`): a load or
 *  store through it, at any displacement, is a runtime-indexed access whose reach nothing bounds; a
 *  move of it is another such pointer, judged where it is used. Anything else — an escape, a
 *  compare — is not modelled, and a value over two objects (`merges`) refuses as that merge. */
function steppedUse(
  op: Op,
  idx: number,
  object: FrameAccessOp,
  { indexed, accessOps }: { indexed: Map<number, IndexedAccess[]>; accessOps: Map<Op, FrameAccessOp> },
  stepped: ReadonlyMap<Value, number>,
  merges: string | undefined,
  fail: Refuse,
): void {
  if ((op.opcode === 'load' || op.opcode === 'store') && idx === 0) {
    const width = op.attrs.width as number;
    const index = {
      width,
      signed: op.opcode === 'load' && op.attrs.signed === true,
      reach: null,
      read: op.opcode === 'load' ? op.results[0] : null,
    };
    (indexed.get(object.off) ?? indexed.set(object.off, []).get(object.off)!).push(index);
    accessOps.set(op, { ...object, index });
    return;
  }
  if (op.results.length === 1 && stepped.get(op.results[0]) === object.off) {
    return;
  }
  if (merges !== undefined) {
    fail(merges);
  }
  fail(
    `a pointer stepped through the frame from the object at [sp,#${object.off}) flows into ` +
      `\`${op.opcode}\`${op.opcode === 'store' || op.opcode === 'call' ? ' as a value' : ''} — ` +
      'only a load or store through it is modelled',
  );
}

/** Why two access types on one byte refuse, as every refusal of it words it. THE RULE IS AGBCC'S
 *  AND IS HELD ON EVERY TARGET: agbcc at -O2 serves a read of one type past a store of the other
 *  (`indexedWidth` has the compiled cases), while IDO 7.1, KMC gcc and gcc 2.7.2 reload past every such
 *  store, so on MIPS it is only more cautious than it has to be. The text names no compiler of the
 *  input, since the audit is handed none. */
const STALE_ACROSS_TYPES =
  'and type-based alias analysis can let a read of one type pass a store of the other (agbcc at -O2 does, ' +
  'and the audit refuses it on every target) — a cast spelling could read stale';

/** The one width wider than a byte that runtime-indexed accesses take, or why there is not one.
 *
 *  A runtime index names no byte, so its access type must agree with every access it may reach,
 *  and "agree" is what stops agbcc reordering two of them. At -O2 it runs type-based alias
 *  analysis (toplev.c:3616), and `c_get_alias_set` (c-common.c:1892-2005) gives an integer type
 *  and its unsigned twin one set, a character type set 0 (conflicting with every set), a
 *  member access its member's type's set, and any other type — a pointer included — a new set.
 *  Compiled at the corpus's flags, `k(sp0); ((int *)sp0)[i] = 1; ((T *)sp0)[j] = 0; return
 *  ((int *)sp0)[i];` reloads the word for T = int, unsigned int and unsigned char, and returns the
 *  stale 1 for T = unsigned short, void * and long.
 *
 *  So ONE WIDTH IS ONE SET only while every access of that width READS AT one integer type or its
 *  twin: a cast on the storage to `s32`/`u32` (`int`/`unsigned int` in every agbcc project), or a
 *  member of an element struct (raise/struct-arrays) whose FIELD is such an integer — never the pointer an element
 *  may hold. `/ptr-field`'s `over-local-storage` gate keeps such a field an integer, and contracts.ts
 *  `assertLocalStorageStaysInteger` holds every respelled tree to it. The storage stays
 *  `u8 name[n]` whatever the width. */
function indexedWidth(accesses: readonly { readonly width: number }[]): {
  width: number | null;
  refusal: string | null;
} {
  const widths = [...new Set(accesses.map((x) => x.width))].filter((w) => w !== 1);
  return {
    width: widths[0] ?? null,
    refusal: widths.length > 1 ? `accesses ${widths.join(' and ')} bytes wide, ${STALE_ACROSS_TYPES}` : null,
  };
}

/** The bytes an escape may reach, `[lo, hi)` from the object's own offset, and how it reads them
 *  as a refusal words it. */
interface ReadWindow {
  readonly lo: number;
  readonly hi: number;
  readonly why: string;
  /** bounded only because a store through a computed pointer provably misses the control
   *  halfword (`misses`): without that proof the read is unbounded, and the one-object answer
   *  that held it then stays on offer (`chooseFrameModel`) */
  readonly sparedByMiss?: true;
}

/** Each op's block and index, over the IR as the classification judged it. */
function opPositions(irBlocks: readonly Block[]): Map<Op, { blk: Block; i: number }> {
  const at = new Map<Op, { blk: Block; i: number }>();
  for (const blk of irBlocks) {
    blk.ops.forEach((op, i) => at.set(op, { blk, i }));
  }
  return at;
}

/** The read window of every escaped object, in the order the classification found the escapes. */
function escapeWindows(
  irBlocks: readonly Block[],
  uses: FrameUses,
  flow: AddressFlow,
  facts: FrameAddressFacts,
  target: TargetDescription,
): Map<number, ReadWindow> {
  const at = opPositions(irBlocks);
  return new Map([...uses.escaped].map((off) => [off, readWindow(off, { at, uses, flow, facts, target })] as const));
}

const unbounded = (why: string): ReadWindow => ({ lo: -Infinity, hi: Infinity, why });

/** THE BYTES AN ESCAPE MAY REACH, as `[lo, hi)` relative to the object's own offset. Anything
 *  that may write, and anything this cannot bound, reaches the whole frame — save a callee
 *  handed only its own return storage, which writes the struct it returns (`returnTemps`). A
 *  device that only reads is bounded by its channel's control halfword (`readSourceControl`),
 *  per TRANSFER: the device reads the object on every arm of the channel from the store that
 *  handed it the address until a later word store to the same source register replaces it, so
 *  the control stores that bound it are the ones reachable in between. Each has to be a literal
 *  the target decodes. A store through a pointer this cannot resolve — one that is this frame's
 *  on only some paths included (`frameOnEveryPath`) — may BE the control halfword, so it leaves
 *  the read unbounded; so does a transfer never armed here at all. A store whose every address
 *  misses that halfword (`misses`) is not such a store. An unbounded device read says which of
 *  those it met (`why`): each is a different capability to build. A block transfer
 *  that took the address as its source adds the bytes its control word reads (`calleeReads`).
 *
 *  A NAMED SYMBOL PLUS A CONSTANT IS RESOLVED WHERE THE SYMBOL MAP PLACES THE NAME, and then
 *  exactly, by the overlap test below. agbcc's alias model never lets a C identifier plus a
 *  constant meet a literal address (alias.c:812-819, 1064-1068), but nothing in the asm says a
 *  name is a C identifier: a disassembly spells an I/O register the way it spells a global
 *  (`.word REG_VCOUNT`). So a name the map does not place is an unresolved pointer here.
 *
 *  THE PREMISE, stated once and not checkable from one function: a callee or an interrupt
 *  handler arms only a transfer it set up itself, source register first. So a call on the path
 *  does not unbound the read, and neither does an interrupt at any instruction: whatever re-arms
 *  the channel with this frame's address still in the source register is this function's own
 *  store, and the walk sees every one of those. */
function readWindow(
  off: number,
  {
    at,
    uses,
    flow,
    facts,
    target,
  }: {
    at: ReadonlyMap<Op, { blk: Block; i: number }>;
    uses: FrameUses;
    flow: AddressFlow;
    facts: FrameAddressFacts;
    target: TargetDescription;
  },
): ReadWindow {
  // a callee handed only its own return storage writes the struct it returns and nothing else —
  // and this function's own reads of it hand the address to nobody
  const temps = uses.returnTemps.get(off);
  const reads = uses.accesses.get(off)?.filter((a) => a.isLoad).length ?? 0;
  if (temps !== undefined && uses.useCount.get(off) === temps.length + reads) {
    return { lo: 0, hi: returnedSize(temps[0]), why: 'that returns its struct into it' };
  }
  const control = target.capabilities.readSourceControl;
  const stores = uses.sourceStores.get(off);
  const called = uses.calleeReads.get(off);
  if (!mayWrite(uses, off) && stores === undefined && called !== undefined) {
    return { lo: called.lo, hi: called.hi, why: 'that reads through it' };
  }
  if (mayWrite(uses, off) || stores === undefined || control === undefined) {
    return unbounded('that reads through it');
  }
  const little = target.capabilities.endianness === 'little';
  const halves: number[] = [];
  let spared = false;
  for (const { op: handed, sink } of stores) {
    const cnt = sink + control.offset;
    let armed = false;
    const entered = new Set<Block>();
    const work: [Block, number][] = [[at.get(handed)!.blk, at.get(handed)!.i + 1]];
    walk: while (work.length > 0) {
      const [blk, from] = work.pop()!;
      for (let i = from; i < blk.ops.length; i++) {
        const op = blk.ops[i];
        if (op.opcode !== 'store') {
          continue;
        }
        const base = facts.literalAddrOf(op.operands[0]);
        if (base === undefined) {
          if (!flow.frameOnEveryPath.has(op.operands[0])) {
            if (!misses(op, facts, cnt, blk)) {
              return unbounded('a later store through an unresolved pointer may re-arm');
            }
            spared = true;
          }
          continue;
        }
        const a = base + (op.attrs.off as number);
        const w = op.attrs.width as number;
        if (a === sink && w === 4) {
          continue walk;
        }
        if (a + w <= cnt || a >= cnt + 2) {
          continue;
        }
        const v = facts.defOf.get(op.operands[1]);
        if (v?.opcode !== 'const' || a > cnt || a + w < cnt + 2) {
          return unbounded('whose control word is not a literal');
        }
        const shift = 8 * (little ? cnt - a : a + w - cnt - 2);
        halves.push(((v.attrs.value as number) >>> shift) & 0xffff);
        armed = true;
      }
      for (const s of blk.ops[blk.ops.length - 1]?.successors ?? []) {
        if (!entered.has(s.block)) {
          entered.add(s.block);
          work.push([s.block, 0]);
        }
      }
    }
    if (!armed) {
      return unbounded('this function never arms');
    }
  }
  let { lo, hi } = called ?? { lo: 0, hi: 0 };
  for (const h of halves) {
    const read = sourceControlRead(control, h);
    if (read === null) {
      return unbounded('whose control word bounds nothing');
    }
    const reach = sourceReach(read, off);
    lo = Math.min(lo, reach.lo);
    hi = Math.max(hi, reach.hi);
  }
  return { lo, hi, why: 'that reads through it', ...(spared ? { sparedByMiss: true as const } : {}) };
}

/** The addresses a strided range moved by `off` may hold, where an access `width` bytes wide at
 *  any of them stays inside one address space — or null where a start could fall below 0 or an
 *  access wrap past 2^32, so no interval names the bytes it touches. What a runtime index into the
 *  frame may reach (`indexedAccess`) and where a computed store may land (`misses`) both read it. */
function displaced(r: StridedRange, off: number, width: number): StridedRange | null {
  const lo = r.lo + off;
  const hi = r.hi + off;
  return lo < 0 || hi + width > 2 ** 32 ? null : { lo, hi, stride: r.stride };
}

/** A store through a computed pointer that provably misses the control halfword at `cnt`: no
 *  address its base may hold (`addressRangeOf`, a strided interval), displaced by the store's own
 *  offset, starts a store whose bytes overlap `[cnt, cnt + 2)`. agbcc's `gEnts[i].f = 1` after a
 *  transfer, `i` a `u8`, writes one byte at `gEnts + 4 + 8 * [0, 255]`, and no `i` makes that the
 *  channel's control register — so it cannot re-arm the channel, and the window stays where the
 *  literal stores put it. The stride decides it where the interval alone cannot: placed at
 *  0x04000000 that span covers 0x040000DE, and still no `i` lands on it. Not "the transfer is
 *  over": an immediate transfer is, but a later store that sets the enable bit again reloads the
 *  source register and reads the frame anew (GBATEK, DMA control bit 15), which is what this
 *  guards against. A store this cannot bound on every value stays an unresolved pointer. */
function misses(op: Op, facts: FrameAddressFacts, cnt: number, blk: Block): boolean {
  const r = facts.addressRangeOf(op.operands[0], blk);
  if (r === undefined) {
    return false;
  }
  const width = op.attrs.width as number;
  const starts = displaced(r, op.attrs.off as number, width);
  if (starts === null) {
    return false;
  }
  const { lo, hi } = starts;
  // the first start at or above the lowest one that overlaps, against the highest that does
  const from = cnt - width + 1;
  const first = from <= lo || r.stride === 0 ? lo : lo + Math.ceil((from - lo) / r.stride) * r.stride;
  return first > Math.min(hi, cnt + 1) || first < from;
}

/** Which model the audit judges the frame in. `refused` is the one mutable fact the audit
 *  carries across stages: set when a shape the per-object model refuses is met while the
 *  one-object answer is on offer, and read by the relift test. */
interface ModelChoice {
  readonly onOffer: boolean;
  /** the escapes whose read is unbounded, or was before `misses` bounded it (`sparedByMiss`) — the
   *  one fact both the offer and the relift test (`answered`) read, so the miss proof moves neither */
  readonly unboundedAt: ReadonlySet<number>;
  refused: boolean;
  /** refuses `why` where it stands, or, with the one-object answer on offer, asks for it instead */
  shapeRefused(why: string): void;
  /** `why`, naming the writer that withheld the one-object answer where one did — for a refusal
   *  that answer would otherwise have taken */
  withheld(why: string): string;
}

/** Why a writer of the frame keeps the one-object answer from holding it, or null. The one object
 *  is every byte of the declared area, so what a holder writes through any address inside it is
 *  bytes one declaration owns, at offsets one array makes adjacent — below them is the outgoing
 *  block and above them the saved registers, neither a local. That is the whole-area argument the
 *  untyped object is sized by, and it holds the same escapes here (`wholeAreaEscapeRefusal`). Not
 *  kept besides is a callee's RETURN STORAGE: the struct it returns through a hidden pointer is its
 *  declared type, not bytes of an array. */
function writerNotKept(uses: FrameUses, returnsWithoutHiddenPointer: (callee: string) => boolean): string | null {
  for (const off of [...uses.escaped].filter((o) => mayWrite(uses, o))) {
    const at = `the captured address at [sp,#${off})`;
    const temp = uses.returnTemps.get(off)?.[0];
    if (temp !== undefined) {
      return `${at} is where \`${temp.attrs.target}\` returns its struct`;
    }
    const why = wholeAreaEscapeRefusal(off, uses, returnsWithoutHiddenPointer);
    if (why !== null) {
      return `${at}: ${why}`;
    }
  }
  return null;
}

/** THE MODEL IS CHOSEN BEFORE ANY SHAPE IS JUDGED. The one-object answer is on offer in two
 *  frames. Where one escape reaches without bound and that answer can hold every writer
 *  (`writerNotKept`) — two out-parameters handed to one callee as readily as a device read. And
 *  where NO ADDRESS ESCAPES AT ALL: then there is no writer and no reader but this function's own
 *  accesses, so keeping every word of the declared area in memory keeps every store and every load
 *  the machine made there, and a spill kept in memory changes no value. That second frame is the
 *  one a by-value struct parameter leaves: agbcc spills its registers word by word (`str r1, [sp]`,
 *  the slot model's) and, Thumb having no sp-relative halfword or byte load, reads its members
 *  through `mov rD, sp` (the object's) — `int f(struct Q { u8 a[9]; } p){ return p.a[1] + p.a[8]; }`,
 *  or a member read signed and unsigned, or the struct copied out a word at a time. The shapes the
 *  per-object model refuses are ones that answer can hold: a member at [+k] through a capture, two
 *  widths or two signednesses at one address, a runtime index, overlapping objects, a second
 *  object beside an untyped one, an object over a slot. So there each of those refusals asks for
 *  that answer instead of declining (`shapeRefused`), and the second audit judges the bytes as one
 *  object by its own rules — two types at one byte are a union there, or refuse. Where the answer
 *  is not on offer, each refuses where it stands.
 *
 *  A frame nothing escapes from can still hold a CALL'S STACK ARGUMENT: agbcc builds one it cannot
 *  place with `str rX, [sp,#k]` through `mov rD, sp` — a by-value struct block-copied with
 *  `ldmia`/`stmia`, a compound literal stored a byte or a halfword at a time — and the address
 *  escapes nowhere. Kept here as a local, in either model, those stores outlive the call that took
 *  them. That is `storedNeverRead`'s to refuse, the stage after this one, and it asks it of every
 *  call, whatever a prototype says. */
function chooseFrameModel({
  oneObject,
  uses,
  merges,
  windows,
  returnsWithoutHiddenPointer,
  fail,
}: {
  oneObject: FrameRange | undefined;
  uses: FrameUses;
  /** why a value holds two objects (`AddressFlow.merges`) */
  merges?: string;
  windows: ReadonlyMap<number, ReadWindow>;
  returnsWithoutHiddenPointer: (callee: string) => boolean;
  fail: Refuse;
}): ModelChoice {
  const unboundedAt = new Set(
    [...windows]
      .filter(([, w]) => (w.lo === -Infinity && w.hi === Infinity) || w.sparedByMiss === true)
      .map(([off]) => off),
  );
  const unbounded = oneObject === undefined && unboundedAt.size > 0;
  const writer = unbounded ? writerNotKept(uses, returnsWithoutHiddenPointer) : null;
  const escapeFree = oneObject === undefined && uses.escaped.size === 0;
  // A struct passed by value is ONE object of its declared type, which the call names whole; the
  // one object is bytes, and a call handed them would pass a pointer.
  const onOffer = uses.byValueReads.size === 0 && ((unbounded && writer === null) || escapeFree);
  const model: ModelChoice = {
    onOffer,
    unboundedAt,
    refused: false,
    shapeRefused: (why) => {
      if (!onOffer) {
        fail(model.withheld(why));
      }
      model.refused = true;
    },
    // A refusal the one-object answer would have taken names the writer that withheld it: the
    // shape alone is one the answer holds, so the shape alone does not say why this declined.
    withheld: (why) => (writer === null ? why : `${why} — and the one object cannot hold every writer: ${writer}`),
  };
  // a pointer that may hold either of two objects names no one of them; the one object holds both
  if (merges !== undefined && oneObject === undefined) {
    model.shapeRefused(merges);
  }
  if (uses.memberRefusal !== undefined) {
    model.shapeRefused(uses.memberRefusal);
  }
  return model;
}

/** A FRAME STORE THAT REACHES A CALL UNREAD, BENEATH EVERY WORD PROVEN A LOCAL, MAY BE THAT
 *  CALL'S STACK ARGUMENT — refuse. agbcc builds an argument it cannot place with `str rX, [sp,#k]`
 *  IN PLACE through a capture: a by-value struct is `mov rD, sp` + `stmia`, a compound literal is
 *  `strb`/`strh` through `mov rD, sp` moved by `add rD, #k`. The stack-argument analysis
 *  (stackargs.ts) sees `[sp,#k]` slot stores alone, so it never weighs these, and no prototype
 *  bounds them: a callee no prototype states counts argument registers alone, and a stated list is
 *  a LOWER bound on the words a call takes — a variadic callee's list is a prefix, and DWARF's
 *  `symbolPrototype` drops the `...`. Whatever model then holds the bytes, a local per capture or
 *  the one object, keeps the stores and the call loses its stack words:
 *  `th(1, 2, 3, 4, (struct S){{x, y}})` lifts as `th(1, 2, 3, 4)`. So this asks EVERY call.
 *
 *  A store is asked when it reaches a call PENDING — on some path from it to the call nothing loads
 *  a byte it wrote, and on EVERY path from the entry some byte of it is written by such a store and
 *  not loaded since — since a word the callee takes is one the caller wrote for it on every path
 *  to the call and did not read back. A store through a pointer that is the
 *  frame's on only some paths (`*(p ? p : &local) = x`) is not asked: it is not a store the
 *  outgoing block alone can own. Nor is a store a runtime index or an escaped address reaches from
 *  an object at or below it: whoever that hands the bytes to may read them.
 *
 *  AND ONLY A STORE BENEATH THE LOADED-WORD BOUND. Under `localsAboveOutgoingArea` a compiler keeps
 *  one outgoing area at the frame bottom, below every local, and never reads it back after a call;
 *  so a frame byte loaded after a call before anything re-stores it held a value across that call,
 *  its word is a local's, and so is every word above it. Under the strong form,
 *  `outgoingAreaNeverLoadedFrom`, any load in a word at or above that offset bounds it: from 0 on
 *  agbcc, past the a0..a3 home on O32 (whose compilers load a by-value aggregate's home words back)
 *  and from the parameter area on mwcc (`target.ts` says why). The frontend measures that bound
 *  once, off its instructions, and hands it here (`loadedWords`) — the same number its own
 *  stack-argument refusals take (stackargs' `loadedWordBound` on Thumb, where a load through a
 *  runtime index may step it lower under `stagedStackWordReachesOnlyItsCall` too, and this audit
 *  then rests on that premise as well).
 *  Every compiled outgoing-argument shape sits beneath any such bound, and a local the source reads
 *  after a call does not: `g(); b[0] = x; b[1] = y; return b[0];` reaches no call, `b[0] = x; g();
 *  return b[0];` is above the bound. What this still refuses that is honest is a local the source
 *  stores, never reads back, and calls past — a dead local and an outgoing argument are the same
 *  machine code, and the lift cannot tell which. The after-call liveness weighs this audit's fixed
 *  accesses alone, so it sits at or above the bound the frontend's slot loads would give, which
 *  only asks more; the strong form adds the frontend's bound (`loadedWords`). Without either
 *  premise the bound proves nothing, and every pending store is asked. */
function storedNeverRead(
  irBlocks: readonly Block[],
  uses: FrameUses,
  loadedWords: FrameObjectAudit['loadedWords'],
  target: TargetDescription,
  fail: Refuse,
): void {
  const calls = irBlocks.flatMap((b) => b.ops.filter((op) => op.opcode === 'call'));
  if (calls.length === 0) {
    return;
  }
  const byOp = new Map(uses.fixed.map((a) => [a.op, a]));
  const bytes = (a: { at: number; width: number }): number[] => [...Array(a.width).keys()].map((i) => a.at + i);
  const index = new Map(irBlocks.map((b, i) => [b, i]));
  const succs = irBlocks.map((b) => successorsOf(b).map((s) => index.get(s)!));
  const live = new Set(irBlocks.length > 0 ? [0] : []);
  for (const stack = [...live]; stack.length;) {
    for (const s of succs[stack.pop()!]) {
      if (!live.has(s)) {
        live.add(s);
        stack.push(s);
      }
    }
  }

  // THE SURVIVOR BOUND: a backward liveness over the frame bytes this function reads at fixed
  // offsets through an address that is the frame's on every path. A load makes its bytes live, a
  // store that writes them kills them, and a call is transparent but marks every byte live across
  // it. A load whose address may be elsewhere proves nothing and a store that may write elsewhere
  // kills nothing; nor does a block the entry cannot reach.
  let bound = Infinity;
  if (target.compilerBehaviors.localsAboveOutgoingArea === true) {
    const liveIn = irBlocks.map(() => new Set<number>());
    for (let changed = true; changed;) {
      changed = false;
      for (let b = irBlocks.length - 1; b >= 0; b--) {
        if (!live.has(b)) {
          continue;
        }
        const cur = new Set(succs[b].flatMap((s) => [...liveIn[s]]));
        for (const op of [...irBlocks[b].ops].reverse()) {
          const a = byOp.get(op);
          if (op.opcode === 'call') {
            for (const o of cur) {
              bound = Math.min(bound, o - (o % 4));
            }
          } else if (a?.frameOnly) {
            for (const o of bytes(a)) {
              if (a.isLoad) {
                cur.add(o);
              } else {
                cur.delete(o);
              }
            }
          }
        }
        if ([...cur].some((o) => !liveIn[b].has(o))) {
          liveIn[b] = cur;
          changed = true;
        }
      }
    }
  }
  // …and under the STRONG form (`outgoingAreaNeverLoadedFrom`) the caller loads no word of the
  // area from that offset up before a call either, so ANY frame byte loaded there bounds it. The
  // frontend measured that bound off its instructions (`loadedWords`): the slot reloads the IR
  // does not show, and the prologue's and epilogue's own loads — without them
  // `mov r3, sp; strh r0, [r3]; … bl sink; ldr r0, [sp]` refuses the `strh` on a word the code
  // itself proves a local's. What only this audit sees is a load through a captured address, in a
  // block the entry reaches, and it bounds the same way. A load in a word below the offset proves
  // nothing: O32 compilers load the a1..a3 home words they stage a by-value aggregate in.
  if (loadedWords !== undefined) {
    bound = Math.min(bound, loadedWords.bound);
    for (const b of live) {
      for (const op of irBlocks[b].ops) {
        const a = byOp.get(op);
        const word = a === undefined ? -1 : a.at - (a.at % 4);
        if (a?.isLoad && a.frameOnly && word >= loadedWords.from) {
          bound = Math.min(bound, word);
        }
      }
    }
  }
  const from = loadedWords?.from;

  // THE PENDING STORES, two forward dataflows from the entry over the blocks it reaches. The MAY
  // set is the stores this asks that some path brings to a point unread: a load of any byte a
  // store wrote ends it — an argument is a word the caller writes and never reads, so a store
  // with any byte read is a local's — as a frame store covering every byte it wrote does. The
  // MUST set is the bytes every path brings to a point written by a store this asks and not
  // loaded since: a load ends the bytes it reads, a frame store the bytes it writes, and a store
  // that may write elsewhere ends nothing. An argument is staged on EVERY path to its call — a
  // tail-merged call is staged in each predecessor — so a byte some path reaches the call without
  // is not this call's to take: a loop's store that the first trip calls past is a local's.
  const reachedFrom = Math.min(...uses.escaped, ...uses.indexed.keys());
  type Fixed = FrameUses['fixed'][number];
  const asked = (a: Fixed): boolean => !a.isLoad && a.frameOnly && a.at + a.width <= reachedFrom && a.at < bound;
  interface Pending {
    may: Set<Fixed>;
    must: Set<number>;
  }
  const step = (op: Op, cur: Pending): void => {
    const a = byOp.get(op);
    if (a === undefined) {
      return;
    }
    const touched = new Set(bytes(a));
    for (const p of [...cur.may]) {
      const mine = bytes(p);
      if (a.isLoad ? mine.some((o) => touched.has(o)) : a.frameOnly && mine.every((o) => touched.has(o))) {
        cur.may.delete(p);
      }
    }
    if (a.isLoad || a.frameOnly) {
      for (const o of touched) {
        cur.must.delete(o);
      }
    }
    if (asked(a)) {
      cur.may.add(a);
      for (const o of touched) {
        cur.must.add(o);
      }
    }
  };
  const into: (Pending | undefined)[] = irBlocks.map((_, b) =>
    b === 0 ? { may: new Set(), must: new Set() } : undefined,
  );
  for (let changed = true; changed;) {
    changed = false;
    for (let b = 0; b < irBlocks.length; b++) {
      const at = into[b];
      if (!live.has(b) || at === undefined) {
        continue;
      }
      const cur: Pending = { may: new Set(at.may), must: new Set(at.must) };
      irBlocks[b].ops.forEach((op) => step(op, cur));
      for (const s of succs[b]) {
        const old = into[s];
        if (s === 0) {
          continue;
        }
        if (old === undefined) {
          into[s] = { may: new Set(cur.may), must: new Set(cur.must) };
          changed = true;
          continue;
        }
        const may = new Set([...old.may, ...cur.may]);
        const must = new Set([...old.must].filter((o) => cur.must.has(o)));
        if (may.size !== old.may.size || must.size !== old.must.size) {
          into[s] = { may, must };
          changed = true;
        }
      }
    }
  }
  for (let b = 0; b < irBlocks.length; b++) {
    const at = into[b];
    if (!live.has(b) || at === undefined) {
      continue;
    }
    const cur: Pending = { may: new Set(at.may), must: new Set(at.must) };
    for (const op of irBlocks[b].ops) {
      // a struct a call is passed by value is read by that call (`byValueReads`), not handed over
      if (op.opcode === 'call' && byOp.has(op)) {
        step(op, cur);
      }
      if (op.opcode === 'call') {
        const store = [...cur.may].filter((p) => bytes(p).some((o) => cur.must.has(o))).sort((x, y) => x.at - y.at)[0];
        if (store !== undefined) {
          const callee = calleeName(op);
          fail(
            `the ${store.width}-byte store at [sp,#${store.at}) through a captured address reaches the call to ` +
              `${callee === undefined ? 'an indirect callee' : `\`${callee}\``} unread on every path, and no ` +
              `${from === undefined ? 'load after a call' : from === 0 ? 'load at or beneath it' : `load at or beneath it, from [sp,#${from}) up,`} proves it a local's — it may be ` +
              "that call's stack argument, which the lift would drop",
          );
        }
      }
      step(op, cur);
    }
  }
}

/** THE ACCEPTANCE'S PREMISE, RE-ASKED OF THE IR. `capturedObjectIsTheWholeFrame` is a reading
 *  of the TEXT and it is the one thing in this file that switches a refusal OFF, so the two
 *  facts it claims are re-proven here, where they are exact, rather than left to the
 *  approximation that licensed them. Neither is a second opinion on the same evidence: the
 *  scan asks what a REGISTER holds at a `bl`; this asks what the finished function does with
 *  the OBJECT.
 *
 *  THE ADDRESS ESCAPED. The whole licence is "something outside this function is holding the
 *  address of this frame", and the pre-lift scan can say that of a register whose value never
 *  reaches a call operand or a store — a declared arity trims it away, or the register is dead
 *  by the time the call is built. When it does, [sp,#0] has been re-modelled as an addressable
 *  object on no evidence at all, and the outgoing argument that really lived there is gone
 *  from the call. EITHER escape re-proves it, because either one licensed it: a call taking
 *  the address, or a store publishing it outward. They are asked as one question because they
 *  license one thing.
 *
 *  AND EACH ARM IS AT MOST AS WIDE AS THE LICENCE IT RE-PROVES, which is what makes this a
 *  containment rather than a second door. The callee arm is narrower for free — a `call`
 *  operand is the address reaching a callee, which is what the scan approximated. The publish
 *  arm is `publishedOutward` and not `published` for the same reason spelled out there: read
 *  off the wider set, this re-proof accepts a halfword store and a store back into the
 *  object's own bytes, both of which the licence refuses by name — so a frame the pre-lift
 *  scan would never have licensed passes the check that exists to re-prove the licence.
 *
 *  THE CONTAINMENT IS STRICT AND THE SLACK IS ON THIS SIDE. `taint` is whole-function where the
 *  pre-lift walk is block-local, so a base captured in an earlier block is refused HERE and
 *  accepted THERE. That is the only direction the two can differ in without a wrong answer
 *  reaching a caller, and it is structural rather than lucky: this set is built from a superset
 *  of the facts the walk has. `packages/core/test/thumb-frontend.test.ts` carries the input.
 *
 *  NOT A STRUCT-RETURN TEMP, which `hiddenReturnPointerStands` asks. */
function recheckWholeFramePremise({
  uses,
  returnsWithoutHiddenPointer,
  fail,
}: {
  uses: FrameUses;
  returnsWithoutHiddenPointer: (callee: string) => boolean;
  fail: Refuse;
}): void {
  if (!uses.passedToCallee.has(0) && !uses.publishedOutward.has(0)) {
    fail(
      'the one-word-frame proof licensed this lift on the frame base escaping, and in the ' +
        'lifted function no call takes it and no word store publishes it outside this frame — ' +
        'so nothing rules out an outgoing stack argument at [sp,#0]',
    );
  }
  const writtenHere = uses.accesses.get(0)?.some((a) => !a.isLoad) === true;
  const whyItStands = writtenHere ? null : hiddenReturnPointerStands(0, uses.arg0Callees, returnsWithoutHiddenPointer);
  if (whyItStands !== null) {
    fail(`the one-word frame is never written here, and ${whyItStands}`);
  }
}

/** THE ESCAPE EVENT'S PREMISE, RE-ASKED OF THE IR — `recheckWholeFramePremise`'s first half at
 *  any frame size. The outgoing-argument analysis lets a frame address leaving this function end
 *  the pending stores from its offset up (`StackArgsEscape`), reading the escape off what a
 *  REGISTER holds at a `bl` or a word `str`. Where its verdict leans on that (it would refuse
 *  without the escapes), each offset it read must reach a call operand or a word store outside the
 *  frame in the lifted function too. It catches an arity that shrinks after the event was read
 *  without passing the lowering's `CallSite.leftOut` question. Same two arms, same width as the
 *  licence they re-prove: a capture handed out below the locals counts at their start, `localsFrom`
 *  (`ownedLocals.from`), as the Thumb frontend (the only one that hands this set over, its locals
 *  starting at sp) reads it at [sp,#0] where no call takes a stack word. */
function recheckEscapesReliedOn(
  offsets: ReadonlySet<number>,
  uses: FrameUses | undefined,
  localsFrom: number,
  fail: Refuse,
): void {
  const reaches = (handed: ReadonlySet<number>, off: number): boolean =>
    [...handed].some((k) => Math.max(localsFrom, k) === off);
  for (const off of offsets) {
    if (uses === undefined || (!reaches(uses.passedToCallee, off) && !reaches(uses.publishedOutward, off))) {
      fail(
        `the outgoing-argument analysis set aside the stores from [sp,#${off}] up on that address escaping, and in the ` +
          'lifted function no call takes it and no word store publishes it outside this frame — so nothing rules out ' +
          'an outgoing stack argument there',
      );
    }
  }
}

/** NOT A STRUCT-RETURN TEMP. A one-word frame rules out agbcc's block-copy bases (each needs
 *  two words) but NOT the hidden return pointer of a <=4-byte non-integer-like struct, which is
 *  exactly one word: `struct S4 { char a,b,c,d; }; struct S4 s = mk(x);` compiles to `add
 *  sp,#-4 / mov r0,sp / bl mk / ldr r0,[sp]`, instruction for instruction an out-parameter
 *  call. Left alone that lifted as `mk(&sp0, a0)` — a call the real prototype rejects.
 *
 *  TWO facts rule it out and either will do, because a return temp is storage the CALLEE owns
 *  outright: it is written only by the callee, and the callee RETURNS the struct THROUGH IT.
 *  So a store of our own says the object is one this function fills; and a callee whose RETURN
 *  is known to need no hidden pointer says the same by the ABI — a function that returns
 *  nothing, or returns in a register, has no such pointer to be given, whatever sits in r0.
 *
 *  AND THE QUESTION IS PER-CALL, which is what bounds how far it has to be asked: the pointer
 *  is argument 0, always (compiled — `struct S4 mk3(int,int,int)` puts sp in r0 and shifts all
 *  three real arguments up), so an address NO call takes at argument 0 cannot be one, whatever
 *  else the function does with it. That is the whole of this function and it is why the
 *  block-copy idiom `memcpy(dst, buf, sizeof buf)` — buffer at argument 1 — needs no declaration
 *  at all. Per-call and not per-object: an address handed over at argument 1 somewhere leaves the
 *  call that takes it at argument 0 exactly as ambiguous as before, so position acquits a call
 *  rather than an object.
 *
 *  THE THIRD IS A DECLARATION, NOT AN INFERENCE, and so is its converse: a callee declared to
 *  return a struct through memory, whose call the frontend stamps `sret`, makes the object that
 *  call's return storage (`returnTemps`). Those two are the only answers here read off something
 *  other than the instruction stream. The frontend's call declarations answer the third
 *  (`FrameObjectAudit.returnsWithoutHiddenPointer`, which aggregate.ts's
 *  `returnsWithoutHiddenPointer` decides), from the project's own `returnsVoid`, from a struct its
 *  declaration returns that the target hands back in a register, or from the `returns` of a
 *  signature the C standard fixes — the same table whose `params` decide a call's arity. It is
 *  asked of EVERY callee that took the address at argument 0, because the object gets one
 *  decision: one callee about whose return nothing is known leaves the ambiguity standing and the
 *  refusal fires.
 *
 *  AN ARITY CANNOT ANSWER IT, which is worth saying because the count is right there and looks
 *  like evidence: a hidden pointer does set one argument register more than the callee
 *  declares, but the register count is what the machine WROTE, and a register already holding
 *  this function's own incoming parameter is written by nobody. Compiled: `void f(const void
 *  *a, const void *b){ struct Blob64 s = makeblob(b); }` emits `add sp,#-0x40 / mov r0,sp /
 *  bl makeblob` — one written register against one declared parameter — so counting registers
 *  reads a real struct return as an out-parameter and declares the callee's own storage as a
 *  local. The question is about the RETURN and only a statement about the return decides it.
 *
 *  WHAT IT COSTS WHEN THE DECLARATION IS WRONG, measured rather than compared. On the `sret`
 *  shape above, with `mk` (which really returns `struct S4`) declared `params: 1,
 *  returnsVoid: true`, the lift succeeds and emits `s32 sret(s32 a0) { s32 sp0; mk(&sp0);
 *  return (u8)sp0; }` — a compiling, plausible, WRONG program with the real argument dropped,
 *  where a loud decline stood. Not a smaller cost than a wrong ARITY, either: the same entry
 *  supplies both facts, so a wrong `returnsVoid` drops the argument too, and the frame re-model
 *  is the silent half. The trade is accepted because there IS no other discriminator: compiled
 *  through
 *  the benchmark's own agbcc command, the hidden struct return and the out-parameter emit the
 *  same instructions in the same order, the slot is read back at a scalar width in both, and
 *  in both the value read back is what the function returns — so an asm-side corroboration
 *  would be a rule with no discriminating input. The mitigation is that under-declaring is the
 *  safe direction (a callee whose return nothing describes still declines) and that `FnProto`
 *  says so at the field.
 *
 *  The residual cost is stated rather than hidden: an OUTPUT-only parameter taken at argument
 *  0 of a callee the project has NOT declared is still byte-for-byte a struct return, and
 *  still declines with it — unless the callee's own body is at hand and proves it hands back no
 *  pointer (frontend/callee-body.ts `CalleeReturnsNoHiddenPointer`, read by the call
 *  declarations' `returnsWithoutHiddenPointer`).
 *
 *  A CALL TO THE FUNCTION UNDER LIFT THAT NOTHING DECLARES IS ANSWERED BY THE LIFT ITSELF (the
 *  call declarations' `returnsWithoutHiddenPointer`). The two readings are the same bytes — agbcc
 *  compiles `struct S f(int n){ struct S t; … t = f(n - 1); … return t; }` and its out-parameter
 *  twin `struct S *f(struct S *o, int n){ … f(&t, n - 1); … *o = t; return o; }` to identical
 *  objects — but here the callee IS the definition being printed, with no declaration the
 *  out-parameter one, so whatever the lifted body does with argument 0 (writes through it, reads it,
 *  or never touches it) is what the machine's callee did with the same bytes. Nothing about
 *  argument 0 is checked (agbcc's `int f(int *o, int n)` that never reads `o` lifts, correctly, as
 *  `s32 f(s32 a0, s32 a1)` calling `f(sp0, …)`); the object is judged like one handed to any
 *  writer, by the escape rules (`FRAME_ESCAPE_GATES`). Not where a declaration of its own, stated or
 *  the context's, exists: the definition then prints that one, which the call need not fit. The call
 *  passes exactly the definition's parameters by the time this asks (frontend/call-arity.ts
 *  `sizeCallsToItself`). KNOWN GAP: a function the context declares as `struct S f(int)` declines
 *  its call to itself here; the reading that would print the source's own `t = f(n - 1)` is not
 *  built.
 *
 *  ONE SOURCE FOR THE DECISION AND ITS REASON, because every arm of this audit asks it and a
 *  predicate beside a message is two things that can disagree. Returns why the pointer is not
 *  ruled out — the caller frames it for its own arm — or null. */
function hiddenReturnPointerStands(
  off: number,
  arg0Callees: FrameUses['arg0Callees'],
  returnsWithoutHiddenPointer: (callee: string) => boolean,
): string | null {
  const cs = arg0Callees.get(off);
  if (cs === undefined || cs.size === 0) {
    return null;
  }
  const unknown = [...cs].filter((c) => c === null || !returnsWithoutHiddenPointer(c));
  if (unknown.length === 0) {
    return null;
  }
  return (
    `\`${unknown.map((c) => c ?? '?').join('`, `')}\` takes it at argument 0 and nothing says ` +
    'what that callee returns — a struct returned through a hidden pointer is handed this same frame'
  );
}

// TWO MODELS FOR ONE BYTE is a silent disagreement: the slot model keeps an SSA slot in a
// register, so a store through an object over the same bytes would never be seen there.
function overlaps(a: number, aw: number, b: number, bw: number): boolean {
  return a < b + bw && b < a + aw;
}

function failIfSlotKeysIt(
  off: number,
  width: number,
  {
    usedSlotOffsets,
    objects,
    foldedHere,
    fail,
  }: {
    usedSlotOffsets: ReadonlySet<number>;
    objects: ReadonlyMap<number, readonly Op[]>;
    foldedHere: ReadonlySet<Op>;
    fail: Refuse;
  },
): void {
  for (const slot of usedSlotOffsets) {
    if (overlaps(off, width, slot, 4)) {
      fail(
        objects.get(off)?.some((op) => foldedHere.has(op))
          ? `the capture moved by a constant to [sp,#${off}) is a move the pre-lift walk does not follow, ` +
              `so the slot model keys [sp,#${slot}] too — one byte, two models`
          : `the object at [sp,#${off}) overlaps the SSA slot at [sp,#${slot}] — one byte, two models`,
      );
    }
  }
}

/** ONE OBJECT IN MEMORY, the answer a device read or a callee write nothing bounds is given
 *  instead of a refusal (`oneObject`, requested by the relift test where the escapes are judged).
 *  Every byte of `[from, to)` is declared one `u8` array whose address the device or the callee
 *  holds (`writerNotKept` says which writers it can hold) — or one per part, where the accesses
 *  prove the bytes are several objects no use reads across (`provenParts`) — and every access
 *  inside it is a cast-spelled access to that array (an element of a part, by its index:
 *  structure.ts `framePartDecls`), or a view of the union it is declared as where two widths
 *  meet at one byte — so each store the machine made there is a store the
 *  recompile makes too. That is what agbcc does for an object whose address escaped: it keeps
 *  every store to it, in order (flow.c deletes a memory store only when an identical later
 *  store in the same block overwrites it). And it is right whichever the source had there: a
 *  member of the escaped object, which the device may read, or a spill, which no one reads —
 *  the asm spells both as a store and a reload, and keeping a spill in memory changes no value. */
function keepAsOneObject({
  oneObject: { from, to },
  irBlocks,
  objects,
  below,
  uses,
  usedSlotOffsets,
  returnsWithoutHiddenPointer,
  arrayOrder,
  arrayAlignment,
  bigEndian,
  storeMotion,
  rowWitness,
  fail,
}: {
  oneObject: FrameRange;
  irBlocks: Block[];
  objects: ReadonlyMap<number, readonly Op[]>;
  /** the captures beneath the reserved local area `belowRebaseRefusal` let through: rebased onto
   *  the lowest part, as the object's address moved down */
  below: ReadonlySet<number>;
  uses: FrameUses;
  usedSlotOffsets: ReadonlySet<number>;
  returnsWithoutHiddenPointer: (callee: string) => boolean;
  arrayOrder: TargetDescription['compilerBehaviors']['addressTakenArrayOrder'];
  arrayAlignment: TargetDescription['compilerBehaviors']['addressTakenArrayAlignment'];
  /** the target reads a word's low-order bytes at its highest address (`capabilities.endianness`) */
  bigEndian: boolean;
  /** how the compiler moves a plain store out of a poll loop at these flags (target.ts
   *  `pollStoreMotionAt`), or undefined where it moves none */
  storeMotion: 'sinks' | 'hoists' | undefined;
  /** where the compiler adds a narrow array's constant column to its address before the row
   *  (target.ts `columnBeforeRowFrameBase`): the index sums whose constant was added after the
   *  index instead (`foldMovedCaptures`), which no such column is; undefined elsewhere */
  rowWitness: ReadonlySet<Value> | undefined;
  fail: Refuse;
}): void {
  const kept = `the bytes [sp,#${from}) to [sp,#${to}) kept as one object`;
  for (const off of objects.keys()) {
    if ((off < from && !below.has(off)) || off >= to) {
      fail(`the object at [sp,#${off}) lies outside ${kept}`);
    }
  }
  // A slot inside the bytes is no byte of the object where nothing but its own accesses reaches it:
  // no address of the frame escapes or is spilled, no runtime index may touch it, and no access
  // the audit books and no object start overlaps it. The object's C then never names those bytes,
  // and the slot's word is what the machine stored there (mwcc's int->float pair, frontend/ppc.ts
  // `conversionPairs`, which only its own stores and load touch).
  const sealed = uses.escaped.size === 0 && uses.spilledInto.size === 0;
  const reached = (slot: number) =>
    !sealed ||
    [...uses.indexed.values()].some((xs) => xs.some((x) => mayTouch(x.reach, slot, 4))) ||
    uses.fixed.some((f) => overlaps(f.at, f.width, slot, 4)) ||
    [...objects.keys()].some((o) => overlaps(o, 1, slot, 4));
  for (const slot of usedSlotOffsets) {
    if (overlaps(slot, 4, from, to - from) && reached(slot)) {
      fail(`the SSA slot at [sp,#${slot}] lies inside ${kept} — one byte, two models`);
    }
  }
  const writer = writerNotKept(uses, returnsWithoutHiddenPointer);
  if (writer !== null) {
    fail(`${kept} cannot hold every writer — ${writer}`);
  }
  // A runtime index names no byte, so the rule below is asked of it at EVERY byte it may reach:
  // all of them where nothing bounds it, the bytes its `reach` names where one does — a byte no
  // index reaches is read at one type whatever the index's is, and accesses that share no byte
  // cannot serve each other a stale value. Two indexed widths that may share a byte refuse here;
  // an index beside a member of another width refuses after the members are checked against each
  // other, so a member pair keeps naming its own byte (`indexedWidth` says why one width is
  // enough).
  const indexes = [...uses.indexed.values()].flat();
  indexes.forEach((x, i) => {
    for (const y of indexes.slice(i + 1)) {
      const { refusal } = indexedWidth([x, y]);
      if (refusal !== null && mayShare(x.reach, y.reach)) {
        fail(`a runtime index into ${kept} ${refusal}`);
      }
    }
  });
  // ONE TYPE PER BYTE, OR ONE UNION. agbcc at -O2 turns on type-based alias analysis
  // (toplev.c:3616), and compiled, a `u32` read through a cast is served the earlier `u32` store
  // straight past a `u16` store to the same bytes — a stale value. So a byte two accesses of
  // different widths reach cannot be spelled through casts. A byte access is exempt, since
  // character types alias everything, and so is a signedness difference, since the signed and
  // unsigned types of one width share an alias set (c-common.c:1962-1974). The first audit asks
  // for this answer rather than refusing two widths — an object read at both, or a `strh` member
  // through the captured address over a word the slot model had — so this is where they are judged.
  //
  // What two widths at one byte CAN be spelled as is a UNION of per-width views, every access made
  // directly through it (`sp0.half[1]`): c_get_alias_set gives any access through a member of a
  // union alias set 0 (c-common.c, the COMPONENT_REF walk), which conflicts with every set, so no
  // read moves past a store to the same bytes — compiled, a `u16` read, a `u32` store and the same
  // read again reloads through the union and returns the stale value through casts. So the object
  // is stamped with the views its accesses use (`unionViews`) and declared as that union
  // (structure/memory-access.ts `laddrType`), where every access to it is a fixed offset on the object itself,
  // aligned to its own width, or a byte at a runtime index off it — the cases `unionRefusal` names
  // refuse as before.
  for (const m of uses.members) {
    if (m.at < from || m.at + m.width > to) {
      fail(`an access of ${m.width} bytes at [sp,#${m.at}) reaches past ${kept}`);
    }
  }
  let { widthAt, twoWidths } = memberWidths(uses.members);
  if (twoWidths !== undefined) {
    // An access a phi carries there, as a pointer, names no view (every other is at a fixed offset
    // on a member, which the rewrite below moves onto the object, or a byte at a runtime index off
    // one, which the byte view spells): it is read through the pointer at its own type, which
    // `pointerAccessRefusal` says when is sound beside the views
    const members = new Set([...objects.values()].flat().map((op) => op.results[0]));
    const viaPointer = pointerAccessRefusal(
      irBlocks.flatMap((b) => b.ops),
      (v) => members.has(v),
      uses.accessOps,
    );
    const why =
      unionRefusal({ from, to, uses }) ??
      (viaPointer === null ? null : `an access reaches them through a pointer a phi carries, ${viaPointer}`);
    // …and where no union is spelled, a narrow read of a word is read as that word, narrowed
    // (`narrowReadsOfWords`), wherever that leaves one width at every byte
    const narrowed = why === null ? undefined : narrowReadsOfWords(uses.fixed, bigEndian);
    const after = narrowed === undefined ? undefined : memberWidths(narrowed.members);
    const narrowing =
      narrowed !== undefined && after !== undefined && after.twoWidths === undefined ? { narrowed, after } : undefined;
    if (why !== null && narrowing === undefined) {
      fail(
        `the byte at [sp,#${twoWidths.b}] of ${kept} is accessed ${twoWidths.had} and ${twoWidths.width} bytes ` +
          `wide, ${STALE_ACROSS_TYPES}, and ${why}`,
      );
    }
    if (narrowing !== undefined) {
      narrowing.narrowed.rewrite(irBlocks);
      ({ widthAt, twoWidths } = narrowing.after);
    }
  }
  for (const [b, had] of widthAt) {
    const by = indexes.find((x) => x.width !== 1 && x.width !== had && mayTouch(x.reach, b, 1));
    if (by !== undefined) {
      fail(
        `the byte at [sp,#${b}] of ${kept} is accessed ${had} bytes wide and by a runtime index ${by.width} ` +
          `bytes wide, ${STALE_ACROSS_TYPES}`,
      );
    }
  }
  // Rewritten onto one `laddr` at `from`: an access through a member at `k` becomes an access
  // at `k - from` off the object, and a member address used any other way becomes the object's
  // address moved by that constant.
  //
  // `volatile` goes on each ACCESS where the address was stored somewhere a writer may hold it
  // (`publishedToWriter`): unqualified, a spin on a byte a holder of the address sets compiles to
  // a loop that never reads it again. Never on the array: every member is spelled through a cast,
  // whose pointee drops the array's qualifier, so it would reach no access and only make agbcc
  // warn `discards qualifiers` wherever the bare array is named. A reader alone — a DMA source, a
  // transfer's fill source (`filledFrom`) — changes no byte a re-read returns. KNOWN GAP: a
  // callee that keeps the address it was handed, for an interrupt to write later, is a holder
  // nothing here sees, so a spin on such a byte compiles unqualified; the per-object stamp has the
  // same gap (`stampObjects`: not on an ordinary `&local` argument).
  //
  // …and where a capture is spilled into a self-held slot (`spilledInto`), on each STORE at an
  // address fixed in a loop that makes no call (poll-reads.ts `callFreeLoops`, the loops the device
  // pin reads), on a compiler whose loop pass moves such a store at these flags (`storeMotion`).
  // Such a loop may poll a device register, which the device pin marks only after this audit, and
  // there a plain frame store — a reload spill of the loop's counter — is one agbcc's loop pass may
  // keep in a register and write once after the loop (contracts.ts `sunkPollStore` refuses that
  // spelling, and judges no store where the motion is absent: mwcc, and `-O0`): the qualifier
  // keeps the store the machine makes each time round. A store through a reload of the slot is one of
  // those where the reload is made outside such a loop (loop.c hoists `&b[77]` out of it, and the
  // store goes through the one reload): the address is one the loop does not move, however it was
  // formed, so it is qualified like a store through the object. Every other access, through the
  // object or through a reload, is left plain where no writer holds the address — a slot an escape
  // may reach is one a callee may read the capture from, and qualifies every access as above
  // (`publishedToEscapes`). Only here: every other one-object frame keeps the spelling it lifted with.
  const looped =
    uses.spilledInto.size > 0 && storeMotion !== undefined ? fixedStoresOfCallFreeLoops(irBlocks) : new Set<Op>();
  const reread = (op: Op): boolean => uses.accessOps.has(op) && (uses.publishedToWriter.size > 0 || looped.has(op));
  // …and declared as SEVERAL objects where the accesses prove the bytes are several
  // (`provenParts`), each rewritten on its own: an access through a member at `k` lands on the
  // part that holds `k`, at `k` less the part's start. Only on a compiler that places address-
  // taken arrays in a known order against their declarations (`addressTakenArrayOrder`): the
  // parts are declared in that order, or the recompile swaps their addresses. And at a known
  // alignment (`addressTakenArrayAlignment`), which says where a part may start.
  // A capture rebased from beneath the locals (`below`) addresses the object it is moved down from
  // by a runtime index alone, which may reach any part, so there is one part.
  const parts =
    twoWidths === undefined && below.size === 0 && arrayOrder !== undefined && arrayAlignment !== undefined
      ? provenParts({ from, to }, objects, uses, arrayAlignment)
      : [{ from, to }];
  // …stamped `part` where there are several: storage a copy proved one object of the source's, so
  // its bytes are that object's elements rather than the one object's mix of members and spills,
  // and the emitter may name them as elements (structure.ts `framePartDecls`), of the type their
  // accesses agree on (`stampPartElements`, below)
  const laddrs = parts.map(({ from: lo, to: hi }) =>
    mkOp('laddr', {
      results: [mkValue(T.unk(32))],
      attrs: { off: lo, width: 1, signed: false, count: hi - lo, ...(parts.length > 1 ? { part: true } : {}) },
    }),
  );
  const partOf = (at: number) => (at < from ? 0 : parts.findIndex((p) => at >= p.from && at < p.to));
  const object = laddrs[0];
  const memberAt = new Map<Value, number>();
  for (const op of [...objects.values()].flat()) {
    memberAt.set(op.results[0], op.attrs.off as number);
  }
  const baseAt = (at: number) => laddrs[partOf(at)].results[0];
  const startAt = (at: number) => parts[partOf(at)].from;
  // The qualifier goes on every access the classification judged one (`accessOps`) — through a
  // member, a runtime index into one, or a phi that carries one (`p = c ? buf : gOther; while
  // (*p == 0);`). Only an access through a member is rebased: a phi's incoming member is
  // rewritten below, where it is an edge argument.
  const stillUsed = new Set<Value>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      const at = memberAt.get(op.operands[0]);
      const access = op.opcode === 'load' || op.opcode === 'store';
      if (reread(op)) {
        op.attrs = { ...op.attrs, volatile: true };
      }
      if (access && at !== undefined) {
        op.operands = [baseAt(at), ...op.operands.slice(1)];
        op.attrs = { ...op.attrs, off: (op.attrs.off as number) + at - startAt(at) };
      }
      op.operands.forEach((v) => memberAt.has(v) && stillUsed.add(v));
      (op.successors ?? []).forEach((sx) => sx.args.forEach((v) => memberAt.has(v) && stillUsed.add(v)));
    }
  }
  const atBase = (v: Value): Value => {
    const at = memberAt.get(v);
    return at !== undefined && at === startAt(at) ? baseAt(at) : v;
  };
  for (const blk of irBlocks) {
    blk.ops = blk.ops.flatMap((op) => {
      const at = op.opcode === 'laddr' ? memberAt.get(op.results[0]) : undefined;
      if (at === undefined) {
        op.operands = op.operands.map(atBase);
        (op.successors ?? []).forEach((sx) => (sx.args = sx.args.map(atBase)));
        return [op];
      }
      if (!stillUsed.has(op.results[0]) || at === startAt(at)) {
        return [];
      }
      const by = mkValue(T.unk(32));
      return [
        mkOp('const', { results: [by], attrs: { value: at - startAt(at) } }),
        mkOp('add', { operands: [baseAt(at), by], results: op.results }),
      ];
    });
  }
  if (twoWidths !== undefined) {
    // …every access is now a fixed offset on the object itself, which is what a view spells, a
    // byte at a runtime index off it, which the byte view spells (`sp0.byte[i + 4]`), or one a phi
    // carries there, which `pointerAccessRefusal` admitted above. `throughPointer` marks the last:
    // a pointer that may also hold another object's address (`frameOnly`: a phi of this frame on
    // every path is the frame), whose type every other access must share (structure.ts)
    const throughPointer = uses.fixed.some((a) => !a.frameOnly && a.width !== 1 && a.at >= from && a.at < to);
    object.attrs = {
      ...object.attrs,
      views: unionViews([...uses.accessOps.keys()]),
      ...(throughPointer ? { throughPointer: true } : {}),
    };
  }
  if (laddrs.length > 1) {
    stampPartElements(irBlocks, laddrs, uses.accessOps);
  } else if (twoWidths === undefined && rowWitness !== undefined) {
    stampRows(irBlocks, object, uses.accessOps, rowWitness);
  }
  irBlocks[0].ops.unshift(...(arrayOrder === 'descending' ? [...laddrs].reverse() : laddrs));
}

/** The stores at an address a call-free loop does not move (poll-reads.ts `callFreeLoops`, nested
 *  loops included): one computed in it only from constants, symbols, frame addresses and values
 *  from outside it. */
function fixedStoresOfCallFreeLoops(irBlocks: readonly Block[]): Set<Op> {
  const scaffold = callFreeLoops(irBlocks, FRAME_PURE_OPS);
  return new Set(
    (scaffold?.loops ?? []).flatMap(({ ops, invariant }) =>
      ops.filter((op) => op.opcode === 'store' && invariant(op.operands[0])),
    ),
  );
}

/** An address built of these over invariant values is one a loop does not move: the poll pin's
 *  pure ops (poll-reads.ts `PURE_ADDRESS_OPS`), and a frame address, which the pin leaves to this
 *  audit. */
const FRAME_PURE_OPS: ReadonlySet<string> = new Set([...PURE_ADDRESS_OPS, 'laddr']);

/** The width every byte of the one object is accessed at, past bytes, and the first byte two
 *  widths meet at (`b`, the width it `had` and the `width` that met it), if any. */
function memberWidths(members: readonly { readonly at: number; readonly width: number }[]): {
  widthAt: Map<number, number>;
  twoWidths: { b: number; had: number; width: number } | undefined;
} {
  const widthAt = new Map<number, number>();
  let twoWidths: { b: number; had: number; width: number } | undefined;
  for (const m of members) {
    if (m.width === 1) {
      continue;
    }
    for (let b = m.at; b < m.at + m.width; b++) {
      const had = widthAt.get(b);
      if (had !== undefined && had !== m.width) {
        twoWidths ??= { b, had, width: m.width };
      }
      widthAt.set(b, m.width);
    }
  }
  return { widthAt, twoWidths };
}

/** A NARROW READ OF A WORD, READ AS THE WORD AND NARROWED. agbcc spills a `u16` with `str` and,
 *  Thumb having no sp-relative halfword load, reads it back through `mov rX, sp / ldrh rY, [rX,#k]`
 *  — the low half of the word it stored, at the word's own address on a little-endian target (at
 *  `k + 2` on a big-endian one). In the one object those are two widths at one byte, which only a
 *  union spells, and a union is spelled for no runtime index wider than a byte (`unionRefusal`) and
 *  over no bytes its views do not tile. Where none is, the halfword read IS the word's low half:
 *  `(u16)((s32 *)sp0)[k / 4]` reads the bytes the machine read, at the type every other access
 *  there makes, so type-based alias analysis has no second type to reorder across. A word
 *  qualifies where every fixed access wider than a byte that touches it is a whole-word access at
 *  it or a narrow LOAD of its low-order bytes, and at least one is the former; a narrow store
 *  would write half a word the word read must see, and is not rewritten. Every one of those accesses is through an address that is this frame's on EVERY path
 *  (`frameOnly`): a load through a phi that may also hold a global or a device register
 *  (`c ? &u.h : &gHalf`) reads a halfword there, and widened it would read two bytes the machine
 *  never touches, at a type the global's own stores do not alias, so agbcc hoists the read past
 *  them — such a word is left to the union, which reads it through the pointer at the halfword's
 *  own type (`pointerAccessRefusal`), or refuses. A byte access anywhere in the word shares
 *  alias set 0 with every type, so it is left as it is.
 *  Returns the narrowed loads, with the members as they read once narrowed, or undefined where
 *  none qualify.
 *
 *  The slot model's twin is thumb.ts `narrowSlotReloads`, which reads the same load of a slot as
 *  the slot narrowed before any frame object exists. It cannot see these words: it takes a slot
 *  outside the one object, no argument's home, whose copy of sp the load alone reads, and a word of
 *  the one object is none of those. An argument home it leaves to a union of views for the bytes
 *  (thumb.ts `argumentHomes`) is narrowed here only where no union is spelled (`unionRefusal`). */
function narrowReadsOfWords(
  fixed: FrameUses['fixed'],
  bigEndian: boolean,
): { members: { readonly at: number; readonly width: number }[]; rewrite: (irBlocks: Block[]) => void } | undefined {
  const lowAt = (word: number, width: number) => (bigEndian ? word + 4 - width : word);
  const words = new Set(fixed.filter((f) => f.width === 4).map((f) => f.at));
  const qualifies = (word: number): boolean => {
    const wide = fixed.filter((f) => f.width > 1 && overlaps(f.at, f.width, word, 4));
    return wide.every(
      (f) => f.frameOnly && ((f.width === 4 && f.at === word) || (f.isLoad && f.at === lowAt(word, f.width))),
    );
  };
  const narrowed = fixed.filter(
    (f) =>
      f.isLoad &&
      f.width > 1 &&
      f.width < 4 &&
      f.op.opcode === 'load' &&
      [...words].some((w) => f.at === lowAt(w, f.width) && qualifies(w)),
  );
  if (narrowed.length === 0) {
    return undefined;
  }
  const toWord = (width: number): number => (bigEndian ? 4 - width : 0);
  const loads = new Set(narrowed.map((f) => f.op));
  return {
    members: fixed
      .filter((f) => f.op.opcode === 'load' || f.op.opcode === 'store')
      .map((f) => (loads.has(f.op) ? { at: f.at - toWord(f.width), width: 4 } : f)),
    rewrite: (irBlocks) => {
      for (const blk of irBlocks) {
        blk.ops = blk.ops.flatMap((op) => {
          if (!loads.has(op)) {
            return [op];
          }
          const width = op.attrs.width as number;
          const extend = op.attrs.signed === true ? 'sext' : 'zext';
          const narrow = op.results[0];
          const word = mkValue(T.unk(32));
          op.attrs = { ...op.attrs, width: 4, signed: false, off: (op.attrs.off as number) - toWord(width) };
          op.results = [word];
          return [op, mkOp(extend, { operands: [word], results: [narrow], attrs: { width: width * 8 } })];
        });
      }
    },
  };
}

/** THE PARTS THE ACCESSES PROVE `[from, to)` IS MADE OF, lowest first — or the whole range, one
 *  part, wherever they do not. A part is a maximal run of bytes that overlapping uses chain
 *  together — a fixed-offset access, a struct passed by value, and an escape a standard block copy
 *  with a literal count bounds (`escapeExtents`) each name the bytes they touch — and a run that
 *  merely abuts the one below it starts a new part only where such a copy starts — and so must
 *  the lowest part, or nothing is split. Two brace-initialised arrays side by side are agbcc's
 *  `memcpy(a, .LC0, 16); memcpy(b, .LC2, 16)`, and declared as one `u8[32]` neither image can be
 *  folded into its own local (l3/constinit.ts).
 *
 *  ONE PART, never a refusal, whenever a byte could be read through two parts: a runtime index
 *  nothing bounds (it names no byte, so it may reach every one) or one whose `reach` (the range
 *  ir/bits.ts proves of the index: `a[(i & 7) * 2]`) crosses a part, an escape nothing bounds (a
 *  callee or a holder that may reach any byte from the address it was given), a byte no use names
 *  (nothing says which side it belongs to), or a use through a member that lands outside the part
 *  its own address lies in (`&a[16]` read at [-1]: one pointer walking two parts is one object). The
 *  union views of two widths at one byte are not split either (the caller asks only without
 *  them). An access straddling two runs chains them into one part by construction. */
function provenParts(
  { from, to }: FrameRange,
  objects: ReadonlyMap<number, readonly Op[]>,
  uses: FrameUses,
  alignment: number,
): FrameRange[] {
  const whole = [{ from, to }];
  const touched: { owner: number; lo: number; hi: number }[] = [];
  for (const [op, { off, index }] of uses.accessOps) {
    // …an access through a runtime index is not at its own displacement: it is its reach (below)
    if (index !== undefined) {
      continue;
    }
    const at = off + (op.attrs.off as number);
    touched.push({ owner: off, lo: at, hi: at + (op.attrs.width as number) });
  }
  // An escape and a runtime index each touch every byte they may reach (`frameReaches`), so each
  // chains the runs it spans as one access as wide would — a reach across a copy's start makes
  // the two copies one part — and a reach that starts in a part other than its object's fails the
  // owner test below
  const reaches = frameReaches(uses);
  for (const { owner, reach } of reaches) {
    if (reach === null) {
      return whole;
    }
    touched.push({ owner, ...reach });
  }
  for (const [off, reads] of uses.byValueReads) {
    reads.forEach(({ type }) =>
      touched.push({ owner: off, lo: off, hi: off + (type.kind === 'struct' ? (type.size ?? Infinity) : Infinity) }),
    );
  }
  // …and a boundary only where a bounded copy starts: an address handed to `memcpy` is where
  // the source put an object it fills. A run starting anywhere else is bytes reached from below,
  // which says nothing of where one object ends — the one-object relift reads every slot through
  // an address of its own, so a struct spilled word by word and read through its base shows a
  // run per word, and is one object at every word. The LOWEST part is held to the same test
  // (below): where it is only stores, a copy above it is as likely `memcpy(&buf[4], s, 12)` into
  // the middle of one array as the start of a second one, and declared as two the recompile
  // reads `buf[6]` through a base it holds where the target re-formed sp+6. Only a copy's
  // DESTINATION counts: a copy reading OUT of the frame says where the source took bytes from,
  // which is as likely `memcpy(g, &w[2], 8)` from the middle of one array as a second object.
  const starts = copyStarts(reaches);
  const parts: { from: number; to: number }[] = [];
  for (const { lo, hi } of [...touched].sort((a, b) => a.lo - b.lo)) {
    const last = parts.at(-1);
    if (last !== undefined && (lo < last.to || (lo === last.to && !starts.has(lo)))) {
      last.to = Math.max(last.to, hi);
    } else {
      parts.push({ from: lo, to: hi });
    }
  }
  const tiles =
    parts.length > 1 &&
    parts[0].from === from &&
    parts.at(-1)!.to === to &&
    parts.every((p, i) => i === 0 || parts[i - 1].to === p.from);
  const partOf = (at: number) => parts.findIndex((p) => at >= p.from && at < p.to);
  if (
    !tiles ||
    [...objects.keys()].some((off) => partOf(off) < 0) ||
    touched.some(({ owner, lo }) => partOf(owner) !== partOf(lo))
  ) {
    return whole;
  }
  // …and a part starts only where the compiler places a local array of its own: at a multiple of
  // its `alignment` (agbcc pads `u8 a[18]` to 20, so a split there declares `b` at sp+20 where the
  // target had it at sp+18; gcc 2.7.2 on MIPS starts every one at a multiple of 8, so a part at
  // sp+20 is placed at sp+24 and the frame grows), and never as ONE byte, which declared alone is
  // a `u8` scalar whose address nothing takes — kept in a register, it drops the frame byte and
  // the store the target made. Such a part joins the one below it, and the lowest one byte joins
  // the one above: fewer parts only ever read as the one object does, so this costs a split,
  // never a value.
  const merged: { from: number; to: number }[] = [];
  for (const p of parts) {
    const last = merged.at(-1);
    if (last !== undefined && (p.from % alignment !== 0 || p.to - p.from === 1 || last.to - last.from === 1)) {
      last.to = p.to;
    } else {
      merged.push({ ...p });
    }
  }
  return merged.length > 1 && merged.every((p) => starts.has(p.from)) ? merged : whole;
}

/** Why the one object's bytes, accessed at two widths, cannot be spelled as a union of per-width
 *  views, or null. A view names an ELEMENT, so every access must sit at a multiple of its own width
 *  from the object's start and every view must tile the object. A runtime index is spelled as a
 *  subscript of the byte view, `sp0.byte[i + 4]` (structure.ts `frameUnionAccess`), where the
 *  index is a byte's: an index wider than a byte would have to be divided back into elements of
 *  its view, which nothing here builds, so it keeps the refusal. So does a qualifier on the
 *  accesses (`publishedToWriter`), which a member access of an unqualified union cannot carry, and
 *  an access wider than a word (mwcc's `lfd` of a double built from halfword stores): a view is a
 *  byte, halfword or word element (`laddr`'s `views`, ir/verify.ts). */
function unionRefusal({ from, to, uses }: { from: number; to: number; uses: FrameUses }): string | null {
  if ([...uses.indexed.values()].flat().some((x) => x.width !== 1)) {
    return 'a runtime index wider than a byte reaches them too, which no view of a union is spelled for';
  }
  if (uses.publishedToWriter.size > 0) {
    return 'the address is stored where a writer may hold it, and a view of a union carries no per-access qualifier';
  }
  for (const m of uses.members) {
    if (m.width > 4) {
      return `the ${m.width}-byte access at [sp,#${m.at}) is wider than a word, and no view of a union is spelled for one`;
    }
    if ((m.at - from) % m.width !== 0) {
      return `the ${m.width}-byte access at [sp,#${m.at}) is not aligned to its width, so no view of a union names it`;
    }
    if ((to - from) % m.width !== 0) {
      return `the ${to - from} bytes are not a whole number of ${m.width}-byte elements, so no view of a union tiles them`;
    }
  }
  return null;
}

/** Why the union object's accesses through a POINTER cannot be spelled as reads and writes at
 *  their own type beside the views, or null. Such an access is one a phi carries there
 *  (`p = c ? &u.h : &gHalf; … *p`): no view names it, since the pointer may hold another object's
 *  address too, so it is spelled through the pointer, at its own width — and that type is the
 *  alias set agbcc at -O2 orders it by (toplev.c:3616 turns on type-based alias analysis). Beside
 *  the views it is sound: a view access is alias set 0 (c-common.c, the COMPONENT_REF walk), which
 *  conflicts with every set, and so is a byte access of any spelling (char). What is left are the
 *  accesses that carry their own set, and two of those with disjoint sets may be reordered:
 *    - two widths through pointers (a `u16` read and a `u32` store, each through a phi) refuse —
 *      compiled, agbcc hoists the read out of the loop the store is in;
 *    - and the pointer's OTHER target is read and written by name at whatever width the lift
 *      names it by, which nothing here relates to the pointer (a `u16` read through `p` beside a
 *      `u32` store to the global `p` may hold: agbcc hoists the read out of the loop the machine
 *      reloaded it in), so every access a pointer access may be reordered across — every store
 *      beside a read, every access beside a store — is held to its width, views and bytes aside.
 *  A width is not a type: one width may still be two alias sets (an enum, a pointer, a `long`
 *  beside an `s32`), which only the printed tree tells, so this decides which frames may be a
 *  union at all and contracts.ts `frameUnionPointerRefusal` judges the types. */
function pointerAccessRefusal(
  ops: readonly Op[],
  onObject: (v: Value) => boolean,
  accessOps: ReadonlyMap<Op, FrameAccessOp>,
): string | null {
  // a view names an access on the object itself (`onObject`), and the byte view a byte at a
  // runtime index off it (structure.ts `frameUnionByte`) — a byte is alias set 0 under any
  // spelling, so it is left out with the views; any other access was carried there by a phi
  const through = [...accessOps.keys()].filter((op) => !onObject(op.operands[0]) && (op.attrs.width as number) !== 1);
  const widths = new Set(through.map((op) => op.attrs.width as number));
  if (widths.size > 1) {
    return `at ${[...widths].join(' and ')} bytes wide, and type-based alias analysis can reorder one past the other`;
  }
  if (through.length === 0) {
    return null;
  }
  const [w] = widths;
  const writes = through.some((op) => op.opcode === 'store');
  const across = ops.find(
    (op) =>
      (op.opcode === 'store' || (writes && op.opcode === 'load')) &&
      !onObject(op.operands[0]) &&
      (op.attrs.width as number) !== 1 &&
      (op.attrs.width as number) !== w,
  );
  return across === undefined
    ? null
    : `read or written ${w} bytes wide, beside a ${across.attrs.width as number}-byte ${across.opcode} the ` +
        'pointer may also reach by another name, and type-based alias analysis can reorder one past the other';
}

/** The views a union object's accesses use, as `laddr`'s `views` attr: one entry per view, its
 *  element width in bytes, NEGATIVE for a signed narrow view — which views, by the rule
 *  raise/structs.ts declares a struct member's union by (ir/types.ts `unionViewSigns`). A word's
 *  one view is `s32` whichever sign it carries, so it is entered unsigned. Widest first, unsigned
 *  before signed. Every access counts: a byte at a runtime index, whose view the byte view is, and
 *  one through a pointer, which names no view but is a width the bytes are read at. */
function unionViews(accesses: readonly Op[]): number[] {
  const byWidth = new Map<number, { isLoad: boolean; signed: boolean; stamped: boolean }[]>();
  for (const op of accesses) {
    if (op.opcode === 'load' || op.opcode === 'store') {
      const w = op.attrs.width as number;
      (byWidth.get(w) ?? byWidth.set(w, []).get(w)!).push({
        isLoad: op.opcode === 'load',
        signed: (op.attrs.signed as boolean) ?? false,
        stamped: op.opcode === 'store' && op.attrs.signed !== undefined,
      });
    }
  }
  return [...byWidth]
    .sort(([a], [b]) => b - a)
    .flatMap(([w, accesses]) => unionViewSigns(w, accesses).map((sg) => (sg && w !== 4 ? -w : w)));
}

/** THE ELEMENT EACH PROVEN PART IS DECLARED WITH, from the census of its own accesses — the way
 *  `unionViews` types a union's views from theirs — stamped `elem` on the part's `laddr` (a width in
 *  bytes, negative for a signed narrow one; absent is the storage default, `u8`).
 *
 *  A part is an object of the source's (`provenParts`), and its bare element `sp64[i]` is not the
 *  same compile as the cast `((u16 *)sp64)[i]` beside a second array whose base agbcc holds (see
 *  structure.ts `framePartDecls`) — but the bare spelling exists only for an access of the declared
 *  element's width and extension, so a part of `u16` or `s8` elements declared `u8` reaches no
 *  access bare. Every access agreeing on one element is the evidence a declaration of it needs. An access that disagrees with the declaration keeps its cast, which is
 *  one value under any declaration (structure.ts `bareArrayElement`), so the stamp never changes
 *  what an access reads; nor what it aliases, since a bare element of a `u16` array is a `u16`
 *  lvalue, the type the cast it replaces names.
 *
 *  - One width over every access (a block copy or any other escape has none), aligned to it — the
 *    part's start, its size and every fixed offset — else the storage default.
 *  - Its extension from the LOADS: one extension is that one, both is no element (no evidence picks
 *    between them). An unsigned byte read whose every reader sign-extends it is either: agbcc has
 *    no `ldrsb` with an immediate offset and mwcc no signed byte load at all, so `s8 a[64]`'s `a[3]`
 *    is that read (structure.ts `declaredExtendedRead` spells it bare once the part says `s8`). With
 *    no load committing, such a read makes the element signed, and else a store raise/storesign.ts
 *    stamped signed does, as `unionViewSigns` reads a view's.
 *  - A word is one element whatever its loads say (`scalarTypeForAccess`).
 *  An access whose part is not known — one through a pointer a phi carries, an index nothing bounds
 *  — leaves every part at the default: its width is not counted, so no census is whole. */
function stampPartElements(
  irBlocks: readonly Block[],
  laddrs: readonly Op[],
  accessOps: ReadonlyMap<Op, FrameAccessOp>,
): void {
  const bases = laddrs.map((d) => d.results[0]);
  const start = laddrs.map((d) => d.attrs.off as number);
  const end = laddrs.map((d) => (d.attrs.off as number) + (d.attrs.count as number));
  const entry = elementCensus(irBlocks);
  const census = laddrs.map((): ElementAccess[] => []);
  for (const [op, { index }] of accessOps) {
    const fixed = bases.indexOf(op.operands[0]);
    const reach = index?.reach ?? null;
    const part =
      fixed >= 0 ? fixed : reach === null ? -1 : start.findIndex((lo, i) => reach.lo >= lo && reach.hi <= end[i]);
    if (part < 0) {
      return;
    }
    census[part].push(entry(op, fixed >= 0));
  }
  laddrs.forEach((d, i) => {
    const elem = elementOf(census[i], start[i], d.attrs.count as number);
    if (elem !== null && elem !== 1) {
      d.attrs = { ...d.attrs, elem };
    }
  });
}

/** One access in an element census: its width, its offset off the object where it is fixed, and
 *  what it says of the extension. */
type ElementAccess = { width: number; at: number | null; load: boolean; signed: boolean | null; stamped: boolean };

/** The census entry of each access, read off the IR as it stands. */
function elementCensus(irBlocks: readonly Block[]): (op: Op, fixed: boolean) => ElementAccess {
  const users = new Map<Value, Op[]>();
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    op.operands.forEach((v) => (users.get(v) ?? users.set(v, []).get(v)!).push(op));
  }
  return (op, fixed) => {
    const width = op.attrs.width as number;
    const load = op.opcode === 'load';
    // …a sign extension as the frontend lifts it: mwcc's `extsb`, or the `lsl #24; asr #24` pair
    // (the idiom stage folds it to a `sext` later, pattern/engine.ts `sextPat`)
    const extends8 = (u: Op): boolean =>
      (u.opcode === 'sext' && u.attrs.width === 8) ||
      (u.opcode === 'shl' &&
        u.attrs.imm === 24 &&
        (users.get(u.results[0]) ?? []).length > 0 &&
        users.get(u.results[0])!.every((s) => s.opcode === 'shr_s' && s.attrs.imm === 24));
    const readers = load ? (users.get(op.results[0]) ?? []) : [];
    const either = width === 1 && op.attrs.signed !== true && readers.length > 0 && readers.every(extends8);
    return {
      width,
      at: fixed ? (op.attrs.off as number) : null,
      load,
      signed: !load || either ? null : op.attrs.signed === true,
      stamped: !load && op.attrs.signed === true,
    };
  };
}

/** The element a whole census agrees on, as `elem` spells it (a width, negative for a signed
 *  narrow one, `1` the storage default), or null where it agrees on none (see `stampPartElements`). */
function elementOf(accesses: readonly ElementAccess[], start: number, count: number): number | null {
  const widths = new Set(accesses.map((a) => a.width));
  if (widths.size !== 1) {
    return null;
  }
  const [w] = widths;
  if (start % w !== 0 || count % w !== 0 || accesses.some((a) => a.at !== null && a.at % w !== 0)) {
    return null;
  }
  const signs = new Set(accesses.flatMap((a) => (a.signed === null ? [] : [a.signed])));
  if (signs.size > 1) {
    return null;
  }
  const signed = signs.size === 1 ? [...signs][0] : accesses.some((a) => a.load || a.stamped);
  return signed && w !== 4 ? -w : w;
}

/** THE ROWS OF A LONE FRAME ARRAY whose constant column the compiler added to its address before
 *  the row (target.ts `columnBeforeRowFrameBase`), stamped `cols` (and `elem`, as a part's) on its
 *  `laddr`, which declares it `T a[R][C]` (structure/memory-access.ts `laddrType`) and spells each
 *  element `a[i][k]` (structure.ts `framePartDecls`). `u16 a[6][2]`'s `a[i][1]` is `(sp + 2) + i*4`,
 *  where the struct row and the cast asmlift otherwise spells are `(sp + i*4) + 2`, a different
 *  compile on agbcc: the bytes read are the same, and the base is the one fact that tells them apart.
 *
 *  Stamped only where every access agrees on one element (`elementOf`) and every use of the object
 *  is an access at a fixed offset, a call it is handed to whole, or a load or store at
 *  `(a + c) + x`, with `x` the machine's own scale of ONE row index by a row stride `S` (`shl`,
 *  `mul`) shared by all of them, `c` a whole element inside one row, `S` a whole number of at
 *  least two elements tiling the object — and at least one such `c` is not 0 and was added before
 *  the index (`rebased` holds the sums where it was added after). One column added after refuses:
 *  the object's own accesses then disagree about its shape. An access the audit qualified refuses
 *  too, its qualifier needing the cast.
 *
 *  A WORD element is stamped too, as a pick: a struct row of words compiles as the array does
 *  (target.ts `columnBeforeRowFrameBase`), so `s32 a[R][C]` matches whichever of the two the
 *  source had, where the cast compiles unlike both. Only below the word does the base also refuse
 *  the struct row, which is why no struct row is ever declared here.
 *
 *  KNOWN GAP, each keeping the cast it had without the stamp, byte for byte: only a LONE object is
 *  read here (`keepAsOneObject`'s branch for one `laddr`; verify.ts allows `cols` on no part), so
 *  `u16 a[6][2]` beside a second array in one kept frame keeps `((struct Elem0 *)((u32)sp0 + 2))`;
 *  a row index agbcc sign-extends folds its scale into the extension's `asr` (`lsl #24; asr #22`
 *  for an `s8` row of four bytes), whose `linearFactor` is 1, no row stride; and reads of one
 *  object at both extensions (`ldrh` and `ldrsh`) agree on no element (`elementOf`).
 *
 *  KNOWN GAP, both outside this stamp: (1) `elem` is stamped on a lone object only beside
 *  `cols` (verify.ts allows `elem` on a non-part only there), so a lone narrow array with no
 *  column added before its row keeps `u8` storage read through casts — `u16 t[12]` read `t[a]`
 *  lifts `u8 sp0[24]` and `p0 = (u16 *)sp0`, and `u16 t[6][2]` read only at column 0 keeps
 *  `((struct Elem0 *)sp0)[a]`, both compiling unlike the source on agbcc. The access widths alone
 *  witness that element, as they do a part's (`stampPartElements`); stamping it on every lone
 *  object is its own change, to be measured on the whole bench. (2) A column added AFTER the row
 *  (`rebased`) is the other side of the same expr.c fact, a positive witness for a STRUCT row,
 *  but it is read here only to refuse: `struct { u16 x, y; } t[6]` read `t[a].y` keeps
 *  `((struct Elem1 *)((u32)sp0 + 2))[a]`, and no candidate declares the struct row. */
function stampRows(
  irBlocks: readonly Block[],
  object: Op,
  accessOps: ReadonlyMap<Op, FrameAccessOp>,
  rebased: ReadonlySet<Value>,
): void {
  const base = object.results[0];
  const count = object.attrs.count as number;
  const defOf = new Map<Value, Op>();
  const users = new Map<Value, Op[]>();
  const carried = new Set<Value>();
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    op.results.forEach((v) => defOf.set(v, op));
    op.operands.forEach((v) => (users.get(v) ?? users.set(v, []).get(v)!).push(op));
    (op.successors ?? []).forEach((sx) => sx.args.forEach((v) => carried.add(v)));
  }
  if (carried.has(base)) {
    return;
  }
  const constOf = (v: Value): number | undefined => {
    const d = defOf.get(v);
    return d?.opcode === 'const' ? (d.attrs.value as number) : undefined;
  };
  // the column a value addresses: 0 for the object, `c` for `add(object, c)`
  const colOf = (v: Value): number | undefined => {
    if (v === base) {
      return 0;
    }
    const d = defOf.get(v);
    if (d?.opcode !== 'add' || d.operands.length !== 2) {
      return undefined;
    }
    const at = d.operands.indexOf(base);
    return at < 0 ? undefined : constOf(d.operands[1 - at]);
  };
  // the row stride a value is the machine's scale of: the number every value of it is a multiple
  // of (`linearFactor`: agbcc's `i * 6` is `((i << 1) + i) << 1`)
  const strideOf = (v: Value): number => linearFactor({ defs: defOf, constOf }, v);
  // …of ONE row index: a shift or a constant product at its top (`(a * 3 + b) << 2` is the row
  // `a * 3 + b`), or else a form of one runtime value (agbcc's `(i << 1) + i`). Two runtime terms
  // at the top (`i * 6 + j * 12`, a rank-3 `a[j][i][k]`) are a rank the declaration would not
  // have, and memory-access.ts's split would spell no access by its rows.
  const oneRow = (v: Value): boolean => {
    const d = defOf.get(v);
    if (
      (d?.opcode === 'shl' || d?.opcode === 'mul') &&
      (d.operands.length === 1 || constOf(d.operands[1]) !== undefined)
    ) {
      return true;
    }
    const terms = linearTerms({ defs: defOf, constOf }, v);
    return terms !== undefined && [...terms.keys()].filter((t) => t !== 1).length === 1;
  };
  // …through the `+ 0` a register-offset load adds where it has no offset (agbcc's `ldrsh`)
  const zeroOf = (u: Op): Value | undefined =>
    u.opcode === 'add' && u.operands.length === 2 && constOf(u.operands[1]) === 0 ? u.results[0] : undefined;
  const throughZero = (v: Value): Value => {
    const d = defOf.get(v);
    return d !== undefined && zeroOf(d) !== undefined ? d.operands[0] : v;
  };
  const accessAt = (u: Op, v: Value): boolean =>
    (u.opcode === 'load' || u.opcode === 'store') && u.operands[0] === v && !u.operands.slice(1).includes(v);
  const entry = elementCensus(irBlocks);
  const census: ElementAccess[] = [];
  const rows: { col: number; stride: number; before: boolean }[] = [];
  for (const [op, { index }] of accessOps) {
    if (op.attrs.volatile === true) {
      return;
    }
    if (index === undefined && op.operands[0] !== base) {
      return;
    }
    census.push(entry(op, index === undefined));
    if (index === undefined) {
      continue;
    }
    const sum = defOf.get(throughZero(op.operands[0]));
    if (sum?.opcode !== 'add' || sum.operands.length !== 2 || (op.attrs.off as number) !== 0) {
      return;
    }
    const k = sum.operands.findIndex((v) => colOf(v) !== undefined);
    const stride = k < 0 || !oneRow(sum.operands[1 - k]) ? 0 : strideOf(sum.operands[1 - k]);
    if (stride === 0) {
      return;
    }
    rows.push({ col: colOf(sum.operands[k])!, stride, before: !rebased.has(sum.results[0]) });
  }
  // …and the object goes nowhere else: each use is an access, a call, a column, or a row sum
  // whose every use is an access through it
  const accessesOnly = (v: Value): boolean =>
    !carried.has(v) &&
    (users.get(v) ?? []).every((u) =>
      zeroOf(u) !== undefined ? accessesOnly(zeroOf(u)!) : accessAt(u, v) && accessOps.has(u),
    );
  const sumsOnly = (v: Value): boolean =>
    !carried.has(v) && (users.get(v) ?? []).every((s) => s.opcode === 'add' && accessesOnly(s.results[0]));
  for (const u of users.get(base) ?? []) {
    const column = u.opcode === 'add' && colOf(u.results[0]) !== undefined;
    const ok =
      (accessAt(u, base) && accessOps.has(u)) ||
      u.opcode === 'call' ||
      (column ? sumsOnly(u.results[0]) : u.opcode === 'add' && accessesOnly(u.results[0]));
    if (!ok) {
      return;
    }
  }
  const elem = elementOf(census, 0, count);
  const w = elem === null ? 0 : Math.abs(elem);
  const strides = new Set(rows.map((r) => r.stride));
  if (w === 0) {
    return;
  }
  const [stride] = strides;
  if (
    strides.size !== 1 ||
    stride % w !== 0 ||
    stride / w < 2 ||
    count % stride !== 0 ||
    rows.some((r) => r.col < 0 || r.col >= stride || r.col % w !== 0 || (r.col !== 0 && !r.before)) ||
    !rows.some((r) => r.col !== 0)
  ) {
    return;
  }
  object.attrs = { ...object.attrs, cols: stride / w, ...(elem !== null && elem !== 1 ? { elem } : {}) };
}

/** One object's shape: `count` elements of `width` bytes. */
interface ObjectShape {
  readonly width: number;
  readonly count: number;
}

/** The per-object model's reading of every object. */
interface ObjectShapes {
  readonly extent: ReadonlyMap<number, ObjectShape>;
  /** the declared struct each return temp is, by offset */
  readonly aggregateAt: ReadonlyMap<number, IrType>;
  /** each object over a slot the slot model keys, as `[off, width]`, refused last (`failIfSlotKeysIt`) */
  readonly overSlot: readonly (readonly [number, number])[];
}

const span = (o: ObjectShape) => o.width * o.count;

function slotKeys(usedSlotOffsets: ReadonlySet<number>, off: number, width: number): boolean {
  return [...usedSlotOffsets].some((slot) => overlaps(off, width, slot, 4));
}

/** The SHAPE of each object — `count` elements of `width` bytes, spanning `width * count` —
 *  and then that its bytes belong to nothing else.
 *
 *  AN OBJECT OVER A SLOT IS REFUSED LAST, after the one-object answer is asked: that answer
 *  routes every word of the local area through `laddr`, so no slot is left for the object to
 *  overlap, and refusing first would decline exactly the frames it exists for — an object at
 *  [sp,#0] whose first member is a word stored `str rN, [sp]`, or a by-value struct parameter
 *  spilled word by word and read through `mov rD, sp` where nothing escapes. The other per-object
 *  refusals here go through `shapeRefused`, for the same reason: where nothing escapes, each of
 *  them asks for that answer too (`chooseFrameModel`). */
function objectShapes({
  objects,
  uses,
  owned,
  declared,
  usedSlotOffsets,
  returnsWithoutHiddenPointer,
  model,
  fail,
}: {
  objects: ReadonlyMap<number, readonly Op[]>;
  uses: FrameUses;
  owned: FrameRange;
  declared: FrameRange;
  usedSlotOffsets: ReadonlySet<number>;
  returnsWithoutHiddenPointer: (callee: string) => boolean;
  model: ModelChoice;
  fail: Refuse;
}): ObjectShapes {
  const extent = new Map<number, ObjectShape>();
  const aggregateAt = new Map<number, IrType>();
  const overSlot: [number, number][] = [];
  for (const [off, acc] of uses.accesses) {
    const byIndex = uses.indexed.get(off) ?? [];
    const temps = uses.returnTemps.get(off);
    const passed = uses.byValueReads.get(off);
    if (passed !== undefined) {
      // A struct passed BY VALUE (`foldByValueArgs`): this function writes and reads its members,
      // and the call reads it whole. A struct-return temp passed on, an index, or any other use of
      // the address is not modelled.
      const type = passed[0].type;
      const at = `the object at [sp,#${off}) is passed by value as ${structSpelling(type)}`;
      if (temps !== undefined) {
        fail(`${at}, and is also the storage a call returns a struct into — not modelled`);
      }
      if (passed.some((p) => !typeEquals(p.type, type))) {
        fail(`${at} to calls declared to take different types`);
      }
      if (byIndex.length > 0) {
        fail(`${at}, and this function also indexes it — only its members' accesses are modelled`);
      }
      if (uses.useCount.get(off) !== acc.length + passed.length) {
        fail(`${at}, and its address is also used another way — only its members' accesses are modelled`);
      }
      const size = type.kind === 'struct' ? type.size! : 0;
      const past = uses.fixed.find(
        (f) => uses.accessOps.get(f.op)?.off === off && (f.at < off || f.at + f.width > off + size),
      );
      if (past !== undefined) {
        fail(`${at}, and this function accesses [sp,#${past.at}) of width ${past.width}, past the struct`);
      }
      extent.set(off, { width: 1, count: size });
      aggregateAt.set(off, type);
      continue;
    }
    if (temps !== undefined) {
      // The callee writes the whole struct and this function names it as the call's destination,
      // and READS it: each load is of bytes inside the struct, which the struct's declaration
      // types (raise/aggmembers.ts reads a word's members, structure.ts spells a member access).
      // A write, an index, or any other use of the address is not modelled.
      const callee = temps[0].attrs.target as string;
      const type = temps[0].results[0].type;
      const spelling = type.kind === 'struct' ? (type.declared ?? `struct ${type.name}`) : typeToString(type);
      const at = `the object at [sp,#${off}) is where \`${callee}\` returns ${spelling}`;
      if (temps.some((t) => !typeEquals(t.results[0].type, type))) {
        fail(`the object at [sp,#${off}) is the struct-return storage of calls declared to return different types`);
      }
      if (acc.some((a) => !a.isLoad) || byIndex.length > 0) {
        fail(
          `${at}, and this function also ${byIndex.length > 0 ? 'indexes' : 'writes'} it — only a read of a ` +
            'returned struct is modelled',
        );
      }
      if (uses.useCount.get(off) !== temps.length + acc.length) {
        fail(`${at}, and its address is also used another way — only the call it is returned by is modelled`);
      }
      const size = returnedSize(temps[0]);
      const past = uses.fixed.find(
        (f) => uses.accessOps.get(f.op)?.off === off && (f.at < off || f.at + f.width > off + size),
      );
      if (past !== undefined) {
        fail(`${at}, and this function reads [sp,#${past.at}) of width ${past.width}, past the struct`);
      }
      extent.set(off, { width: 1, count: returnedSize(temps[0]) });
      aggregateAt.set(off, type);
      continue;
    }
    if (acc.length === 0) {
      // An object with no access of its own has no declared type and no extent, and the two
      // ways it gets there are two different gaps. Its bytes may already be keyed by the slot
      // model, which one byte is enough to decide; otherwise nothing in-function pins it at
      // all, and a guessed declaration is the plausible-but-wrong class.
      if (slotKeys(usedSlotOffsets, off, 1)) {
        overSlot.push([off, 1]);
        continue;
      }
      const why = notTheWholeArea(off, byIndex.length > 0, {
        objects,
        uses,
        declared,
        returnsWithoutHiddenPointer,
      });
      if (why !== null) {
        model.shapeRefused(
          (byIndex.length > 0
            ? 'the captured address is addressed only through a runtime index'
            : 'the captured address is never dereferenced in this function') +
            `, so nothing pins the local object type — and ${why}`,
        );
        // …asked for the one object instead, which sizes no object of its own
        continue;
      }
      // An indexed access reads THROUGH A CAST on the storage declared below, at its own width
      // and signedness, as an access to the one object does (`keepAsOneObject`), so the accesses
      // wider than a byte must be of one width, one alias set (`indexedWidth`).
      const index = indexedWidth(byIndex);
      if (index.refusal !== null) {
        model.shapeRefused(`a runtime index into the object at [sp,#${off}) ${index.refusal}`);
      }
      // STORAGE, NOT A TYPE. The reservation says how many bytes the frame holds and the
      // conjuncts above say they are all this object's, so the declaration commits to an EXTENT
      // and to nothing else: `u8 name[n]` over the declared range, unsigned bytes because no
      // access named an element type and inventing one is the guess this refuses everywhere else.
      // An indexed access names only its own width, which its cast spells where it reads.
      //
      // THE EXTENT IS A ROUNDED ONE, stated because it is not a defect. agbcc reserves the
      // local area in whole words, so a source object of 13, 14, 15 or 16 bytes all reserve
      // sixteen — compiled and diffed at the row's own flags, `u8 x[0xD]` and `u8 x[0x10]`
      // reach the same object where `u8 x[0xC]` and `u8 x[0x11]` do not. What is declared is
      // the RESERVATION, which is the thing the asm carries; every source extent inside one
      // word of it emits the same object, so no member of that class is more right than this.
      //
      // NO COMPILER TERM, unlike `capturedObjectIsTheWholeFrame`, whose one-word reading is a
      // fact about what agbcc puts in a four-byte frame. This argument needs only that the
      // reservation ROUNDS UP to some granularity, which is a property of every stack ABI, and
      // it declares the reservation rather than a guess inside it — so a coarser rounding makes
      // the declared extent coarser too, never wrong about the bytes the machine reserved.
      extent.set(off, { width: 1, count: declared.to - declared.from });
      continue;
    }
    if (byIndex.length > 0) {
      model.shapeRefused(
        `a runtime index into the object at [sp,#${off}), which an access of its own types as one ` +
          'scalar — only the untyped storage of the whole declared area is indexed',
      );
    }
    const widths = new Set(acc.map((a) => a.width));
    if (widths.size > 1) {
      model.shapeRefused(`the accesses through the captured address disagree on width (${[...widths].join(' vs ')})`);
    }
    // …and on SIGNEDNESS, over the loads, for the same reason: one declared type extends one
    // way, so an object read by both `ldrsb` and `ldrb` has no faithful declaration —
    // `sp4 - sp4` would fold to 0 where the machine computes sext(b) - zext(b). Loads only: a
    // store extends nothing, and `strb` beside `ldrsb` is not a disagreement.
    const signs = new Set(acc.filter((a) => a.isLoad).map((a) => a.signed));
    if (signs.size > 1) {
      model.shapeRefused(
        'the loads through the captured address disagree on signedness — one declared type extends one way',
      );
    }
    // …and a scalar this function only READS is the callee's to fill, which is what a struct
    // return's hidden temp is: agbcc spells `s = mk(x)` above an outgoing block as `add r0, sp,
    // #0x4 / bl mk / ldr r0, [sp, #0x4]`, instruction for instruction an out-parameter call. The
    // question the whole-frame and untyped arms ask, asked of every object.
    const whyItStands = acc.some((a) => !a.isLoad)
      ? null
      : hiddenReturnPointerStands(off, uses.arg0Callees, returnsWithoutHiddenPointer);
    if (whyItStands !== null) {
      fail(`the object at [sp,#${off}) is never written here, and ${whyItStands}`);
    }
    extent.set(off, { width: acc[0].width, count: 1 });
  }
  // Each object must own its bytes outright: inside the reserved local area, clear of every SSA
  // slot (`overSlot`, refused last), and clear of every other object.
  const objs = [...extent].sort((x, y) => x[0] - y[0]);
  for (const [off, obj] of objs) {
    if (off < owned.from || off + span(obj) > owned.to) {
      fail(`the object at [sp,#${off}) of width ${span(obj)} lies outside the reserved local area`);
    }
    if (slotKeys(usedSlotOffsets, off, span(obj))) {
      overSlot.push([off, span(obj)]);
    }
  }
  for (let i = 1; i < objs.length; i++) {
    const [off, obj] = objs[i];
    const [prev, prevObj] = objs[i - 1];
    if (overlaps(prev, span(prevObj), off, span(obj))) {
      model.shapeRefused(`the objects at [sp,#${prev}) and [sp,#${off}) overlap — one byte, two models`);
    }
  }
  return { extent, aggregateAt, overSlot };
}

/** THE FRAME RESERVATION IS AN EXTENT, when the declared local area is provably one object's alone.
 *  `add sp, sp, #-0x10` reserves sixteen bytes; if exactly one address-taken object sits at the
 *  bottom of the DECLARED part of them and the slot model keys none of that part (`overSlot`, which
 *  `objectShapes` asks of every extent), then there is nothing else those bytes can be — a
 *  compiler does not reserve frame for nothing. That is the frame-accounting equation the escape
 *  rules (`FRAME_ESCAPE_GATES`) already solve word by word, asked in the other direction: they
 *  check that the objects and slots TILE the reserved area, this reads the declared range off as
 *  the one object's size.
 *
 *  THE DECLARED RANGE, NOT THE OWNED ONE. Below `declared.from` lies the outgoing stack-argument
 *  block `analyzeOutgoingArgs` licensed — arguments 5+ of this function's calls, which C stages
 *  and never declares — so those bytes are not this object's, and the slots keyed there are those
 *  arguments. The escape gates read the frame the same way: `reaches-a-slot` looks no lower than
 *  `declared.from`, and `reaches-an-unaccounted-word` counts the argument words as accounted.
 *  agbcc lays its locals out like this (ACCUMULATE_OUTGOING_ARGS 1, STARTING_FRAME_OFFSET 0,
 *  thumb.h): `struct S t; f(&t, b, c, d, e, g, h, i)` with an 8-byte `S` reserves 0x18, stages
 *  the four argument words at [sp,#0..#0xc] and puts `t` at [sp,#0x10]. The block is LICENSED by
 *  construction: one not stored on every path is `analyzeOutgoingArgs`'s own blocker, which turns
 *  the slot model off, and every `laddr` mint is behind `slotsOk`.
 *
 *  Returns why it does not apply, or null. Every clause refuses in its own words: the reason an
 *  acceptance did not fire is as much an attribution as the reason a lift declined, and one
 *  sentence covering all of them is how several gaps come to look like one.
 *
 *  FOUR CLAUSES BOUND THIS PATH — a second object, an object that does not start at the bottom of
 *  the declared area, an address that reaches memory rather than a callee, and the callee's
 *  declared return — and each has a test that fails without it. A fifth return, the precautionary
 *  one marked where it sits, has none.
 *
 *  The last two are about an ESCAPE (`wholeAreaEscapeRefusal`), and they are asked only of an
 *  object that escapes or that nothing in this function addresses. An object this function indexes
 *  and never lets go of is written and read by its own indexed accesses alone, so the reservation
 *  is all there is to size it by: `u8 a[8]; for (j = 0; j < 8; j++) a[j] = tbl[j]; return a[i];`. */
function notTheWholeArea(
  off: number,
  indexedHere: boolean,
  {
    objects,
    uses,
    declared,
    returnsWithoutHiddenPointer,
  }: {
    objects: ReadonlyMap<number, readonly Op[]>;
    uses: FrameUses;
    declared: FrameRange;
    returnsWithoutHiddenPointer: (callee: string) => boolean;
  },
): string | null {
  if (objects.size !== 1) {
    return 'another address-taken object shares the frame, so the reservation is not this one alone';
  }
  if (off !== declared.from || declared.to <= declared.from) {
    return 'the object does not start at the bottom of the declared area, so something below it is unaccounted for';
  }
  // PRECAUTIONARY for an object nothing indexes: an address that neither accesses nor escapes
  // already declines where the audit classifies its uses ("flows into `ret`"), so it never arrives
  // here unescaped. Kept because storage declared with no writer is a SILENT wrong answer.
  if (!uses.escaped.has(off)) {
    return indexedHere
      ? null
      : 'the address never leaves this function, so there is no writer of the storage to size it for';
  }
  return wholeAreaEscapeRefusal(off, uses, returnsWithoutHiddenPointer);
}

/** Why the escape of the address at `off` is not one the WHOLE-AREA argument holds, or null. That
 *  argument — the object is every byte of the declared area, so whatever a holder of the address
 *  does through it lands on bytes one declaration owns — is made twice: for one untyped object
 *  (`notTheWholeArea`) and for the one object several captures are members of (`writerNotKept`).
 *  It needs a callee to have been handed the address as an argument, the one holder this frontend
 *  can name; an address that only reached memory has none. A store of the address beside that
 *  call is held with it, whether to an ordinary global or into a device's source register — and
 *  where the store hands the address to something that may write through it (`publishedToWriter`),
 *  only when that callee may write through it too: a bounded block transfer reading its source
 *  names no writer.
 *
 *  The frame's SIZE changes nothing about whose storage it is, so the hidden-pointer question is
 *  the one the one-word arm asks, asked here of the same callees. */
function wholeAreaEscapeRefusal(
  off: number,
  uses: FrameUses,
  returnsWithoutHiddenPointer: (callee: string) => boolean,
): string | null {
  if (!uses.passedToCallee.has(off)) {
    return 'the address is published rather than passed as an argument, and nothing declares what reads it';
  }
  if (uses.publishedToWriter.has(off) && !uses.passedToWriter.has(off)) {
    return (
      'the address is published, and the only callee handed it is a block transfer that reads through it, ' +
      'so nothing declares what reads it'
    );
  }
  return hiddenReturnPointerStands(off, uses.arg0Callees, returnsWithoutHiddenPointer);
}

/** Every escaped object as the rules an escape retracts read it (`FRAME_ESCAPE_GATES`), computed
 *  ONCE, with whether the escape may write and how it left, so a new bound — a callee's declared
 *  extent — has one place to go. */
function frameEscapes({
  irBlocks,
  uses,
  windows,
  shapes: { extent },
  owned,
  declared,
  usedSlotOffsets,
}: {
  irBlocks: readonly Block[];
  uses: FrameUses;
  windows: ReadonlyMap<number, ReadWindow>;
  shapes: ObjectShapes;
  owned: FrameRange;
  declared: FrameRange;
  usedSlotOffsets: ReadonlySet<number>;
}): FrameEscape[] {
  const undefSlots = irBlocks
    .flatMap((blk) => blk.ops.filter((op) => op.opcode === 'undef'))
    .map((op) => slotKeyOffset(op.attrs.key as string))
    .filter((slot) => slot !== null)
    .sort((x, y) => x - y);
  const accountedWords = new Set<number>();
  for (const [off, obj] of extent) {
    for (let w = off - (off % 4); w < off + span(obj); w += 4) {
      accountedWords.add(w);
    }
  }
  for (const slot of usedSlotOffsets) {
    accountedWords.add(slot - (slot % 4));
  }
  const unaccountedIn = (lo: number, hi: number): number | undefined => {
    for (let w = owned.from; w < owned.to; w += 4) {
      if (!accountedWords.has(w) && w < hi && w + 4 > lo) {
        return w;
      }
    }
    return undefined;
  };
  const escapes: FrameEscape[] = [];
  for (const off of uses.escaped) {
    const { lo, hi, why } = windows.get(off)!;
    const writes = mayWrite(uses, off);
    const objectReached = [...extent].find(([o, obj]) => o !== off && o < off + hi && off + lo < o + span(obj));
    let slotReached: FrameEscape['slotReached'];
    for (const slot of usedSlotOffsets) {
      if (slot > off && slot < off + hi) {
        slotReached = { slot, above: true };
        break;
      }
      if (slot < off && slot >= declared.from && slot + 4 > off + lo) {
        slotReached = { slot, above: false };
        break;
      }
    }
    escapes.push({
      off,
      lo,
      hi,
      writes,
      how: uses.passedToCallee.has(off)
        ? 'is passed to a callee'
        : writes
          ? 'is stored to memory'
          : `is handed to a device ${why}`,
      objectReached: objectReached?.[0],
      slotReached,
      undefReached: undefSlots.find((slot) => slot < off + hi && slot + 4 > off + lo),
      unaccountedWord: unaccountedIn(off + lo, off + hi),
    });
  }
  return escapes;
}

function escapeRefusal(id: string, e: FrameEscape): string {
  const at = `the captured address at [sp,#${e.off}) ${e.how}`;
  switch (id) {
    case 'reaches-another-object':
      return e.lo === -Infinity && e.hi === Infinity
        ? 'the captured address escapes, so something outside this function reaches the whole frame — including another object'
        : `${at}, which may read the object at [sp,#${e.objectReached})`;
    case 'writer-over-undef':
      return e.lo === -Infinity && e.hi === Infinity
        ? 'the captured address escapes, so a callee may write any frame offset and an unstored slot is not provably uninitialised'
        : `${at}, which may write the slot at [sp,#${e.undefReached}] — an unstored slot it reaches is not provably uninitialised`;
    case 'reaches-a-slot':
      return !e.slotReached!.above
        ? `${at}, and it may point INTO an object that starts lower — the slot at [sp,#${e.slotReached!.slot}] below it is kept in a register, not the frame`
        : e.writes
          ? `${at}, which may write the slot at [sp,#${e.slotReached!.slot}] — this function's own store there would be forwarded past the write`
          : `${at}, which may read the slot at [sp,#${e.slotReached!.slot}] — this function's own store there is kept in a register, not the frame`;
    default:
      return (
        `the word at [sp,#${e.unaccountedWord}] is neither an object this lift models nor a slot it keys, ` +
        `and the captured address reaches something that may ${e.writes ? 'write' : 'read'} it — nothing accounts for the ` +
        "rest of the frame, so nothing bounds the captured object's extent"
      );
  }
}

/** Proven. Stamp the MACHINE FACTS the audit established — width and signedness are what the
 *  accesses used, so the declaration downstream is a fact, not a guess. The C-level NAME is
 *  deliberately NOT chosen here: identifiers live in the structurer's namespace (params,
 *  locals, globals, the symbol map), which the frontend cannot see — a frontend-chosen `sp0`
 *  silently shadowed a project global of the same name.
 *  `volatile` iff the address is PUBLISHED — written to memory, rather than handed to a
 *  callee. That is the DMA idiom this rule was written for and it IS the source's own
 *  spelling there: klonoa's `DMA_FILL` writes `vu##bit tmp` outright, sa3's does under
 *  `PLATFORM_GBA`, pokeemerald's inside `DMA_FILL_UNCHECKED`, and the address goes to a device
 *  register through a store. Reproducing that source means reproducing the qualifier.
 *
 *  …and iff it is the FIXED source of a block transfer (`filledFrom`), the same idiom through a
 *  BIOS call: every fill macro writes `vu##bit tmp = value; CpuSet((void *)&tmp, …)` (sa3's
 *  cpuset_macros.h, pokeemerald's macro.h). Compiled, the plain spelling is not the same
 *  program: a `u16` parameter stored to a plain `u16 tmp` loses its `lsl`/`lsr` pair, and the
 *  pool loads around the call reorder.
 *
 *  NOT on an ordinary `&local` ARGUMENT, where no source in the corpus writes one and the
 *  qualifier is not free. `void f(u32 i){ s32 w; w = gEnts[i].h; use(&w); four(w,w,w,w); }`
 *  compiles to one `ldr` reloaded into four registers by copies; the structurer emits one C
 *  read per USE rather than per machine load, so `volatile` forbids the CSE and makes it four
 *  `ldr`s — a byte-exact candidate turned into a four-instruction nonmatch (compiled, agbcc
 *  2.9-arm-000512, `-O2 -mthumb-interwork -Wimplicit -fhex-asm -fprologue-bugfix`). It is free
 *  only where the object is read at most once, which is all the rows that first shipped it
 *  did. agbcc also warns `discards qualifiers` at every such call.
 *
 *  NOT because gcc would otherwise delete the store. That claim was here for several releases
 *  and does not reproduce: taking `&tmp` makes the local addressable, so gcc-2.9 keeps the
 *  store with or without the qualifier, measured on store-then-escape, publish-then-fill, and
 *  a loop that stores and escapes each iteration. What the qualifier does change is register
 *  ALLOCATION — the same function compiled `vu16` and `u16` is 98 instructions either way and
 *  differs in three register assignments — which is why it still has to be right. asmlift's
 *  OWN dead-store pass keys on address-taken, not on the qualifier (l3/dce.ts), so dropping the
 *  qualifier here cannot cost a store.
 *
 *  An object whose address never leaves the function needs no volatile and must not pay it.
 *
 *  AN UNTYPED OBJECT REACHES THIS RULE TOO, where the address is both published and handed to
 *  a callee whose return is declared. It cannot pay the price above — that price is a read the
 *  compiler may no longer fold, and an object with no access in this function has none —
 *  compiled at the corpus's flags, the qualified and plain spellings are byte-identical and
 *  differ in two `discards qualifiers` warnings. So the rule is the same rule, and the reason
 *  it is free here is not the reason it is free on a scalar read once. */
function stampObjects(
  objects: ReadonlyMap<number, readonly Op[]>,
  { extent, aggregateAt }: ObjectShapes,
  uses: FrameUses,
): void {
  for (const [off, ops] of objects) {
    const { width, count } = extent.get(off)!;
    const aggregate = aggregateAt.get(off);
    // a declared struct's storage is bytes, whatever signedness its members are read at
    const signed = aggregate === undefined && uses.accesses.get(off)!.some((a) => a.signed);
    for (const op of ops) {
      const qualified = uses.published.has(off) || uses.filledFrom.has(off);
      op.attrs = {
        ...op.attrs,
        width,
        signed,
        count,
        ...(qualified ? { volatile: true } : {}),
        ...(aggregate !== undefined ? { aggregate: true } : {}),
      };
      // a return temp's address points at the struct the call returns
      if (aggregate !== undefined) {
        op.results[0].type = T.ptr(aggregate);
      }
    }
  }
  // The declaration carries the qualifier to an access spelled through the object's own name, and
  // not to one through a phi that carries its address: that phi is a pointer local typed from the
  // access, so `p = c ? &b : gOther; while (*p == 0);` would compile to a loop that never reads
  // `b` again. Such an access carries the qualifier itself.
  for (const [op, { off, through }] of uses.accessOps) {
    const own = objects.get(off)!.some((o) => o.results[0] === through);
    if (!own && (uses.published.has(off) || uses.filledFrom.has(off))) {
      op.attrs = { ...op.attrs, volatile: true };
    }
  }
}

function gcd(a: number, b: number): number {
  return b === 0 ? Math.abs(a) : gcd(b, a % b);
}

/** The size of the struct a call stamped `sret` returns through its argument 0 (frontend/call-plan.ts
 *  types the call's result as that struct, for every frontend whose lowering passes the pointer). */
function returnedSize(call: Op): number {
  const t = call.results[0].type;
  if (t.kind !== 'struct' || t.size === undefined) {
    throw new Error(`a call stamped sret returns ${typeToString(t)}, not a laid-out struct`);
  }
  return t.size;
}

/** The block parameters every incoming value of which is a local's address or another such
 *  parameter: the greatest set closed under that, so a loop-carried address is one too. Each maps to
 *  the frame offsets its incoming addresses name, through such parameters. The entry block's are the
 *  function's parameters, and are left out. */
function mergedFrameAddresses(irBlocks: readonly Block[]): Map<Value, ReadonlySet<number>> {
  const laddrOff = new Map<Value, number>();
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    if (op.opcode === 'laddr') {
      laddrOff.set(op.results[0], op.attrs.off as number);
    }
  }
  const incoming = new Map<Value, Value[]>();
  for (const b of irBlocks.slice(1)) {
    for (const p of b.params) {
      incoming.set(p, []);
    }
  }
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    for (const succ of op.successors) {
      succ.block.params.forEach((p, i) => incoming.get(p)?.push(succ.args[i]));
    }
  }
  const merged = new Set([...incoming].filter(([, vs]) => vs.length > 0).map(([p]) => p));
  for (let changed = true; changed;) {
    changed = false;
    for (const p of merged) {
      if (incoming.get(p)!.some((v) => !laddrOff.has(v) && !merged.has(v))) {
        merged.delete(p);
        changed = true;
      }
    }
  }
  const out = new Map<Value, ReadonlySet<number>>();
  for (const p of merged) {
    const offs = new Set<number>();
    const seen = new Set<Value>([p]);
    const work = [p];
    while (work.length > 0) {
      for (const v of incoming.get(work.pop()!)!) {
        if (laddrOff.has(v)) {
          offs.add(laddrOff.get(v)!);
        } else if (!seen.has(v)) {
          seen.add(v);
          work.push(v);
        }
      }
    }
    out.set(p, offs);
  }
  return out;
}

/** A MERGE OF ONE LOCAL'S ADDRESS IS THAT LOCAL, where a use must name it. Two uses must:
 *
 *  - A STRUCT RETURNED THROUGH IT. gcc rotates a loop that calls a struct-returning function,
 *    `while (lo > 0) { qr = ldiv(lo, 10); … }`, so `addiu a0,sp,16` runs once ahead of the loop and
 *    once in the delay slot of its back branch, and hoists it into both arms of `if (x) a = f(x);
 *    else a = f(x + 1);` ahead of one shared `jal`. The call then reads a block parameter, and the
 *    hidden pointer must be a frame object the audit accepted (`refuseSretOutsideFrame`).
 *  - A CONSTANT MOVE OF IT. agbcc copies `sp` into a register in both arms of an `if` and adds a
 *    member's offset after the join, `mov r4, sp` … `add r0, r4, #4 / bl take`: the address of the
 *    member, which `foldMovedCaptures` folds only off a capture.
 *
 *  Every path hands the phi the same frame address, so the use is handed that address: an `laddr`
 *  of it, minted just ahead of the use. Any other use reads the phi as a pointer to the object
 *  (`addressFlow`), and is left as it is. A merge of two offsets is two objects, and is left for the
 *  audit to judge (`steppedPointers`). Run before the audit, on every frontend. */
export function nameMergedFrameAddresses(irBlocks: Block[]): void {
  const merged = mergedFrameAddresses(irBlocks);
  const consts = new Set(
    irBlocks.flatMap((b) => b.ops.filter((op) => op.opcode === 'const').map((op) => op.results[0])),
  );
  const mustName = (op: Op, i: number): boolean =>
    op.opcode === 'call'
      ? i === 0 && op.attrs.sret === true
      : op.opcode === 'add' && op.operands.length === 2 && consts.has(op.operands[1 - i]);
  for (const b of irBlocks) {
    b.ops = b.ops.flatMap((op) => {
      const named: Op[] = [];
      op.operands = op.operands.map((v, i) => {
        const offs = merged.get(v);
        if (offs === undefined || offs.size !== 1 || !mustName(op, i)) {
          return v;
        }
        const at = mkValue(T.unk(32));
        named.push(mkOp('laddr', { results: [at], attrs: { off: [...offs][0] } }));
        return at;
      });
      return [...named, op];
    });
  }
}

/** A STRUCT RETURNED THROUGH MEMORY IS SPELLED `local = f(..)`, which hands the callee that local's
 *  address: the hidden pointer must be a frame object the audit accepted. A global or a pointer
 *  handed over directly — `gS = f(..)` (agbcc, ido, gcc), IDO's `*p = f(..)`, and the caller's own
 *  hidden pointer forwarded by `return f(..)` — is another spelling, which nothing here states. A
 *  merge of frame addresses never reaches here: one that names one address on every path was handed
 *  that address's `laddr` before the audit (`nameMergedFrameAddresses`), and a merge of two names no one
 *  storage, which the audit refuses (`classifyFrameUses`: `a phi merges the frame objects`). Asked
 *  of every frontend whose call lowering passes the hidden pointer
 *  (`CallLowering.memoryReturn`). */
export function refuseSretOutsideFrame(name: string, irBlocks: readonly Block[], target: TargetDescription): void {
  const laddrs = new Set(
    irBlocks.flatMap((b) => b.ops.filter((op) => op.opcode === 'laddr').map((op) => op.results[0])),
  );
  for (const op of irBlocks.flatMap((b) => b.ops)) {
    if (op.opcode === 'call' && op.attrs.sret === true && !laddrs.has(op.operands[0])) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': \`${op.attrs.target as string}\` returns struct ${typeToString(op.results[0].type)} through the pointer in ${target.argRegs[0]}, ` +
          'and that pointer is not the address of a local of this frame — a struct returned into a global or ' +
          'through a pointer is not modelled',
      );
    }
  }
}

/** THE CALLER-SIDE SEAM. A frontend calls the audit THROUGH this record rather than through the
 *  `auditFrameObjects` binding, so a process outside core can put a wrapped `gates` table in front of a real
 *  lift (`pnpm bench gates --pass frame-objects`): a module-namespace binding is read-only and
 *  cannot be swapped (`apps/benchmark/src/run/gate-census.ts`, WHAT PUTS A PASS IN THE REGISTRY). */
export const FRAME_OBJECT_AUDIT: { run: (audit: FrameObjectAudit) => FrameObjectVerdict } = {
  run: (audit) => auditFrameObjects(audit),
};

/** Internal surface for this module's own tests, and for nothing else. `@asmlift/core` exports
 *  every source path under `./*`, so a plain `export` here would put the audit's stages into the
 *  package's public API, where no consumer should be able to depend on them. The name says what it
 *  is; nothing in `src` reads it. */
export const __testing = {
  frameRefusal,
  foldMovedCaptures,
  frameAddressFacts,
  splitAddressingCopies,
  frameObjects,
  addressFlow,
  classifyFrameUses,
  opPositions,
  escapeWindows,
  readWindow,
  chooseFrameModel,
  objectShapes,
  frameEscapes,
};
