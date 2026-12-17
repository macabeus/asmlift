// asmlift IR — the MLIR-lite substrate shared by all levels.
//
//   - a CFG of basic blocks with TYPED BLOCK-ARGUMENTS (functional-form SSA); no phi
//   - exactly one terminator per block; terminators carry successors + block-arg lists
//   - Value identity is OBJECT IDENTITY, owned by the graph — no module-global counter;
//     textual names are assigned at print time by deterministic traversal
//   - passes transform via replaceAllUsesWith, never in-place opcode/type mutation
//
// The two real representations are this `Fn` (typed-SSA) and the structured `SFn` AST; type
// recovery is an in-place pass on `Fn`.
import type { Opcode } from './opcodes';
import type { IrType } from './types';

export type AttrVal = number | boolean | string | number[];

/** An SSA value. Identity is the object itself; the type may be `unknown` at L1. */
export interface Value {
  type: IrType;
}

/** A branch target: which block, and the arguments bound to its block-parameters. */
export interface Successor {
  block: Block;
  args: Value[];
}

export interface Op {
  opcode: string;
  operands: Value[];
  results: Value[];
  attrs: Record<string, AttrVal>;
  successors: Successor[]; // non-empty only for terminators
}

/** A basic block. `params` are its block-arguments. Must end in exactly one terminator. */
export interface Block {
  params: Value[];
  ops: Op[];
}

/** A function. `blocks[0]` is the entry; its params are the function parameters. */
export interface Fn {
  name: string;
  blocks: Block[];
  /** L1 SIDE DATA (see {@link WriteOrder}); set by the SSA builder, `undefined` on parsed IR.
   *  REQUIRED, not optional, and the `| undefined` is the point: every place that builds an `Fn`
   *  — the copy in `cli/src/report.ts` most of all — has to say what it does with the record, so
   *  a side table added to `Fn` cannot be dropped by a copy that simply never mentions it. */
  writeOrder: WriteOrder | undefined;
  /** L1 SIDE DATA (see {@link SlotHomes}); set by the SSA builder, `undefined` on parsed IR.
   *  REQUIRED-but-possibly-undefined for exactly the reason `writeOrder` is: an optional field is
   *  silently dropped by a copy that never mentions it (`cli/src/report.ts` structuredCloneFn says
   *  so at its own definition), and a fact the structurer reads but the score probe's clone drops
   *  makes that probe's delta a fact about a program asmlift does not emit. */
  slotHomes: SlotHomes | undefined;
  /** L1 SIDE DATA (see {@link ParamEvidence}); set by the SSA builder, `undefined` on parsed IR.
   *  REQUIRED-but-possibly-undefined for exactly the reason `writeOrder` and `slotHomes` are. */
  paramEvidence: ParamEvidence | undefined;
  /** L1 SIDE DATA (see {@link LocalObjects}); set by a frontend that recovered one, `undefined` on
   *  every other `Fn`. REQUIRED-but-possibly-undefined for exactly the reason `writeOrder` is. */
  localObjects: LocalObjects | undefined;
  /** L1 SIDE DATA (see {@link AsmLayout}); set by a frontend, `undefined` on parsed IR.
   *  REQUIRED-but-possibly-undefined for exactly the reason `writeOrder` is. */
  asmLayout: AsmLayout | undefined;
}

/** One block's place in the assembly a frontend lifted it from ({@link AsmLayout}). */
export interface AsmBlockLayout {
  /** the block's position among the function's blocks in the asm text, first block 0 */
  readonly index: number;
  /** the block's instructions without its control transfer, one string per instruction as the
   *  asm spells it (`mnemonic op,op`), followed by `<sym>` (`<sym+0xN>` with an addend) where a
   *  relocation fills in a symbol the operands do not name (frontend/ssa.ts `recordAsmLayout`). A
   *  MIPS delay slot is part of the block it runs in. */
  readonly body: readonly string[];
  /** the positions in `body` of the instructions that make a call, as the frontend's ISA reads them
   *  (Thumb `bl`/`blx` but not a far-jump relay, MIPS `jal`/`jalr`/`bal`, PPC `bl`/`bctrl`/`blrl`) */
  readonly calls: readonly number[];
  /** the block ends in an unconditional jump to a label: neither a fall-through, nor a return,
   *  nor a conditional or indirect branch */
  readonly endsInJump: boolean;
}

/** WHERE THE COMPILER PUT EACH BLOCK, and what it holds besides its branch: a measurement only the
 *  frontend can make. The IR keeps the CFG and drops the order, since `fn.blocks` is a list passes
 *  are free to rewrite (raise/reroll.ts moves a block ahead of another, and inserts one).
 *
 *  The main reader is the return-tail chooser (structure/cross-jumped-tail.ts). Where the compiler
 *  cross-jumps return tails (target.ts `crossJumpsReturnTails`), the layout tells a tail the source
 *  wrote once from one it wrote into every arm, and the CFG cannot. The others: the unfolded
 *  branch constant (structure/unfolded-branch-constant.ts) asks only whether a block has a place in
 *  the asm, and a frontend's `liftsIncomingStackAsParams` scans the bodies for a register formed
 *  from sp (frontend/ssa.ts `someLayoutInstr`). Keyed by Block OBJECT, so a clone re-keys it
 *  (cli/src/report.ts `structuredCloneFn`). A block a pass created has no entry, and every reader
 *  takes a missing entry as "no evidence". Recorded by the Thumb and MIPS
 *  frontends only: no mark is read on mwcc (it declares neither `crossJumpsReturnTails` nor an
 *  unfolded taken-edge constant), so frontend/ppc.ts records none until one is, and a PPC lift's
 *  `asmLayout` is undefined.
 *
 *  AN ENTRY DESCRIBES THE ASM BLOCK THE IR BLOCK WAS LIFTED FROM, whatever raising later did to the
 *  IR block. A return sunk into it, or ops a fold absorbed (shortcircuit, tailsink, divpow2), leave
 *  the entry as the frontend wrote it. So `endsInJump` and `body` say what the compiler emitted,
 *  not what the block holds now: over the agbcc lifts of the 620 functions the join re-spells
 *  (2026-11-05), 786 of 10520 blocks have an entry saying they end in a jump and no longer end in a
 *  `br`. The return-tail chooser reads exactly that, the asm terminator. A reader of the current
 *  block reads its ops.
 *
 *  BUT ON MIPS THE ASM IS THE NORMALISED ASM. frontend/mips.ts records the layout after
 *  `normaliseBranchLikely`, which gives a likely branch's slot a block of its own and retargets an
 *  unconditional `b T` whose slot copies the word at T-4 to that word, emptying the slot.
 *  Such a `b`'s entry has `body` ending in `nop` where the compiler emitted the copied word
 *  (`func_80A42DB4_jp`'s `b` at 0x80A42DCC, whose slot is `sw zero,0(a3)`), so every MIPS mark
 *  reads the normalised body, not the emitted one. */
export type AsmLayout = Map<Block, AsmBlockLayout>;

/** Where a function-scope static lives, which decides how its definition is spelled: `rodata` is
 *  `const` with an initializer, `data` has an initializer, `bss` has none. */
export type LocalObjectSection = 'rodata' | 'data' | 'bss';

/** One function-scope static, as the target defines it (frontend/local-object.ts). */
export interface LocalObject {
  /** the name the source wrote — the linker name without the compiler's counter */
  name: string;
  /** the linker name the target carries (`tide.3`, `sprHideTbl$797`) */
  symbol: string;
  /** the counter in that name, which is the order the source declared the function's statics in
   *  (frontend/reloc-symbol.ts `localStaticName`) */
  order: number;
  section: LocalObjectSection;
  /** bytes */
  size: number;
  /** the initial contents in target byte order; absent exactly for a `bss` object */
  bytes?: Uint8Array;
  bigEndian: boolean;
  /** What an assembler LISTING shows of an initialized definition beyond its bytes, absent where
   *  the target is an object file, which keeps no directives. */
  directives?: LocalObjectDirectives;
  /** What an object FILE records of where the object sits, absent for an assembler listing, whose
   *  `.align` is among its directives. */
  placement?: LocalObjectPlacement;
  /** Every address the initializer holds, in offset order — the words a relocation fills in at
   *  link time, which the bytes alone do not carry. Absent for an object holding none. The bytes
   *  under one say nothing: the relocation's `addend` is the whole of it. */
  relocs?: readonly LocalObjectReloc[];
  /** The object is the compiler's own, under a label the source never wrote (agbcc's `.LC0`): the
   *  constant image a local aggregate's initializer is copied from. `name` is then the label, no
   *  declaration spells it, and it reaches the C only as that local's initializer
   *  (l3/constinit.ts). */
  anonymous?: true;
}

/** The bytes of every address an initializer holds ({@link LocalObjectReloc}): a pointer's, on every
 *  target whose initializers the frontends relocate (agbcc's `.word sym`, mwcc's `R_PPC_ADDR32`). */
export const LOCAL_OBJECT_ADDRESS_BYTES = 4;

/** One address an initializer holds: the pointer-width word at byte `offset` of the object is
 *  `symbol`'s address plus `addend` — an ordinary global's, the only kind a declaration outside the
 *  function can name (frontend/reloc-symbol.ts). */
export interface LocalObjectReloc {
  offset: number;
  symbol: string;
  addend: number;
}

/** What an object file records of where a static sits. */
export interface LocalObjectPlacement {
  /** the alignment the compiler gave the object (mwcc's `.comment` record for its symbol) */
  align: number;
  /** the object file's own section (`.sbss`, where {@link LocalObject.section} says `bss`) */
  section: string;
  /** its offset in that section */
  offset: number;
}

/** An initialized static's data directives, as the compiler wrote them. The compiler writes each
 *  scalar of the initializer with the directive of its width, and aligns the object to its type's
 *  alignment; both are facts about the source's TYPE that the bytes alone have lost. */
export interface LocalObjectDirectives {
  /** the alignment the object was placed at, in bytes (`.align N` ahead of the label: 2^N; none: 1) */
  align: number;
  /** the width every value directive writes, when they all agree (`.word` → 4); padding does not count */
  unit?: number;
  /** the directives share a `unit` narrower than a word and one wrote a negative value, which the
   *  compiler only does for a signed element type */
  negative: boolean;
  /** every value directive writes a string (`.ascii`), as the compiler writes a string literal —
   *  whole, or as the elements of an array or struct of strings */
  string: boolean;
  /** every run of padding among the value directives, as [byte offset, byte length], when there
   *  is one: in an array, the elements its brace initializer left out — the compiler writes every
   *  element the source spelled, zero or not, as a value, and each run it left out as a `.space`
   *  (varasm.c `output_constructor`), wherever the run falls: after the last value, ahead of the
   *  first, or between two (a designator, a nested brace's short row). In a struct, alignment too. */
  gaps?: [number, number][];
}

/** The function-scope statics a function DEFINES, keyed by {@link LocalObject.symbol} — the object a
 *  `gaddr` of that name denotes. The IR keeps the linker name because it carries a `.` or `$` that
 *  no C identifier and no declared symbol has, so a static can never be one name with a global of
 *  its source name (a symbol map's `tide` beside `tide.3`); structure spells it by its source name.
 *  A `gaddr` names a symbol some declaration elsewhere describes; these have none, because the
 *  source defined them inside the function, so the definition travels with the function to the
 *  emitter, which writes it in the body (structure/local-statics.ts). */
export type LocalObjects = ReadonlyMap<string, LocalObject>;

/** What the machine's own object shows about each ENTRY PARAMETER, beyond the value graph — two
 *  observations the lift destroys, recorded so raise/paramwidth.ts can read them. Every entry
 *  parameter of a lifted function has an entry; a `Fn` with no map is one nobody measured.
 *
 *  BOTH ARE OBSERVATIONS, NOT VERDICTS. What a compiler's object shows for a narrow DECLARED
 *  parameter is a fact about a TARGET, and this builder holds none; `target.ts`
 *  `compilerBehaviors.narrowParamWitness` decides what the pair means, and the disassemblies for
 *  each value live there.
 *
 *  `deadHome` — THE STORE DOES NOT REACH THE IR. Every slot-modelling frontend spells a word
 *  sp-relative store as a write to the SSA key `sp@k` instead of a `store` op (`stackSlotKey`), so
 *  a slot nothing reloads has no reader, no op and no value: it simply is not there by L1. MIPS and
 *  Thumb lift such a store. PowerPC refuses it, because an unread slot store may be a call's
 *  outgoing stack argument; in a function that makes no call, mwcc's local area takes such a store
 *  as a store to a frame object instead of a slot (frontend/ppc.ts `measurePpcFrame`). Either way a
 *  PowerPC lift never reports a dead home. A
 *  parameter stored to two slots, one of them reloaded, still counts — the dead store happened —
 *  and the reader's own gates decide what a parameter with that much traffic may become.
 *
 *  It asks NO FRAME PARTITION, and that is the difference from {@link SlotHomes}. A slot home is a
 *  DECLARATION RANK, so `sp@40` had to be classified as this function's local before it could be
 *  stamped, and MIPS declares no `declaredLocals` and so stamps none. "Stored here and never read back"
 *  needs no such classification: it is a statement about the store, true at any offset.
 *
 *  `selfRedefined` — THE REGISTER IDENTITY DOES NOT REACH THE IR EITHER. SSA renames, so nothing
 *  downstream can tell a value the machine put back in the argument's OWN register from one it put
 *  in a scratch. This records the first: the first write to the parameter's register, in the entry
 *  block, is a value that parameter itself feeds. First and not any — a later write is a reuse of a
 *  register the parameter is done with.
 *
 *  ENTRY PARAMETERS ONLY, for both. A dead spill of an ordinary value is a dead spill, and an
 *  ordinary register's self-update is arithmetic; it is the incoming ARGUMENT that carries a
 *  declaration.
 *
 *  AND SO NEITHER FOLLOWS `replaceAllUsesWith`, where a {@link SlotHomes} entry does. A frame
 *  coordinate belongs to whichever value the structurer will name, so it travels with the uses;
 *  these are facts about the ARGUMENT REGISTER the machine was handed, and no other value can come
 *  to have been that argument. The score probe's clone re-keys the map (`cli/src/report.ts`)
 *  because a clone mints new `Value` objects for the same parameters; nothing else moves it. */
export interface ParamObservation {
  /** the machine stored this parameter to a stack slot no load reads back (the ABI argument home) */
  deadHome: boolean;
  /** the first entry-block write to this parameter's own register is a value the parameter feeds */
  selfRedefined: boolean;
  /** the machine read this parameter behind entry-block code the lift has since deleted
   *  (frontend/own-struct-return.ts `storeInsertedMembers`), so an extension of it that now leads
   *  the function did not lead the machine's */
  behindDeleted?: true;
}

export type ParamEvidence = ReadonlyMap<Value, ParamObservation>;

/** Which `[sp,#k]` the machine homed a value at — the frame coordinate, carried L1 → L3.
 *
 *  The coordinate exists only in the frontends: they record a word sp-relative slot's value in SSA
 *  under the key `sp@k` (`frontend/ssa.ts` stackSlotKey) instead of emitting a store through `sp`,
 *  so by L2 the value is an ordinary SSA value and `k` is gone. This map is where `k` survives.
 *
 *  A KEY IS NOT A FRAME COORDINATE, and the frontends differ on exactly that. `sp@40` is a local
 *  on one ABI and the caller's fifth argument on another, so the shared stamp asks the frontend's
 *  own `LiveInModel.declaredLocals` and refuses an offset outside it — Thumb declares a range,
 *  MIPS and PPC declare none and so stamp nothing. An entry here therefore means "storage
 *  this function DECLARES, homed at k", not "some sp-relative key".
 *
 *  DECLARES, NOT OWNS, AND THE DIFFERENCE IS AN AGBCC FACT WITH A LIVE DEPENDENCY: `ownedLocals`,
 *  the partition a def-less READ asks, admits agbcc's outgoing stack-argument area, and an offset
 *  there is an ABI position rather than an `expand_decl` rank. Under Thumb the declared range
 *  therefore starts above that area, where the largest outgoing argument block the frontend could
 *  LICENSE ends — see `declaredLocals` (frontend/ssa.ts) for what the licence proves and for the
 *  frames it refuses outright.
 *
 *  ONE consumer reads it for its content — the structurer, which turns it into
 *  `SFn.locals[i].slots`; everything else only carries it (`replaceAllUsesWith`, the report's
 *  clone). It exists because a compiler that hands out frame slots by declaration rank makes the
 *  source's DECLARATION ORDER observable in the object. Absent entries are the norm: most values
 *  are never spilled, and a value with no entry simply has no frame coordinate to order by.
 *
 *  A SET, AND NOTHING MERGES IT. Every place two homes meet — this map's own writes, a value that
 *  inherits another's uses in `replaceAllUsesWith`, several values under one name in the
 *  structurer's naming walk, two named locals absorbed into one by `l3/coalesce.ts` — takes the
 *  UNION. None of those four sites picks an offset, because picking one is a question about the
 *  TARGET and not one of them holds a target: the SSA builder takes `(name, blockCount, preds,
 *  liveInOf)`, `replaceAllUsesWith` takes an `Fn`, and `localsAfterMerge` takes a locals list.
 *
 *  The reduction happens ONCE, in `l3/slotorder.ts`, which is the one place that holds
 *  `SFn.slotOrder`. Earliest declaration rank is the LOWEST offset under an ascending frame and
 *  the HIGHEST under a descending one, so a merge site that took an END of the set would be
 *  spelling one direction's answer under a neutral name: right for agbcc, inverted for a target
 *  whose measured direction is `descending` (ido7.1). Reducing where the direction is in hand
 *  makes it one comparator rather than four copies of a sentence.
 *
 *  It is still a POLICY and not a proof: the machine homed one value at two offsets and the source
 *  declared one local, so no reading of the asm recovers which rank the source had. What the union
 *  buys is that the choice is made where it can be made correctly.
 *
 *  NO `ir/verify.ts` RULE, unlike `writeOrder`: that record is a per-FUNCTION measurement with a
 *  mixed state to reject (some blocks measured, others not). A slot home is per VALUE and
 *  legitimately absent on almost every value, so there is no mixed state for a verifier to catch
 *  and a rule would never fire. */
export type SlotHomes = Map<Value, Set<number>>;

/** The order in which each block WROTE the keys its successors' block-params stand for — a
 *  measurement the SSA builder makes and nothing downstream can recover, because the value graph
 *  keeps no trace of it: a register copy is the same SSA value under a new key, and once a key's
 *  value is a successor's edge argument the write that put it there has no op of its own.
 *
 *  The structurer needs it to spell a parallel copy in the compiler's own order. The compiler
 *  established the block's final register values in SOME order, and in a cyclic copy the register
 *  that reached its final value FIRST is the one whose old value had to be saved elsewhere — the
 *  temp — because the copies that still read that old value run after it. Sorting an edge's copies
 *  by this record puts that copy first, so the sequentializer's first-copy spill reproduces the
 *  compiler's temp instead of guessing from def positions, where an in-block def and an incoming
 *  param have no common scale. LAST write, not first: a predecessor commonly writes one key several
 *  times (1,867 of 5,283 records over three checkouts), and the edge carries what the last left.
 *
 *  A SECOND CONSUMER READS THE ABSENCE, not the order. `structure.ts`'s `enclosingCarrierName` takes
 *  a missing `lastWrite` entry on a measured block as the licence to give a nested loop's parameter
 *  the enclosing header's NAME: the key was not written, so the machine carried the value into the
 *  inner loop in the register it had — one variable, not a copy. There a stale or over-eager "not
 *  written" is not a mis-sorted copy but a copy the emitted C no longer makes, so the absence
 *  semantics below are load-bearing for naming, and a pass that drops a record it should have
 *  folded changes spellings, not just orders.
 *
 *  Keyed by OBJECTS (the predecessor block, the destination param), never by arg position, so the
 *  param splices in `ir/simplify.ts` cannot leave it stale. A pass that moves one block's ops into
 *  another owes `foldWriteOrder`.
 *
 *  MEASUREMENT IS PER FUNCTION, NOT PER BLOCK. The SSA builder measures every block it builds, so
 *  `writes` covers every block or the record is absent/empty (parsed or hand-built IR — nobody
 *  measured this function); `ir/verify.ts` rejects the mixed state, and says there what that check
 *  does and does not reach. A reader still asks per BLOCK (`structure.ts` `predIsMeasured`), which
 *  is how a wholly unmeasured fn takes the def-position proxy without a second query — but a
 *  missing entry means "no frontend measured this function", never "this block wrote nothing". The
 *  latter is an entry whose `lastWrite` holds no destination of the edge, its own case with its own
 *  golden. */
export interface WriteOrder {
  /** pred → (param of a successor → ordinal, among the pred's writes, of its LAST write to the key
   *  that param stands for). No entry ⇒ the pred did not write the key; the arg passes through. */
  lastWrite: Map<Block, Map<Value, number>>;
  /** Every measured block → how many writes it made. Membership is the "measured" test. */
  writes: Map<Block, number>;
}

/** `from`'s writes now happen at the END of `into` — the bookkeeping a pass owes when it moves one
 *  block's ops (or the edge copies an empty block stood for) into another. Each of `from`'s records
 *  lands under `into` at its ordinal plus `into`'s own write count, so a key `into` wrote itself
 *  still sorts first and a later fold onto `into` composes the same way. REFUSES when `into` was
 *  never measured: a block no builder counted has no place to put `from`'s writes after, and
 *  reading it as "wrote nothing of its own" would be a guess. `from`'s own entries stay; a block a
 *  pass removes from the CFG is never read again. */
export function foldWriteOrder(order: WriteOrder | undefined, from: Block, into: Block): void {
  const base = order?.writes.get(into);
  if (order === undefined || base === undefined) {
    return;
  }
  const moved = order.lastWrite.get(from);
  if (moved !== undefined) {
    const rec = order.lastWrite.get(into) ?? new Map<Value, number>();
    for (const [param, at] of moved) {
      rec.set(param, base + at);
    }
    order.lastWrite.set(into, rec);
  }
  order.writes.set(into, base + (order.writes.get(from) ?? 0));
}

/** The `laddr` attribute that marks a function's OWN struct return object: the local its hidden
 *  struct-return pointer became, or the one its struct returned in a register is built in
 *  (frontend/own-struct-return.ts). Neither lives in this frame, so no frame offset names it and
 *  its `off` means nothing. */
export const OWN_RETURN_OBJECT = 'returned';

/** The `call` attribute that names the operands a callee's declaration types floating, as flat
 *  (operand, width) pairs — `[1, 64, 2, 32]` for a `double` second and a `float` third — on a target
 *  that passes them in general words (frontend/call-plan.ts; `proto.ts` `declaredCallArgs`).
 *  `raise/floathelpers.ts` reads each operand as the float of that width or refuses, and verify
 *  admits a float operand only where it is named here at its width. Read with {@link floatOperands}. */
export const FLOATS_ATTR = 'floats';

/** The `call` attribute of L1 on a NAMED call whose callee nothing declares: no project prototype
 *  entry, no runtime-helper entry and no standard signature (frontend/call-plan.ts). Its arity is
 *  guessed, its words are integers, and C calls it through an implicit declaration — unless
 *  `raise/floathelpers.ts` fits a float to it ({@link FITTED_FLOATS}). */
export const UNDECLARED_CALLEE = 'undeclared';

/** The `call` attribute of L1 on an INDIRECT call through a pointer whose type a declaration states
 *  (frontend/call-plan.ts `IndirectCallee.declared`): the pointer type as C spells it. The call was
 *  planned as that type's prototype says, and C calls it through a cast to it (l3/ast.ts `pointerType`). */
export const POINTER_TYPE = 'pointerType';
/** …and the parameter types that pointer type declares, where it states a list ({@link POINTER_TYPE}),
 *  as a JSON array of spellings: an attribute holds no list of strings */
export const POINTER_PARAMS = 'pointerParams';

/** The `call` attribute `raise/floathelpers.ts` sets on an {@link UNDECLARED_CALLEE} call it hands a
 *  `float` parameter ({@link FLOATS_ATTR}) or whose result it reads as a `float` (`floatReturn`):
 *  those are the bytes of a declared `float`, where an implicit declaration would promote the
 *  argument to a `double` and convert an `int` result. Structure carries it to the call node, and
 *  the candidate's declarations print the prototype it implies (l3/symbol-refs.ts `fitted`) — a
 *  FITTED declaration: a bit pun through an `int` callee compiles to the same bytes. */
export const FITTED_FLOATS = 'fittedFloats';

/** Each operand {@link FLOATS_ATTR} names, to its width; empty on a call that names none. */
export function floatOperands(op: Op): ReadonlyMap<number, number> {
  const at = op.attrs[FLOATS_ATTR];
  const out = new Map<number, number>();
  if (Array.isArray(at)) {
    for (let k = 0; k + 1 < at.length; k += 2) {
      out.set(at[k], at[k + 1]);
    }
  }
  return out;
}

/** The `call` attribute of L1 on a call through a register whose arguments the register bounds
 *  (frontend/call-plan.ts, `CallLowering.argRegisterBoundsArity`): a call through argument register
 *  rK takes at most r0..r(K-1) and no stack word, and it was lowered reading every one of them. So
 *  its operands are every argument the machine can hand it, which is all frontend/callee-body.ts
 *  needs of a call to count what the body around it reads. A call through any other register, or
 *  on a lowering that does not state the bound, does not carry it. */
export const ARGS_BOUND_BY_ADDRESS = 'argsBoundByAddress';

/** The `call` attribute of L1 that says its result is the IMAGE of a struct its callee is declared
 *  to return in the return register (frontend/call-plan.ts `registerStructLocal`): a word the
 *  frontend reads as any call's, which `liftRegisterStructCalls` (frontend/register-struct-call.ts)
 *  turns into the struct assigned to a local and re-read off it. No call carries it past that.
 *  `true`, or {@link STRUCT_HOMED} where the frontend saw the image stored to a frame home. */
export const REGISTER_STRUCT = 'registerStruct';

/** The value of {@link REGISTER_STRUCT} on a call whose image the function stores to a frame word
 *  (frontend/ppc.ts): mwcc gives a struct the source names a home, read or not, and one the source
 *  only returns none — `struct T s = mk(1); return s;` is `bl mk; stw r3,8(r1)`, `return mk(1);` is
 *  `bl mk` alone. */
export const STRUCT_HOMED = 'homed';

/** The `laddr` attribute that marks the local a struct returned in a register is assigned to
 *  (frontend/register-struct-call.ts), holding the callee's name, which names the local. The
 *  struct lives in the return register, not in this frame, so no frame offset names it and its
 *  `off` means nothing, as for {@link OWN_RETURN_OBJECT}. */
export const CALL_RETURN_OBJECT = 'callReturned';

/** The `ret` attribute that says it hands back the {@link OWN_RETURN_OBJECT} whole, by value: its
 *  operand is that object's address, and the C returns the object. */
export const RETURNS_OBJECT = 'returnsObject';

export function mkValue(type: IrType): Value {
  return { type };
}

export function mkOp(opcode: Opcode, o: Partial<Op> = {}): Op {
  return {
    opcode,
    operands: o.operands ?? [],
    results: o.results ?? [],
    attrs: o.attrs ?? {},
    successors: o.successors ?? [],
  };
}

/** An op's attributes as one comparable key, keys sorted (so insertion order never tells two
 *  equal attribute sets apart), leaving out the attribute `drop` names. */
export function attrsKey(op: Op, drop: string | null = null): string {
  return JSON.stringify(
    Object.entries(op.attrs ?? {})
      .filter(([k]) => k !== drop)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** One op's identity apart from its operands: opcode, result count and attributes. */
export const opShape = (op: Op): string => `${op.opcode}/${op.results.length}/${attrsKey(op)}`;

/** The value a memory access MOVES: a `load`'s or `aload`'s result, a `store`'s or `astore`'s value
 *  (its last operand: `store addr, value`, `astore base, index, value`); undefined for any other op.
 *  The one reading of it, so a reader that asks whether an access moves a float (raise/recover.ts,
 *  structure/structure.ts, ir/verify.ts) cannot disagree with another on a new access form. */
export function movedValue(op: Op): Value | undefined {
  switch (op.opcode) {
    case 'load':
    case 'aload':
      return op.results[0];
    case 'store':
    case 'astore':
      return op.operands[op.operands.length - 1];
    default:
      return undefined;
  }
}

// ── a call's callee: a NAME (`attrs.target`) or, for a call through a register, a VALUE ─────────
//
// An INDIRECT call carries `indirect: true` and no `target`, and calls the function whose address
// is its LAST operand. The arguments come first on both forms, so `operands[k]` is argument k on
// either and a reader that indexes an argument needs no case; a reader that takes the WHOLE operand
// list as the arguments must go through `callArgs`.

/** The function an indirect call calls, or undefined for a call that names its callee. */
export function calleeValue(op: Op): Value | undefined {
  return op.opcode === 'call' && op.attrs.indirect === true ? op.operands[op.operands.length - 1] : undefined;
}

/** The callee a call names, or undefined for an indirect one. */
export function calleeName(op: Op): string | undefined {
  return op.opcode === 'call' && typeof op.attrs.target === 'string' ? op.attrs.target : undefined;
}

/** The operands a call passes a struct BY VALUE (frontend/call-plan.ts `foldByValueArgs`): each
 *  one's place in the operands and the declared parameter it is. The two differ by more than a
 *  hidden return pointer wherever a parameter before it takes two operands, so the parameter is
 *  carried rather than re-derived. */
export function byValueOperands(op: Op): { at: number; param: number }[] {
  const pairs = op.opcode === 'call' ? ((op.attrs.byValue as number[] | undefined) ?? []) : [];
  return Array.from({ length: pairs.length / 2 }, (_, i) => ({ at: pairs[2 * i], param: pairs[2 * i + 1] }));
}

/** A call's arguments, the callee value of an indirect call aside. */
export function callArgs(op: Op): Value[] {
  return calleeValue(op) === undefined ? op.operands : op.operands.slice(0, -1);
}

/** Cut a call down to its first `n` arguments, keeping an indirect call's callee. */
export function truncateCallArgs(op: Op, n: number): void {
  const callee = calleeValue(op);
  op.operands.length = n;
  if (callee !== undefined) {
    op.operands.push(callee);
  }
}

/** A block's last op — its terminator on well-formed IR, `undefined` on a block with no ops.
 *
 *  `ir/verify.ts` rejects an empty block and every entry path verifies before raising, so the
 *  `undefined` case is reachable only from hand-built IR: a test, or a pass reading a block it is
 *  itself midway through rewriting. A reader that DECIDES something off the terminator therefore
 *  spells that case (`terminator(b)?.opcode === 'br'`); one that has already established the shape
 *  indexes `b.ops` directly, so a broken invariant surfaces as a TypeError rather than as a silent
 *  skip. */
export function terminator(b: Block): Op | undefined {
  return b.ops[b.ops.length - 1];
}

/** The layout fall-through stamp alone (`opcodes.ts` declares it on `br` and on `ret`). A pass that
 *  moves a `ret` ONTO an edge takes the edge's own stamp with it and nothing else: the rest of a
 *  terminator's attrs describe the branch, not the arrival.
 *
 *  A GUARD rather than a fix — `fallthrough` is the only attr anything sets on a `br`, so copying
 *  the whole bag would behave identically — spelled so that the next attr a frontend invents cannot
 *  ride onto an edge it says nothing about. */
export function fallThroughOf(term: Op): Op['attrs'] {
  return term.attrs.fallthrough === true ? { fallthrough: true } : {};
}

/** What a frontend stamped on a `ret` of the return itself (`opcodes.ts`: `viaReturnReg`), which a
 *  pass rebuilding that return on another edge carries, as the return it moves is the same one. */
export function returnStampsOf(ret: Op): Op['attrs'] {
  return ret.attrs.viaReturnReg === true ? { viaReturnReg: true } : {};
}

/** The successor blocks of `b`, read off its terminator. */
export function successorsOf(b: Block): Block[] {
  return terminator(b)?.successors.map((s) => s.block) ?? [];
}

/** The blocks reachable from the entry along successor edges — the entry's own reflexive closure,
 *  so a function with no blocks yields the empty set rather than a set holding `undefined`.
 *
 *  A SET, so the walk order is not observable and no caller can come to depend on it. Three passes
 *  ask this question — `contracts.ts` (an unreachable block's call is legitimately never emitted),
 *  `pipeline.ts`'s opaque attribution, and `raise/shortcircuit.ts`'s relay drop — and each had its
 *  own copy. They agree on every input any of them sees, because `successorsOf` reads the
 *  terminator and `verify` rejects successors on a non-terminator.
 *
 *  REACHABILITY, not predecessor count: in-edges from blocks that are themselves unreachable leave
 *  a block just as orphaned, and the thumb frontend does hand over unreachable blocks. `raise/gvn.ts`
 *  keeps a walk of its own rather than calling this one — it descends through EVERY op's successors,
 *  which is the same relation on verified IR and a wider one on the hand-built IR its own note is
 *  about. */
export function reachableBlocks(fn: { readonly blocks: readonly Block[] }): Set<Block> {
  const seen = new Set<Block>();
  const entry = fn.blocks[0];
  if (entry === undefined) {
    return seen;
  }
  seen.add(entry);
  for (const stack = [entry]; stack.length;) {
    for (const s of successorsOf(stack.pop()!)) {
      if (!seen.has(s)) {
        seen.add(s);
        stack.push(s);
      }
    }
  }
  return seen;
}

/** The blocks `from` reaches along FORWARD edges — never a back-edge, whose target dominates its
 *  source — `from` itself included. A block of `stop` is reached but not walked past.
 *
 *  Forward only, so an enclosing loop's next iteration does not count: the exit of a loop nested in
 *  another reaches every block of the inner body round the outer back-edge, and a full walk would
 *  say it runs the inner loop's own arms. Two passes ask "does a loop's exit run this block":
 *  `raise/latch.ts`'s exit-trampoline scope gate and `structure/exit-arms.ts`'s `offExitPathOf` (the
 *  duplication policy `codeBreakArm` and `earlyReturnArm` share). */
export function reachForward(
  from: Block,
  dom: ReadonlyMap<Block, ReadonlySet<Block>>,
  stop: ReadonlySet<Block> = new Set(),
): Set<Block> {
  const seen = new Set<Block>();
  for (const stack = [from]; stack.length > 0;) {
    const x = stack.pop()!;
    if (seen.has(x)) {
      continue;
    }
    seen.add(x);
    if (!stop.has(x)) {
      stack.push(...successorsOf(x).filter((s) => !dom.get(x)!.has(s)));
    }
  }
  return seen;
}

/** Predecessor map for the whole function's CFG. */
export function predecessors(fn: { readonly blocks: readonly Block[] }): Map<Block, Block[]> {
  const preds = new Map<Block, Block[]>();
  for (const b of fn.blocks) {
    preds.set(b, []);
  }
  for (const b of fn.blocks) {
    for (const s of successorsOf(b)) {
      preds.get(s)!.push(b);
    }
  }
  return preds;
}

/** Forward dominators (iterative data-flow). dom(b) = {b} ∪ ⋂ dom(preds).
 *
 *  A CFG fact, so it lives beside `predecessors` it is built on rather than with either consumer:
 *  `verify` needs it to check def-dominates-use, `ir/loops.ts` to tell a back-edge from a
 *  forward one, and `raise/latch.ts` to tell a latch from a preheader. */

export function dominators(fn: { readonly blocks: readonly Block[] }): Map<Block, Set<Block>> {
  const preds = predecessors(fn);
  const all = new Set(fn.blocks);
  const dom = new Map<Block, Set<Block>>();
  fn.blocks.forEach((b, i) => dom.set(b, i === 0 ? new Set([b]) : new Set(all)));
  for (let changed = true; changed;) {
    changed = false;
    for (const b of fn.blocks.slice(1)) {
      let inter: Set<Block> | null = null;
      for (const p of preds.get(b)!) {
        const dp = dom.get(p)!;
        if (inter === null) {
          inter = new Set(dp);
          continue;
        }
        for (const x of inter) {
          if (!dp.has(x)) {
            inter.delete(x);
          }
        } // intersect in place (spec-safe delete-in-iter)
      }
      const next = new Set<Block>(inter ?? []);
      next.add(b);
      const prev = dom.get(b)!;
      if (next.size !== prev.size || [...next].some((x) => !prev.has(x))) {
        dom.set(b, next);
        changed = true;
      }
    }
  }
  return dom;
}

/** Whether `h` dominates `t`, exactly as `dominators(fn).get(t).has(h)` answers it: the
 *  same data-flow (dom(b) = {b} ∪ ⋂ dom(preds), the entry alone, every other block starting from all
 *  of them), iterated to the same greatest fixed point, over one bit per block instead of a `Set`
 *  per block. raise/shortcircuit.ts's `naturalLoopBodies` asks it once per scan of a function its fold
 *  keeps changing, where the sets cost a large function's lift most of its raising time. */
export function dominance(fn: { readonly blocks: readonly Block[] }): (h: Block, t: Block) => boolean {
  const n = fn.blocks.length;
  const words = Math.ceil(n / 32);
  const index = new Map<Block, number>();
  fn.blocks.forEach((b, i) => index.set(b, i));
  const preds = predecessors(fn);
  const dom = fn.blocks.map((_, i) => {
    const bits = new Uint32Array(words);
    if (i === 0) {
      bits[0] = 1;
    } else {
      bits.fill(0xffffffff);
      if (n % 32 !== 0) {
        bits[words - 1] = 2 ** (n % 32) - 1;
      }
    }
    return bits;
  });
  const next = new Uint32Array(words);
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 1; i < n; i++) {
      const ps = preds.get(fn.blocks[i])!;
      if (ps.length === 0) {
        next.fill(0);
      } else {
        next.set(dom[index.get(ps[0])!]);
        for (let k = 1; k < ps.length; k++) {
          const dp = dom[index.get(ps[k])!];
          for (let w = 0; w < words; w++) {
            next[w] &= dp[w];
          }
        }
      }
      next[i >>> 5] |= 1 << (i & 31);
      const prev = dom[i];
      let same = true;
      for (let w = 0; w < words; w++) {
        if (next[w] !== prev[w]) {
          same = false;
          break;
        }
      }
      if (!same) {
        prev.set(next);
        changed = true;
      }
    }
  }
  return (h, t) => {
    const hi = index.get(h);
    const ti = index.get(t);
    return hi !== undefined && ti !== undefined && (dom[ti][hi >>> 5] & (1 << (hi & 31))) !== 0;
  };
}

/** Each block's IMMEDIATE dominator: of its strict `dominators`, which form a chain, the nearest —
 *  the one every other dominates, so the one with the most dominators of its own. Read off those
 *  sets rather than computed again, so the tree and the sets cannot disagree; but off the sets of
 *  the blocks the entry reaches (`reachableBlocks`) alone, because `dominators` counts an edge
 *  out of an unreachable block as a way in, and one such edge into a loop's join leaves the join
 *  dominated by nothing but itself. The entry, and every unreachable block, have none.
 *  `ir/bits.ts`'s `edgeFacts` walks this tree up from a point to read what the branches above it
 *  prove there. */
export function immediateDominators(fn: { readonly blocks: readonly Block[] }): Map<Block, Block> {
  const live = reachableBlocks(fn);
  const blocks = fn.blocks.filter((b) => live.has(b));
  const dom = dominators({ blocks });
  const out = new Map<Block, Block>();
  for (const b of blocks.slice(1)) {
    let near: Block | undefined;
    for (const d of dom.get(b)!) {
      if (d !== b && (near === undefined || dom.get(d)!.size > dom.get(near)!.size)) {
        near = d;
      }
    }
    if (near !== undefined) {
      out.set(b, near);
    }
  }
  return out;
}

/** A block with NO BODY OF ITS OWN: it declares no parameters and holds a single op, which is
 *  therefore its terminator. It computes nothing and it binds nothing. Three sites ask this and
 *  each adds its own clause (`forwardingTarget` below wants a `br` carrying no args;
 *  switch-recover.ts's `isBareExit` admits a `ret` as well; raise/retsink.ts asks it of a
 *  predecessor, to tell a decision that RAN OUT from an arm that ran ON), so the shared half is
 *  stated once, here.
 *
 *  THE PARAMETER CLAUSE IS THE LOAD-BEARING HALF, and the reason this is not spelled
 *  `ops.length === 1`: a case ENTRY whose arm is EMPTY is also one op — the jump onwards — but it
 *  takes the accumulator as a block parameter, so it is a real arm of a dispatch and not a
 *  forwarder. */
export function isBodyless(blk: Block): boolean {
  return blk.params.length === 0 && blk.ops.length === 1;
}

/** Where a chain of TRANSPARENT forwarding blocks lands — no params, a lone `br`, no block args.
 *
 *  A compiler that cannot reach a target from a conditional branch emits the real branch separately
 *  (agbcc past Thumb's ±256-byte range; the binary-search layout of a `switch`), so two sites
 *  reaching one block arrive as two DISTINCT forwarding blocks. A recogniser keyed on successor
 *  identity needs the destination, not the edge.
 *
 *  An edge carrying block ARGUMENTS is not transparent — skipping it would drop the value it
 *  supplies — so the walk stops there. Read-only: nothing about the graph changes.
 *
 *  Two sites test a similar shape and are deliberately NOT callers, both because they KEEP the
 *  args this refuses to walk past: raise/latch.ts's `foldEmptyLatches` rewrites the edge and
 *  carries the forwarder's args onto it; structure/switch-recover.ts's `resolveDefault` walks onto
 *  a default candidate through a `b .Ldefault(v)` and turns that step into one more dispatch edge,
 *  whose copies the hoist re-emits above the `switch`. */
export function forwardingTarget(b: Block): Block {
  const seen = new Set<Block>();
  let cur = b;
  while (isBodyless(cur) && !seen.has(cur)) {
    seen.add(cur);
    const t = cur.ops[0];
    if (t.opcode !== 'br' || t.successors[0].args.length > 0) {
      break;
    }
    cur = t.successors[0].block;
  }
  return cur;
}

/** THE MERGE CLASSES: every value that rides a branch edge, grouped with the block parameter it
 *  binds — transitively, so a value forwarded across several merges lands in one class.
 *
 *  Functional-form SSA has no phi node: a register merge is spelled as an edge ARGUMENT plus a
 *  block PARAMETER, two names for the one value a register carried. So a rule that counts what a
 *  value is USED for reads one merged value as N values with N use counts, and any threshold it
 *  applies (`structure/analysis.ts`'s "base of 2+ accesses") is measured against the wrong
 *  denominator. This is the closure that restores it.
 *
 *  A value on no edge is its own class and is absent from the map — read it as `get(v) ?? [v]`.
 *  Member order is definition order (block order, params before results), so a caller that reports
 *  a class reports it deterministically.
 *
 *  A CFG/SSA fact rather than a rule of any one pass, so it lives here beside `dominators`. Two
 *  callers took it: `structure/analysis.ts`'s shared-base scope, and `structure/structure.ts`'s
 *  signed-use cone, which had hand-rolled the same arg↔param map.
 *
 *  THE THIRD SITE IS NOT THIS RELATION, and saying so is the point of naming it here.
 *  `raise/recover.ts`'s `propagatePointers` runs its own union-find over the edge relation PLUS
 *  the const-offset `add`/`sub` (a pointer ± an integer stays the same pointer), which is a
 *  strictly larger relation and a typing rule of that pass rather than a fact about the CFG.
 *  Rewriting it to start from this map would make it seed a pass-specific union on top, i.e. give
 *  a CFG fact a parameter for one caller's extra edges — so it stays where it is, and what this
 *  paragraph buys is that the next reader looking for a fourth copy knows which of the two the
 *  third one is. */
export function mergeClasses(fn: { readonly blocks: readonly Block[] }): Map<Value, readonly Value[]> {
  const parent = new Map<Value, Value>();
  const find = (v: Value): Value => {
    let r = v;
    while ((parent.get(r) ?? r) !== r) {
      r = parent.get(r)!;
    }
    for (let c = v; (parent.get(c) ?? r) !== r;) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    parent.set(r, r);
    return r;
  };
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const s of op.successors) {
        // `verify` pins arg/param arity, but this also runs on hand-built IR in tests — take the
        // overlap rather than index past the end.
        const n = Math.min(s.args.length, s.block.params.length);
        for (let i = 0; i < n; i++) {
          parent.set(find(s.args[i]), find(s.block.params[i]));
        }
      }
    }
  }
  const byRoot = new Map<Value, Value[]>();
  for (const b of fn.blocks) {
    for (const v of [...b.params, ...b.ops.flatMap((op) => op.results)]) {
      if (parent.has(v)) {
        const root = find(v);
        (byRoot.get(root) ?? byRoot.set(root, []).get(root)!).push(v);
      }
    }
  }
  const out = new Map<Value, readonly Value[]>();
  for (const members of byRoot.values()) {
    for (const v of members) {
      out.set(v, members);
    }
  }
  return out;
}

/** Every value defined by an op result → its defining op (block params excluded). */
export function defOpMap(fn: Fn): Map<Value, Op> {
  const m = new Map<Value, Op>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const r of op.results) {
        m.set(r, op);
      }
    }
  }
  return m;
}

/** Replace every use of `oldV` with `newV` (operands + successor args). No in-place op mutation. */
export function replaceAllUsesWith(fn: Fn, oldV: Value, newV: Value): void {
  // The frame coordinate follows the value that inherits the uses. Without this the home stays on
  // a value nothing reads any more while the local the structurer names — `newV` — carries none,
  // and the declaration list loses its order for that local. UNION, never a choice: this helper is
  // handed an `Fn` and an `Fn` carries no target, so it cannot know whether the earlier rank is the
  // lower or the higher offset (`SlotHomes`). `l3/slotorder.ts` decides that, once.
  //
  // A GUARD, MEASURED: instrumented over every agbcc case of both benchmark tiers, this fires 14
  // times on 252 lifted synthetic functions and 112 times on 116 lifted real ones — and in every
  // single firing the inheriting value already carried the same offset. So it has never yet SAVED
  // a home, and the union has never yet held two. It ships because the alternative is a home
  // stranded on a retired value, which is silent.
  const homes = fn.slotHomes;
  if (homes !== undefined) {
    const from = homes.get(oldV);
    if (from !== undefined) {
      const to = homes.get(newV);
      if (to === undefined) {
        homes.set(newV, new Set(from));
      } else {
        from.forEach((off) => to.add(off));
      }
    }
  }
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.operands = op.operands.map((v) => (v === oldV ? newV : v));
      for (const s of op.successors) {
        s.args = s.args.map((v) => (v === oldV ? newV : v));
      }
    }
  }
}
