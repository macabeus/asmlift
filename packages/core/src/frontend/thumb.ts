// asmlift ISA frontend — ARMv4T / Thumb (agbcc). Decode GNU-as text → CFG of basic
// blocks → L1 with multi-block SSA via Braun et al. 2013 ("Simple and Efficient
// Construction of SSA Form"), emitting block-arguments at joins.
//
// `cmp`+`b<cond>` become `cond_br` over a real join. Loops: a back-edge target is read
// before its back-edge predecessor is filled, so Braun's incomplete-phi + sealBlock
// schedule handles it — a block's phis are wired only once all its predecessors are
// filled. Trivial phis (one real operand) are removed afterwards so a loop-invariant
// register does not leak a spurious block parameter.
//
// Callee-saved stack frames: `push`/`pop` (and the `pop {rN}; bx rN` return idiom) emit nothing —
// the pushed registers are restored to the same values, so they fall through the decode/fill
// switch. They are not IGNORED, though, and two readers outside that switch depend on them.
// `savedRegs` reads the prologue's save set explicitly and hands it to `LiveInModel.uninitRegs`,
// which partitions a def-less read of a callee-saved register into an uninitialised LOCAL rather
// than a parameter — asm that saves nothing follows no such convention and keeps its live-in. And
// `makeFrameWalk` counts the pushed bytes (4 per register) as frame depth, which is what makes an
// incoming stack argument at `[sp, #N]` locatable at all. Because agbcc may
// copy a callee-saved argument (e.g. into r4) before touching r0, entry parameters are
// ordered by ABI register (r0, r1, …), not by the order they were first read.
import { ownArgumentWordsOn } from '../aggregate';
import { Block, Fn, Successor, Value, mergeClasses, mkOp, mkValue } from '../ir/core';
import type { Opcode } from '../ir/opcodes';
import { T } from '../ir/types';
import {
  type FnProto,
  type Prototypes,
  declaresVoidReturn,
  ownLeadingWordRegisters,
  ownReturnWidth,
  wordsOf,
} from '../proto';
import type { ContextGlobals } from '../proto-context';
import { type SymbolMap, lookupInterior, lookupSymbol } from '../symbols';
import { ARM_REGISTER_ALIASES, type TargetDescription } from '../target';
import type { AsmData } from './asmdata';
import { type CallDeclarations, type CallLowering, argRegisterBound, callDeclarations } from './call-plan';
import { type CalleeStackWords, type CalleeStackWordsExact, asksCalleeBody } from './callee-body';
import { CONTROL_BYTE, asciiTrim, isNonAscii } from './control-byte';
import { unreadPairHalf } from './dead-reads';
import { pushSwitchBr } from './emit';
import { FrontendUnsupportedError } from './errors';
import { finishLift } from './finish';
import { inheritFlags } from './flags-edge';
import { assertInputFormat } from './format';
import { type FrameObjectAudit, type FrameObjectRelift, type FrameRange, liftWithRelift } from './frame-objects';
import { type Frontend, type LiftOptions, type OwnDeclaration, ownDeclarationOf } from './frontend';
import { gasIntLiteral } from './gas-int';
import { declaredPointerOf } from './indirect-callee';
import {
  type CaseEntry,
  type IdiomLeft,
  type StaleIdiomRead,
  caseEntries,
  enterCaseTarget,
  enterKeptDispatch,
  idiomLeaves,
  markerIn,
  parkedIn,
  refuseStaleIdiomReads,
  scaledIndexIn,
  staleMarker,
} from './jump-table';
import {
  type LocalStatics,
  gasPoolReferrers,
  makeLocalStatics,
  readGasAnonymousObject,
  readGasLocalObject,
} from './local-object';
import { opaqueDest } from './opaque';
import { type OwnReturnWords, type PairHalf, ownReturnWords, pairWordsOf, registerPairs } from './register-pair';
import { classifyRelocSymbol, unspellableReason } from './reloc-symbol';
import {
  type SsaBuilder,
  assertScratchRegsPartitioned,
  makeSsaBuilder,
  mintArgSlotHoles,
  recordAsmLayout,
  registerArgSlots,
  registerLiveIns,
  someLayoutInstr,
  stackArgKey,
  stackArgSlots,
  stackSlotKey,
  unifyRegisterSpellings,
} from './ssa';
import {
  type OutgoingArgs,
  type StackArgsBlock,
  type StackArgsEvent,
  analyzeOutgoingArgs,
  loadedWordBound,
} from './stackargs';
import { thumbEntryWordsFromText } from './thumb-entry';

interface Instr {
  /** the CANONICAL spelling — legacy names are normalised (see LEGACY_MNEMONICS) so that every
   *  consumer matches one name. */
  mnemonic: string;
  ops: string[];
  /** the spelling the input file actually used, present only when normalisation changed it.
   *  Messages must use this: a decline naming `ldrsh` for a file containing `ldsh` sends the
   *  reader looking for an instruction that is not there. */
  asWritten?: string;
  /** set only on a `bl <label>` that may be a branch wearing the call mnemonic — the relay agbcc
   *  spells a branch past Thumb's ±2 KB reach with — for `lowerFarJumpRelays` to lower or decline:
   *    • `'marked'`: its line carried the target's far-jump mark (agbcc's `@far jump` /
   *      `@ far jump`, `compilerBehaviors.farJumpRelay`), whatever it targets;
   *    • `'shape'`: unmarked, and it targets a code label of the selected function's own text that
   *      no declaration makes a function (`withRelayCandidates`) — a disassembly carries no compiler
   *      comment, and a call to a locally-defined thunk has this shape too. */
  farJump?: 'marked' | 'shape';
}
/** The label a block the .s does not label is given — one no .s spells (`thumbCallLocator`). */
const ANON_BLOCK_PREFIX = '.L_anon';

interface AsmBlock {
  label: string;
  instrs: Instr[];
}

// Alternative mnemonic spellings, normalised at the single point where an instruction enters the
// IR. Each maps to a name the decode switch below already handles.
//
// These are not "similar" instructions — each pair is ONE instruction with two accepted spellings.
// The ARM7TDMI Technical Reference Manual (ARM DDI 0029G) gives a single encoding for each:
// Figure 1-6 "Thumb instruction set formats" lists Format 08 "Load and store sign-extended byte and
// halfword" (0101 H S 1 Ro Rb Rd) and Format 15 "Multiple load and store" (1100 L Rb Rlist), and
// Table 1-7 "Thumb instruction set summary" spells them `LDRSH Rd, [Rb, Ro]`, `LDRSB Rd, [Rb, Ro]`,
// `LDMIA Rb!, <reglist>` and `STMIA Rb!, <reglist>`. Older ARM7TDMI documentation used LDSH/LDSB,
// which is where the short spellings come from; the stack-suffix forms (FD, EA) are the same
// instructions named after the stack discipline they implement.
//
// Confirmed with this project's own toolchain — same encoding, and gba-kit executes them with the
// same architectural effect (sign extension, transfers, base writeback):
//
//     ldsh  / ldrsh        885e / 885e        ldm   / ldmia / ldmfd   01c9 / 01c9 / 01c9
//     ldsb  / ldrsb        8856 / 8856        stm   / stmia / stmea   01c1 / 01c1 / 01c1
//
// Measured on the Klonoa: Empire of Dreams disassembly (luvdis, 469 .s files): `ldsh` 292 and
// `ldsb` 180 against `ldrsh` 0 and `ldrsb` 12 — the same tool emits both spellings for the signed
// byte load — and `ldm` 12 / `stm` 34 against `ldmia` 0 / `stmia` 0. The UAL names this frontend
// cased for the multiple forms never appear in that corpus at all.
//
// These are PURE SYNONYMS — identical operands — which is why they belong in a table here rather
// than in decode arms like MIPS's `move` or PPC's `slwi`. That distinction, and why there is no
// shared alias helper across the three frontends, is written up once in ./opaque.ts.
//
// This table is about COVERAGE, not soundness: a spelling missing from it declines loudly like any
// other unmodelled instruction, and listing one buys that the function LIFTS instead. Every load
// spelling ARMv4T Thumb accepts is listed, because declining a whole function over a synonym is a
// poor trade. Note what may NOT justify an omission: "`as` rejects it, so it cannot appear". This
// frontend parses TEXT — from luvdis/objdump/IDA/Ghidra and hand-written .s — so what some
// assembler accepts says nothing about what it will be handed.
//
// `stmfd` is deliberately absent, and the asymmetry is real rather than an oversight: `stmfd` IS
// `stmdb` (decrement-before), and ARMv4T Thumb has no decrement-before store — so there is nothing
// to normalise it TO. A fact about the instruction set, not about an assembler. It declines.
//
// Null-prototype so that an inherited key (`constructor`, `toString`) cannot be mistaken for an
// entry. Unreachable from real assembly, but the lookup should not depend on that.
const LEGACY_MNEMONICS: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
  ldsh: 'ldrsh',
  ldsb: 'ldrsb',
  ldm: 'ldmia',
  ldmfd: 'ldmia',
  stm: 'stmia',
  stmea: 'stmia',
});

// An offset far above the frame cannot be an argument — agbcc passes at most a handful on the
// stack, and an absurd index would mint a signature with hundreds of parameters from one bad
// offset. 16 is well past any real agbcc call and still refuses nonsense loudly.
//
// It bounds TOTAL arity, register arguments included (12 stack slots on a 4-register ABI), because
// that is the unit the index it is compared against is counted in. A refusal bound, not an ABI
// fact: nothing may read it as a statement about how many arguments the convention allows.
const MAX_RECOVERED_ARITY = 16;

function canonicalMnemonic(mn: string): string {
  return LEGACY_MNEMONICS[mn] ?? mn;
}

// Map a Thumb conditional-branch mnemonic to the icmp opcode for "branch taken". The signed forms
// (`blt`/`ble`/`bgt`/`bge`) follow a signed `cmp`; the UNSIGNED forms carry the carry/borrow sense:
// `bhi` = unsigned > (higher), `bls` = unsigned <= (lower-or-same), `bcc`/`blo` = unsigned <
// (carry-clear / lower), `bcs`/`bhs` = unsigned >= (carry-set / higher-or-same).
const COND_OPCODE: Record<string, Opcode> = {
  beq: 'icmp_eq',
  bne: 'icmp_ne',
  blt: 'icmp_slt',
  ble: 'icmp_sle',
  bgt: 'icmp_sgt',
  bge: 'icmp_sge',
  bhi: 'icmp_ugt',
  bls: 'icmp_ule',
  bcc: 'icmp_ult',
  blo: 'icmp_ult',
  bcs: 'icmp_uge',
  bhs: 'icmp_uge',
};

// The register-to-register ALU mnemonics, with and without the flag-setting `s`, to their opcodes.
const ALU_OPCODE: Record<string, Opcode> = {
  mul: 'mul',
  muls: 'mul',
  and: 'and',
  ands: 'and',
  orr: 'or',
  orrs: 'or',
  eor: 'xor',
  eors: 'xor',
};

// The halfword encodings that ARE alignment fill, and the instruction each one is. 0x0000 is
// `lsls r0, r0, #0`; 0x46C0 is the ARM7TDMI Thumb NOP — what `nop` assembles to, and what objdump
// prints as `nop @ (mov r8, r8)`. It is decoded as `nop`, NOT as `mov r8, r8`: the two spell the
// same encoding, but `mov r8, r8` is modelled downstream as a READ of a callee-saved register,
// which invents a parameter — the same two bytes would then carry a signature the object does not
// have.
//
// ONE table, because this knowledge is spelled twice: here as encodings, and in `isPadInstr` below
// as instruction shapes. A third encoding added to one and forgotten in the other would produce a
// pad nothing ever prunes, silently and with no test failing — so a test walks this table through
// that predicate.
const PAD_ENCODINGS: { hw: number; mnemonic: string; ops: string[] }[] = [
  { hw: 0x0000, mnemonic: 'lsls', ops: ['r0', 'r0', '#0x00'] },
  { hw: 0x46c0, mnemonic: 'nop', ops: [] },
];

/** Is this instruction alignment fill, however a splitter spelled it? A block made ONLY of these
 *  is pool/section padding when unreachable — pruned in `decode`. A REACHABLE pad block is a real
 *  (degenerate) instruction and is kept. `lsl`/`lsls r0, r0, #0` is how 0x0000 is written; 0x46C0
 *  is `nop`, and the `mov r8, r8` spelling of it is normalised to `nop` at parse — so there is no
 *  r8 clause here, and this predicate judges exactly the shapes PAD_ENCODINGS can produce. */
const isPadInstr = (i: Instr) =>
  i.mnemonic === 'nop' ||
  ((i.mnemonic === 'lsl' || i.mnemonic === 'lsls') &&
    i.ops[0] === 'r0' &&
    i.ops[1] === 'r0' &&
    /^#0x?0*$/.test(i.ops[2] ?? ''));

// A `.2byte`/`.hword`/`.short` operand this pass may read as an ENCODING: a complete 16-bit hex
// literal and nothing else. `parseInt` stops at the first character it cannot use, so `0x0000+2`
// parsed as 0x0000 and `0xD001+2` as 0xD001 — an expression, a relocation or a symbol would have
// been rewritten into the instruction its PREFIX encodes, which is not the instruction the
// assembler emits. Anything else returns null and falls through to the loud refusal.
function halfwordLiteral(text: string): number | null {
  return /^0[xX][0-9a-fA-F]{1,4}$/.test(text) ? parseInt(text, 16) : null;
}

// A splitter that writes the pad as data (`.2byte 0x0000`) and one that writes it as an
// instruction are describing the SAME two bytes, so turning the halfword into the instruction it
// encodes is a decode, not a fabrication — the same move the raw-BRANCH decoder below already
// makes for `.2byte 0xD10E`. Everything that decides what padding MEANS (isPadInstr, the
// reachability prune) then sees one representation instead of three spellings.
// Returns a FRESH Instr per call: later passes rewrite operands in place.
function padHalfword(v: number): Instr | null {
  const e = PAD_ENCODINGS.find((p) => p.hw === v);
  return e ? { mnemonic: e.mnemonic, ops: [...e.ops] } : null;
}

type XferKind = 'return' | 'uncond' | 'cond' | 'indirect';

/** Does straight-line control continue past this instruction into the bytes that follow it? The ONE
 *  definition of that question, so no caller can spell its own answer and drift from this one.
 *  Only an open instruction or a conditional branch continues. A `return`, an `uncond` branch and
 *  an `indirect` (computed/loaded PC write) all seal what follows: for `indirect` that is a
 *  DELIBERATE conservatism, not an oversight — this frontend does not model where a computed jump
 *  goes, so it cannot claim the next bytes are entered, and it declines on such a transfer
 *  elsewhere rather than guessing here. */
const controlContinuesPast = (ins: Instr) => {
  const k = classifyXfer(ins);
  return k === null || k === 'cond';
};
/** Classify a block-terminating control transfer, or `null` for a non-transfer instruction (the
 *  block falls through). The SINGLE source of truth for "what ends a Thumb block and how", so a
 *  transfer form cannot be modelled in one place and missed in another. A return via a restored
 *  link register is distinguished from a COMPUTED/loaded PC write (jump table / computed goto /
 *  register tail call), which this frontend does not model and must LOUD-FAIL rather than silently
 *  drop — mirroring the MIPS `jr` and PPC `bctr` guards. (agbcc dispatches a dense switch via
 *  `mov pc, rN`.) */
function classifyXfer(ins: Instr): XferKind | null {
  const mn = ins.mnemonic;
  // A relay candidate (`Instr.farJump`) is a branch wearing the call mnemonic wherever the lowering
  // accepts it, and the lowering declines every function where it could be anything else.
  // Classified here so the layout questions asked BEFORE it is lowered to `b` (`readThumbText`:
  // `lowerFarJumpRelays`) — whether a fill after it is sealed, whether the block before a pool
  // falls into data — read it as the transfer it is; it keeps its 4 bytes there because the
  // mnemonic is still `bl`.
  if (mn === 'b' || (mn === 'bl' && ins.farJump)) {
    return 'uncond';
  }
  if (COND_OPCODE[mn]) {
    return 'cond';
  }
  // `bx rN`: agbcc's return is `bx lr` or `pop {…, rN}; bx rN` (rN holds the restored LR) — a return.
  // This sees one instruction, so it cannot tell what rN holds; once the CFG exists, every return
  // of the selected function is asked whether it reads the caller's lr from the frame word the
  // prologue saved it in (`refuseReturnsNotThroughCallersLr`), and any other declines as the
  // indirect jump it is. (agbcc emits jump tables via `mov pc`, NOT `bx`.)
  if (mn === 'bx') {
    return 'return';
  }
  // A write to PC is a control transfer. `mov pc, lr` restores the link register → return; any other
  // computed/loaded PC write (`mov pc, rN` rN≠lr, `ldr pc, …`, `add/sub pc, …`) is an indirect jump.
  //
  // BY REGISTER, NOT BY ALIAS. `pc` and `r15` are one register, and `readData` already says so; here
  // the alias decides CONTROL FLOW, so missing it does not degrade — the write is not a transfer at
  // all, the terminator never forms, and execution runs on into the next block. `mov r15, lr` mid
  // function deleted the early return outright AND minted a phantom parameter for the `lr` read that
  // was left behind, with no diagnostic. `lr`/`r14` is the same question one operand over, and it is
  // the safe half: missing it reads as an indirect jump, which declines loud.
  const dest = ins.ops[0]?.replace(/[[\]]/g, '');
  if (dest === 'pc' || dest === 'r15') {
    if ((mn === 'mov' || mn === 'movs') && (ins.ops[1] === 'lr' || ins.ops[1] === 'r14')) {
      return 'return';
    }
    return 'indirect';
  }
  // `pop {…, pc}` restores the saved LR into PC → return. `ldmia rN!, {…, pc}` is a return iff the base
  // is sp (a stack unwind); any other base is a computed multi-load jump → indirect. The register
  // list is EXPANDED first, so `pc` inside a fused range (`{r4-pc}`) is seen — an unexpanded
  // detection silently deleted the return.
  const popsPc =
    (mn === 'pop' || mn === 'ldmia' || mn === 'ldmfd') &&
    expandRegList(
      ins.ops
        .join(' ')
        .replace(/[{}!]/g, '')
        .split(/[,\s]+/)
        .filter(Boolean),
    ).includes('pc');
  if (popsPc) {
    if (mn === 'pop') {
      return 'return';
    }
    return ins.ops[0]?.replace(/!$/, '') === 'sp' ? 'return' : 'indirect';
  }
  return null;
}

// A raw `#…` immediate's value, or a refusal. gas reads the operand as an EXPRESSION — a `.set`
// symbol, a character constant, `2*2`, an octal `010` — so only a literal whose gas value is
// certain is read (frontend/gas-int.ts); every caller reaches here with an operand it has already
// seen start with `#`. Every instruction of the lifted function has its immediates read once, up
// front, by `refuseUnreadableImmediates`, which names the function and the instruction; a refusal
// here is the backstop for a reader that runs before it.
const imm = (s: string, where = ''): number => {
  const v = s.startsWith('#') ? gasIntLiteral(s.slice(1)) : null;
  if (v === null) {
    throw new FrontendUnsupportedError(
      `${where}immediate '${s}' is not an integer literal — a symbol, a character constant or an expression ` +
        `is gas's to resolve, and a literal past a 32-bit word is gas's to truncate; this frontend will not ` +
        `read either as a number`,
    );
  }
  return v;
};

/** The instruction as a refusal names it: the spelling the input used. */
const sayInstr = (ins: Instr): string => `'${ins.asWritten ?? ins.mnemonic} ${ins.ops.join(', ')}'`;

/** EVERY `#k` OF THE LIFTED FUNCTION IS READ HERE ONCE, before jump-table recovery and the
 *  decode, so an immediate gas would resolve (a symbol, a character, an expression, a literal past
 *  a word) refuses naming the function and the instruction rather than at whichever of `imm`'s
 *  callers meets it first. Read are a bare `#k` operand and the displacement of `[rB, #k]`.
 *
 *  KNOWN GAP: whether the value FITS the instruction's field is not asked. gas refuses `mov r0,
 *  #256`, `lsl r0, r0, #32` and `ldr r0, [r0, #128]`, so only hand-typed input carries one, and the
 *  frontend's own tests lean on exactly such text to reach the refusals downstream of the decode (a
 *  struct member at `[r1, #0x4E]` through `ldrb`, an unaligned `[sp, #2]` slot, `add r2, r1, #8`).
 *  Valid input is not affected either way. */
function refuseUnreadableImmediates(name: string, instrs: readonly Instr[]): void {
  for (const ins of instrs) {
    const where = `cannot lift '${name}': ${sayInstr(ins)} — `;
    for (const o of ins.ops) {
      const k = o.startsWith('#') ? o : o.match(/^\[[^,\]]*,\s*(#[^,\]]*)\]$/)?.[1].trim();
      if (k !== undefined) {
        imm(k, where);
      }
    }
  }
}

// AN IMMEDIATE IS A NUMBER, NOT A SPELLING, and which spelling appears is the producer's choice
// rather than the machine's. Counting the gated shapes (`add`/`rsb rD, rS, #0`) over the vendored
// checkouts, every producer writes `#0` — sa3's split 11158, sa3's build 9837, klonoa's build 1072,
// and `#0x0` not once between them — EXCEPT klonoa's own disassembly, which writes `#0x0` 3533
// times against 36. So an idiom keyed on the token is off for one whole project in silence, which
// is what this predicate exists to stop. `#2`, `#0x2` and `#0x02` are likewise one shift, and the
// jump-table shift recogniser used to compare the operand text and so rejected the third.
//
// The operand must be a plain integer LITERAL, and that shape check is the whole point of this
// helper rather than an incidental guard: `#2*2` is not malformed but an expression gas accepts and
// assembles to `lsls r0, r1, #4`, and matching it as a shift by two would recover a switch whose
// stride is wrong by a factor of four — ordinary C that dispatches to the wrong BLOCK, with no
// marker. `#2+1`, `#2-1`, `#2<<1`, `#0b1` and `#010` (octal 8) are the same trap. An adversarial
// probe found this after the first cut of this helper shipped with exactly that hole. Both this
// and `imm` read through `gasIntLiteral`, so they agree on every spelling: a non-literal fails this
// test, and at the `add`/`sub` sites that then fall through to `constVal(imm(…))` it declines there.
//
// The literal is UNSIGNED here: a signed one (`#-0x4` ×287 in the corpus) is
// never 0 or 2 save `#-0`, which no producer spells, so a sign only ever meant "not this idiom".
const IMM_LITERAL = /^#\s*(?:0[xX][0-9a-fA-F]+|[0-9]+)$/;
const immEq = (op: string | undefined, want: number): boolean =>
  op !== undefined && IMM_LITERAL.test(op) && gasIntLiteral(op.slice(1)) === want;

// Expand fused register-range tokens (`r4-r7` → r4,r5,r6,r7) in a register list. Ranges are
// numeric-endpoint only (`rN-rM`); a range whose endpoint is an ALIAS (`r4-pc`/`-lr`/`-sp`) is
// ambiguous and left UNEXPANDED — but its endpoints ARE surfaced as separate tokens so pc/lr
// detection sees them, and any consumer that needs the exact list rejects the leftover `-` token
// loudly rather than treating the fused range as one phantom register.
// Null-prototype for the same reason LEGACY_MNEMONICS has one: this table is consulted with `in`
// to decide whether a reglist token is a DEFINITE register, and an inherited key (`constructor`,
// `toString`) answering true would let a junk token pass that test instead of poisoning the frame
// depth. Unreachable from real assembly; the guarantee should not depend on that.
const REG_NUM: Record<string, number> = Object.assign(Object.create(null), { sp: 13, lr: 14, pc: 15 });

// Registers Thumb-1's `push` cannot name, in every spelling this ISA's asm uses for them. Saving
// one takes agbcc's `mov rLow, rHi; push {rLow}`, which is why the prologue's save set has to read
// the `mov` as well as the list (see `savedRegs`). Spellings, not numbers: a register keeps the
// name it was written with, and only a function that writes one two ways is rewritten to one of them
// (`unifyRegisterSpellings` in `readThumbText`), so `sl` and `r10` are never both keys of one lift.
const HIGH_REGS: ReadonlySet<string> = new Set(['r8', 'r9', 'r10', 'r11', 'r12', 'sb', 'sl', 'fp', 'ip']);

/** The operands of a `cmp` whose flags are still live — the whole of the condition state this
 *  frontend models, and what a conditional branch folds into its `cond_br`. ARM/Thumb writes one
 *  implicit flags register, so there is one of these at a time.
 *
 *  IS THIS THE SAME CAPABILITY AS POWERPC'S? Decomposed, because the answer is neither yes nor no:
 *    * the STATE is two things. One slot here; a map keyed `cr0`–`cr7`, each entry carrying its own
 *      signedness, in `cmpDef` (ppc.ts). A parameterised "flag model" over those would be one name
 *      wearing two implementations.
 *    * the CLOBBER RULE is two things. Here it is `FLAG_SETTING` plus a call; there it is the
 *      record-form `.` suffix plus a call.
 *    * the EDGE RULE is ONE thing — one predecessor, already filled, not a jump-table dispatch —
 *      and it is where all the soundness lives, so it is `inheritFlags` in frontend/flags-edge.ts,
 *      called by both frontends. The ISAs differ in one answer it asks for: PowerPC carries across
 *      the edges of a conditional branch (mwcc's switch dispatch reads one `cmpwi` from a `beq`
 *      and then from the `bge` on its fall-through), and Thumb, with no row inhabiting that shape,
 *      does not. */
type PendingCmp = {
  lhs: Value;
  rhs: Value;
  /** The flags came from `cmn lhs, rhs`, which stands for `cmp lhs, -rhs`. Nothing is minted for
   *  the negation until a branch reads it: the tag travels with the compare, across an edge too
   *  (`inheritFlags` carries the record whole), and the terminator mints the `neg` in the READING
   *  block with the attrs that branch needs, or refuses. See `CMN_EXACT`. */
  cmn?: true;
};

// Thumb-1 data-processing mnemonics that write the condition flags when their destination is a LOW
// register — which is all of them on this ISA, `s`-suffix or not (the assembler picks the encoding).
// Used to invalidate a pending compare: see the decode loop. Loads, stores and push/pop leave the
// flags alone. Three kinds of writer that DO write them are absent, each for its own reason, and lumping
// them under one was how `cmn`/`tst` came to be described as instructions that set no flags:
//   * `cmp` and `cmn` seed the pending compare instead of invalidating it — they are the modelled
//     ones (`cmn` as `cmp rA, -rB`, `lowerCmn`);
//   * `tst` writes the flags and defines no register, so the membership test below (which reads a
//     destination) cannot judge it — `FLAG_ONLY` does;
//   * a CALL is not an instruction's flag write at all: `bl` writes none itself, but the function
//     it enters retires compares of its own, and AAPCS lets it. Invalidated separately.
const FLAG_SETTING = new Set([
  'mov',
  'movs',
  'add',
  'adds',
  'sub',
  'subs',
  'lsl',
  'lsls',
  'lsr',
  'lsrs',
  'asr',
  'asrs',
  'neg',
  'negs',
  'rsb',
  'rsbs',
  'mvn',
  'mvns',
  'bic',
  'bics',
  'ror',
  'rors',
  'mul',
  'muls',
  'and',
  'ands',
  'orr',
  'orrs',
  'eor',
  'eors',
  'adc',
  'adcs',
  'sbc',
  'sbcs',
]);

// The flag writer with no destination to read. `tst` computes a value it throws away and keeps
// only the flags, so `FLAG_SETTING`'s destination test cannot see it — yet it takes the flags from
// a pending compare exactly as `sub` does, and the branch that follows tests ITS.
//
// Unconditional, unlike `FLAG_SETTING`: it has no destination whose width could pick a
// non-flag-setting encoding, and Thumb-1 encodes it on low registers only.
//
// It still decodes to an `opaque` (the default arm), so a function containing one declines either
// way and this changes no verdict — only which decline, and the terminator's is the true one.
// Without it `cmp r0,r1 / tst r2,r3 / bge` FOLDED the stale compare into the condition and was
// loud solely because the opaque it minted is unresolvable: the right answer resting on an
// accident of an unrelated model. Modelling `tst` is a capability with no inhabitant: agbcc's
// `tstsi` prints `cmp %0, #0` (gcc/thumb.md:818-821), so every `tst` in the corpus is hand-written.
//
// `cmn` is not here: it is a compare (the decode loop's `cmn` arm). agbcc's `cmnsi`
// (thumb.md:823-827) is `(compare rA (neg rB))`, which combine makes of `a == -b` and `a <= -b`.
const FLAG_ONLY = new Set(['tst']);

// The branches that read a `cmn`'s flags as the compare it stands for, and why the others cannot.
// `cmn rA, rB` sets NZCV from rA + rB, and `cmp rA, -rB` from rA - (-rB):
//   * N and Z come from the same 32-bit result, so `beq`/`bne` read the WRAPPED a + b == 0, which
//     the plain wrapping negation spells: exactly for an unsigned or narrower `b`, and for an `s32`
//     one everywhere but b == INT_MIN, where C's `-b` overflows — the spelling every wrapping `neg`
//     in this frontend already has;
//   * V differs only at rB == INT_MIN, where cmn reports the true sign of rA + 2^31 and the
//     compare's `-rB` wraps back to INT_MIN. The lift spells the negation SIGNED (`neg_s`), so its
//     C differs from the bytes at that one input only, where its `-b` is undefined. agbcc folds the
//     defined `a > (int)(0u - b)` into `cmn; bgt` too, and miscompiles it there, so the claim is
//     narrower than "exact for every source": a C spelling that recompiles to the same bytes AND
//     diverges from them only where it is itself undefined. When rB always holds INT_MIN that one
//     input is every input, and the structurer refuses (structure.ts, `neg_s`);
//   * C is the carry out of rA + rB, which is NOT rA >=u -rB: at rB == 0 cmn's carry is clear and
//     the compare's is set. agbcc folds unsigned `a < -b` into `cmn; bcs` regardless — it
//     miscompiles at b == 0 — and the C that is exact there (`a + b >= a`) compiles to
//     `add; cmp; bcc` instead. Unsigned C defines every input, so no spelling both matches the
//     bytes and leaves the divergence undefined, and the unsigned branches refuse. The sentence
//     stays literal at its throw in `lowerTerminator`: the decline taxonomy (`cmn-carry`) is
//     checked against throw texts as written.
const CMN_EXACT = new Set(['beq', 'bne', 'blt', 'ble', 'bgt', 'bge']);
const regNum = (r: string) => (r[0] === 'r' ? Number(r.slice(1)) : REG_NUM[r]);
function expandRegList(tokens: string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    const dash = t.indexOf('-');
    if (dash === -1) {
      out.push(t);
      continue;
    }
    const lo = t.slice(0, dash);
    const hi = t.slice(dash + 1);
    const a = regNum(lo);
    const b = regNum(hi);
    if (/^r\d+$/.test(lo) && /^r\d+$/.test(hi) && Number.isFinite(a) && Number.isFinite(b) && a <= b) {
      for (let i = a; i <= b; i++) {
        out.push(`r${i}`);
      }
    } else {
      // alias-endpoint or malformed range: surface both endpoints (so pc/lr is visible) AND keep
      // the raw token (so a list consumer sees the unexpanded `-` and declines).
      out.push(lo, hi, t);
    }
  }
  return out;
}

// Whether an instruction so much as NAMES a register, in every operand spelling this ISA's asm
// uses for one. TWO SPELLINGS OF ONE INSTRUCTION MUST NOT GIVE TWO VERDICTS, which is the whole
// reason this is one function and not a test written out per caller, and it takes both halves:
//
//   • RANGE-EXPANDED first, because a range spells none of the registers it touches. `pop {r0-r3}`
//     writes r2 with the string `r2` nowhere in the instruction, so a bare `\bR\b` test let a dead
//     capture survive the `pop` that destroyed it — the acceptance below fired on a frame that
//     really did stage an outgoing argument, and the lift dropped all five of that call's
//     arguments.
//   • CASE-INSENSITIVE on both halves, because GNU as accepts `R1`. The `toLowerCase` is a belt to
//     `upperCaseRegIn`'s braces: nothing upper-case should reach here, and an acceptance is the
//     wrong place to depend on that.
//
// The word-boundary fallback covers the operand forms the token split does not reach.
//
// Its callers, and which way each may be wrong:
//   * `heldFrameWalk`, the one walk both frame-base acceptances and the constant-capture offsets
//     are spelled with, asks it of EVERY instruction. The two acceptances end a held register at
//     any MENTION — a `cmp` on it ends the walk, which costs a decline, never a wrong value. The
//     offsets end it at a write (`mayWriteReg`), which answers as a mention wherever it cannot
//     name the written register, so it too may only end the walk early.
//   * `highRegisterHeld` asks it only of a `pop` or a control transfer; calls, copies and stack
//     slots it tracks itself. It feeds an acceptance (`wideReturn`) and a REFUSAL
//     (`refuseWordReturns`), and for the refusal every over-statement — a spurious mention
//     included — is the unsafe direction: it answers "not held", which lets a word return through.
// The caller list is the only record of that, so it is a list and not "its callers": anyone
// relaxing this for one of them has to see the others.
function mentionsReg(ins: { ops: string[] }, r: string): boolean {
  const tokens = expandRegList(
    ins.ops
      .join(' ')
      .toLowerCase()
      .replace(/[[\]{}!#]/g, ' ')
      .split(/[,\s]+/)
      .filter(Boolean),
  );
  return tokens.includes(r) || ins.ops.some((o) => new RegExp(`\\b${r}\\b`, 'i').test(o));
}

// Whether an instruction may WRITE a register. Answered exactly only where the written register is
// fixed by the mnemonic — a single-register store, a `push` and a compare write none, a
// single-register load and a Thumb-1 data-processing instruction write their first operand — and
// as `mentionsReg` everywhere else, which over-approximates a write and so only ever ends a walk
// early. A `!` anywhere is a writeback to a base, and answers as a mention too.
const WRITES_NONE = /^(?:str[bh]?|push|cmp|cmn|tst)$/;
const SINGLE_LOAD = /^ldr(?:s?[bh])?$/;
const WRITES_OPERAND_0 = /^(?:adc|add|and|asr|bic|eor|lsl|lsr|mov|mul|mvn|neg|orr|ror|sbc|sub)s?$/;
function mayWriteReg(ins: { mnemonic: string; ops: string[] }, r: string): boolean {
  if (!mentionsReg(ins, r)) {
    return false;
  }
  if (ins.ops.some((o) => o.includes('!'))) {
    return true;
  }
  if (WRITES_NONE.test(ins.mnemonic)) {
    return false;
  }
  if (SINGLE_LOAD.test(ins.mnemonic) || WRITES_OPERAND_0.test(ins.mnemonic)) {
    return mentionsReg({ ops: ins.ops.slice(0, 1) }, r);
  }
  return true;
}

// Expand a register list and vouch that every entry is a DEFINITE register, or return null.
//
// ONE validation for every consumer, because the hand-rolled versions had drifted to unequal
// strength. The frame walk required every token to be a real register; the ldm/stm arm only
// rejected a leftover `-`, so `ldmia r1!, {foo}` lifted and emitted
// `s32 f(s32 a0, s32 a1) { return a0; }` — a parameter fabricated from a token that names no
// register, which is the phantom this frontend's guards exist to prevent.
//
// An unexpandable range leaves its raw `-` token (see expandRegList) and fails here; so does an
// unknown alias, which a `Number.isNaN(regNum(t))` test would MISS, since regNum returns undefined
// for one and `Number.isNaN(undefined)` is false. An empty list is a malformed list, not an empty
// transfer.
//
// LOWERCASE-ONLY, and safely so: `upperCaseRegIn` refuses the function before any list reaches
// here, so this predicate never has to decide what `{R4, LR}` means. It matters that something
// does decide it — the three consumers of this predicate disagreed. The ldm/stm arm degrades to a
// loud opaque and the frame walk poisons its depth, both of which decline; `savedRegs` does
// neither. It `break`s out of the prologue scan on an unreadable list, which yields a SMALLER save
// set rather than no answer, so the def-less `r4` it should have partitioned into an uninitialised
// local became a parameter instead: `push {R4, LR}` gave `s32 f(s32 a0) { return a0; }` where the
// lowercase spelling gives `s32 f(void)` with `uninit_r4`.
function definiteRegList(tokens: string[]): string[] | null {
  const list = expandRegList(tokens);
  if (list.length === 0) {
    return null;
  }
  return list.every((s) => /^r\d+$/.test(s) || s in REG_NUM) ? list : null;
}

/** The braced register list of a `push`/`pop`/`ldmia`/`stmia`, as definite registers or null.
 *
 *  `splitOperands` has already torn `{r4, r5, lr}` at its commas, so the list arrives as several
 *  operand tokens with the braces on the outer two; re-joining and re-splitting is what puts it
 *  back together. Three consumers ask this — the frame walk's `delta`, `savedRegs`, and the ldm/stm
 *  arm (which slices its base register off first) — and they get ONE tokenizer, because the
 *  tokenizing is where the drift that {@link definiteRegList} documents started. */
function regListOf(ops: string[]): string[] | null {
  return definiteRegList(
    ops
      .join(',')
      .replace(/[{}]/g, '')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean),
  );
}

/** One statement of a GNU-as source line, as gas's ARM reader cuts it: comments removed, trimmed.
 *  `unread` says why this reader's text may not be what gas assembles; such a statement is never
 *  read as an instruction, a label or a directive, and declines where it sits in a function. */
interface GasStatement {
  text: string;
  unread?: string;
}

/** A source line read the way gas reads it: its statements, the `@` comment closing it (the only
 *  comment a fact is read from: the far-jump mark), and whether the line's reading depends on
 *  another line (`/* … *\/` spanning lines, a string or character constant that reads the line
 *  break), which makes the line one a caller must not drop on its own. */
interface GasLine {
  statements: GasStatement[];
  comment: string | null;
  crossesLine: boolean;
}

/** Labels opening a statement: named ones and gas's numeric local labels (`1:`). */
const LEADING_LABELS = /^(?:(?:[A-Za-z_.$][\w.$]*|\d+):[ \t\r]*)+/;

/** Read a GNU-as listing into statements the way gas for ARM does, in ONE left-to-right pass that
 *  every consumer in this file shares (decode, the debug-section filter, the macro scan), so no
 *  two of them can disagree about where a comment, string or statement ends. Each rule is gas's
 *  (arm-none-eabi-as -mthumb -mcpu=arm7tdmi + objdump, measured):
 *
 *   • `"…"` is a string, `\` escaping the next character; `@`, `;`, `/*` and `'` inside it are
 *     text. A string still open at the line's end continues onto the next line (gas warns and
 *     reads on), so the statement is `unread`.
 *   • `'` is a character constant: the next character (or `\` and the one after it: `'\101'` is
 *     `'1'` then `01'`) is the value, and ONE closing `'` right after it is optional and eaten.
 *     So `#'a'; bx lr` and `#'a; bx lr` both assemble the `bx lr`, `#';` is 59, and `#'@` is 64,
 *     not a comment. A `'` at the line's end reads the line break as its character and joins the
 *     next line: `unread`.
 *   • `/* … *\/` is blank space and may span lines; inside it `@`, `;`, `"` and `#` are text.
 *   • `@` outside those comments the rest of the line.
 *   • `#` comments out the rest of the line when it opens a statement: at the line's start, after
 *     the statement's labels (numeric ones too), after a closed `/* … *\/`, or after a `;`. Elsewhere
 *     it is an immediate's prefix, and a `/*` after it still opens a comment.
 *   • `;` separates statements. */
function readGasLines(asm: string): GasLine[] {
  const out: GasLine[] = [];
  let inComment = false;
  for (const line of asm.split('\n')) {
    const statements: GasStatement[] = [];
    let comment: string | null = null;
    let crossesLine = inComment;
    let cur = '';
    let unread: string | undefined;
    let nonAsciiCode = false;
    const end = () => {
      const text = asciiTrim(cur);
      if (text !== '' || unread !== undefined) {
        statements.push(unread === undefined ? { text } : { text, unread });
      }
      cur = '';
      unread = undefined;
    };
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (inComment) {
        const close = line.indexOf('*/', i);
        if (close === -1) {
          break;
        }
        cur += ' ';
        i = close + 1;
        inComment = false;
      } else if (c === '"') {
        let j = i + 1;
        while (j < line.length && line[j] !== '"') {
          j += line[j] === '\\' ? 2 : 1;
        }
        if (j >= line.length) {
          cur += line.slice(i);
          unread ??= 'a string still open at the end of its line, which gas reads on into the next';
          crossesLine = true;
          break;
        }
        cur += line.slice(i, j + 1);
        i = j;
      } else if (c === "'") {
        let j = i + 1 + (line[i + 1] === '\\' ? 1 : 0);
        if (j >= line.length) {
          cur += line.slice(i);
          unread ??= 'a character constant at the end of its line, which gas reads the line break into';
          crossesLine = true;
          break;
        }
        j += line[j + 1] === "'" ? 2 : 1;
        cur += line.slice(i, j);
        i = j - 1;
      } else if (c === '/' && line[i + 1] === '*') {
        inComment = true;
        i++;
      } else if (c === '@') {
        comment = line.slice(i);
        break;
      } else if (c === '#' && asciiTrim(asciiTrim(cur).replace(LEADING_LABELS, '')) === '') {
        // a `#` opening the statement: `cur` holds only blank space and labels
        break;
      } else if (c === ';') {
        end();
      } else {
        nonAsciiCode ||= isNonAscii(c);
        cur += c;
      }
    }
    end();
    crossesLine ||= inComment;
    // A control byte (other than TAB, and a CR closing a CRLF line) is read by gas as a statement
    // end or worse (arm-none-eabi-as: `mov r0, #1<NUL>add r0, #2` assembles both instructions),
    // where this reader keeps it inside one statement. Every statement of such a line is unread,
    // and the line counts as one whose reading reaches past it, so the whole input declines
    // wherever the line sits (a hidden `.macro` or section switch above the function counts too).
    // A non-ASCII code point in code (not in a comment, string or character constant) is a name
    // character to gas, where JS `trim()` and `\s` read several as blank space; such a line is read
    // the same way.
    if (CONTROL_BYTE.test(line) || nonAsciiCode) {
      crossesLine = true;
      const why = nonAsciiCode
        ? 'on a line holding a non-ASCII character outside a comment or string, which gas reads as part of a name'
        : 'on a line holding a control byte, which gas reads as a statement end where this reader does not';
      if (statements.length === 0) {
        statements.push({ text: '', unread: why });
      }
      for (const st of statements) {
        st.unread ??= why;
      }
    }
    out.push({ statements, comment, crossesLine });
  }
  return out;
}

// Split an operand list on commas that are NOT inside brackets, so a memory operand like
// `[r0, #0x8]` (base + offset) stays a single token instead of being torn at its comma.
function splitOperands(s: string): string[] {
  const out: string[] = [];
  let depth = 0,
    cur = '';
  for (const ch of s) {
    if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
    }
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) {
    out.push(cur.trim());
  }
  return out;
}

// Parse a Thumb memory addressing operand `[base]`, `[base, #off]` or `[base, rX]` into base
// register + constant byte offset + optional register index.
//
// KNOWN HOLE: only the first TWO tokens are read. A third — the scale in `[rB, rX, lsl #2]`, or a
// second index register — is dropped with no diagnostic, and the load arm then lowers the result as
// a plain `rB + rX`. Measured 2026-09-06: `ldr r0, [r0, r1, lsl #2]` lifts to
// `*(s32 *)(a0 + a1)`, silently wrong by a factor of four. ARMv4T Thumb has no scaled-index load
// encoding, so nothing an agbcc-shaped input contains reaches it — but this frontend parses TEXT,
// and the honest fix is a decline here rather than a comment. Adding one is a behaviour change and
// has to be measured.
function parseAddr(operand: string): { base: string; off: number; regOff?: string } {
  const inner = operand.replace(/[[\]]/g, '').trim();
  const parts = inner.split(',').map((s) => s.trim());
  const base = parts[0];
  // `[rB, rX]` — REGISTER-offset addressing, surfaced rather than swallowed, for two different
  // callers: the sp paths (argIndex, the slot arms, isFrameObjectAccess) all refuse a register
  // index outright, and the ordinary load/store path lowers it as an explicit `rB + rX` add before
  // a load at offset 0. Reading it as a bare `[rB]` drops the index, and `ldrsh` exists ONLY in
  // this form in Thumb-1, so every `ldrsh` goes through this branch.
  if (parts[1] !== undefined && !parts[1].startsWith('#')) {
    return { base, off: 0, regOff: parts[1] };
  }
  const off = parts[1]?.startsWith('#') ? imm(parts[1]) : 0;
  return { base, off };
}

// ── FRAME AND REGISTER PREDICATES ────────────────────────────────────────────────────────────
// Capture-free helpers: pure functions of an instruction, an operand token or an explicit
// dependency bag. Nothing here reads lift state, which is why they sit at module level — the size
// of `lift` should reflect what it actually decides.

const reg = (s: string) => s.replace(/[[\]]/g, '');

// THE one test for "is this token the stack pointer". Case-insensitive as defence in depth —
// `upperCaseRegIn` refuses `SP` before this runs — because what a case-sensitive test here misses
// is a silent-wrong-answer hole rather than a cosmetic one: `add r0, SP, #4` is `&local`, and
// missing it fabricates a phantom parameter and emits confident arithmetic on it.
const isSpReg = (s: string | undefined): boolean => {
  const r = reg(s ?? '').toLowerCase();
  return r === 'sp' || r === 'r13';
};

const isFrameAdjust = (
  mnemonic: string,
  dest: string | undefined,
  base: string | undefined,
  off: string | undefined,
): boolean =>
  (mnemonic === 'add' || mnemonic === 'sub') &&
  isSpReg(dest) &&
  (base === undefined || isSpReg(base)) &&
  (off?.startsWith('#') ?? false);

// INCOMING STACK ARGUMENTS (AAPCS). Args 1-4 arrive in r0-r3; args 5+ are pushed by the CALLER,
// so the callee reads them at `[sp, #N]` where N is at or above its own frame. Those are
// PARAMETERS, not locals — declining them as "sp used as data" refuses a calling convention.
//
// The frame depth is tracked by a linear walk of ONE BLOCK, from a depth that is exact where the
// block starts: 0 at the entry block (when nothing branches back to it), and for every other block
// the depth the entry block leaves, but only where the function is proven never to move sp outside
// its prologue and its returning tails (`frameDepthBlocker`). Within a straight-line block the depth
// at each instruction is then exact. Every case that would need more declines.
//
// `push {a,b,c}` deepens by 4 per register; `sub sp, #N` and `add sp, sp, #-N` deepen by N.
//
// The walk, its two invariants and the predicate that reads them are ONE object on purpose. They
// were three loose pieces — a delta function, a pair of `let`s updated in the instruction loop,
// and a seven-parameter predicate taking the pair by value — and both bugs the second review pass
// found lived in the seams: an invariant the predicate's proof needed but only the loop could
// enforce, and a `0` returned for an unrecognised shape that only a guard in a third place made
// safe. Anything that changes how sp moves now has one place to change, and the proof it has to
// preserve is written next to the state it is about.
//
// `deps` carries the only two things about the FUNCTION this needs — the ABI's argument-register
// count, and the depth this block starts at (null where none is proven) — so the walk itself reads
// nothing but the instructions it is stepped over.
const makeFrameWalk = (deps: { argRegs: readonly string[]; start: number | null }) => {
  // Bytes the frame has grown since function entry, along this block's linear order only.
  let depth = deps.start ?? 0;
  let depthKnown = deps.start !== null;

  // Returns null whenever the depth cannot be computed exactly — including for any write to sp
  // this does not model. The capability rests on the depth being EXACT, so an approximation is
  // never acceptable: understate the frame and a local sits above the computed top and gets
  // minted as a parameter reading uninitialised stack. A null poisons the depth for the rest of
  // the block, which disables argument recovery and leaves every `[sp,#N]` to decline as before.
  // Nothing here may return a NUMBER for a shape it merely failed to recognise.
  const delta = (ins: { mnemonic: string; ops: string[] }): number | null => {
    const m = ins.mnemonic;
    if (m === 'push' || m === 'pop') {
      // expandRegList, NOT a comma count: `push {r4-r7, lr}` is FIVE registers, and counting it as
      // two makes the frame 12 bytes too shallow — which turns a genuine LOCAL into a fabricated
      // parameter reading uninitialised stack. Caught by a probe, not by the corpus: agbcc emits no
      // range pushes at all — re-counted 2026-09-06 over the 269 of the benchmark's 404 agbcc rows
      // whose reference asm the local bench cache holds, where NO `push`/`pop` list carries a range
      // — but GNU as accepts them and the disassembly path can produce them. (The population is the
      // rows, not the cache's file count: a cache also holds entries for rows that no longer exist,
      // so two checkouts of this commit disagree about how many files there are and agree about
      // this.)
      // Counting comma tokens instead would undercount `{r4-lr}` as two registers, and an
      // unexpandable range must poison the depth rather than be guessed at — definiteRegList owns
      // both rules, and owns them for the ldm/stm arm too.
      const list = regListOf(ins.ops);
      if (list === null) {
        return null;
      }
      return (m === 'push' ? 1 : -1) * 4 * list.length;
    }
    if ((m === 'add' || m === 'sub') && isSpReg(ins.ops[0])) {
      const off = ins.ops[2] ?? ins.ops[1];
      if (off?.startsWith('#')) {
        const v = imm(off);
        return m === 'sub' ? v : -v;
      }
    }
    // Any OTHER write to sp poisons the depth. This used to fall through to 0 — "no change" — for
    // shapes it does not model (`add sp, r4`, `mov sp, rN`, `add sp, r0, #4`), which was safe only
    // because writeData declines every one of them elsewhere. That is the same
    // enumeration-of-arms mistake writeData itself exists to end, exported one function away: a
    // number meaning "no change" is the wrong answer to "I do not understand this". Now the walk is
    // self-sufficient — unknown ⇒ depth poisoned ⇒ decline — and writeData's refusal is an
    // independent second guarantee instead of a load-bearing one.
    if (isSpReg(ins.ops[0])) {
      return null;
    }
    return 0;
  };

  return {
    // Advance the walk over one instruction. Call for EVERY instruction, in order.
    step(ins: { mnemonic: string; ops: string[] }): void {
      const d = delta(ins);
      if (d === null) {
        depthKnown = false;
      } else {
        depth += d;
      }
      // sp ABOVE the incoming sp poisons the walk for the rest of the block, permanently — the
      // premise argIndex's proof rests on. See the proof there for what it costs to omit.
      if (depth < 0) {
        depthKnown = false;
      }
    },

    /** The depth the instructions stepped so far leave, or null where it is not exact. */
    depthNow(): number | null {
      return depthKnown ? depth : null;
    },

    // Is `[sp, #off]` an incoming stack argument, and which one? `null` means NO — and every null is
    // a DECLINE, because the caller falls through to readData's sp guard.
    //
    // Why a slot at or above the frame top cannot have been written by this function, which is the
    // whole soundness argument: every sp-relative STORE declines (readData, via the str arm), and a
    // `push` only ever writes strictly BELOW the current top. An argument slot is at or above the
    // incoming sp, so no instruction here can have defined it — the value can only be the caller's.
    //
    // That second step needs sp to have stayed at or below where it came in — `depth >= 0` at every
    // point of the walk — or a `push` reaches back up over the argument area and the conclusion is
    // false:
    //
    //     add sp, sp, #8      ; sp = S+8
    //     push {r4, r5, r6}   ; sp = S-4, and this WROTE r5 to S+0
    //     ldr  r0, [sp, #4]   ; = S+0 — r5's slot, not the caller's argument
    //
    // The depth is back to a plausible +4 by the load, so nothing downstream can tell: it emitted
    // `s32 f(s32 a0, …, s32 a4) { return a4; }`, the function's own incoming r5 handed back as
    // argument 5. `pop {r4}; push {r4,r5}` gets there without an `add sp` at all, and a sliced
    // fragment whose prologue was cut off is exactly this shape — which is the corpus this frontend
    // reads. `step` enforces it, and never un-poisons: once sp has been above the line, a push during
    // the excursion may have written the later slots too. This is a PREMISE, not a detail — leaving
    // it unstated is what let the first version hand back a callee-saved register as an argument.
    argIndex(addr: { base: string; off: number; regOff?: string }, width: number): number | null {
      const { base, off, regOff } = addr;
      if (!isSpReg(base) || regOff !== undefined) {
        return null; // not sp, or `[sp, rX]` — not a fixed argument slot
      }
      if (!depthKnown || depth <= 0) {
        return null; // no exact start (`start`), an unmeasurable frame, or none established: a
        // headerless FRAGMENT whose prologue was sliced off looks identical to a frameless
        // function, and there the slots are locals — minting one would be the silent-wrong trade
        // this frontend refuses
      }
      if (width !== 4 || off < depth || (off - depth) % 4 !== 0) {
        return null; // the argument area is word-granular; BELOW the top is a local, which is the
        // separate slot-promotion capability
      }
      const index = deps.argRegs.length + (off - depth) / 4;
      return index < MAX_RECOVERED_ARITY ? index : null; // a wild offset must not mint a
      // 400-parameter signature
    },
  };
};

// Deliberately OVER-inclusive: a `cmp sp, rN` only reads sp but counts here too. Every false
// positive costs a decline, every false negative costs a wrong slot — so it errs loudly.
const modifiesSp = (ins: Instr): boolean =>
  ins.mnemonic === 'push' || ins.mnemonic === 'pop' || isSpReg((ins.ops[0] ?? '').replace(/!$/, ''));
// A `mov rD, sp` CAPTURES the frame address; the captured value means "the frame base" only if
// sp still holds that base wherever the value is used — so a capture participates in the
// constancy proof exactly like a literal [sp,#k] access, and ends the prologue for localArea.
const capturesSp = (ins: Pick<Instr, 'mnemonic' | 'ops'>): boolean =>
  /^movs?$/.test(ins.mnemonic) && !isSpReg(ins.ops[0] ?? '') && isSpReg(ins.ops[1] ?? '');
// …and so does a COMPUTED one, `add rD, sp, #k`: it is the frame base plus a constant, so it rests
// on the same constancy. Not a `capturesSp` — that names the frame BASE, which the two escape
// licences below are about, and `[sp,#k]` is not it.
const computesFrameAddress = (ins: Pick<Instr, 'mnemonic' | 'ops'>): boolean =>
  /^adds?$/.test(ins.mnemonic) && !isSpReg(ins.ops[0] ?? '') && ins.ops.slice(1).some((o) => isSpReg(o));
const touchesFrame = (ins: Instr): boolean => spMemAccess(ins) !== null || capturesSp(ins) || computesFrameAddress(ins);
const spMemAccess = (ins: Instr): { off: number; width: number; regOff: boolean } | null => {
  if (!/^(ldr|ldrb|ldrh|ldrsb|ldrsh|str|strb|strh)$/.test(ins.mnemonic)) {
    return null;
  }
  const mem = ins.ops[1];
  if (mem === undefined) {
    return null;
  }
  const { base, off, regOff } = parseAddr(mem);
  return isSpReg(base)
    ? { off, width: /b$/.test(ins.mnemonic) ? 1 : /h$/.test(ins.mnemonic) ? 2 : 4, regOff: regOff !== undefined }
    : null;
};

// How much sp moves for `add/sub sp, #imm`, positive = sp RISES (frame shrinks). It models THAT
// SHAPE AND NOTHING ELSE — a `push`, a register-sized adjust, a `mov sp, rN` all answer null,
// which each of its three readers takes as "this is not a reservation or a release" and handles
// for itself: `localArea` sums the prologue's reservations and poisons to 0 on an sp write it
// cannot read, `savedRegs` ends the prologue run at the first instruction that is neither a save
// nor an adjust, and the pop/release scan uses it to recognise the epilogue's release. The
// authoritative depth arithmetic is `makeFrameWalk`'s `delta`, which counts pushes too.
const spAdjust = (ins: Instr): number | null => {
  if (!/^(add|sub)$/.test(ins.mnemonic) || !isSpReg(ins.ops[0])) {
    return null;
  }
  const o = ins.ops[2] ?? ins.ops[1];
  if (o === undefined || !o.startsWith('#')) {
    return null;
  }
  const v = imm(o);
  return ins.mnemonic === 'sub' ? -v : v;
};

const isThumbReg = (s: string | undefined): s is string => /^r\d+$/.test(s ?? '');

// Every register spelling this frontend recognises, in the ONE case it recognises them in. Used to
// refuse the others (see `upperCaseRegIn`), so nothing downstream has to ask the question again.
const REG_SPELLINGS = /^(r\d+|sp|lr|pc|sb|sl|fp|ip)$/i;

/** The first operand word that names a register in any case but lower — or null.
 *
 *  A register here is a SPELLING, not a number (see HIGH_REGS), and GNU as accepts `R2` for `r2`.
 *  That splits the predicates: `isSpReg` folds case, `isThumbReg` and the flag-clobber test in the
 *  decode loop do not, and the ones that do not read an upper-case register as "not a register at
 *  all". Every consequence is silently wrong C rather than a decline — `mov R0, #5` dropped the
 *  write and minted a parameter for the `r0` a later instruction read, `add R2, r0, #1` left a
 *  clobbered compare pending so the branch folded the wrong operands, and `mov PC, lr` stopped
 *  being a return.
 *
 *  Refused once, here, rather than folded into each predicate: the folding predicates are the
 *  reason the non-folding ones were invisible, and a case rule spread over a dozen tests is a rule
 *  the next test silently opts out of. An upper-case MNEMONIC already declines loudly (it matches
 *  no arm of the decode switch), so this is the half of the same question that did not.
 *
 *  Words, not tokens, because `splitOperands` keeps `[r0, #4]` and `{r4, r5}` whole. A word starts
 *  at an underscore as readily as at a letter, so the symbol `_R0` is one word and not a register
 *  with a prefix. A symbol spelled exactly like a register (`bl FP`) declines here instead of
 *  lifting — loud, and no such symbol exists in any checkout.
 *
 *  NO BENCHMARK ROW HOSTS THIS REFUSAL, and the reason is measured rather than an oversight: 0 of
 *  the 2,216 `.s` files in the vendored kleod, sa3, pokeemerald and klonoa checkouts spells a
 *  register in upper case in an instruction OPERAND. Eight files spell one elsewhere — all in `@`
 *  comments, a `.string`, and a `#if 0` block in agbcc's own `setjmp.s` — and none is a word this
 *  scan reads, which is why the population has to be counted on operands and not on lines. So no
 *  real row can reach it. An authored synthetic one would subtract a permanently-declining row from
 *  a corpus whose denominator is a claim about reach, to cover a LEXICAL rule with no compiler
 *  behaviour behind it — the three wrong-C shapes named above are what the rule is worth, and
 *  `thumb-instructions.test.ts` pins each of them directly. A row would become the right home the day
 *  a project spells one, which is exactly what makes this a null and not a policy. */
const upperCaseRegIn = (ops: string[]): string | null =>
  ops.flatMap((o) => o.match(/[A-Za-z_]\w*/g) ?? []).find((w) => REG_SPELLINGS.test(w) && w !== w.toLowerCase()) ??
  null;

/** Parse one function's GNU-as text into labelled basic blocks + the CFG, plus the inline `.word`
 *  data tables (label → the list of label operands under it) — the jump-table target arrays agbcc
 *  emits in `.text` (Regime B). Non-`.word` directives are skipped, EXCEPT sub-word data
 *  directives, which fail loud: disassembler-extracted asm (pret projects' `.s` splits) spells
 *  raw undecoded instructions as `.2byte 0xD101` — skipping one would silently delete a branch.
 *
 *  Two input dialects share this parser: agbcc compiler output (`.thumb_func` + `.L` labels) and
 *  pret-project splits (luvdis-extracted: `thumb_func_start NAME` macros, `_08xxxxxx` labels,
 *  `LABEL: .4byte VALUE` literal pools on one line). The pret function macros are bookkeeping
 *  (they expand to `.align`/`.global`/`.thumb_func`/`.type`) except for the mode they declare:
 *  `arm_func_start` marks an ARM-mode body this Thumb frontend must refuse to lift. */
interface FlatItem {
  label?: string;
  instr?: Instr;
  /** a data directive's payload, kept in-stream so byte layout is computable */
  data?: { halfwords: boolean; values: string[]; inCode: boolean };
  /** an alignment directive whose fill byte count depends on the function's base alignment —
   *  resolved into pad instructions by the layout pass, which is the first place that knows it.
   *  `fill` is the halfword encoding the assembler repeats: 0x0000 for an explicit `, 0`, 0x46C0
   *  (the Thumb nop) for no fill operand. Both are PAD_ENCODINGS entries. */
  align?: { pow: number; fill: number };
}

/** One hypothesis about a function's base alignment, laid out: the item stream with every
 *  alignment directive replaced by the pad instructions its fill bytes ARE, each item's byte
 *  offset, where each item came from in the unexpanded stream (-1 = an inserted fill), and the
 *  fill sites themselves. Two of these — base 0 and base 2 — are built for every slice. */
interface Candidate {
  base: number;
  items: FlatItem[];
  offs: number[];
  from: number[];
  fills: { site: number; start: number; bytes: number }[];
}

/** One fact a candidate layout decided, as DATA rather than as a sentence. Two candidates are
 *  compared by these, so the comparison cannot depend on how a message happens to be worded — and
 *  a fact that must distinguish two layouts cannot lose the thing that distinguishes them. The
 *  branch target is an ITEM identity, never a byte offset: one layout's offsets mean nothing in
 *  the other. A target inside alignment fill carries WHICH fill and how far in, because two
 *  layouts that send the same branch into different fill sites disagree. */
type LayoutFact =
  | { kind: 'branch'; at: number; to: { item: number } | { fill: number; off: number } | { off: number } }
  | { kind: 'load'; at: number; value: string }
  | { kind: 'fill'; site: number; bytes: number };

/** A candidate that survived resolution: the rewritten stream, the literal pools it discovered,
 *  and the WITNESS — every fact this layout decided, so two candidates can be COMPARED rather
 *  than merely counted. */
interface Resolved {
  base: number;
  items: FlatItem[];
  pools: Map<string, string[]>;
  witness: LayoutFact[];
}

/** The slice with every unmarked `bl` to a code label of its own text, that no declaration makes a
 *  function, read as a relay CANDIDATE (`farJump: 'shape'`) — a copy of the item, so a retry over a
 *  longer slice asks afresh. A code label is one whose next item, past stacked labels and alignment
 *  directives, is an instruction: a label heading data, or a raw halfword not yet decoded, is not
 *  one, and a `bl` to it keeps the call reading.
 *
 *  The shape does not separate a far jump whose `@far jump` comment a disassembler never had from a
 *  call to a locally-defined thunk, and nothing here tries to: `lowerFarJumpRelays` lowers a
 *  candidate only where the lr it writes is provably never read, and declines the function
 *  otherwise. */
function withRelayCandidates(
  flat: FlatItem[],
  funcLabels: readonly string[],
  dataWords: ReadonlyMap<string, string[]>,
  nonWordData: ReadonlyMap<string, string>,
): FlatItem[] {
  const declared = new Set(funcLabels);
  const codeLabels = new Set<string>();
  let pending: string[] = [];
  for (const f of flat) {
    if (f.label !== undefined) {
      pending.push(f.label);
    } else if (f.instr) {
      pending.forEach((l) => codeLabels.add(l));
      pending = [];
    } else if (f.data) {
      pending = [];
    }
  }
  const isCandidate = (ins: Instr) => {
    const to = ins.ops[0];
    return (
      ins.mnemonic === 'bl' &&
      ins.farJump === undefined &&
      ins.ops.length === 1 &&
      codeLabels.has(to) &&
      !declared.has(to) &&
      !dataWords.has(to) &&
      !nonWordData.has(to)
    );
  };
  return flat.map((f) =>
    f.instr && isCandidate(f.instr)
      ? { ...f, instr: { ...f.instr, ops: [...f.instr.ops], farJump: 'shape' as const } }
      : f,
  );
}

/** For each statement of `lines`, the section gas assembles it into and whether that is a debug or
 *  stabs section, and the same at each line's end (what a line with no statement sits in). gas's
 *  section state is a current section, the previous one, and a push stack: `.section`, `.text`,
 *  `.data` and `.bss` make a section current and the old one previous, `.pushsection` also saves
 *  both, `.popsection` restores them, `.previous` swaps them, and `.subsection` (or the number
 *  after `.text`/`.data`) picks the subsection, which gas lays out after the lower ones, so it is
 *  part of the key. All of them are tracked, by statement: measured, a `.pushsection .text`, a
 *  `.previous` or a `.text` after a `;` inside a debug section each put the `bx lr` after it back
 *  into `.text`, where a reader of whole lines or of `.section` alone dropped it with the debug
 *  rows. A pop with nothing pushed leaves the section unknown (`null`), which reads as not debug.
 *
 *  A body gas may not assemble as written (a conditional's, a macro definition's, a repetition's:
 *  {@link LINE_DIRECTIVES}) is not modelled, so its section switches cannot be applied: measured,
 *  `.if 0` / `.text ; add r4, #2 ; .section .debug_str` / `.endif` inside a debug section is no
 *  `add` at all, and applying the switches hid the `.endif` in a debug region where decode never
 *  saw it. A switch inside such a body is returned as `bodySwitch`, and decode declines the input
 *  on it (no real input in the benchmark checkouts or kl2dct has one). The directives that open
 *  and close a body are never masked, so one inside a function always reaches decode's decline. */
function sectionMask(lines: readonly GasLine[]): {
  lines: { statements: { debug: boolean; section: string | null }[]; atEnd: boolean }[];
  bodySwitch: string | null;
} {
  let current: string | null = '.text 0';
  let previous: string | null = null;
  const stack: [string | null, string | null][] = [];
  let depth = 0;
  let bodySwitch: string | null = null;
  const isDebug = () => current !== null && /^\.(?:debug|stab)/.test(current);
  // A subsection gas reads as an expression; only a plain number is read here. Any other spelling
  // (`0+1`, `2*1`, a symbol) keys a subsection of its own, so code under it declines as split
  // across sections instead of being read as subsection 0 (measured: `.subsection 0+1` is 1).
  // The same text can name a different subsection at each use (`.set S, 0` … `.set S, 1`, measured),
  // so every such occurrence is a subsection of its own.
  let opaque = 0;
  const subsection = (expr: string) => {
    const e = expr.trim();
    const n = gasIntLiteral(e);
    return e === '' ? '0' : n !== null && !/^[-+]/.test(e) ? String(n) : `?${e}#${opaque++}`;
  };
  const named = (name: string, sub: string) => `${name.replace(/^"(.*)"$/, '$1')} ${subsection(sub)}`;
  const out = lines.map((line) => {
    const statements = line.statements.map((st) => {
      const text = st.unread === undefined ? st.text.replace(LEADING_LABELS, '') : '';
      const directive = text.match(/^\.([\w.$]+)/)?.[1].toLowerCase() ?? '';
      if (LINE_DIRECTIVES.test(directive)) {
        if (/^(?:if\w*|macro|rept|irpc?)$/.test(directive)) {
          depth++;
        } else if (/^(?:endif|endm|endr)$/.test(directive)) {
          depth--;
        }
        return { debug: false, section: current };
      }
      const sw = text.match(/^\.(section|pushsection|popsection|previous|subsection|text|data|bss)\b\s*(.*)$/i);
      if (sw && depth !== 0) {
        bodySwitch ??= st.text;
      } else if (sw) {
        const kind = sw[1].toLowerCase();
        // `name` then its comma-separated arguments; a quoted name keeps its commas
        const [, name = '', args = ''] = sw[2].match(/^("[^"]*"|[^\s,]*)\s*(?:,(.*))?$/) ?? [];
        if (kind === 'pushsection') {
          // `.pushsection name [, subsection] [, flags…]`: a quoted second argument is flags
          const second = args.split(',')[0]?.trim() ?? '';
          stack.push([current, previous]);
          [previous, current] = [current, named(name, second.startsWith('"') ? '' : second)];
        } else if (kind === 'popsection') {
          [current, previous] = stack.pop() ?? [null, null];
        } else if (kind === 'previous') {
          [current, previous] = [previous, current];
        } else if (kind === 'subsection') {
          // gas makes the old subsection the previous one (measured: `.subsection 1` then `.previous`)
          [previous, current] = [
            current,
            current === null ? null : `${current.replace(/ \S+$/, '')} ${subsection(sw[2])}`,
          ];
        } else if (kind === 'section') {
          [previous, current] = [current, named(name, '')];
        } else {
          [previous, current] = [current, named(`.${kind}`, sw[2])];
        }
      } else if (directive !== '' && !keepsSection(directive)) {
        // Any other directive may move code out of the current section or location (`.struct`,
        // `.offset`, `.sbss`, `.org`, an `.include`d file's own switches): what follows it is in a
        // section of its own, so code on both sides of it declines as split across sections.
        if (depth !== 0) {
          bodySwitch ??= st.text;
        } else {
          [previous, current] = [current, `?.${directive}#${opaque++}`];
        }
      }
      return { debug: isDebug(), section: current };
    });
    return { statements, atEnd: isDebug() };
  });
  return { lines: out, bodySwitch };
}

/** The directives known to leave gas's current section and location where they are (besides the
 *  section switches {@link sectionMask} models, and {@link LINE_DIRECTIVES}): the zero-byte
 *  bookkeeping decode skips, and the data, alignment and literal-pool directives that emit bytes
 *  in place. An allowlist: any other directive counts as a switch to a section of its own. */
const SECTION_SWITCHES = new Set([
  'text',
  'data',
  'bss',
  'section',
  'pushsection',
  'popsection',
  'previous',
  'subsection',
]);
const keepsSection = (directive: string): boolean =>
  (ZERO_BYTE_DIRECTIVES.has(directive) && !SECTION_SWITCHES.has(directive)) ||
  directive.startsWith('cfi_') ||
  directive.includes('align') || // read, or refused as an alignment hazard, where it sits
  /^(?:word|4byte|long|2byte|hword|short|byte|ascii|asciz|string|space|skip|quad|8byte|octa|double|float|single|fill|zero|inst(?:\.[nw])?|(?:b|p2)?align[wl]?|pool|ltorg)$/.test(
    directive,
  );

/** A GNU-as listing without its debug and stabs sections: every line all of whose statements gas
 *  assembles into a `.debug_*` or `.stab*` section (and every blank or comment line inside one) is
 *  dropped, and every other line is kept verbatim, so a listing with no debug section comes back
 *  unchanged. What agbcc `-g` adds to a `.s` beside the marker labels in its code
 *  (`corpus/agbcc-debug{,-g}.s`). A line that mixes the two, or whose reading depends on the next
 *  line (a comment spanning lines), is kept whole: decode drops debug statements itself, by the
 *  same reader, so keeping one only costs a decline. */
export function withoutDebugSections(asm: string): string {
  const raw = asm.split('\n');
  const lines = readGasLines(asm);
  const mask = sectionMask(lines);
  if (mask.bodySwitch !== null) {
    return asm; // decode declines this input; nothing here is dropped on a guess
  }
  return raw
    .filter((_, k) => {
      const { statements, atEnd } = mask.lines[k];
      const debug = lines[k].statements.length === 0 ? atEnd : statements.every((st) => st.debug);
      return !debug || lines[k].crossesLine;
    })
    .join('\n');
}

/** The canonical serialisation a witness is compared BY, and the prose it is reported AS. Keeping
 *  them apart is the point: rewording `sayFact` changes a message, never a decision. */
const factKey = (f: LayoutFact) => JSON.stringify(f);
const sayFact = (f: LayoutFact): string => {
  if (f.kind === 'load') {
    return `pc-relative load at item ${f.at} → ${f.value}`;
  }
  if (f.kind === 'fill') {
    return `alignment fill at item ${f.site} is ${f.bytes} bytes`;
  }
  const to =
    'item' in f.to
      ? `item ${f.to.item}`
      : 'fill' in f.to
        ? `alignment fill at item ${f.to.fill} (+${f.to.off} bytes)`
        : `byte offset 0x${f.to.off.toString(16)}, which is no item`;
  return `raw branch at item ${f.at} → ${to}`;
};

/** The directives decode may SKIP: each one emits no byte into the section it sits in and leaves
 *  which source lines are assembled unchanged. That is a claim about the assembler, so it is a
 *  closed list. The directives decode reads (the word, halfword and alignment families and the
 *  raw-data refusals) are matched before this list is consulted. Any other directive inside the
 *  selected function declines where it can matter (`unreadDirectives` in decode says where).
 *
 *  It is an allowlist because the far-jump lowering's lr proof and the layout walk are sound only
 *  if decode sees every instruction in the code stream, and gas spells bytes too many ways for a
 *  denylist (`.inst.n`, `.dc.w`, `.dcb.w`, `.int`, upper-case `.DC.W`, …): a skipped `bx lr` among
 *  them would let a local call thunk lift as a branch. The directives that change which lines are
 *  assembled (`.if`, `.rept`, `.irp`, `.macro`; {@link LINE_DIRECTIVES}) are left out too:
 *  skipping one reads a disabled, repeated or macro-body line as ordinary code.
 *
 *  `.include` is not on the list, because the bytes it includes are ones this frontend cannot see.
 *  A pret unit includes its macros before the first function, which is outside every slice. What
 *  that leaves unread is a macro the included file defines under an instruction's name (`.macro
 *  nop`): a macro the input itself defines declines where the slice names it (`macroUses` in
 *  decode), and so does one an `.include` the caller resolved defines (`LiftOptions.asmIncludes`,
 *  `includedMacroNames`); one an unresolved `.include` defines is invisible here. No GBA code unit
 *  in the benchmark's checkouts or in kl2dct defines one. An
 *  INCLUDE_ASM body (`.include "asm/nonmatchings/…"`) follows the previous function's return,
 *  where control cannot reach it. Neither one declines. Names are matched lower-case (gas
 *  directives are case-insensitive); `.cfi_*` is matched by its prefix. */
const ZERO_BYTE_DIRECTIVES: ReadonlySet<string> = new Set([
  // symbols and their bookkeeping
  'global',
  'globl',
  'type',
  'size',
  'thumb_func',
  'thumb_set',
  'weak',
  'weakref',
  'local',
  'hidden',
  'protected',
  'internal',
  'extern',
  'equ',
  'set',
  'equiv',
  'eqv',
  'comm',
  'lcomm',
  // instruction set and assembler mode
  'code',
  'thumb',
  'arm',
  'force_thumb',
  'syntax',
  'cpu',
  'arch',
  'arch_extension',
  'fpu',
  'object_arch',
  'eabi_attribute',
  // sections. Decode does NOT track them: the lines after a switch to another section are read
  // as items of the function they sit in, so `.pushsection .text.x; add r0, #1; .popsection`
  // inside a function lifts an `add` that is not in its code (a gap older than this list). The
  // far-jump lr proof is not fooled by it, since it reads every line, other sections' included.
  'text',
  'data',
  'bss',
  'section',
  'pushsection',
  'popsection',
  'previous',
  // debug and listing output: nothing in `.text`
  'file',
  'ident',
  'loc',
  'loc_mark_labels',
  'stabs',
  'stabn',
  'stabd',
  'def',
  'endef',
  'scl',
  'val',
  'tag',
  'dim',
  'ln',
  'list',
  'nolist',
  'title',
  'sbttl',
  'eject',
  'psize',
  'end',
]);

/** The names a `.macro` statement defines: its operand, or the labels before it where there are
 *  any (see the macro scan in `decode`), lower-cased. */
function addMacroNames(labels: string, operand: string, into: Set<string>): string[] {
  const names = labels === '' ? [operand] : [...labels.matchAll(/([^\s:]+)\s*:/g)].map((l) => l[1]);
  const added = names.map((n) => n.trim().toLowerCase()).filter((l) => l !== '');
  for (const l of added) {
    into.add(l);
  }
  return added;
}

/** The pret function markers decode reads by name as bookkeeping (`thumb_func_start NAME` …). A pret
 *  unit includes their definitions (`asm/macros.inc`), and reading each use of one as a macro call
 *  would decline every function in it, so a use of one is read as bookkeeping where every definition
 *  of it the resolved include chain holds is bookkeeping alone ({@link PRET_BOOKKEEPING}). One whose
 *  definition holds anything else (a label, an instruction, data, another directive or macro call:
 *  `\name:` / `add r0, #5` gives gas a0 + 6 where the body reads a0 + 1) is an ordinary macro, and
 *  so is every marker where an included `.macro` may have any name (`*`). */
const PRET_FUNCTION_MACRO =
  /^(?:non_word_aligned_thumb_func_start|thumb_func_start|arm_func_start|thumb_func_end|arm_func_end)$/;

/** The statements a pret marker's included definition may hold and still be bookkeeping: these
 *  directives, each operand the macro's own parameter (`\name`), a number, `function` (bare or after `%`, `@`
 *  or `#`), or `.-\name`
 *  (every real definition in the benchmark's checkouts and luvdis's: kleod, pokeemerald, sa3,
 *  klonoa-empire-of-dreams). Anything else makes the marker a macro. */
const PRET_BOOKKEEPING = /^\.(?:align|arm|global|globl|size|thumb|thumb_func|type)$/i;
function isPretBookkeeping(statement: string, params: readonly string[], marker: string): boolean {
  const m = statement.match(/^(\.[\w.]+)\s*(.*)$/);
  if (m === null || !PRET_BOOKKEEPING.test(m[1])) {
    return false;
  }
  // the mode a marker sets is its own: `.arm` only in an `arm_func_*` definition, `.thumb` and
  // `.thumb_func` only in a Thumb one
  const arm = marker.startsWith('arm_');
  if ((arm && /^\.thumb/i.test(m[1])) || (!arm && /^\.arm$/i.test(m[1]))) {
    return false;
  }
  const operands = m[2] === '' ? [] : m[2].split(',').map((o) => o.trim());
  const param = (o: string) =>
    o.startsWith('\\') &&
    params.includes(
      o
        .slice(1)
        .replace(/\\\(\)$/, '')
        .toLowerCase(),
    );
  return operands.every(
    (o) =>
      /^(?:0x[0-9a-f]+|\d+)$/i.test(o) ||
      /^[%@#]?function$/.test(o) ||
      param(o) ||
      (o.startsWith('.-') && param(o.slice(2))) ||
      (o.startsWith('. - ') && param(o.slice(4))),
  );
}

/** `.include "x"` with a plain quoted operand, the one spelling read through `LiftOptions.asmIncludes`. */
const THUMB_INCLUDE = /^\.include\s+"([^"\\]*)"$/i;

/** Every macro name the included file `op` defines, and the files it includes in turn that the map
 *  holds, read by the macro scan's rules, into `into`. A statement of it this reader does not read,
 *  a `.macro` whose name it cannot read, or an operand already on the chain declines. */
function includedMacroNames(
  name: string,
  op: string,
  includes: ReadonlyMap<string, string>,
  chain: readonly string[],
  into: Set<string>,
): void {
  const path = [...chain, op].map((c) => JSON.stringify(c)).join(' -> ');
  if (chain.includes(op) || chain.length >= 32) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': the include chain ${path} repeats a file or nests deeper than this frontend reads`,
    );
  }
  const depth = { n: 0 };
  // the pret marker whose definition is being read, with its parameters, and the depth it opened at
  let marker: { name: string; params: string[]; at: number } | undefined;
  for (const line of readGasLines(includes.get(op)!)) {
    for (const st of line.statements) {
      if (st.unread !== undefined) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${st.text}' in the included file ${path} is ${st.unread}, so this frontend ` +
            `cannot tell which macros it defines`,
        );
      }
      const labels = st.text.match(LEADING_LABELS)?.[0] ?? '';
      const rest = st.text.slice(labels.length);
      const nested = rest.match(THUMB_INCLUDE)?.[1];
      if (nested !== undefined && includes.has(nested)) {
        includedMacroNames(name, nested, includes, [...chain, op], into);
        continue;
      }
      const md = rest.match(/^\.macro\b\s*([^\s,]*)/i);
      const head = rest.match(/^[\w.$]+/)?.[0].toLowerCase();
      if (marker !== undefined && !(depth.n === marker.at + 1 && head === '.endm')) {
        // a statement of a marker's definition: bookkeeping only, at the definition's own level
        if (
          st.text !== '' &&
          (labels !== '' || depth.n !== marker.at + 1 || !isPretBookkeeping(rest, marker.params, marker.name))
        ) {
          into.add(`!${marker.name}`);
        }
      }
      if (md) {
        const mname = md[1].toLowerCase();
        if (labels === '' && marker === undefined && PRET_FUNCTION_MACRO.test(mname)) {
          const params = rest
            .slice(md[0].length)
            .split(/[\s,]+/)
            .map((p) => p.replace(/[:=].*$/, '').toLowerCase())
            .filter((p) => p !== '');
          marker = { name: mname, params, at: depth.n };
        } else if (labels !== '') {
          // a label before `.macro` names the macro (see the scan in `decode`): a marker defined so is
          // read as an ordinary macro
          for (const l of [...labels.matchAll(/([^\s:]+)\s*:/g)].map((x) => x[1].toLowerCase())) {
            into.add(`!${l}`);
          }
        }
        // as in the file's own scan: a name that is no literal word, or a `.macro` inside a body,
        // gets its name only when gas expands it, so it stands for any name (`*`)
        for (const l of addMacroNames(labels, md[1], into)) {
          if (!/^[a-z_.$][\w.$]*$/.test(l)) {
            into.add('*');
          }
        }
        if (depth.n > 0) {
          into.add('*');
        }
        depth.n++;
      } else if (head !== undefined && /^\.(?:irpc?|rept)$/.test(head)) {
        depth.n++;
      } else if (head !== undefined && /^\.(?:endm|endr)$/.test(head)) {
        depth.n = Math.max(0, depth.n - 1);
        if (marker !== undefined && depth.n === marker.at) {
          marker = undefined;
        }
      } else if (/(?:^|[^\w.$])\.macro\b/i.test(rest)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${st.text}' in the included file ${path} defines a macro whose name this ` +
            `frontend does not read`,
        );
      }
    }
  }
}

/** The directives that decide which source lines gas assembles: conditional assembly, repetition
 *  and macro definition. One of them inside a function declines whether or not control reaches
 *  it, because what it changes is the text decode reads, not bytes at its own position. */
const LINE_DIRECTIVES = /^(if\w*|else\w*|endif|rept|irpc?|endr|macro|endm|exitm)$/;

function decode(
  name: string,
  asm: string,
  farJumpMark?: RegExp,
  includes?: ReadonlyMap<string, string>,
): {
  blocks: AsmBlock[];
  dataWords: Map<string, string[]>;
  nonWordData: Map<string, string>;
  funcLabels: Set<string>;
  /** Each label that shares its instruction with a later one, to the label whose block was kept. */
  aliasOf: ReadonlyMap<string, string>;
} {
  // Flatten to (label | instr | data) items, then split into blocks at labels / after branches.
  // `.word LABEL` directives are captured into dataWords keyed by the most recent label (the
  // jump table); ALL word/halfword data also stays in-stream as items, so the raw-halfword and
  // pc-relative resolution below can compute byte-accurate layout.
  let flat: FlatItem[] = [];
  const dataWords = new Map<string, string[]>();
  const funcLabels: string[] = []; // labels marked as function starts (.thumb_func / pret macros)
  const armLabels = new Set<string>(); // function starts declared ARM-mode (arm_func_start)
  // label → a data directive under it whose bytes this pass does NOT read into `.word` values.
  // Not a width claim: `.short` and `.byte` are narrower than a word, `.quad` and `.ascii` are
  // wider or unsized, and `.float` is exactly a word. What they share is the only property any
  // caller needs — the pass recorded no words for them, so `dataWords`' index-by-four-bytes is
  // blind to their bytes AND to the offsets they shift everything after them by.
  const nonWordData = new Map<string, string>();
  // Directives this pass cannot read completely, recorded by allFlat POSITION so the layout check
  // is scoped to the SELECTED function's slice — a `.align` between two functions must not
  // poison a sibling that needs byte-accurate layout. That scoping is what the `>= sliceStart`
  // bound on the code-hazard scan below enforces; reaching one item lower admitted exactly the
  // sibling this sentence forbids.
  //
  // `code` separates the two reasons an unreadable directive matters. An alignment directive emits its
  // fill INTO THE INSTRUCTION STREAM, so when anything can execute those bytes the function
  // cannot be lifted at all, whatever else the slice needs. A labelled data table's bytes are
  // data: they can only shift the offsets of what follows, which matters only when something in
  // the slice actually needs byte-accurate offsets.
  //
  // `why` says which question the directive left unanswered, so the refusal can state the fact it
  // actually tested: 'size' (how many fill bytes) or 'fill' (which bytes they are). A data
  // directive leaves only the first open.
  const hazards: { at: number; what: string; code: boolean; why?: 'size' | 'fill' }[] = [];
  // Directives outside ZERO_BYTE_DIRECTIVES that decode does not read, by the same allFlat
  // position as `hazards`. Inside the selected slice, one that changes which lines are assembled
  // (`lines`: `.if`, `.rept`, `.macro`) declines wherever it sits. Any other one declines where
  // control can reach its bytes (`.dc.w 0x4770` is `bx lr`) or where the slice needs byte-accurate
  // layout. That reach test is the one an unreadable `.align` gets. It keeps an INCLUDE_ASM
  // `.include` after a function's sealed return out of that function's lift.
  const unreadDirectives: { at: number; what: string; lines: boolean }[] = [];
  // Each use of a pret marker an included file defines, by the same allFlat position: its bytes (an
  // `.align` pad) are emitted where it sits, so one control can reach inside a slice declines.
  const includedMarkers: { at: number; what: string }[] = [];
  // The labels naming the CURRENT data run's base address, and there can be several: two
  // labels with nothing between them name the same bytes, so a directive under the second is
  // equally a directive under the first. Keying by the most recent label alone hid an aliased
  // block behind its later name, and a load through the earlier one then read a label this
  // pass had recorded nothing for — a fabricated pointer parameter, silently.
  // A label arriving AFTER data has been emitted opens a NEW run at a new address, which is
  // what keeps a pret-style pool labelled per word (`_08012358: .4byte …`) one word each.
  let dataLabels: string[] = [];
  let runHasData = false;
  let pendingFn = false;
  let pendingArm = false;
  // DEBUG OUTPUT IS NEITHER CODE NOR DATA THE CODE READS. agbcc `-g` leaves `.text` byte-identical
  // (`corpus/agbcc-debug{,-g}.s`), so the lift reads exactly the function it reads without `-g`, and
  // two things are dropped:
  //   • every debug or stabs section (`sectionMask`): the debug rows, their labels, and the
  //     data a trailing `.Letext0` label would otherwise head;
  //   • the marker labels `-g` plants in the code stream (`.LFB1`, `.LM3`, `.LBB2`, `.LBE2`, `.LFE1`,
  //     `.Letext0`) that no code line names. A label starts a block, and a block split at a
  //     lexical-scope marker restructures the loop around it: kept, it lifts the pair's `gcd` loop as
  //     an `if` around a `do` instead of a `while`.
  //
  // Every `@` comment is dropped here save ONE fact read from it: that a `bl` line carried the
  // target's far-jump mark (`farJumpMark`, from `compilerBehaviors.farJumpRelay`). Kept as a set of
  // line positions, not as text, so nothing downstream can read any other comment.
  //
  // A source line is split into its STATEMENTS here: gas for ARM reads `;` as a statement
  // separator, so `.set K, 1; bx lr` is a zero-byte directive AND an instruction. Classified by its
  // first token, the whole line was skipped with the directive, and the `bx lr` it hid let a local
  // call thunk lift as a branch. The mark belongs to the line's last statement, the one its
  // comment follows.
  //
  // ONE reader ({@link readGasLines}) cuts the text into gas's statements, and every consumer here
  // reads its output: the debug-section filter, the macro scan and the decode loop. They used to
  // read lines three ways (an `@` cut before strings, character constants and `/* … *\/` were
  // recognised; whole lines classified by their first token), and each disagreement with gas let
  // a `bx lr` vanish from the text the far-jump lr proof reads. A statement the reader cannot read
  // as gas does, or that decode cannot classify, is recorded in `unreadStatements` and declines
  // where it sits in the selected function; it is never skipped.
  const codeLines: GasStatement[] = [];
  // the section each of `codeLines` is assembled into (see {@link sectionMask}), and each decoded
  // instruction's, by allFlat position
  const codeSections: (string | null)[] = [];
  const itemSections: (string | null)[] = [];
  const farJumpLines = new Set<number>();
  const unreadStatements: { at: number; what: string; why: string }[] = [];
  // Every statement that names a macro the input has defined ABOVE it (gas matches macro names
  // case-insensitively, and expands a macro only after its definition). A macro wins over an
  // instruction of the same name, so `.macro nop` / `bx lr` / `.endm` above the function makes a
  // `nop` line inside it a `bx lr`. Its definition can sit outside every slice, so
  // {@link LINE_DIRECTIVES} never sees it: a statement in the slice that names one declines below,
  // as a line this frontend does not read as written. A `nop` above the definition is the
  // instruction, and reads as one. Definitions are read from EVERY statement, a debug section's
  // included (gas defines a macro wherever it sits), and a label before `.macro` is the macro's
  // name (measured: `nop: .macro` defines `nop`, and `m: .macro nop` defines `m`, leaving `nop` the
  // instruction; `a: b: .macro` counts both labels, which only adds declines). `.purgem` is not
  // honoured (a purge inside a skipped `.if` would un-define a macro gas still expands), so a name
  // stays a macro once defined. A macro an `.include` the caller handed in defines
  // (`LiftOptions.asmIncludes`) is defined from that statement on (`includedMacroNames`); one an
  // unresolved `.include` defines is not visible here (the residue named on
  // {@link ZERO_BYTE_DIRECTIVES}).
  const macroUses = new Set<number>();
  // the names included files define (`includedMacroNames`): a pret function marker among them is
  // read as bookkeeping where every included definition of it is (`PRET_FUNCTION_MACRO`), and even
  // then only where control cannot reach it (the marker branch below)
  const fromIncludes = new Set<string>();
  {
    const lines = readGasLines(asm);
    const joined = lines.find((l) => l.crossesLine && l.statements.some((st) => st.unread !== undefined));
    if (joined) {
      const st = joined.statements.find((s) => s.unread !== undefined)!;
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${st.text}' is ${st.unread}, so this frontend cannot tell which lines gas assembles`,
      );
    }
    const mask = sectionMask(lines);
    if (mask.bodySwitch !== null) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${mask.bodySwitch}' switches section inside a conditional, macro or repeated ` +
          `body, which this frontend does not model, so it cannot tell which section the lines after it are in`,
      );
    }
    const defined = new Set<string>();
    // A `.macro` whose name is not a literal word (`.macro \m`, a `\()` splice) or that sits inside
    // a repeated or macro body (`.irp m, movs` / `.macro \m`; a macro that defines a macro) gets its
    // name only when gas expands it, so it may be any name: from there on every statement is read as
    // a possible macro call. `bodyDepth` counts the open `.macro`/`.irp`/`.irpc`/`.rept` bodies above
    // the statement.
    let anyName = false;
    let bodyDepth = 0;
    for (const [k, line] of lines.entries()) {
      for (const [j, st] of line.statements.entries()) {
        const { debug, section } = mask.lines[k].statements[j];
        const code = !debug;
        if (code) {
          if (j === line.statements.length - 1 && line.comment !== null && farJumpMark?.test(line.comment)) {
            farJumpLines.add(codeLines.length);
          }
          codeLines.push(st);
          codeSections.push(section);
        }
        if (st.unread !== undefined) {
          continue;
        }
        const labels = st.text.match(LEADING_LABELS)?.[0] ?? '';
        const rest = st.text.slice(labels.length);
        const included = includes === undefined ? undefined : rest.match(THUMB_INCLUDE)?.[1];
        if (included !== undefined && includes!.has(included)) {
          includedMacroNames(name, included, includes!, [], fromIncludes);
          continue;
        }
        const md = rest.match(/^\.macro\b\s*([^\s,]*)/i);
        if (md) {
          for (const l of addMacroNames(labels, md[1], defined)) {
            anyName ||= !/^[a-z_.$][\w.$]*$/.test(l);
          }
          anyName ||= bodyDepth > 0;
          bodyDepth++;
          continue;
        }
        // `.macro` after anything but plain labels (a quoted `"nop": .macro` names the macro `nop`)
        // defines a macro whose name this scan cannot read: the input declines.
        if (/(?:^|[^\w.$])\.macro\b/i.test(rest)) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': '${st.text}' defines a macro whose name this frontend does not read`,
          );
        }
        const head = rest.match(/^[\w.$]+/)?.[0].toLowerCase();
        if (head !== undefined && /^\.(?:irpc?|rept)$/.test(head)) {
          bodyDepth++;
        } else if (head !== undefined && /^\.(?:endm|endr)$/.test(head)) {
          bodyDepth = Math.max(0, bodyDepth - 1);
        }
        // a name an included file defines, or any name where one of its `.macro`s gets its name only
        // when expanded (`*`), except the pret markers, which are read as bookkeeping
        const fromAnIncluded =
          head !== undefined &&
          (fromIncludes.has(head) || fromIncludes.has('*')) &&
          !(PRET_FUNCTION_MACRO.test(head) && !fromIncludes.has('*') && !fromIncludes.has(`!${head}`));
        // a pret marker read as a macro: its expansion may define the function's own label and code
        // in front of it (`\name:` / `add r0, #5`), which no slice bound sees, so the input declines
        if (code && fromAnIncluded && PRET_FUNCTION_MACRO.test(head!)) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': '${st.text}' calls '${head}', which an included file defines as more than the ` +
              `pret function bookkeeping this frontend reads it as`,
          );
        }
        if (code && head !== undefined && (anyName || defined.has(head) || fromAnIncluded)) {
          macroUses.add(codeLines.length - 1);
        }
      }
    }
  }
  // A statement this pass does not read. Inside the selected function it declines below; one in
  // the place of a function's own label (right after its start marker) declines here, since the
  // slice itself would then start at the wrong label.
  const noteUnread = (what: string, why: string) => {
    if (pendingFn || pendingArm) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${what}' follows a function-start marker and is a statement this frontend ` +
          `does not read (${why}), so where that function starts is unknown`,
      );
    }
    unreadStatements.push({ at: flat.length - 1, what, why });
  };
  const DEBUG_MARKER = /(?<![\w.$])\.L(?:FB|FE|M|BB|BE|etext)\d+\b/g;
  const namedByCode = new Set<string>();
  for (const { text } of codeLines) {
    for (const m of text.replace(/^[A-Za-z_.$][\w.$]*:\s*/, '').matchAll(DEBUG_MARKER)) {
      namedByCode.add(m[0]);
    }
  }
  const isDebugMarker = (label: string) => /^\.L(?:FB|FE|M|BB|BE|etext)\d+$/.test(label) && !namedByCode.has(label);
  // each flat item takes the section of the statement that pushed it
  let lastLine = -1;
  const tagSections = () => {
    while (itemSections.length < flat.length) {
      itemSections.push(lastLine === -1 ? null : codeSections[lastLine]);
    }
  };
  for (const [lineNo, statement] of codeLines.entries()) {
    tagSections();
    lastLine = lineNo;
    if (statement.unread !== undefined) {
      noteUnread(statement.text, statement.unread);
      continue;
    }
    let rest = statement.text;
    // Labels may share the line with what follows them (pret pools: `_08x: .4byte 0x…`), and gas
    // reads any number of them (`a: b: bx lr` assembles the `bx lr`): peel each.
    for (let lm = rest.match(/^([A-Za-z_.$][\w.$]*):\s*(.*)$/); lm; lm = rest.match(/^([A-Za-z_.$][\w.$]*):\s*(.*)$/)) {
      rest = lm[2];
      if (isDebugMarker(lm[1]) && rest === '') {
        break;
      }
      const lab = lm[1];
      if (pendingFn || pendingArm) {
        funcLabels.push(lab);
        if (pendingArm) {
          armLabels.add(lab);
        }
        pendingFn = pendingArm = false;
      }
      if (runHasData) {
        dataLabels = [];
        runHasData = false;
      }
      dataLabels.push(lab);
      flat.push({ label: lab });
    }
    if (!rest) {
      continue;
    }
    if (macroUses.has(lineNo)) {
      unreadDirectives.push({ at: flat.length - 1, what: rest.match(/^[\w.$]+/)![0].toLowerCase(), lines: true });
      continue;
    }
    if (rest.startsWith('.')) {
      if (rest === '.thumb_func') {
        pendingFn = true;
      }
      const wm = rest.match(/^\.(word|4byte|long)\s+(.+)$/);
      if (wm) {
        const values = wm[2].split(',').map((w) => w.trim()); // one-per-line and comma lists
        for (const l of dataLabels) {
          const arr = dataWords.get(l) ?? dataWords.set(l, []).get(l)!;
          arr.push(...values);
        }
        runHasData ||= dataLabels.length > 0;
        flat.push({ data: { halfwords: false, values, inCode: dataLabels.length === 0 } });
        continue;
      }
      const hw = rest.match(/^\.(2byte|hword|short)\s+(.+)$/);
      if (hw) {
        const values = hw[2].split(',').map((w) => w.trim());
        // In the instruction stream these are raw undecoded instructions (luvdis emits branches
        // this way) — kept as items and DECODED (or declined) below. Under a label: a sub-word
        // data table — declines below iff the selected function references it.
        if (dataLabels.length === 0) {
          // …EXCEPT the halfwords that ENCODE alignment fill, decoded here to the instruction they
          // are (see padHalfword), so the pad enters the stream as an `instr` item — the same item
          // the `lsls r0, r0, #0` spelling of the same two bytes produces, and the same 2 bytes to
          // the layout walk. That hands padding-versus-real-instruction to the ONE place that
          // decides it: isPadInstr plus the unreachable-block prune below. Decoding it HERE rather
          // than in the raw-branch pass matters: a function whose only in-code data was pad then
          // needs no byte-accurate layout at all, exactly as it needs none under the instruction
          // spelling.
          const pads = values.map((v) => {
            const hw = halfwordLiteral(v);
            return hw === null ? null : padHalfword(hw);
          });
          if (pads.every((p) => p !== null)) {
            for (const p of pads) {
              flat.push({ instr: p! });
            }
            continue;
          }
        } else {
          for (const l of dataLabels) {
            nonWordData.set(l, hw[1]);
          }
          runHasData = true;
        }
        flat.push({ data: { halfwords: true, values, inCode: dataLabels.length === 0 } });
        continue;
      }
      // `.inst` / `.inst.n` / `.inst.w` spells an instruction by its encoding (`.inst.n 0x4770` is
      // `bx lr`). It is refused with the raw data directives rather than decoded: skipping it would
      // delete the instruction — its effect, its bytes in the layout, and any lr it names from the
      // far-jump proof.
      const raw = rest.match(
        /^\.(byte|ascii|asciz|string|space|skip|quad|8byte|octa|double|float|single|incbin|fill|zero|inst)\b/,
      );
      if (raw) {
        if (dataLabels.length === 0 && raw[1] === 'inst') {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': '${rest.split(/\s/)[0]}' in the code stream spells an instruction by its ` +
              `encoding, which this frontend does not decode (skipping it would silently delete its effect)`,
          );
        }
        if (dataLabels.length === 0) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': raw data directive '.${raw[1]}' in the code stream — ` +
              `it may encode an instruction the disassembler left undecoded (skipping it would silently delete its effect)`,
          );
        }
        for (const l of dataLabels) {
          nonWordData.set(l, raw[1]);
        }
        runHasData = true;
        hazards.push({ at: flat.length - 1, what: `.${raw[1]}`, code: false }); // size unknown / non-word
        continue;
      }
      // `.align N[, fill]` emits (-address) mod 2^N bytes of `fill` — the pad, spelled as the
      // directive that produces it. Kept as an item so the layout walk can size it (below); its
      // byte count is not knowable here, which is why it was a hazard before.
      //
      // It asks TWO questions, and fusing them is what made the old refusal describe neither the
      // code nor the assembler ("makes item sizes unknowable" for a form whose size is plain
      // arithmetic). HOW MANY bytes is `-(base + at) mod 2^N` and does not depend on the fill at
      // all; WHICH bytes those are is the fill operand. Only the second can make a sizable
      // alignment unliftable, and only when something can execute the bytes.
      //
      //   size unknown  — a max-skip third operand (padding suppressed past a threshold this
      //                   frontend does not model), a non-numeric N, or N above the 4-byte
      //                   boundary the base is recovered to. This bound is load-bearing rather
      //                   than cautious: the layout pass recovers the function's base address only
      //                   MOD 4 (from 4-aligned pool words), so sizing `.align 3, 0` would mean
      //                   picking one of four base residues the input says nothing about.
      //   fill unknown  — an explicit fill this pass cannot map to a pad encoding (`.align 2, 0xFF`
      //                   emits a real, undefined instruction, not padding).
      //
      // The two fills it CAN map are ground truth from `arm-none-eabi-as`, not inference: an
      // explicit `, 0` gives 0x0000 (`lsls r0, r0, #0`), and NO fill operand in a Thumb code
      // section gives 0x46C0 — `movs r0, #1` then `.align 2` assembles to `0120 c046`, the nop
      // that is already PAD_ENCODINGS[1]. (gas pads to the next even offset with 0x00 first, but
      // base ∈ {0, 2} and every item size is even, so the fill is always whole halfwords.) Both
      // are pad encodings, so the fill enters the stream as the same `Instr` item the other two
      // spellings produce and `isPadInstr` + the reachability prune decide it the same way.
      //
      // `.p2align` is `.align` with the power-of-two reading made explicit and `.balign` is the
      // same directive counting BYTES; GNU as emits identical fill for all three. They are read
      // here for the same reason the pad halfword is decoded above: a directive this pass does not
      // recognise contributes ZERO bytes to the layout while emitting real ones, which silently
      // retargets every branch and pool load after it.
      //
      // Which is why this matches the FAMILY, not three literal spellings. gas directives are
      // case-insensitive (`.ALIGN 2, 0` assembles identically — measured), and `.balignw` /
      // `.balignl` / `.p2alignw` / `.p2alignl` fill with a repeated halfword or word PATTERN
      // rather than a byte. A three-word lowercase whitelist skipped all of those as "other
      // directives", giving them ZERO bytes in the layout while gas emitted real ones: measured,
      // `.balignw 4, 0x0000` between a raw branch and its target retargeted the branch two bytes
      // early and lifted the wrong C. A pattern fill stays a loud refusal — the byte COUNT is
      // computable, but the bytes are a pattern this pass does not decode into pad encodings.
      const ad = rest.match(/^\.(align|balign|p2align)([wl]?)\b\s*(.*)$/i);
      if (ad) {
        const kind = ad[1].toLowerCase();
        const patternFill = ad[2] !== ''; // the `w`/`l` forms
        const am = ad[3].trim().match(/^(\d{1,3})(?:\s*,\s*([^,]*?))?\s*$/); // N [, fill]; max-skip → no match
        const n = am ? Number(am[1]) : NaN;
        const pow = kind === 'balign' ? Math.log2(n) : n;
        // No fill operand → the assembler's own code-section fill; `, 0` → zeros. Anything else
        // (including an empty `.align 2,`) is a fill this pass does not model.
        const fillText = am?.[2]?.trim();
        const fill = fillText === undefined ? 0x46c0 : /^0[xX]?0*$/.test(fillText) ? 0x0000 : null;
        const what = `.${ad[1]}${ad[2]}`; // as written, so the refusal names the reader's own line
        if (!(Number.isInteger(pow) && pow <= 2)) {
          hazards.push({ at: flat.length - 1, what, code: true, why: 'size' });
        } else if (patternFill || fill === null) {
          hazards.push({ at: flat.length - 1, what, code: true, why: 'fill' });
        } else {
          flat.push({ align: { pow, fill } });
        }
        continue;
      }
      // Belt and braces for the next spelling nobody has thought of: an unrecognised directive
      // whose NAME says alignment is loud rather than silently zero-sized. Skipping one is the
      // failure above, and it leaves no marker behind.
      const alignish = rest.match(/^\.([\w.$]*align[\w.$]*)\b/i);
      if (alignish) {
        hazards.push({ at: flat.length - 1, what: `.${alignish[1]}`, code: true, why: 'size' });
        continue;
      }
      const dname = rest.match(/^\.([\w.$]+)/)?.[1].toLowerCase() ?? '';
      // `.set ., expr` (and `.equ`/`.eqv`/`.equiv`) moves the location counter, emitting fill, as
      // `. = expr` does (measured: `.set ., .+2` is a 0x0000 halfword in the code). Not zero-byte.
      const movesDot = /^\.(?:set|equ|eqv|equiv)\s+(?:\.|"\.")\s*,/i.test(rest); // `"."` is `.` too
      if (movesDot || (!ZERO_BYTE_DIRECTIVES.has(dname) && !dname.startsWith('cfi_'))) {
        unreadDirectives.push({ at: flat.length - 1, what: rest.split(/\s/)[0], lines: LINE_DIRECTIVES.test(dname) });
      }
      continue; // zero-byte, or recorded in `unreadDirectives`
    }
    // pret function macros (asm/macros.inc): pure bookkeeping except the declared mode.
    const macro = rest.match(/^(non_word_aligned_thumb_func_start|thumb_func_start|arm_func_start)\s+\S+$/);
    // A marker an included file defines may emit bytes where it sits (`.align 2, 0` pads with
    // 0x0000, `movs r0, r0`, which sets the flags), so one control can reach declines: recorded as a
    // directive this pass does not read, judged by the same reachability as an unreadable `.align`.
    // The function's own start marker before its label and its end marker after a terminator stay
    // bookkeeping.
    const markerName = rest.match(/^(\w+)/)?.[1].toLowerCase();
    const includedMarker =
      markerName !== undefined && PRET_FUNCTION_MACRO.test(markerName) && fromIncludes.has(markerName);
    if (macro) {
      if (includedMarker) {
        includedMarkers.push({ at: flat.length - 1, what: macro[1] });
      }
      pendingFn = macro[1] !== 'arm_func_start';
      pendingArm = macro[1] === 'arm_func_start';
      continue;
    }
    if (/^(thumb_func_end|arm_func_end)\b/.test(rest)) {
      if (includedMarker) {
        includedMarkers.push({ at: flat.length - 1, what: markerName });
      }
      continue;
    }
    const m = rest.match(/^(\w+)\s*(.*)$/);
    if (!m) {
      noteUnread(rest, 'it opens with no label, directive or mnemonic this frontend reads');
      continue;
    }
    dataLabels = []; // a real instruction ends a data run
    runHasData = false;
    const canon = canonicalMnemonic(m[1]);
    const ops = m[2] ? splitOperands(m[2]) : [];
    // `mov r8, r8` is the OTHER way to write 0x46C0 — objdump prints those two bytes as
    // `nop @ (mov r8, r8)`, and a splitter emits either. It is normalised here, at the same seam
    // the `.2byte 0x46C0` decode uses (padHalfword), because further down it would be modelled as
    // a live read of a callee-saved register and mint a parameter the object does not have: the
    // three spellings of one encoding gave two different signatures. `isPadInstr` only governs the
    // prune of UNREACHABLE all-pad blocks, so it could not see the divergence — a REACHABLE
    // `mov r8, r8` is kept, and was kept as a register read.
    if ((canon === 'mov' || canon === 'movs') && ops.length === 2 && ops[0] === 'r8' && ops[1] === 'r8') {
      flat.push({ instr: { ...padHalfword(0x46c0)!, asWritten: m[1] } });
      continue;
    }
    flat.push({
      instr: {
        mnemonic: canon,
        ops,
        ...(canon === m[1] ? {} : { asWritten: m[1] }),
        ...(canon === 'bl' && ops.length === 1 && farJumpLines.has(lineNo) ? { farJump: 'marked' as const } : {}),
      },
    });
  }
  tagSections();
  if (
    armLabels.has(name) ||
    (funcLabels.length === 1 && armLabels.has(funcLabels[0]) && !flat.some((f) => f.label === name))
  ) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ARM-mode function (arm_func_start) — this frontend lifts Thumb only`,
    );
  }

  // FUNCTION SELECTION. `.thumb_func`-marked labels are function starts; when any exist, the
  // requested `name` must resolve to exactly one of them and the text is sliced to it — emitting
  // some OTHER symbol's body under `name` is precisely the silent miscompile the cardinal rule
  // forbids. A fragment with no `.thumb_func` markers is lifted whole, as a single body.
  //
  // A slice may END without a terminator because the function genuinely FALLS THROUGH into the
  // next `.thumb_func` entry (a shared tail — splitters mark the tail as its own function). The
  // build below then retries with the slice extended through that next function: the machine
  // code executed IS the continuation, so including it is the faithful lift. Falling into an
  // ARM-mode function declines.
  const allFlat = flat;
  let sliceStart = 0;
  let boundaries: number[] = [allFlat.length];
  if (funcLabels.length > 0) {
    const fi = funcLabels.indexOf(name);
    if (fi !== -1) {
      // each label's first item, read in one pass: a search per function label costs labels × lines
      // on every lift, and a callee body bound lifts the whole unit once per callee it asks
      const firstAt = new Map<string, number>();
      allFlat.forEach((f, k) => {
        if (f.label !== undefined && !firstAt.has(f.label)) {
          firstAt.set(f.label, k);
        }
      });
      sliceStart = firstAt.get(name) ?? -1;
      const starts = funcLabels
        .map((l) => firstAt.get(l) ?? -1)
        .filter((s) => s > sliceStart)
        .sort((a, b) => a - b);
      boundaries = [...starts, allFlat.length];
    } else if (funcLabels.length >= 2) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': not a function label in this asm (functions present: ${funcLabels.join(', ')})`,
      );
    } else if (allFlat.some((f) => f.label === name)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${name}' is a label here but not a function (the function is '${funcLabels[0]}')`,
      );
    } else {
      // `name` absent entirely + exactly one function: an intentional rename of that function —
      // slice from its start so preceding data labels never masquerade as its code.
      sliceStart = allFlat.findIndex((f) => f.label === funcLabels[0]);
      boundaries = [allFlat.length];
    }
  }
  let boundaryIdx = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    flat = withRelayCandidates(allFlat.slice(sliceStart, boundaries[boundaryIdx]), funcLabels, dataWords, nonWordData);

    // ── luvdis raw-encoding mode ─────────────────────────────────────────────────────────────
    // Disassembler-extracted splits carry two things only byte-accurate LAYOUT can resolve:
    // raw branch halfwords (`.2byte 0xD10E` — the target exists only as an encoded offset) and
    // pc-relative literal loads (`ldr rD, [pc, #off]` into an unlabelled pool). Both are decoded
    // here against computed byte offsets and rewritten into the labelled forms the rest of the
    // frontend already models; anything the decoder cannot prove declines loud.
    const isPcRelLdr = (ins?: Instr) =>
      ins?.mnemonic === 'ldr' && /^\[pc,\s*#(0x[0-9a-fA-F]+|\d+)\]$/.test(ins.ops[1] ?? '');
    // An alignment directive's fill bytes are INSTRUCTIONS in the code stream, not decoration: on
    // ARM7TDMI `.align 2, 0` emits the halfword 0x0000, which IS `lsls r0, r0, #0` and sets the
    // flags. They are padding only when nothing can execute them. When something CAN, their count
    // is part of the answer and the slice needs the byte-accurate layout below, exactly as a raw
    // branch halfword does — so this predicate, not the accident of whether some other item needed
    // offsets, is what decides. Scanning back from the align: an open or conditional instruction
    // means control falls into the fill, a label something in the slice NAMES means a branch can
    // land on it, and nothing at all means the fill sits at the function's entry. Only an
    // unconditional transfer seals it off, and a label nothing names does not re-open it — agbcc
    // writes a dead `.L10:` in front of every literal-pool alignment and never branches there, so
    // reading every label as a way in sends every agbcc function through the base solver for a
    // fill no instruction can execute (measured when the clause landed: 75 of the then-253 real-tier
    // reference functions lost; the real tier holds 252 rows today, and the 75 has not been re-run).
    //
    // `named` is every operand token, which OVERSHOOTS: `ldr r0, _pool` names `_pool` without
    // control ever going there. The bound that matters is the one the block builder already draws
    // — a label heading DATA is not a code entry, so naming it is a load, not a way in. Without
    // that clause an align between two words of a labelled literal pool read as executable fill
    // and declined the function, over bytes in the data stream that nothing can execute.
    const named = new Set<string>(); // labels an operand or a data word names
    const labelShape = /^([A-Za-z_.$][\w.$]*)/;
    for (const f of flat) {
      for (const tok of [...(f.instr?.ops ?? []), ...(f.data?.values ?? [])]) {
        const m = tok.match(labelShape);
        if (m) {
          named.add(m[1]);
        }
      }
    }
    const headsData = (l: string) => dataWords.has(l) || nonWordData.has(l);
    // A LINEAR, PRE-LAYOUT APPROXIMATION of the CFG walk forty lines below — not a second opinion
    // about it. Ordering forces the approximation: the real walk needs blocks, blocks need the
    // item stream, and the item stream needs the fill sizes this predicate is being asked about.
    // So it answers "can control reach these bytes" by scanning backwards over `flat` instead of
    // forwards over the CFG, which makes it CONSERVATIVE in one direction on purpose: it looks at
    // the nearest preceding instruction and does not ask whether THAT instruction is itself
    // reachable, so a pad in front of an unsizable `.align` reads as "control continues". Loud
    // where the walk would be quiet, never the reverse. `controlContinuesPast` is shared with the
    // block-level scan so the two cannot drift on what a transfer kind means.
    const fillIsReachable = (upto: number) => {
      for (let j = upto - 1; j >= 0; j--) {
        const g = flat[j];
        if (g.label !== undefined) {
          if (named.has(g.label) && !headsData(g.label)) {
            return true;
          }
          continue; // a label nothing names — or one naming data — cannot bring control here
        }
        if (g.instr) {
          return controlContinuesPast(g.instr);
        }
        // data: not executed — keep looking for the instruction whose flow reaches this point
      }
      return true;
    };
    const sealedFill = flat.map((f, i) => f.align !== undefined && !fillIsReachable(i));
    // An alignment directive this pass could not READ — its byte count unknown (a max-skip limit,
    // an alignment wider than the base is known to) or its fill bytes unknown (a fill that is not
    // a pad encoding) — records a hazard instead of an item,
    // and its fill bytes are still in the instruction stream. If anything can execute them the
    // function cannot be lifted, whether or not the slice needs byte offsets for another reason;
    // reading the size question as a LAYOUT question only is what let a `.2byte 0x0000` pad, once
    // decoded at parse time, carry a `.align 2` past this check into a silent lift.
    //
    // The hazard is recorded at the item BEFORE the directive (`flat.length - 1` at push time), so
    // its fill occupies slice position `at - sliceStart + 1`. The lower bound is `sliceStart`, not
    // `sliceStart - 1`: `allFlat[sliceStart]` is the function's OWN label, so an align inside the
    // slice always records `at >= sliceStart` — and `at === sliceStart - 1` can only mean the
    // directive sits between the previous function's last item and this function's entry label,
    // i.e. its fill is emitted at addresses BELOW this function and belongs to the sibling.
    // Admitting it declined every function that merely FOLLOWED an unsizable alignment, which is
    // the poisoning the allFlat-position bookkeeping exists to prevent (see `hazards` above).
    const inSlice = (at: number) => at >= sliceStart && at < boundaries[boundaryIdx];
    const unreadLines = unreadDirectives.find((u) => u.lines && inSlice(u.at));
    if (unreadLines) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${unreadLines.what}' inside the function changes which lines are assembled, ` +
          `and this frontend reads every line as written`,
      );
    }
    const unreadStatement = unreadStatements.find((u) => inSlice(u.at));
    if (unreadStatement) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${unreadStatement.what}' is a statement this frontend does not read the way the ` +
          `assembler does (${unreadStatement.why}), so skipping it could silently delete an instruction`,
      );
    }
    const liveUnread = unreadDirectives.find((u) => inSlice(u.at) && fillIsReachable(u.at - sliceStart + 1));
    // An included marker's position is reached by falling through only where every instruction back to
    // a label code names, or to the function's entry, continues past itself: an explicit pad
    // instruction after a return (`mov pc, lr` / `lsls r0, r0, #0` / marker) is not reached, where
    // `fillIsReachable` stops at the pad and answers yes.
    const markerIsReachable = (upto: number) => {
      for (let j = upto - 1; j >= 0; j--) {
        const g = flat[j];
        if (g.label !== undefined) {
          if (j === 0 || (named.has(g.label) && !headsData(g.label))) {
            return true;
          }
          continue;
        }
        if (g.instr && !controlContinuesPast(g.instr)) {
          return false;
        }
      }
      return true;
    };
    const liveMarker = includedMarkers.find((u) => inSlice(u.at) && markerIsReachable(u.at - sliceStart + 1));
    if (liveMarker) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${liveMarker.what}', a marker an included file defines, sits where control ` +
          `falls through it inside the function, and its definition may emit bytes there (an \`.align\` pad)`,
      );
    }
    if (liveUnread) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${liveUnread.what}' is a directive this frontend does not read, where control can reach ` +
          `its bytes — it may emit an instruction (skipping it would silently delete its effect)`,
      );
    }
    const liveHazard = hazards.find(
      (h) => h.code && h.at >= sliceStart && h.at < boundaries[boundaryIdx] && fillIsReachable(h.at - sliceStart + 1),
    );
    if (liveHazard) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${liveHazard.what}' emits fill into the code stream and ` +
          (liveHazard.why === 'fill'
            ? `its fill bytes are not a pad encoding this frontend models — they are real instructions`
            : `makes item sizes unknowable`),
      );
    }
    // Decode reads the slice as one run of code, so every instruction in it must be assembled into
    // one section: `.section .text.foo` / `add r4, #2` / `.text` inside a function puts the `add`
    // in other bytes (measured), and read in place it was a phantom instruction. Instructions only:
    // a compiler's `.rodata` or `.data` object between two functions sits in the slice too.
    const sliceSections = new Set<string | null>();
    for (let i = sliceStart; i < boundaries[boundaryIdx]; i++) {
      if (allFlat[i].instr) {
        sliceSections.add(itemSections[i]);
      }
    }
    if (sliceSections.size > 1) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': its code is assembled into more than one section ` +
          `(${[...sliceSections].map((s) => s ?? 'unknown').join(', ')}), so it is not one run of code as written`,
      );
    }
    const needsLayout = flat.some(
      (f, i) => (f.data?.inCode ?? false) || isPcRelLdr(f.instr) || (f.align !== undefined && !sealedFill[i]),
    );
    // NO BENCHMARK REACH BELOW THIS LINE, and it is worth knowing which side of it you are on.
    // Everything ABOVE — the pad decoding, `fillIsReachable`, `sealedFill`, the live-hazard refusal
    // — runs on every agbcc function and is bench-load-bearing. The layout solver below runs on
    // none of them: instrumented and re-measured 2026-09-06 over the 269 of the benchmark's 404
    // agbcc rows whose reference asm the local bench cache holds, this branch was entered 0 times.
    // agbcc emits no `[pc, #N]` load and no sub-word data in `.text`, and every `.align` it writes
    // sits behind a dead `.L` label that the rule above seals. So a clean `bench diff` says NOTHING about any code inside this branch —
    // `thumb-pad-directives.test.ts` is its only gate, and a change here has to be argued there.
    if (needsLayout) {
      // The layout walk lays every item of the slice end to end, so an item gas assembles into
      // another section (a `.data` word, a `.rodata` halfword) would move every offset after it:
      // measured, a `[pc, #4]` load past one read the wrong pool word.
      // (a slice with no instruction has no section of its own to compare against, and declines below)
      const codeSection = sliceSections.size === 1 ? [...sliceSections][0] : undefined;
      const elsewhere =
        codeSection === undefined
          ? -1
          : allFlat
              .slice(sliceStart, boundaries[boundaryIdx])
              .findIndex((f, i) => !f.instr && itemSections[sliceStart + i] !== codeSection);
      if (elsewhere !== -1) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': raw-encoded input needs byte-accurate layout, but item ${elsewhere} of the ` +
            `function is assembled into another section (${itemSections[sliceStart + elsewhere] ?? 'unknown'}), ` +
            `so it is not where the layout would put it`,
        );
      }
      const sizedNothing = unreadDirectives.find((u) => inSlice(u.at));
      if (sizedNothing) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': raw-encoded input needs byte-accurate layout, but '${sizedNothing.what}' is a ` +
            `directive this frontend does not read, so it contributes no size to the layout`,
        );
      }
      // Only a hazard WITHIN this function's slice makes its layout unknowable. A fill this pass
      // cannot model keeps the directive out of the item stream entirely, so it contributes no
      // size here even though its count is arithmetic — a different fact from an unknown count,
      // and the message says which one it is.
      const sliceHazard = hazards.find((h) => h.at >= sliceStart && h.at < boundaries[boundaryIdx]);
      if (sliceHazard) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': raw-encoded input needs byte-accurate layout, but '${sliceHazard.what}' ` +
            (sliceHazard.why === 'fill'
              ? `fills with bytes this frontend does not model, so it contributes no size to the layout`
              : `makes item sizes unknowable`),
        );
      }
      // ── the function's base alignment is SOLVED, not derived ─────────────────────────────────
      // `.align N, 0` emits (-(base + off)) mod 2^N bytes, where `base` is the function's own
      // address mod 4 — and `base` was until now recovered only AFTER this walk, from literal-pool
      // positions that the align itself moves. That cycle is why `.align` had to be a hazard.
      //
      // Break it by treating `base` as the unknown it is. A Thumb function starts on a 2-byte
      // boundary, so `base` is 0 or 2; lay the slice out BOTH ways and let the structural
      // invariants this frontend already enforces on a single layout eliminate the wrong one — a
      // pool word off a 4-byte boundary, a raw branch landing between instructions, a pc-relative
      // load landing outside every pool. With nothing to size, the two layouts are identical and
      // the first invariant alone picks the same base the old derivation did.
      //
      // What the input genuinely fails to determine STILL declines: if both bases survive every
      // invariant and disagree, there is no honest answer to give.
      const itemSize = (f: FlatItem) =>
        f.instr ? (f.instr.mnemonic === 'bl' ? 4 : 2) : f.data ? f.data.values.length * (f.data.halfwords ? 2 : 4) : 0;
      // Replace each `.align pow, 0` with the pad instructions its zero-fill bytes ARE — the same
      // item the other two spellings of a pad produce. The fill is always a whole number of
      // halfwords and cannot be otherwise: `base` is 0 or 2, every item size is even (2, 4, or a
      // whole number of 2/4-byte values), and `pow` is at most 2 — so `-(base + at) & 3` is even.
      // It was an assertion here; nothing could fail it, and being raised OUTSIDE the candidate
      // try/catch below it would have bypassed the base machinery it appeared to belong to.
      const expandAligns = (base: number): Candidate => {
        const items: FlatItem[] = [];
        const offs: number[] = [];
        const from: number[] = []; // items[k] came from flat[from[k]]; -1 marks an inserted fill
        const fills: { site: number; start: number; bytes: number }[] = [];
        let at = 0;
        flat.forEach((f, i) => {
          if (f.align) {
            const fill = -(base + at) & ((1 << f.align.pow) - 1);
            fills.push({ site: i, start: at, bytes: fill });
            for (let k = 0; k < fill; k += 2) {
              offs.push(at + k);
              from.push(-1);
              items.push({ instr: padHalfword(f.align.fill)! });
            }
            at += fill;
            return;
          }
          offs.push(at);
          from.push(i);
          items.push({ ...f }); // cloned: pass 2 replaces `instr` on the chosen candidate's items
          at += itemSize(f);
        });
        return { base, items, offs, from, fills };
      };
      // The one invariant that costs nothing to check: every literal-pool word is 4-aligned in the
      // ROM. This IS the old `basePar` derivation, read as a filter instead of an assignment.
      const laid = [0, 2].map(expandAligns);
      const viable = laid.filter(({ base, items, offs }) =>
        items.every((f, i) => !f.data || f.data.halfwords || (base + offs[i]) % 4 === 0),
      );
      if (viable.length === 0) {
        // With an align in the slice this is reachable with ONE pool word: the align's own size
        // moves it, and neither base lands it on a 4-byte boundary. Nothing is inconsistent with
        // anything, so the pre-existing multi-pool message would send a reader hunting for a
        // second pool that does not exist.
        throw new FrontendUnsupportedError(
          flat.some((f) => f.align)
            ? `cannot lift '${name}': no base alignment (0 or 2 mod 4) puts every literal pool word on a ` +
                `4-byte boundary once alignment fill is accounted for`
            : `cannot lift '${name}': literal pools at inconsistent alignments — cannot determine the function's base alignment`,
        );
      }
      // Two viable bases that lay the slice out identically are one candidate: the base is then
      // unobservable except through a pc-relative load, which declines for want of a pool below.
      const candidates = viable.filter((c, i) => viable.findIndex((o) => o.offs.join() === c.offs.join()) === i);

      // Everything from here down is the resolution of ONE candidate layout: byte offsets, raw
      // branch decode, pc-relative pool loads. It reads the candidate and returns the rewritten
      // stream; it must not touch anything shared, or a rejected candidate would leave its marks.
      //
      // It also returns a WITNESS: every fact about the input this layout decided — which pool
      // word each pc-relative load reads, which item each raw branch targets, and how many fill
      // bytes each align emits WHEN those bytes are observable. Two candidate bases are compared
      // by their witnesses, so "they disagree" is something the code establishes rather than
      // asserts. A sealed fill (nothing can execute it) that no branch targets is left out: those
      // pad instructions form an all-pad block the unreachable-pad prune below deletes, so their
      // count cannot reach the answer.
      const resolveAt = (
        { base, items, offs: itemOff, from, fills }: Candidate,
        basePar: number | undefined,
      ): Resolved => {
        const pools = new Map<string, string[]>();
        const observed: LayoutFact[] = [];
        const fillEntered = new Set<number>(); // fill sites a raw branch lands inside
        const labelOff = new Map<string, number>();
        const codeStart = new Set<number>(); // offsets that begin an instruction or carry a label
        items.forEach((f, i) => {
          if (f.label && !labelOff.has(f.label)) {
            labelOff.set(f.label, itemOff[i]);
            codeStart.add(itemOff[i]);
          }
          if (f.instr) {
            codeStart.add(itemOff[i]);
          }
        });
        const labelAt = new Map<number, string>();
        for (const [lab, lo] of labelOff) {
          if (!labelAt.has(lo)) {
            labelAt.set(lo, lab);
          }
        }
        // Thumb-1 branch encodings this frontend models (cond codes 4–7 = mi/pl/vs/vc have no
        // lifted comparison semantics here; 14 is undefined, 15 is swi — all decline).
        const COND_MN = ['beq', 'bne', 'bcs', 'bcc', '', '', '', '', 'bhi', 'bls', 'bge', 'blt', 'bgt', 'ble'];
        const decodeHalfword = (v: number, at: number): { mnemonic: string; target: number } | null => {
          if (v >= 0xd000 && v <= 0xddff) {
            const mn = COND_MN[(v >> 8) & 0xf];
            if (!mn) {
              return null;
            }
            const d = (v & 0xff) - (v & 0x80 ? 0x100 : 0);
            return { mnemonic: mn, target: at + 4 + d * 2 };
          }
          if (v >= 0xe000 && v <= 0xe7ff) {
            const d = (v & 0x7ff) - (v & 0x400 ? 0x800 : 0);
            return { mnemonic: 'b', target: at + 4 + d * 2 };
          }
          return null;
        };
        // Pass 1: decode every in-code halfword; collect synthesized labels for branch targets.
        const synthLabels = new Map<number, string>(); // target offset → label to ensure there
        const decoded = new Map<number, Instr>(); // item index → replacement branch instr
        items.forEach((f, i) => {
          if (!f.data?.inCode) {
            return;
          }
          if (!f.data.halfwords) {
            return; // unlabelled word pool — layout bytes only (reached via [pc, #off] below)
          }
          f.data.values.forEach((raw, k) => {
            const at = itemOff[i] + k * 2;
            const v = halfwordLiteral(raw);
            const br = v === null ? null : decodeHalfword(v, at);
            if (!br) {
              throw new FrontendUnsupportedError(
                `cannot lift '${name}': raw halfword '${raw}' in the code stream is not a decodable branch — ` +
                  `skipping it would silently delete its effect`,
              );
            }
            if (!codeStart.has(br.target)) {
              throw new FrontendUnsupportedError(
                `cannot lift '${name}': raw branch '${raw}' targets byte offset 0x${br.target.toString(16)}, which is not an instruction boundary`,
              );
            }
            if (f.data!.values.length > 1) {
              throw new FrontendUnsupportedError(
                `cannot lift '${name}': multi-value raw halfword directive mixing branches is not supported`,
              );
            }
            const lab = labelAt.get(br.target) ?? synthLabels.get(br.target) ?? `.Lraw_${br.target.toString(16)}`;
            synthLabels.set(br.target, lab);
            decoded.set(i, { mnemonic: br.mnemonic, ops: [lab] });
            const inFill = fills.find((fl) => br.target >= fl.start && br.target < fl.start + fl.bytes);
            if (inFill) {
              fillEntered.add(inFill.site);
            }
            // The branch is witnessed by WHICH item it lands on, not by the byte offset: the
            // offsets of one layout mean nothing in the other. A target inside fill names the fill
            // SITE and the distance into it — rendering it as the bare words `alignment fill` made
            // two layouts that send the same branch into DIFFERENT fill sites compare equal, which
            // is precisely the disagreement this witness exists to establish.
            const ti = items.findIndex((_g, j) => itemOff[j] === br.target);
            observed.push({
              kind: 'branch',
              at: from[i],
              to:
                ti >= 0 && from[ti] >= 0
                  ? { item: from[ti] }
                  : inFill
                    ? { fill: inFill.site, off: br.target - inFill.start }
                    : { off: br.target },
            });
          });
        });
        // Pass 2: pc-relative literal loads → rewrite to a synthesized pool label so the existing
        // `poolRef` machinery applies to it like any other pool operand. `(pc & ~3) + off` depends on the
        // function's absolute alignment (mod 4) — `basePar`, the candidate base this layout was
        // built at, which survived the pool-alignment filter above (the luvdis `@ address`
        // comments are not trusted). It is `undefined` when the slice holds no pool word at all.
        items.forEach((f, i) => {
          if (!isPcRelLdr(f.instr)) {
            return;
          }
          if (basePar === undefined) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': pc-relative literal load with no literal pool in the function to resolve into`,
            );
          }
          const wordOff =
            ((basePar + itemOff[i] + 4) & ~3) -
            basePar +
            imm(f.instr!.ops[1].match(/#[^\]]*/)![0], `cannot lift '${name}': ${sayInstr(f.instr!)} — `);
          // locate the word: a 4-byte data item covering [wordOff, wordOff+4)
          let value: string | undefined;
          items.forEach((g, j) => {
            if (!g.data || g.data.halfwords) {
              return;
            }
            const rel = wordOff - itemOff[j];
            if (rel >= 0 && rel < g.data.values.length * 4 && rel % 4 === 0) {
              value = g.data.values[rel / 4];
            }
          });
          if (value === undefined) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': pc-relative load at offset 0x${itemOff[i].toString(16)} resolves to byte offset ` +
                `0x${wordOff.toString(16)}, which is not a word in a literal pool`,
            );
          }
          const poolLab = `.Lpcpool_${wordOff.toString(16)}`;
          pools.set(poolLab, [value]);
          f.instr = { mnemonic: 'ldr', ops: [f.instr!.ops[0], poolLab] };
          observed.push({ kind: 'load', at: from[i], value });
        });
        // Pass 3: rebuild the stream — insert synthesized target labels, replace decoded halfwords.
        const next: FlatItem[] = [];
        items.forEach((f, i) => {
          const lab = synthLabels.get(itemOff[i]);
          if (lab && f.label !== lab && !labelAt.has(itemOff[i])) {
            next.push({ label: lab });
          }
          const br = decoded.get(i);
          if (br) {
            next.push({ instr: br });
          } else {
            next.push(f);
          }
        });
        for (const fl of fills) {
          if (fl.bytes > 0 && (!sealedFill[fl.site] || fillEntered.has(fl.site))) {
            observed.push({ kind: 'fill', site: fl.site, bytes: fl.bytes });
          }
        }
        return { base, items: next, pools, witness: observed.sort((a, b) => (factKey(a) < factKey(b) ? -1 : 1)) };
      };

      const resolved: Resolved[] = [];
      const refusals: Error[] = [];
      for (const c of candidates) {
        // A slice with no pool word leaves the base unobservable, exactly as before: `basePar`
        // stays undefined and a pc-relative load declines for want of a pool to resolve into.
        const hasPool = c.items.some((f) => f.data && !f.data.halfwords);
        try {
          resolved.push(resolveAt(c, hasPool ? c.base : undefined));
        } catch (e) {
          // ONLY a refusal is a vote against this base. Swallowing every exception would let a
          // programming error inside resolveAt elect the other base, and the lift would then rest
          // on a hypothesis chosen because the code threw.
          if (!(e instanceof FrontendUnsupportedError)) {
            throw e;
          }
          refusals.push(e);
        }
      }
      if (resolved.length === 0) {
        // With one candidate the message is the single hypothesis's own, byte for byte as before.
        // With two, reporting only candidate 0's message states one hypothesis as fact — including
        // byte offsets computed in a layout that was never established, which `onGap: 'annotate'`
        // writes into the emitted artifact.
        if (candidates.length === 1) {
          throw refusals[0];
        }
        const why = refusals.map(
          (e, i) => `base ${candidates[i].base}: ${e.message.replace(/^cannot lift '[^']*': /, '')}`,
        );
        throw new FrontendUnsupportedError(`cannot lift '${name}': neither base alignment fits — ${why.join('; ')}`);
      }
      // More than one base can survive and still decide EVERY question the same way — an align
      // whose fill is unreachable padding moves the two layouts apart without moving the answer,
      // which is the ordinary shape, not a corner. Only a difference in what the layouts decided
      // is a refusal, and the message quotes the difference it found.
      const seal = (r: Resolved) => r.witness.map(factKey).join('\n');
      const other = resolved.find((r) => seal(r) !== seal(resolved[0]));
      if (other) {
        const only = (a: Resolved, b: Resolved) => {
          const bk = new Set(b.witness.map(factKey));
          return a.witness.filter((w) => !bk.has(factKey(w)));
        };
        const say = (w: LayoutFact[]) => (w.length > 0 ? w.map(sayFact).join('; ') : 'nothing');
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': alignment padding depends on the function's base alignment, which this ` +
            `input does not determine — base ${resolved[0].base} and base ${other.base} both decode ` +
            `consistently but disagree: base ${resolved[0].base} has ${say(only(resolved[0], other))}, ` +
            `base ${other.base} has ${say(only(other, resolved[0]))}`,
        );
      }
      for (const [lab, words] of resolved[0].pools) {
        dataWords.set(lab, words);
      }
      flat = resolved[0].items;
    } else {
      // Every align in this slice is sealed off by an unconditional transfer (see `sealedFill`),
      // so its fill is pool padding no instruction can execute — the same verdict the prune below
      // reaches for a pad block it finds unreachable, arrived at before the layout is needed. Its
      // bytes cannot move any answer, so the item is dropped and no base is solved.
      flat = flat.filter((f) => !f.align);
    }

    const blocks: AsmBlock[] = [];
    const fallsIntoData = new Set<string>(); // blocks whose straight-line next bytes are data
    let cur: AsmBlock | null = null;
    let anon = 0,
      first = true;
    for (const f of flat) {
      if (f.label) {
        cur = { label: f.label, instrs: [] };
        blocks.push(cur);
        first = false;
        continue;
      }
      if (f.data) {
        // Data in the stream: never part of a block. Find the nearest preceding block WITH
        // instructions (a bare `LABEL:` on the data — a labelled pool/table — pushes an empty
        // block that must NOT hide the real code block behind it; skipping that was the silent
        // deletion of a branch that fell into labelled data). If that block's straight-line path
        // continues (open, or a conditional branch), it falls into these bytes — record it;
        // reachable ⇒ decline below, unreachable ⇒ luvdis pool-alignment padding, pruned.
        let prev: AsmBlock | null = cur && cur.instrs.length > 0 ? cur : null;
        for (let j = blocks.length - 1; prev === null && j >= 0; j--) {
          if (blocks[j].instrs.length > 0) {
            prev = blocks[j];
          }
        }
        if (prev && controlContinuesPast(prev.instrs[prev.instrs.length - 1])) {
          fallsIntoData.add(prev.label);
        }
        cur = null;
        continue;
      }
      if (!cur) {
        cur = { label: first ? name : `${ANON_BLOCK_PREFIX}${anon++}`, instrs: [] };
        blocks.push(cur);
        first = false;
      }
      cur.instrs.push(f.instr!);
      // Any control transfer ends a block (see classifyXfer — the single source of truth: `b`, a
      // conditional branch, a `bx`/PC-write return, and a computed/loaded PC write).
      if (classifyXfer(f.instr!)) {
        cur = null;
      }
    }
    // Raw data INTERLEAVED with instructions under one label: the lifted block would silently
    // omit whatever the data encodes — decline instead.
    const mixed = blocks.find((b) => b.instrs.length > 0 && nonWordData.has(b.label));
    if (mixed) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': block '${mixed.label}' interleaves raw data (.${nonWordData.get(mixed.label)}) with instructions`,
      );
    }
    // Two labels on the same instruction (`.LCB80:` immediately followed by `.L7:`) make the first
    // an ALIAS of the second, not a block of its own — agbcc emits exactly that when a long-jump
    // helper label lands on an existing one. The empty block is dropped just below, so a branch
    // naming the alias would afterwards resolve to nothing and decline as a dangling target. Point
    // those branches at the block the label actually names, before anything reads the CFG.
    // A label naming DATA is emphatically NOT an alias, and this is the guard the whole pass turns
    // on. Decode pushes an empty block for a literal-pool / jump-table label too, so aliasing them
    // blindly would silently retarget `beq .Lpool` at whatever code happens to follow the pool —
    // marker-free, plausible, wrong C where the frontend used to decline. Every agbcc pool is a
    // label on data, so that is the common case, not an exotic one. A data label therefore neither
    // aliases nor is aliased THROUGH: scanning past one for a later code block would silently jump
    // over the data.
    const isDataLabel = (l: string) => dataWords.has(l) || nonWordData.has(l);
    const aliasOf = new Map<string, string>();
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].instrs.length > 0 || isDataLabel(blocks[i].label)) {
        continue;
      }
      let j = i + 1;
      while (j < blocks.length && blocks[j].instrs.length === 0 && !isDataLabel(blocks[j].label)) {
        j++;
      }
      const next = blocks[j];
      if (next && next.instrs.length > 0) {
        aliasOf.set(blocks[i].label, next.label);
      } // otherwise a trailing or data-fronted label: left dangling so a branch to it still declines
    }
    for (const b of aliasOf.size ? blocks : []) {
      for (const ins of b.instrs) {
        const k = ins.ops.length - 1;
        // A relay candidate is a branch here too (classifyXfer), though still spelt `bl` until
        // `lowerFarJumpRelays`: a relay to a dropped alias must name the label it stands for.
        if ((ins.mnemonic === 'b' || COND_OPCODE[ins.mnemonic] || ins.farJump) && k >= 0) {
          ins.ops[k] = aliasOf.get(ins.ops[k]) ?? ins.ops[k];
        }
      }
    }
    let live = blocks.filter((b) => b.instrs.length > 0);
    // Alignment fill a splitter emits around returns and literal pools (isPadInstr, above, is the
    // single definition of which instructions those are). This is the ONE place padding-versus-real
    // -instruction is decided, for all three ways the same two bytes get spelled: as the
    // instruction itself (including the `mov r8, r8` spelling of the nop, normalised at parse), as
    // `.2byte 0x0000` (decoded at parse — padHalfword), or as an alignment directive (expanded
    // into these very instructions by the layout pass above whenever anything can execute the
    // fill; when nothing can, that pass reached the SAME verdict — padding — and dropped the
    // item). None of them arrives here as its own kind of thing, so none can be judged by a
    // different rule.
    //
    // That claim is about the PRUNE, and the prune only ever sees UNREACHABLE all-pad blocks: a
    // reachable pad is kept and modelled as the instruction it is. So a spelling that reaches this
    // point unnormalised is not caught here — `mov r8, r8` was kept as a live read of a
    // callee-saved register and minted a parameter, invisible to this predicate. Normalisation
    // belongs at parse, and that is where it now is.
    const padBlocks = new Set(live.filter((b) => b.instrs.every(isPadInstr)).map((b) => b.label));
    if (fallsIntoData.size > 0 || padBlocks.size > 0) {
      // Targeted reachability: a block that falls into data is either luvdis's unreachable
      // pool-alignment padding (pruned) or genuinely reachable (decline — its fall-through
      // successor would silently skip over the data bytes); an all-pad block after the final
      // return (before a labelled pool or EOF) is pruned when unreachable. Other unreachable
      // blocks are LEFT ALONE — this pass judges only those two sets, so genuine truncation
      // still declines "falls off the end".
      const idx = new Map(live.map((b, i) => [b.label, i] as const));
      const reach = new Set<number>([0]);
      const work = [0];
      while (work.length > 0) {
        const i = work.pop()!;
        const b = live[i];
        const last = b.instrs[b.instrs.length - 1];
        const kind = last ? classifyXfer(last) : null;
        const targets: string[] = [];
        if (kind === 'cond' || kind === 'uncond') {
          targets.push(last.ops[0]);
        }
        if (last && controlContinuesPast(last)) {
          const fall = live[i + 1]?.label;
          if (fall !== undefined && !fallsIntoData.has(b.label)) {
            targets.push(fall);
          }
        }
        for (const t of targets) {
          const ti = idx.get(t);
          if (ti !== undefined && !reach.has(ti)) {
            reach.add(ti);
            work.push(ti);
          }
        }
      }
      for (const b of live) {
        if (fallsIntoData.has(b.label) && reach.has(idx.get(b.label)!)) {
          const last = b.instrs[b.instrs.length - 1];
          if (!last || controlContinuesPast(last)) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': reachable code in block '${b.label}' falls through into data bytes`,
            );
          }
        }
      }
      live = live.filter(
        (b) => (!fallsIntoData.has(b.label) && !padBlocks.has(b.label)) || reach.has(idx.get(b.label)!),
      );
    }
    // Fall-through into the NEXT function (shared tail): the slice's last block has no
    // terminator, and a further function region exists — retry with the slice extended.
    const lastLive = live[live.length - 1];
    const lastInstr = lastLive?.instrs[lastLive.instrs.length - 1];
    if (lastInstr && classifyXfer(lastInstr) === null && boundaryIdx + 1 < boundaries.length) {
      const nextLab = allFlat[boundaries[boundaryIdx]]?.label;
      if (nextLab !== undefined && armLabels.has(nextLab)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': control falls through into the ARM-mode function '${nextLab}'`,
        );
      }
      boundaryIdx++;
      continue;
    }
    return { blocks: live, dataWords, nonWordData, funcLabels: new Set(funcLabels), aliasOf };
  }
}

// The magnitude every pool reader shares: hex — in either case, because gas reads `0X8` and `0x8`
// alike — or decimal with NO leading zero. Excluding the leading zero is not tidiness: `as` reads
// it as OCTAL and `Number()` as decimal, so `.word 010` is 8 to the assembler and 10 to this
// reader, and `gX+010` an addend of 8 against 10 (read back out of `.data` after assembling each
// with this project's `as`). A radix this reader does not model refuses, because the wrong answer
// is a wrong ADDRESS, which compiles and scores. It costs nothing: 0 leading-zero operand
// occurrences over the 3,311,169 `.word`/`.4byte`/`.long` operands of the 31,842 `.s` files in the
// nine benchmark checkouts (counted with python — a recursive `grep` here skips `build/`).
const POOL_MAGNITUDE = String.raw`0[xX][0-9a-fA-F]+|0|[1-9]\d*`;

// The label-operand shape shared by BOTH pool paths: agbcc `.Lpool`, pret `_08012358`, with an
// optional `+N` byte offset. Kept in one place so the const and symbol resolvers cannot drift
// (they did — the drift fabricated phantom pointer params on symbol-pool loads).
const POOL_LABEL_NAME = String.raw`[A-Za-z_.$][\w.$]*`;
const POOL_LABEL = new RegExp(String.raw`^(${POOL_LABEL_NAME})(?:\s*\+\s*(${POOL_MAGNITUDE}))?$`);
// The same name with whatever follows it left unread. "Does this operand NAME a pool?" has to be
// answerable for an operand POOL_LABEL rejects, because the two answers POOL_LABEL can give are
// not the two the caller needs: a rejection there means BOTH "an ordinary memory base" and "a pool
// at an offset I cannot read", and the caller can only treat one of them as a decline.
const POOL_LABEL_LEAD = new RegExp(String.raw`^${POOL_LABEL_NAME}`);

// The pool WORD shape, shared by both readers of a pool's CONTENTS for the same reason POOL_LABEL
// is shared by both readers of its operand: one symbol, optionally plus or minus one literal
// magnitude. The magnitude may carry unary signs of its own after the operator, because that is
// what agbcc prints under `-fhex-asm`: `&gElems[i - 1]` folds the element bias into the pool word
// and comes out as `.word gElems+-0x8` — the `+` operator, then a constant that spells its own
// sign. The whole sign RUN multiplies, which is the assembler's rule and not an inference: built
// with this project's `as` and the addends read back out of `.data`, `gX+-0x8`, `gX+-8`,
// `gX+ -0x8` and `gX-+0x8` are all -8, while `gX--0x8`, `gX++0x8` and `gX+--0x8` are all +8.
//
// The name is a C identifier, or one plus the `.N` counter gcc hangs on a function-scope static
// (`tide.3`, `zeroes.13`): that is a symbol too, and agbcc folds an element offset into it the same
// way (`.word tide.3+0x4`). The caller tells the two apart (reloc-symbol.ts `classifyRelocSymbol`).
const POOL_WORD_SYMBOL = new RegExp(
  String.raw`^([A-Za-z_]\w*(?:\.\d+)?)\s*(?:([+-])((?:\s*[+-])*)\s*(${POOL_MAGNITUDE}))?$`,
);

// A pool word that is a plain number, sign and all. Same magnitude, so the numeric and the
// symbolic reader cannot disagree about what a digit string means.
const POOL_WORD_NUMBER = new RegExp(String.raw`^(-?)(${POOL_MAGNITUDE})$`);

// The leading NAME of a pool word, for the same reason POOL_LABEL_LEAD exists one level up in the
// operand: "does this word name a symbol?" has to be answerable for a word POOL_WORD_SYMBOL
// rejects, whose rejection carries two answers the caller cannot tell apart — "nothing is named
// here" (a number, a `.L` code label) and "a symbol inside an expression this reader does not
// read" (`gTab+010`, `gTab+gOther`, `gTab*0x8`). Only the first is an absent witness. No leading
// dot, so a `.L` code label still names nothing, which {@link poolNamesASymbol} leans on.
//
// The expression words are INHABITED, unlike the refusals around them: 42 operand occurrences over
// the 198,831 `.word`/`.4byte`/`.long` operands of the 1,484 `.s` files in the three ARM/Thumb
// checkouts, `gMultiSioRecv+{1,2,3}*0x18` 20 of them over two files. Each names a symbol as
// plainly as a bare `gSym` does, and the grammar that reads EXPRESSIONS rejects every one.
const POOL_WORD_LEAD = new RegExp(String.raw`^[A-Za-z_]\w*`);

/** The value of a pool magnitude, or null when this reader cannot decide it. A pool word is 32
 *  bits and `as` reduces the expression modulo 2^32 — `.word gX+0x100000000` assembles to an
 *  addend of 0, read back out of `.data` — so a magnitude that does not fit is not a large number,
 *  it is a number whose truncation this reader would be guessing. An unguarded `Number()` answers
 *  4294967296 for that word and a DOUBLE for a longer one — `gX+99999999999999999999999` reached
 *  the emitted C as the addend `1e+23`, which is not an address. */
function poolMagnitude(text: string): number | null {
  const v = Number(text);
  return Number.isSafeInteger(v) && v <= 0xffffffff ? v : null;
}

/** The address a pool word names, or null when the word does not name one — a number, two symbols
 *  added together, a magnitude that is not a single literal, a `.L` code label (the pattern admits
 *  no leading dot, and the explicit test keeps that true if the class is ever widened). Null is
 *  NOT a value: both callers treat it as "this word is not a symbol", and {@link poolRef} turns it
 *  into a loud decline rather than reading an address it cannot decide.
 *
 *  A null ADDEND beside a symbol is the third answer, and it keeps two gaps from sharing one
 *  message: `gX+0x100000000` NAMES `gX` while its VALUE is one {@link poolMagnitude} refuses, so
 *  {@link poolRef} says the addend does not fit rather than that the word is not a symbol — which
 *  would be false about it, and would send a reader looking for a grammar rather than for a
 *  truncation rule. */
function poolWordSymbol(w: string): { sym: string; addend: number | null } | null {
  const m = w.match(POOL_WORD_SYMBOL);
  if (!m || m[1].startsWith('.L')) {
    return null;
  }
  if (m[4] === undefined) {
    return { sym: m[1], addend: 0 };
  }
  const mag = poolMagnitude(m[4]);
  if (mag === null) {
    return { sym: m[1], addend: null };
  }
  const negations = (m[2] + m[3]).match(/-/g)?.length ?? 0;
  return { sym: m[1], addend: negations % 2 === 1 ? -mag : mag };
}

/** THE lookup for "which words did the `.word` pass record under this label?", and the ONE place
 *  that knows the index is only as good as the directives the pass could read. Every reader of
 *  `dataWords` selects a word by dividing a byte offset by four; a label carrying a directive the
 *  pass did NOT read into words breaks that arithmetic in both directions, so such a label has no
 *  readable words at all and this returns null for it.
 *
 *  The caveat lives with the LOOKUP rather than with any one reader because it is a property of
 *  the map, not of who is holding it: `poolRef` learnt it first and the two readers beside it —
 *  the jump-table recovery and the external-symbol witness — each indexed the same map for
 *  months without it, one of them turning a loud decline into a fabricated `switch`. A guard
 *  belongs where the structure is read, not where one reader happens to be.
 *
 *  Null therefore MERGES "nothing recorded here" with "recorded, but at offsets this pass cannot
 *  place" — deliberately, because no caller can act on the difference. A caller that wants to say
 *  WHICH it was, for a message, asks `nonWordData` itself; {@link poolRef} is the only one that
 *  does, and it asks before calling this. */
function recordedWords(
  label: string,
  dataWords: ReadonlyMap<string, string[]>,
  nonWordData: ReadonlyMap<string, string>,
): string[] | null {
  return nonWordData.has(label) ? null : (dataWords.get(label) ?? null);
}

type PoolRef =
  | { kind: 'const'; value: number }
  | { kind: 'gaddr'; sym: string; addend: number }
  | { kind: 'local-static'; symbol: string; addend: number }
  | { kind: 'anonymous'; label: string }
  | { kind: 'unmodelled'; why: string };

/** Classify a word-load operand `LABEL[+N]` against the captured literal pools. Returns null when
 *  the operand does NOT name a pool (a real register/memory base → the normal load path). When it
 *  DOES name a pool the outcome is const | gaddr | unmodelled — NEVER a fall-through to the load
 *  path, which would materialise the pool label as a phantom pointer parameter (a silent
 *  miscompile). `unmodelled` is the caller's cue to decline loud, and every inhabitant of it
 *  carries its own message, because a catch-all makes several gaps read as one: an offset spelled
 *  something other than `+N`; an offset whose magnitude carries a leading zero; an offset that does
 *  not select a whole word of the pool (misaligned, or past its end); a numeric word whose value is
 *  not a 32-bit one; a symbolic word whose ADDEND is not; a word whose magnitude carries a leading
 *  zero; a word that is neither a number nor `symbol±offset` — a `.L` code label is here, since
 *  the symbol pattern admits no leading dot; and an operand naming a label that carries a
 *  directive this pass does not read into words. A `sym+N` word is NOT unmodelled: it is the
 *  gaddr-plus-addend path and lifts cleanly.
 *
 *  `nonWordData` is REQUIRED, not optional, so a caller that forgets it is a type error rather
 *  than a silently disabled refusal. That protects THIS function and nothing else: the guarantee
 *  the whole file needs belongs to {@link recordedWords}, which every reader of `dataWords` goes
 *  through. This one is passed the map as well because it is the reader that turns the caveat
 *  into a MESSAGE. */
function poolRef(
  operand: string,
  dataWords: ReadonlyMap<string, string[]>,
  nonWordData: ReadonlyMap<string, string>,
): PoolRef | null {
  // The pool readers below index `dataWords` in units of four bytes, and `dataWords` holds only
  // what the `.word` pass recorded. A label carrying a directive that pass does not read breaks
  // that index in BOTH directions, which is why this arm sits ahead of the `dataWords` lookup
  // rather than behind it:
  //   - nothing recorded — `sTab: .short 0x5` answers `null` = "not a pool". `readData` refuses
  //     that one too, so what this arm decides there is the MESSAGE; it is here because
  //     `poolRef`'s contract is that it never falls through for an operand naming a data label,
  //     and a contract kept by a guard 1,400 lines downstream is the drift this file has already
  //     paid for twice;
  //   - something recorded, at the wrong offset — and here this arm is the only guard there is.
  //     `sTab: .short 0x5 / .word 0x1234` DOES put `0x1234` into `dataWords`, so a `dataWords`
  //     lookup answers, and answers wrong: assembled with this project's `as` that label's bytes
  //     are `05 00 34 12 00 00`, so the word at `sTab+0` is `0x12340005`. `.word` does not
  //     self-align, so one unread directive shifts every word behind it. Letting the lookup have
  //     that operand returns 0x1234 — a wrong VALUE, which compiles and scores.
  // Checked on the leading NAME, so the refusal covers every offset spelling the two paths below
  // split on.
  const nonWordLead = operand.match(POOL_LABEL_LEAD);
  if (nonWordLead && nonWordData.has(nonWordLead[0])) {
    return {
      kind: 'unmodelled',
      why: `data label '${nonWordLead[0]}', which carries a '.${nonWordData.get(nonWordLead[0])}' directive this reader does not read as words`,
    };
  }
  const m = operand.match(POOL_LABEL);
  if (!m) {
    // The operand is not `LABEL[+N]`, but it may still name a pool at an offset spelled some other
    // way — `.L1-0x4`, `.L1+-0x4`. Falling through to `null` there says "not a pool", and the load
    // path then materialises the label as a phantom pointer parameter. Refusing rather than
    // widening, because nothing produces the shape: over the nine benchmark checkouts (31,842 `.s`
    // files) all 33,753 label-operand `ldr` occurrences are spelled `LABEL` or `LABEL+N`, so a
    // grammar for the rest would be a capability nothing can check.
    const lead = operand.match(POOL_LABEL_LEAD);
    if (lead && dataWords.has(lead[0])) {
      const off = operand.slice(lead[0].length).trim();
      // `+010` IS a `+N` byte offset, so saying it is not would be false about it in the one way
      // that gets answered by widening POOL_MAGNITUDE — which stands behind three patterns, so
      // that answer would take octal at three call sites at once.
      return /^\+\s*0\d/.test(off)
        ? {
            kind: 'unmodelled',
            why: `offset '${off}' into pool '${lead[0]}' has a leading-zero magnitude, which is octal to the assembler`,
          }
        : { kind: 'unmodelled', why: `offset '${off}' into pool '${lead[0]}' is not a '+N' byte offset` };
    }
    return null;
  }
  const words = recordedWords(m[1], dataWords, nonWordData);
  if (!words) {
    return null; // not a pool — an ordinary register/memory operand
  }
  const off = m[2] ?? '0';
  const byteOff = poolMagnitude(off);
  if (byteOff === null || byteOff % 4 !== 0 || byteOff / 4 >= words.length) {
    return { kind: 'unmodelled', why: `offset ${off} is not a whole word in pool '${m[1]}'` };
  }
  const w = words[byteOff / 4].trim();
  const num = w.match(POOL_WORD_NUMBER);
  if (num) {
    const mag = poolMagnitude(num[2]);
    return mag === null
      ? { kind: 'unmodelled', why: `word '${w}' is not a 32-bit value` }
      : { kind: 'const', value: num[1] ? -mag : mag };
  }
  // A C identifier that is NOT a `.L` code label → the address of a named global, optionally with
  // a byte ADDEND folded into the pool word (`gBgTilemapBufs+0x14a`, `gOamMallocBuffer+-0x8` —
  // agbcc pre-computes a fixed element's address into the pool rather than emitting an add, and a
  // NEGATIVE bias is how `&arr[i - k]` reaches it). The addend stays in VALUE space: the consumer
  // emits `gaddr` then an explicit `add`, which the renderer spells however it spells any other
  // global-plus-offset. It DOES reach a typed-pointer index where the offset divides the access
  // width — `.word gTab+-0x8` under an `ldr` renders `((s32 *)&gTab)[-2]` — and that is safe not
  // because the path avoids the scale but because it is the SAME renderer, on the same value, as
  // the register-materialised `ldr rN,=gSym; add rN,#k` shape: measured, both spell
  // `((s32 *)&gTab)[2]` at +8 and both fall back to `*(s32 *)((u32)&gTab + 6)` at +6.
  //
  // A magnitude the 32-bit gate lets through is a magnitude, not the signed addend, and the two
  // can differ: `gTab-0xffffffff` renders `(u32)&gTab + -4294967295` where `as` gives `+1`. Same
  // ADDRESS rather than a lucky one, and checked on objects rather than off C89's typing rules —
  // agbcc compiles that expression and `(u32)&gTab + 1` to byte-identical `.s` AND `.o`,
  // `.word gTab+0x1` under `R_ARM_ABS32 gTab`, as it does `+ -2147483649` and `+ 2147483647`.
  //
  // A function-scope static (`tide.3`) is a symbol of its own kind: the caller defines it, from
  // the data the same asm carries under its label.
  const sm = poolWordSymbol(w);
  if (sm) {
    if (sm.addend === null) {
      return { kind: 'unmodelled', why: `pool word '${w}' carries an addend that is not a 32-bit value` };
    }
    const kind = classifyRelocSymbol(sm.sym);
    if (kind === 'local-static') {
      return { kind: 'local-static', symbol: sm.sym, addend: sm.addend };
    }
    // the counter's other bearer, a compiler-predefined name, has no spelling as a symbol
    return kind === 'predefined-identifier'
      ? { kind: 'unmodelled', why: `a pool word that ${unspellableReason(sm.sym)}` }
      : { kind: 'gaddr', sym: sm.sym, addend: sm.addend };
  }
  // A leading-zero decimal gets its own message, because "not a number" is FALSE about `010` — it
  // is a number in a radix this reader does not model — and the obvious way to answer that message
  // is to widen the magnitude back to `\d+`, which is the wrong address, silently.
  if (/(?:^|[+-])\s*0\d/.test(w)) {
    return {
      kind: 'unmodelled',
      why: `pool word '${w}' has a leading-zero magnitude, which is octal to the assembler`,
    };
  }
  // A bare `.L` label in a pool word is the address of something the compiler placed and the
  // source never named (reloc-symbol.ts `anon-pool`): agbcc's `.LC0` is the constant image a local
  // aggregate's initializer is copied from. The caller reads it as an anonymous object, or refuses
  // naming why it is not one.
  if (classifyRelocSymbol(w) === 'anon-pool') {
    return { kind: 'anonymous', label: w };
  }
  return { kind: 'unmodelled', why: `pool word '${w}' is not a symbol, symbol±offset, or number` };
}

/** Does this function's literal pool name at least one EXTERNAL symbol?
 *
 *  agbcc emits a pool word symbolically exactly when the source expression named a linker symbol,
 *  and numerically when it did not (`*(vu16 *)0x4000130`, an address-cast macro). So within one
 *  function, a numeric word sitting alongside a symbolic one is numeric *by the source's choice* —
 *  which is what lets {@link liftThumb} refuse to invent a name for it.
 *
 *  The witness is required because that inference only holds for asm that KEPT its symbols. A
 *  linked-ROM disassembly resolves every relocation to a number, and there "numeric" says nothing
 *  about the source; vetoing on it would disable the map's naming for the users who need it most.
 *  A function whose pool names nothing external is therefore left alone (both spellings still
 *  enumerate, and the differ referees) rather than being read as evidence of anything.
 *
 *  Labels DEFINED in this same asm — the jump-table pointer word, a pret-style `_08012358` pool
 *  label — are not external symbols and never witness: they survive disassembly whether or not
 *  relocations did. "Defined here" is the union of all three label sets this pass builds, and
 *  `nonWordData` is one of them: a label heading a directive the `.word` pass did not read is
 *  defined in this file just as surely as one heading `.word`, so omitting it made a `.short`
 *  table the function merely takes the ADDRESS of witness as an external symbol, vetoing the
 *  numeric-pool promotion of an unrelated word and changing the emitted C. */
function poolNamesASymbol(
  dataWords: Map<string, string[]>,
  nonWordData: Map<string, string>,
  blockLabels: Set<string>,
): boolean {
  for (const [, words] of dataWords) {
    for (const raw of words) {
      const w = raw.trim();
      // The LEADING NAME, not the whole expression: this asks only whether something external is
      // named here, and every word that names one counts. `gSym+0x14a` counts as surely as `gSym`
      // does — `sa3:OamMalloc`'s last pool carries `gOamMallocBuffer+-0x8`, and an asm whose pools
      // hold only addend words would otherwise permit promotion. So does a word whose expression
      // this reader cannot read at all: asking the expression grammar answers null for `gTab+010`
      // and `gTab+gOther`, the witness is lost, and the numeric word beside them is spelt with a
      // map name the source never used — silently, because the address stays right and only the
      // spelling is invented.
      const sym = w.match(POOL_WORD_LEAD)?.[0];
      if (sym === undefined) {
        continue;
      }
      if (!dataWords.has(sym) && !nonWordData.has(sym) && !blockLabels.has(sym)) {
        return true;
      }
    }
  }
  return false;
}

// Recover an agbcc Thumb jump-table dispatch. Given a dispatch block `disp` ending in `mov pc, rV`
// and its unique bounds predecessor `bounds` ending in `cmp rX,#(N-1); bhi DEF`, verify the exact
// idiom and read the inline table — else return null (→ the indirect-jump loud-fail fires). The
// recovered switch REPLACES both blocks: `bounds` emits a `switch_br` (scrutinee rX; successors =
// case blocks + DEF) — unless the dispatch carries code of its own (`extras`), which keeps it as
// the block that emits the switch, with the bounds test left as an ordinary branch.
//
//   bounds:  cmp rX,#(N-1); bhi DEF          disp: lsl rY,rX,#2 ; ldr rP,=PTR ; add rA,rY,rP
//                                                  ; ldr rV,[rA] ; mov pc,rV
//   PTR: .word TABLE     TABLE: .word C0 … C_{N-1}
//
// Index IDENTITY-OR-DECLINE guard: the value feeding the table load must be EXACTLY the
// bounds-checked scrutinee scaled only by `<<2` — any other op (xor/neg/extra offset) → decline.
interface JumpTable {
  scrutReg: string;
  caseLabels: string[];
  defaultLabel: string;
  /** What runs between the table load and the `mov pc` ({@link dispatchExtraRefusal}): code the
   *  compiler placed in the dispatch, none of the idiom's own. */
  extras: Instr[];
  /** What the dispatch idiom leaves in each register it writes (index, table pointer, target;
   *  jump-table.ts `idiomLeaves`). The table pointer and the target are markers. The index the `lsl`
   *  scaled is one too where the `add` or the target load rewrites it; where neither does (the sum
   *  goes into the pointer register) it is `scaled`, the scrutinee shifted by two. An elided dispatch
   *  writes them at the entry of each case target (`caseEntries`); a kept one writes the scaled index
   *  at its own block's entry (jump-table.ts `enterKeptDispatch`) and the markers at its end, save the
   *  ones its extras rewrote. */
  leaves: ReadonlyMap<string, IdiomLeft>;
}

// Accept a data-processing mnemonic in either the pre-UAL (`lsl`, `add`) or UAL (`lsls`, `adds`)
// spelling, WITHIN THE DISPATCH BLOCK ONLY.
//
// In Thumb-1 the trailing `s` is a DIALECT MARKER, not a modifier: `.syntax divided` spells the
// flag-setting data-processing instructions without it, `.syntax unified` with it. For a LOW-register
// destination each pair is one halfword — measured with this project's own assembler, one instruction
// per file, both dialects, encoding read back with objdump:
//
//     add/adds 1888   sub/subs 1a88   lsl/lsls 0088   lsr/lsrs 0888   asr/asrs 1088   neg/negs 4248
//
// This is the dominant dialect of the input format asmlift advertises: every pret-style split wraps
// its `INCLUDE_ASM` bodies in `.syntax unified`, where the non-suffixed spelling is a syntax ERROR,
// and the split `.s` files carry no `.syntax` directive of their own — so this frontend cannot tell
// from its input which dialect it is reading, and must accept both. Counted under
// `asm/nonmatchings` of the Klonoa: Empire of Dreams tree: `lsls` 5795 against `lsl` 0, and `adds`
// 8883 against `add` 600 — where **every one** of those 600 is an `sp`/high-register/pc form and not
// one is the three-operand low-register `add rD, rN, rM` this idiom uses. Comparing the text alone
// therefore declined every jump table in that corpus, on input that is not malformed in any way.
// (agbcc's own output is the other dialect — 2957 `lsl` in this project's `build-gdwarf/src/*.s` —
// which is why the benchmark, built from compiler `.s`, never exercised this.)
//
// Why LOCAL rather than an entry in LEGACY_MNEMONICS, which is where synonyms belong: normalising
// the suffix away is safe for every input an ASSEMBLER ACCEPTS — the operands that distinguish `add`
// from `adds` (the SP adjust `add sp, sp, #4` = b001, the high-register `add r8, r0` = 4480) have no
// S-form at all, so `adds sp` and `adds r8, r0` are rejected in both dialects and cannot appear in
// any assemblable file. But this frontend REFUSES those spellings loudly today, and a flat
// `adds: 'add'` entry silently turns `adds sp` into ordinary frame bookkeeping instead: the entry
// was written, and `decline-guards.test.ts` failed on exactly that case. So the reason to keep it
// local is input VALIDATION, not semantics — a name-keyed table cannot say "only when the
// destination is a low register", and giving up the refusal buys nothing, since no assembler emits
// what it refuses.
//
// Known false declines, all loud, none with a corpus instance: a parenthesised immediate (`#(2)`,
// which gas assembles), a two-operand `adds rA, rP` (the same add, but `addSrcs` has one source),
// and `movs pc, rV` (which IS `mov pc, rV` — 4687 — under divided syntax, and which `classifyXfer`
// accepts, so the frontend is internally inconsistent about it).
//
// Inside the dispatch block the distinction is additionally UNOBSERVABLE: the block computes
// `table_base + index*4`, loads the target and writes `pc`. Nothing between the `lsl` and the
// `mov pc` reads NZCV, no path leaves the block by falling through, and on a successful recovery the
// idiom is never lifted (the block is elided, or keeps only the code `dispatchExtraRefusal` admits)
// — the bounds test that does feed a conditional branch lives in `bounds`, whose `cmp`/`bhi`/`bls`
// this function matches by exact name. Doubly moot in fact, since `lsl rD, rS, #imm` is
// low-register-only, so the add here is always the low-register form.
const isDataOp = (mn: string, base: 'lsl' | 'add'): boolean => mn === base || mn === `${base}s`;

function recoverJumpTable(
  bounds: AsmBlock,
  disp: AsmBlock,
  dataWords: Map<string, string[]>,
  nonWordData: Map<string, string>,
  blockLabels: Set<string>,
  aliasOf: ReadonlyMap<string, string>,
  refused: (why: string) => void,
  longDefault?: string,
): JumpTable | null {
  // bounds: last two instrs are `cmp rX,#M` then the out-of-range guard, in one of two spellings.
  //
  //   direct    cmp rX,#M ; bhi DEF                 → fall through to the dispatch
  //   long jump cmp rX,#M ; bls DISP ; b DEF        → branch TO the dispatch, long-branch the default
  //
  // The second is what agbcc emits whenever the default is out of a conditional branch's reach:
  // Thumb-1 `B<cond>` carries a signed 8-bit HALFWORD offset, so ±256 BYTES, about 128
  // instructions. Both forms occur and both must be read, and no census says which DOMINATES:
  // re-counted 2026-09-06 over the 269 of the benchmark's 404 agbcc rows whose reference asm the
  // local bench cache holds, six carry a table and all six take the DIRECT form. That is a proper
  // subset of the corpus, so a claim about which form dominates needs a full run to make. `longDefault` is the target of the trailing `b`, read by the caller from the
  // block after `bounds`.
  const bi = bounds.instrs;
  const guard = bi[bi.length - 1],
    cmp = bi[bi.length - 2];
  if (!guard || !cmp || cmp.mnemonic !== 'cmp') {
    return null;
  }
  let defaultLabel: string;
  if (longDefault === undefined) {
    if (guard.mnemonic !== 'bhi') {
      return null;
    }
    defaultLabel = guard.ops[0];
  } else {
    // The `bls` must name THIS dispatch block, or the guard belongs to some other branch and the
    // `b` we picked up is not its default.
    if (guard.mnemonic !== 'bls' || guard.ops[0] !== disp.label) {
      return null;
    }
    defaultLabel = longDefault;
  }
  const scrutReg = cmp.ops[0];
  const m = cmp.ops[1];
  if (!m?.startsWith('#')) {
    return null;
  }
  const n = imm(m) + 1; // cases 0..M  → N = M+1
  if (n < 1) {
    return null; // a bound that admits no case at all is not a dispatch — fail closed
  }

  // disp: the 5-op idiom, threading a single index register from `lsl rY,rX,#2`, with any
  // instructions between the table load and the `mov pc` (`extras`, judged below).
  const d = disp.instrs;
  if (d.length < 5) {
    return null;
  }
  const [lsl, ldrP, add, ldrV] = d;
  const movpc = d[d.length - 1];
  const extras = d.slice(4, -1);
  if (!isDataOp(lsl.mnemonic, 'lsl') || lsl.ops[1] !== scrutReg || !immEq(lsl.ops[2], 2)) {
    return null;
  }
  const idxReg = lsl.ops[0]; // rY = rX << 2  (index*4, identity guard)
  if (ldrP.mnemonic !== 'ldr') {
    return null;
  }
  const ptrReg = ldrP.ops[0],
    ptrLabel = ldrP.ops[1]; // rP = *(PTR literal)
  // The sum goes into either register: `add rY, rY, rP` or `add rP, rY, rP`. agbcc writes it into
  // the pointer register when a case reads the scaled index after the dispatch (it copies it out in
  // an extra, `add r2, r0, #0`, and the case reads `p[i]` as `r2 + p`): then the index register
  // still holds `rX << 2` past the idiom.
  const addrReg = add.ops[0];
  if (!isDataOp(add.mnemonic, 'add') || (addrReg !== idxReg && addrReg !== ptrReg)) {
    return null;
  }
  // add rY, rY, rP  (either operand order) — the address = table_base + index*4, nothing else.
  //
  // The two sources must be DISTINCT registers. Membership alone is satisfied by one register
  // listed twice, and that is not a hypothetical shape: if the pointer load targets the index
  // register (`lsl r0,r1,#2 ; ldr r0,=PTR ; add r0,r0,r0`) the index is overwritten before it is
  // ever added, `idxReg === ptrReg`, and both `includes` tests pass on `r0`. The address formed is
  // `2 * table_base` and the scrutinee is dead — yet the recogniser would emit `switch (a0)` and
  // dispatch on a value the hardware never uses. Wrong block, no marker. Found by an adversarial
  // probe; it predates the spelling fix this guard sits next to, and is fixed here because it is
  // the same identity-or-decline rule.
  const addSrcs = [add.ops[1], add.ops[2]];
  if (idxReg === ptrReg || !(addSrcs.includes(idxReg) && addSrcs.includes(ptrReg))) {
    return null;
  }
  if (ldrV.mnemonic !== 'ldr') {
    return null;
  }
  // rV = *(rY), and the address must be EXACTLY rY: no displacement, no register index.
  //
  // `parseAddr` surfaces `off` and `regOff` for precisely this reason — its own comment says
  // "surfaced to the caller so load/store DECLINE loud: silently reading `[rB]` dropped the index
  // — a silent miscompile" — and this caller used to destructure `base` alone and throw both away.
  // `ldr rV, [rA, #4]` loads table[i+1]: the recovered switch says `case 0` while the hardware
  // reaches case 1's block, and the last case reads a word past the table. `ldr rV, [rA, r2]` adds
  // an unrelated register. Both used to recover an ordinary-looking `switch` — a wrong BLOCK, with
  // no marker. The header of this function already claimed to refuse an "extra offset"; now it does.
  //
  // `#0` is the spelling the corpus actually uses (`ldr r0, [r0, #0x00]`), so the check is on the
  // VALUE, not on the operand's absence.
  const { base, off, regOff } = parseAddr(ldrV.ops[1]);
  if (base !== addrReg || off !== 0 || regOff !== undefined || ldrV.ops[0] !== movpc.ops[1]) {
    return null;
  }
  if (movpc.mnemonic !== 'mov' || movpc.ops[0] !== 'pc') {
    return null;
  }
  // THE SCALED INDEX OUTLIVES THE IDIOM where neither the sum nor the load writes its register: it
  // holds `rX << 2` into every case (`scaled`), the value jump-table.ts `enterCaseTarget` writes at an
  // elided dispatch's case targets and `enterKeptDispatch` at a kept one's entry, so an extra that
  // reads the index reads the value the hardware computed. The extras are judged against the idiom's
  // other writes only. The idiom itself is not: its `lsl` reads the scrutinee before the `ldr rP`
  // runs, which is right where agbcc puts the scrutinee in the register it then loads the table
  // pointer into (`lsl r0, r1, #2; ldr r1, .L`, the switch on a second parameter).
  const keepsIndex = addrReg !== idxReg && ldrV.ops[0] !== idxReg;
  const extraRefusal = dispatchExtraRefusal(
    extras,
    ldrV.ops[0],
    keepsIndex ? [ptrReg, ldrV.ops[0]] : [idxReg, ptrReg, ldrV.ops[0]],
  );
  if (extraRefusal !== null) {
    refused(extraRefusal);
    return null;
  }

  // Read the table: the ldr loads a POINTER word (PTR: .word TABLE); the table is TABLE: .word C0…
  //
  // The pointer word is addressed the same way every other pool load in this frontend is —
  // `LABEL[+N]`, selecting word N/4 — because a literal pool is a POOL: agbcc packs the dispatch
  // pointer in beside whatever else the function needed, and which slot it lands in is an artifact
  // of emission order. Reading only a bare label whose pool held exactly ONE word declined six real
  // benchmark functions whose table pointer merely sat later in the pool. Same fix m2c made in
  // `a7c5c2d`, and the same shared POOL_LABEL grammar the const/gaddr resolvers use, so the three
  // cannot disagree about what `.L21+0x4` addresses.
  // Through {@link recordedWords}, so both hops — the pool holding the table pointer, and the
  // table itself — decline when an unread directive shifts the words they index. Recovering a
  // table wrong is the worst thing this file can do: not a wrong expression but a wrong BLOCK, an
  // ordinary-looking `switch` running the wrong code (see thumb-switch.test.ts). Declining here
  // reaches the loud `indirect/computed jump` refusal the frontend already has for every table it
  // cannot read.
  const pm = ptrLabel.match(POOL_LABEL);
  const ptrWords = pm ? recordedWords(pm[1], dataWords, nonWordData) : null;
  if (!pm || !ptrWords) {
    return null;
  }
  const ptrOff = pm[2] ? Number(pm[2]) : 0;
  if (ptrOff % 4 !== 0 || ptrOff / 4 >= ptrWords.length) {
    return null; // misaligned or past the end of the pool — not a word this pool holds
  }
  const written = recordedWords(ptrWords[ptrOff / 4].trim(), dataWords, nonWordData);
  if (!written || written.length !== n) {
    return null;
  } // table length must equal the bound
  // An entry naming a label that shares its instruction with a later one dispatches to that one, as
  // a branch to it does (`decode`'s `aliasOf`): jump.c cross-jumps a case arm identical to the
  // default's onto the default's first instruction and leaves the case's label standing on it. Only
  // the TABLE's entries are read through it — a pool word naming a code label elsewhere is an
  // address constant, not a transfer — and `aliasOf` already holds no data label on either side, so
  // an entry naming a label that fronts data, or one left trailing, still declines below.
  const caseLabels = written.map((l) => aliasOf.get(l) ?? l);
  // Every case target and the default must resolve to a real decoded block; a label that is an
  // expression (`.L4+4`) or points outside the function would otherwise crash later — decline cleanly.
  if (!blockLabels.has(defaultLabel) || caseLabels.some((l) => !blockLabels.has(l))) {
    return null;
  }
  const leaves = idiomLeaves(
    [idxReg, ptrReg, ldrV.ops[0]].map((reg) => ({ reg, scaled: keepsIndex && reg === idxReg })),
  );
  return { scrutReg, caseLabels, defaultLabel, extras, leaves };
}

// The instructions an agbcc dispatch may carry between the table load and the `mov pc`. gcse's
// PRE (`insert_insn_end_bb`, gcse.c:4231-4236) places an expression a later block needs "just before
// the tablejump" — thumb.md's `tablejump` is the `mov pc` alone, so after the load. They run on every
// dispatch and on nothing else, so they stay in a block of their own between the bounds test and the
// switch (`readThumbText`), which switches on the scrutinee as the dispatch's first instruction read
// it (`lowerTerminator`). PRE inserts `reg = expr` and nothing more, so the instructions accepted are
// the ones `mayWriteReg` knows write their first operand — the data-processing ops and the single
// loads — less the two that read the carry, and one store. Where reload gives PRE's pseudo a stack
// home, its `reg = expr` becomes `rT = expr; str rT, [sp, #k]`: with more values live across the
// dispatch than registers to hold them, agbcc -O2 spills them so (kleod's matching EntityCreate
// keeps four in registers, and one more line puts `str r1, [sp, #0x2c]` in its dispatch; kl2dct's
// EntityCreate stores five). So a word store of a register to a frame word, `str rS, [sp]` or
// `str rS, [sp, #k]`, is admitted, and lowered in the kept block as the store any other block makes
// to that word: the frame's own reading (its slots, its outgoing-argument blocks) judges it as it
// does every other. Anything else refuses:
//   - a store but that one: a byte or halfword store, a store through any base but sp or with a
//     register offset (`frameHomeStoreRefusal`), and a store of a register the idiom wrote, which
//     would store the value from before the dispatch (below);
//   - a call, a transfer, a flag READ (`adc`/`sbc`), or any other mnemonic;
//   - a write to the loaded target (it is what `mov pc` jumps through), or to sp/pc/lr. A write to
//     the scrutinee is admitted: the switch does not read it after the extras, and the case blocks
//     read what the extras left there on the hardware too. lr is refused as the register a case's
//     `bx lr` returns through: a write to it here makes that `bx lr` a jump, which only the return
//     proof (`refuseReturnsNotThroughCallersLr`) would otherwise have to catch. PRE never inserts
//     an lr write, so the refusal costs no compiled dispatch;
//   - a read of a register the idiom wrote (index, table pointer, target) before an extra rewrote it:
//     the idiom is not lifted, so such a read would see the value from before the dispatch.
// The reason is returned so the decline can name it (`readThumbText`'s indirect-jump refusal).
const READS_CARRY = /^(?:adc|sbc)s?$/;
/** Besides a load (`SINGLE_LOAD`), the forms that write their destination without reading it. */
const DEST_ONLY = /^(?:mov|mvn|neg)s?$/;
function dispatchExtraRefusal(
  extras: readonly Instr[],
  targetReg: string,
  idiomRegs: readonly string[],
): string | null {
  const stale = new Set(idiomRegs);
  for (const ins of extras) {
    const mn = ins.mnemonic;
    const say = `'${mn} ${ins.ops.join(', ')}'`;
    if (mn === 'str') {
      const refusal = frameHomeStoreRefusal(ins, say, stale);
      if (refusal !== null) {
        return refusal;
      }
      continue;
    }
    if (!(SINGLE_LOAD.test(mn) || WRITES_OPERAND_0.test(mn)) || READS_CARRY.test(mn) || ins.ops.length < 2) {
      return `${say} is not a register computation, a load or a store to a frame word`;
    }
    const dest = ins.ops[0];
    if ([targetReg, 'sp', 'r13', 'pc', 'r15', 'lr', 'r14'].includes(dest)) {
      return `${say} writes the register the dispatch needs, '${dest}'`;
    }
    const reads = ins.ops.length > 2 || SINGLE_LOAD.test(mn) || DEST_ONLY.test(mn) ? ins.ops.slice(1) : ins.ops;
    const read = [...stale].find((r) => mentionsReg({ ops: reads }, r));
    if (read !== undefined) {
      return `${say} reads '${read}', which the unlifted dispatch idiom wrote`;
    }
    stale.delete(dest);
  }
  return null;
}

/** Why a dispatch's `str` is not the stack-home store of a PRE value ({@link dispatchExtraRefusal}),
 *  or null where it is: a word store of a register no unlifted idiom write left stale (nor sp, pc
 *  or lr) to `[sp]` or `[sp, #k]`. */
function frameHomeStoreRefusal(ins: Instr, say: string, stale: ReadonlySet<string>): string | null {
  const [src, at] = ins.ops;
  const { base, regOff } = ins.ops.length === 2 && at !== undefined ? parseAddr(at) : { base: '', regOff: '' };
  if (!isSpReg(base) || regOff !== undefined) {
    return `${say} is not a register computation, a load or a store to a frame word`;
  }
  if (stale.has(src)) {
    return `${say} reads '${src}', which the unlifted dispatch idiom wrote`;
  }
  if (isSpReg(src) || ['pc', 'r15', 'lr', 'r14'].includes(src)) {
    return `${say} is not a register computation, a load or a store to a frame word`;
  }
  return null;
}

/** Lift decoded asm → an L1 Fn with block-argument SSA. `prototypes` supplies each callee's
 *  declared parameter count (from the project's headers); it is authoritative for recovering
 *  how many argument registers a `bl` passes (falling back to a heuristic when absent).
 *
 *  AT MOST TWICE. The frame-object audit runs over the finished IR, and where a device may read
 *  the frame, or a callee write it, without bound it answers with the bytes to keep in memory
 *  rather than a refusal (`FrameObjectRelift`). Which `[sp,#k]` words are SSA slots is decided
 *  while the blocks are filled, so the answer is taken by lifting again with those words routed
 *  through `laddr`; the second audit judges them as one object, and refuses rather than asking
 *  again. */
export function lift(
  name: string,
  asm: string,
  target: TargetDescription,
  prototypes: Prototypes = {},
  asmData?: AsmData,
  symbols?: SymbolMap,
  context?: ContextGlobals,
  options: LiftOptions = {},
): Fn {
  return liftWithRelift(name, (oneObject, homesReleased) =>
    liftOnce(name, asm, target, prototypes, asmData, symbols, context, oneObject, homesReleased, options),
  );
}

/** ONE LIFT, AS STAGES RUN IN THEIR REFUSAL ORDER: every stage before the fill (`thumbFillOf`: the
 *  text, the CFG, the target's scratch registers, each callee's declaration, the frame and the SSA
 *  builder), then every block filled in order (`fillThumbBlock`), the word returns judged
 *  (`thumbPairs`), then the end every frontend shares (frontend/finish.ts `finishLift`): the
 *  frame-object audit, the device pin and the struct-return destinations. Each stage reads the records of the stages before it; the fill reads
 *  them as one record (`ThumbFill`). What the fill writes as it goes is named state: the slot
 *  offsets it keyed and the captures it moved (`ThumbFrameUses`), which the audit reads; the 64-bit
 *  pairs it built (`ThumbPairs`); and the flags each block leaves (`ThumbFlagCarry`), which a later
 *  block inherits. */
function liftOnce(
  name: string,
  asm: string,
  target: TargetDescription,
  prototypes: Prototypes,
  _asmData: AsmData | undefined,
  symbols: SymbolMap | undefined,
  context: ContextGlobals | undefined,
  oneObject: FrameRange | undefined,
  homesReleased: boolean,
  options: Pick<
    LiftOptions,
    | 'contextOwnWords'
    | 'contextOwnProto'
    | 'ownMemoryReturn'
    | 'calleeBody'
    | 'stackSized'
    | 'exactBodyRead'
    | 'entryReadCalls'
    | 'asmIncludes'
  >,
): Fn | FrameObjectRelift {
  const fill = thumbFillOf(name, asm, target, prototypes, symbols, context, oneObject, options, homesReleased);
  const { cfg, frame, ssa, pairs, statics } = fill;
  const { irBlocks } = ssa;

  // --- fill each block in order, sealing blocks as their predecessors complete ---
  cfg.asmBlocks.forEach((ab, bi) => {
    fillThumbBlock(fill, ab, bi);
    ssa.markFilled(bi);
  });
  refuseStaleIdiomReads(
    name,
    irBlocks,
    fill.staleIdiomValues,
    ssa,
    prototypes[name] ?? options.contextOwnProto?.proto,
    (m) => {
      throw new FrontendUnsupportedError(m);
    },
    fill.calls,
    declaresVoidReturn(prototypes[name]),
  );
  // After the fill, so a block's own refusal (the frame's, the operands') keeps its place in the
  // refusal order: the proof reads only the text and the CFG, and changes nothing.
  refuseReturnsNotThroughCallersLr(name, cfg);
  // The fill reads a `pop` as transparent, so a callee-saved register one fills with another
  // register's word is a write no op shows: refused here, after the return proof, which judges the
  // same words for lr and has its own answer for a pop that takes lr's.
  const [foreign] = fill.poppedForeign;
  if (foreign !== undefined) {
    const [reg, at] = foreign;
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${at.mnemonic} ${at.ops.join(', ')}' loads a word that is not ${reg}'s own save ` +
        `into callee-saved ${reg}, and ${reg} reaches a return so, unrestored — the caller sees the write, which ` +
        'no C statement spells',
    );
  }

  pairs.refuseWordReturns();
  // An argument register by its place in `argRegs`, an incoming stack word by its index after them.
  // One word per argument, which is what this frontend assumes everywhere: an 8-byte argument,
  // which AAPCS may align into r1 or straddle across r3 and the stack, would break the index-slot
  // correspondence, and recovering one is its own capability.
  const argSlots = stackArgSlots(registerArgSlots(target.argRegs), target.argRegs);
  mintArgSlotHoles(ssa, cfg.preds[0].length > 0, argSlots);
  ssa.finish();
  // A scratch register a `pop` fills with another word is a copy the fill never makes: `push {r1};
  // pop {r0}; bx lr` returns a1, and read by name it would lift `return a0`. Asked after the SSA's own
  // refusals, which name a register misused across its save before the copy that misuse makes. A
  // return hands r0 back unless the function's own declaration says it returns nothing.
  const declaredVoid = (prototypes[name] ?? options.contextOwnProto?.proto)?.returnsVoid === true;
  const [copy] = [...fill.poppedCopies, ...(declaredVoid ? [] : fill.poppedReturns)];
  if (copy !== undefined) {
    const [reg, at] = copy;
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${at.mnemonic} ${at.ops.join(', ')}' loads a word that is not ${reg}'s own ` +
        `into ${reg}, which is then used as a value — a pop is read as restoring each register it names, ` +
        'so the copy it makes is not modelled',
    );
  }

  return finishLift({
    name,
    target,
    ssa,
    own: prototypes[name],
    calls: fill.calls,
    symbols,
    context,
    oneObject,
    entryHasPreds: cfg.preds[0].length > 0,
    argSlots,
    // AAPCS hands a struct over in argument words, and returns one through a hidden pointer in r0
    // (`THUMB_CALL_LOWERING.memoryReturn`).
    foldsByValueArgs: true,
    memoryReturn: true,
    // Thumb measures a frame for every function (`thumbFillOf`), and audits it.
    frame: () => ({
      ...frame.partition,
      usedSlotOffsets: fill.frameUses.usedSlotOffsets,
      loadedWords: frame.loadedWords,
      capturedObjectIsTheWholeFrame: frame.capturedObjectIsTheWholeFrame,
      escapesReliedOn: frame.escapesReliedOn,
      movedCaptures: fill.frameUses.movedCaptures,
      releasableHomes: frame.releasableHomes,
    }),
    auditReadsSymbols: true,
    deadReads: () => ({ atWordReturn: pairs.unreadHigh, compared: fill.flags.compared }),
    statics,
  });
}

/** THE TEXT A LIFT READS: the decoded blocks with every recovered jump table's dispatch elided
 *  (or, where it carries code of its own, cut down to that code), and the data its pool loads
 *  read. Every control transfer the CFG cannot model is refused by the time this exists. */
interface ThumbText {
  /** The blocks the CFG is built from — read by `thumbCfg` alone; every later stage indexes
   *  `ThumbCfg.asmBlocks`. */
  readonly blocks: readonly AsmBlock[];
  /** A recovered jump table, by the block that emits its switch: the bounds block, or a kept
   *  dispatch block. */
  readonly tables: ReadonlyMap<AsmBlock, JumpTable>;
  readonly dataWords: ReadonlyMap<string, string[]>;
  readonly nonWordData: ReadonlyMap<string, string>;
  /** Whether THIS asm preserves symbol names in its literal pools — the witness the numeric-pool
   *  naming veto needs (see poolNamesASymbol). */
  readonly poolNamesSymbols: boolean;
}

// One spelling per register for the return proof below, which tracks registers by identity:
// `r14` and `lr` are one register, and so are `ip` and `r12`.
const REG_ALIAS: Readonly<Record<string, string>> = {
  sp: 'r13',
  lr: 'r14',
  pc: 'r15',
  sb: 'r9',
  sl: 'r10',
  fp: 'r11',
  ip: 'r12',
};
const canonReg = (r: string): string | null => {
  const t = r.replace(/!$/, '');
  return /^r(\d|1[0-5])$/.test(t) ? t : (REG_ALIAS[t] ?? null);
};
const regIndex = (r: string): number => Number(r.slice(1));
/** A push/pop/ldm list in the order the machine moves it, canonical names (`canonReg`): by register
 *  number, lowest address first. Null where a name is not a register. */
const byRegNumber = (list: readonly string[]): string[] | null => {
  const regs = list.map(canonReg);
  return regs.some((r) => r === null) ? null : (regs as string[]).sort((x, y) => regIndex(x) - regIndex(y));
};
// Registers `ins` may write, besides sp and besides a `pop`'s list (the proof reads both itself).
// OVER-approximate: naming a register here that the instruction does not write costs a decline,
// and missing one costs a wrong return. 'all' for a call, and for anything this cannot read.
const NO_REG_WRITE: ReadonlySet<string> = new Set([
  'str',
  'strb',
  'strh',
  'push',
  'cmp',
  'cmn',
  'tst',
  'nop',
  'b',
  'bx',
]);
function regWritesOf(ins: Instr): readonly string[] | 'all' {
  const mn = ins.mnemonic;
  if (NO_REG_WRITE.has(mn) || COND_OPCODE[mn]) {
    return [];
  }
  if (mn === 'bl' || mn === 'blx' || mn === 'swi') {
    return 'all';
  }
  if (/^(ldm|stm)/.test(mn)) {
    const base = canonReg(ins.ops[0] ?? '');
    const list = /^ldm/.test(mn) ? regListOf(ins.ops.slice(1)) : [];
    if (base === null || list === null) {
      return 'all';
    }
    const listed = list.map(canonReg);
    return listed.some((r) => r === null) ? 'all' : [base, ...(listed as string[])];
  }
  const dest = canonReg(ins.ops[0] ?? '');
  return dest === null ? 'all' : [dest];
}

/** What the return proof knows at one point of the function: the frame depth `makeFrameWalk`
 *  measures, which word of the frame holds the caller's lr (`slot`, as the depth at which it sits:
 *  the word at entry sp − slot), and which registers hold it. */
interface LrState {
  readonly depth: number | null;
  readonly slot: number | null;
  readonly regs: ReadonlySet<string>;
}

/** EVERY RETURN OF THIS FUNCTION RETURNS THROUGH THE CALLER'S lr, or the lift declines.
 *
 *  `classifyXfer` reads `bx rN`, `pop {…, pc}` and `mov pc, lr` as returns from the instruction
 *  alone, and each is one only when the word it transfers to is the lr this function was called
 *  with: in lr itself, in the frame word the prologue's `push` saved it to, or in a register a
 *  `pop` loaded from that word. Which word a `pop` reads is a question about the FRAME, not about
 *  register names — a `pop` fills its list in register-number order from the lowest address up —
 *  so this walks the frame (`makeFrameWalk`) over the CFG and tracks where the caller's lr is:
 *    • a `push` that saves a register holding it records the word it went to;
 *    • a `pop` whose k-th register (by number) reads that word puts it in that register, and every
 *      other register it fills loses it;
 *    • the word stops holding it when sp rises past it (a `pop` or `add sp` releases it), a
 *      `str` through sp overwrites it, or the depth stops being one number;
 *    • a register stops holding it when anything writes the register (a call writes them all);
 *      a `mov` copies it.
 *  Paths meet by agreement: a depth or a word the predecessors disagree on is unknown, and a
 *  register holds lr only if it does on every path in.
 *
 *  So `push {r4, lr}; pop {r0}; bx r0` (the saved r4), `push {lr}; sub sp, #8; pop {r1}; bx r1` (a
 *  local), `pop {r4, r1}` after `push {r4, lr}` (r1 is filled first, from r4's word) and
 *  `mov r0, #7; bx r3` all decline, where agbcc's `pop {r4}; pop {r0}; bx r0` and its variadic
 *  `push {r0-r3}; push {lr}; … pop {r3}; add sp, sp, #0x10; bx r3` are returns. It is also what the
 *  far-jump relay's lowering needs and does not itself prove (`lowerFarJumpRelays`): with every
 *  return reading the CALLER's lr, the lr a relay writes cannot be what a return jumps to.
 *
 *  `bx lr` and `mov pc, lr` are asked the same question: lr itself must still hold the caller's lr,
 *  so an instruction that writes lr by name before one (`mov lr, r4`, `pop {lr}`, `ldr lr, …`)
 *  declines. Read by the register's name instead, `push {r4, lr}; ldr r4, =g; mov lr, r4; pop {r4};
 *  bx lr` — a tail jump to g with every argument register live — would lift as a return, and a
 *  caller whose call to it no declaration lays out would take that lift's one parameter as the
 *  callee's whole arity (frontend/callee-body.ts). A compiler returns through the word it saved lr in, so no
 *  compiled function reaches the refusal.
 *
 *  NOT ASKED: a CALL's write of lr. `bl g; bx lr` returns to the instruction after the call on the
 *  hardware, and lifts as `g(); return;`. No compiler emits it (one saves lr before it calls), and
 *  many call tests' fixtures are written so, so a call leaves lr held. The far-jump relay leans on
 *  neither: its lowering declines any function in which an instruction other than the entry `push`
 *  names lr.
 *
 *  Blocks no path from the entry reaches are not asked: they never run.
 *
 *  …AND sp NEVER RISES ABOVE ITS VALUE AT ENTRY, off the same walk: a `pop`, an `ldmia sp!` or an
 *  `add sp, #k` that leaves the depth below 0, or runs where it is not one number, declines. Above
 *  the entry sp is the caller's outgoing stack area, which a body reads only through the stack
 *  parameters `argIndex` mints (`Frontend.liftsIncomingStackAsParams`): `pop {r0}; sub sp, #4; bx
 *  lr` returns its incoming stack word 0, and would lift as `return a0;`. No compiler releases more
 *  than its prologue reserved. */
function refuseReturnsNotThroughCallersLr(name: string, cfg: ThumbCfg): void {
  const { asmBlocks, succs, entryReachable } = cfg;
  const LR = 'r14';
  const join = (a: LrState, b: LrState): LrState => {
    const depth = a.depth !== null && a.depth === b.depth ? a.depth : null;
    return {
      depth,
      slot: depth !== null && a.slot !== null && a.slot === b.slot ? a.slot : null,
      regs: new Set([...a.regs].filter((r) => b.regs.has(r))),
    };
  };
  const same = (a: LrState, b: LrState) =>
    a.depth === b.depth && a.slot === b.slot && a.regs.size === b.regs.size && [...a.regs].every((r) => b.regs.has(r));
  const refuse = (ins: Instr): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': indirect/computed jump '${ins.mnemonic} ${ins.ops.join(', ')}' is not a return ` +
        `through the caller's lr — on some path what it jumps to is not lr, nor the frame word the prologue ` +
        `saved lr in — jump tables / computed gotos / register tail calls not supported`,
    );
  };

  const refuseAboveEntry = (ins: Instr): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${ins.mnemonic} ${ins.ops.join(', ')}' may raise sp above its value at entry, ` +
        `into the caller's outgoing stack arguments, which only a parameter may read`,
    );
  };

  // Run one block from its in-state, asking each return as it is reached; the out-state.
  const run = (b: number, inState: LrState): LrState => {
    const walk = makeFrameWalk({ argRegs: [], start: inState.depth });
    let slot = inState.slot;
    const regs = new Set(inState.regs);
    for (const ins of asmBlocks[b].instrs) {
      const mn = ins.mnemonic;
      const depth = walk.depthNow();
      const xfer = classifyXfer(ins);
      const isPop =
        mn === 'pop' || ((mn === 'ldmia' || mn === 'ldmfd') && isSpReg((ins.ops[0] ?? '').replace(/!$/, '')));
      if (isPop) {
        const list = byRegNumber(regListOf(mn === 'pop' ? ins.ops : ins.ops.slice(1)) ?? []);
        if (list === null || list.length === 0) {
          if (xfer === 'return') {
            refuse(ins);
          }
          regs.clear();
        } else {
          list.forEach((r, k) => {
            if (depth !== null && slot !== null && depth - 4 * k === slot) {
              regs.add(r);
            } else {
              regs.delete(r);
            }
          });
          if (xfer === 'return' && !regs.has('r15')) {
            refuse(ins); // `pop {…, pc}` that does not load pc from the saved lr's word
          }
        }
      } else if (xfer === 'return') {
        // `bx rN`, `bx lr` and `mov pc, lr` alike: the register must still hold the caller's lr.
        const via = canonReg(mn === 'bx' ? (ins.ops[0] ?? '') : (ins.ops[1] ?? ''));
        if (via === null || !regs.has(via)) {
          refuse(ins);
        }
      } else if (mn === 'push') {
        const list = byRegNumber(regListOf(ins.ops) ?? []);
        const k = list?.findIndex((r) => regs.has(r)) ?? -1;
        if (list !== null && k >= 0 && depth !== null) {
          slot = depth + 4 * list.length - 4 * k;
        }
      } else if (/^str[bh]?$/.test(mn)) {
        const { base, off, regOff } = parseAddr(ins.ops[1] ?? '');
        if (isSpReg(base) && slot !== null) {
          const width = mn === 'strb' ? 1 : mn === 'strh' ? 2 : 4;
          const at = depth === null || regOff !== undefined ? null : depth - off; // the word's depth
          if (at === null || (at - width < slot && at > slot - 4)) {
            slot = null;
          }
        }
      } else if (!isSpReg(ins.ops[0])) {
        const writes = regWritesOf(ins);
        if (writes === 'all') {
          // a call's own write of lr is not asked (see the doc comment)
          const kept = /^(bl|blx|swi)$/.test(mn) && regs.has(LR);
          regs.clear();
          if (kept) {
            regs.add(LR);
          }
        } else {
          const src = /^movs?$/.test(mn) ? canonReg(ins.ops[1] ?? '') : null;
          const copies = src !== null && regs.has(src);
          writes.forEach((r) => regs.delete(r));
          if (copies) {
            regs.add(writes[0]);
          }
        }
      }
      walk.step(ins);
      const after = walk.depthNow();
      if ((isPop || (spAdjust(ins) ?? 0) > 0) && (depth === null || after === null || after < 0)) {
        refuseAboveEntry(ins);
      }
      if (slot !== null && (after === null || slot > after)) {
        slot = null; // released, or the frame is no longer one number
      }
    }
    return { depth: walk.depthNow(), slot, regs };
  };

  const inStates = new Map<number, LrState>([[0, { depth: 0, slot: null, regs: new Set([LR]) }]]);
  const work = [0];
  while (work.length > 0) {
    const b = work.pop()!;
    const out = run(b, inStates.get(b)!);
    for (const s of succs[b]) {
      if (!entryReachable.has(s)) {
        continue;
      }
      const prev = inStates.get(s);
      const next = prev === undefined ? out : join(prev, out);
      if (prev === undefined || !same(prev, next)) {
        inStates.set(s, next);
        work.push(s);
      }
    }
  }
}

/** How a relay candidate is named in a decline: a marked one by the compiler's word for it, an
 *  unmarked one by what it is and the open question about it — nothing says whether it is a long
 *  branch or a call to a local thunk, and a decline means the lowering could not settle that. */
const sayRelay = (ins: Instr) =>
  `'${ins.asWritten ?? ins.mnemonic} ${ins.ops.join(', ')}' ` +
  (ins.farJump === 'marked'
    ? '(a far-jump relay)'
    : '(a `bl` to a label inside this function — a long branch or a call to a local thunk, ' +
      'read as a branch only where the lr it writes is never read)');

/** Lower every relay candidate (`Instr.farJump`) in the selected function to the `b .Lx` it stands
 *  for, in place, or decline. A candidate is a `bl` agbcc marked as its far jump (`bl .Lx @far jump`,
 *  `compilerBehaviors.farJumpRelay`), or an unmarked `bl` to a code label of this function's text
 *  that no declaration makes a function (`withRelayCandidates`) — the far jump as a disassembly
 *  spells it, with no comment, and also the call to a locally-defined thunk (pokeemerald m4a_1.s's
 *  `bl call_r3` … `call_r3: bx r3`, ARMv4T's stand-in for the `blx rN` it has no encoding for).
 *
 *  The two readings are not told apart here, and need not be: a `bl` and a `b` to one label differ
 *  in one effect, the lr the `bl` writes, so lowering is sound exactly when nothing can observe that
 *  lr — and then the machine runs the `bl` as the `b`, whatever its author meant. That is checked on
 *  the function's own text, not assumed from agbcc's habit (thumb.c `far_jump_used_p` makes it push
 *  lr in any function with a far jump, which is why every compiled relay passes):
 *    • the entry block saves lr with a `push`, and no branch of this function names the entry
 *      label, so that push runs once, before any relay, and saves the CALLER's lr. A recovered
 *      jump table is the other way back to the entry, and `readThumbText` asks that once the
 *      tables exist (`relayed`). A `.word` naming the entry is not one: `dataWords` is the whole
 *      file's, and a function stored as a callback in another function's pool is a pointer;
 *    • no other instruction of the function names lr at all — no `bx lr`, no `mov pc, lr`, no
 *      `mov rX, lr`, no second `push`. So the lr the relay writes never reaches a register, and no
 *      code can return to it: `b` dropping that write is unobservable.
 *  That every RETURN jumps through the caller's lr — not through a word the relay's lr could have
 *  reached, nor through a saved callee register — is the other half of the argument, and it is
 *  asked of every Thumb function once the CFG exists (`refuseReturnsNotThroughCallersLr`), where
 *  the frame walk says which word each `pop` reads. A thunk fails one half or the other: `bx lr`
 *  and `push {lr}` name lr, and a thunk's `bx r3` is a return that does not go through the
 *  caller's lr. (The real m4a functions, pokeemerald `MPlayMain` and sa3 `MP2KPlayerMain`, push lr
 *  only after an early `bx lr`, so they fail the entry-push condition first.) One that leaves the
 *  function (`b ext`) declines as any branch out of it does.
 *
 *  What the mark adds is the compiler's word that the `bl` is its relay, so a marked `bl` that does
 *  not target a code label of THIS function — agbcc only relays within one — is not its relay, and
 *  declines. That is the one outcome the mark decides: an unmarked `bl` to such a label is not a
 *  candidate (`withRelayCandidates` takes only this function's code labels), and keeps the call
 *  reading every `bl` has. */
function lowerFarJumpRelays(name: string, blocks: readonly AsmBlock[], funcLabels: ReadonlySet<string>): Instr | null {
  const instrs = blocks.flatMap((b) => b.instrs);
  const relays = instrs.filter((ins) => ins.farJump);
  if (relays.length === 0) {
    return null;
  }
  const blockLabels = new Set(blocks.map((b) => b.label));
  const refuse = (ins: Instr, why: string) => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ${sayRelay(ins)} ${why} — lowering it to a branch would drop the lr write a \`bl\` makes`,
    );
  };
  for (const relay of relays) {
    const target = relay.ops[0];
    if (!blockLabels.has(target) || funcLabels.has(target)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': ${sayRelay(relay)} does not target a code label of this function`,
      );
    }
  }
  const namesLr = (ins: Instr) => mentionsReg(ins, 'lr') || mentionsReg(ins, 'r14');
  const entry = blocks[0];
  const save = entry?.instrs.find(namesLr);
  if (!save || save.mnemonic !== 'push' || !(regListOf(save.ops) ?? []).some((r) => r === 'lr' || r === 'r14')) {
    refuse(relays[0], 'is in a function whose entry block does not save lr with a `push`');
  }
  if (instrs.some((ins) => classifyXfer(ins) !== null && ins.ops.includes(entry.label))) {
    refuse(relays[0], `is in a function that branches back to its entry '${entry.label}', past the lr save`);
  }
  const reader = instrs.find((ins) => ins !== save && namesLr(ins));
  if (reader) {
    refuse(relays[0], `is in a function that names lr after saving it ('${reader.mnemonic} ${reader.ops.join(', ')}')`);
  }
  for (const relay of relays) {
    relay.mnemonic = 'b';
    relay.asWritten = 'bl';
  }
  return relays[0];
}

/** `farJumpMark` is the target's `compilerBehaviors.farJumpRelay` comment; absent, no comment marks
 *  a `bl`, and a relay is read by its shape alone (`withRelayCandidates`). */
function readThumbText(
  name: string,
  asm: string,
  farJumpMark?: RegExp,
  includes?: ReadonlyMap<string, string>,
): ThumbText {
  assertInputFormat('thumb', 'gnu-as', asm);
  const { blocks: rawBlocks, dataWords, nonWordData, funcLabels, aliasOf } = decode(name, asm, farJumpMark, includes);
  // Everything below keys a register by its spelling, so a function that writes one two ways
  // (`sl` and `r10`) is read in one of them.
  unifyRegisterSpellings(
    rawBlocks.flatMap((b) => b.instrs),
    ARM_REGISTER_ALIASES,
  );
  // Before anything below reads a `b`: the jump-table recovery counts branch references, and a
  // relay is one.
  const relayed = lowerFarJumpRelays(name, rawBlocks, funcLabels);
  refuseUnreadableImmediates(
    name,
    rawBlocks.flatMap((b) => b.instrs),
  );

  // Regime B: recover agbcc jump tables. A dispatch block (`mov pc, rN`) plus its bounds
  // predecessor (`cmp; bhi DEF`) collapse into a `switch_br` emitted from the BOUNDS block; the
  // dispatch block is ELIDED from the CFG — or kept, when it carries code (below). A `mov pc` that
  // is NOT a recognised table falls through to the loud-fail below.
  const blockLabels = new Set(rawBlocks.map((b) => b.label));
  const poolNamesSymbols = poolNamesASymbol(dataWords, nonWordData, blockLabels);
  // Any label referenced as a branch target (so we can tell if an elided dispatch block has a SECOND
  // predecessor — a `b disp` from elsewhere — which would dangle after elision; decline if so).
  // How many branches name each label — not just whether any does, because the long-jump bounds
  // form legitimately branches to its own dispatch block exactly once.
  const branchRefs = new Map<string, number>();
  for (const b of rawBlocks) {
    for (const ins of b.instrs) {
      if ((ins.mnemonic === 'b' || COND_OPCODE[ins.mnemonic]) && ins.ops.length) {
        const t = ins.ops[ins.ops.length - 1];
        branchRefs.set(t, (branchRefs.get(t) ?? 0) + 1);
      }
    }
  }
  const tables = new Map<AsmBlock, JumpTable>(); // the block emitting the switch → recovered table
  const elided = new Set<AsmBlock>(); // dispatch blocks removed from the CFG
  const relays = new Set<AsmBlock>(); // long-jump `b DEF` blocks removed with an elided dispatch
  // A dispatch carrying code of its own (`JumpTable.extras`) is not elided: it stays as the block the
  // bounds test leads to, holding only that code, and the switch is emitted from it. The bounds test
  // and the long-jump `b DEF` keep their ordinary edges, so the code runs on the dispatched path and
  // on no other.
  const kept = new Map<AsmBlock, AsmBlock>();
  const keepDispatch = (d: AsmBlock, jt: JumpTable): boolean => {
    if (jt.extras.length === 0) {
      return false;
    }
    const own = { ...d, instrs: jt.extras };
    kept.set(d, own);
    tables.set(own, jt);
    return true;
  };
  // Why a dispatch's table was recognised and then refused, for the indirect-jump decline below.
  const tableRefusals = new Map<AsmBlock, string>();
  rawBlocks.forEach((d, i) => {
    const last = d.instrs[d.instrs.length - 1];
    if (!last || last.mnemonic !== 'mov' || last.ops[0] !== 'pc' || last.ops[1] === 'lr') {
      return;
    }
    const refs = branchRefs.get(d.label) ?? 0;
    const prev = rawBlocks[i - 1];
    // Direct form: the dispatch is reached ONLY by falling through from its bounds predecessor. A
    // `b disp` from anywhere else would leave a dangling edge after elision, so decline (→ loud-fail).
    if (prev && refs === 0) {
      const jt = recoverJumpTable(prev, d, dataWords, nonWordData, blockLabels, aliasOf, (why) =>
        tableRefusals.set(d, why),
      );
      if (jt && keepDispatch(d, jt)) {
        return;
      }
      if (jt) {
        tables.set(prev, jt);
        elided.add(d);
        return;
      }
    }
    // Long-jump form: `bounds` (cmp; bls DISP), then a lone `b DEF` block, then the dispatch. The
    // dispatch is entered by exactly that one `bls` and nothing else. When the dispatch is elided,
    // the `b DEF` block — named by no branch, so unreachable once the bounds block dispatches — is
    // elided WITH it unless a table entry names it. Leaving an unreachable one would make it a
    // parameterless predecessor of the default block, and wiring a phi through it fabricates an
    // entry parameter (the phantom-param miscompile). A kept dispatch keeps it as the bounds test's
    // fall-through.
    const boundsB = rawBlocks[i - 2];
    const prevNamed = prev ? (branchRefs.get(prev.label) ?? 0) > 0 : false;
    if (refs === 1 && prev && boundsB && !prevNamed && prev.instrs.length === 1 && prev.instrs[0].mnemonic === 'b') {
      const jt = recoverJumpTable(
        boundsB,
        d,
        dataWords,
        nonWordData,
        blockLabels,
        aliasOf,
        (why) => tableRefusals.set(d, why),
        prev.instrs[0].ops[0],
      );
      if (jt && !keepDispatch(d, jt)) {
        tables.set(boundsB, jt);
        elided.add(d);
        relays.add(prev);
      }
    }
  });
  // A table entry naming a relay is an edge to the default through it, so that relay stays: it is
  // reachable, and the kept form's relay is the same block.
  const named = new Set([...tables.values()].flatMap((t) => [...t.caseLabels, t.defaultLabel]));
  const asmBlocks = rawBlocks
    .filter((b) => !elided.has(b) && !(relays.has(b) && !named.has(b.label)))
    .map((b) => kept.get(b) ?? b);
  // The branch counts above vouch that a recovered dispatch is entered only from its bounds test, but
  // a TABLE entry is an edge too, and no table existed while they were counted — the rule MIPS and
  // PowerPC check on their built CFG (jump-table.ts `refuseReachableDispatch`). An entry naming a
  // dispatch block jumps through the code address the idiom loaded; a kept dispatch would instead
  // switch again on the unscaled scrutinee, and an elided one names no block at all. Both decline.
  const dispatchLabels = new Set([...elided, ...kept.keys()].map((b) => b.label));
  for (const [at, t] of tables) {
    const entered = [...t.caseLabels, t.defaultLabel].find((l) => dispatchLabels.has(l));
    if (entered !== undefined) {
      const movpc = rawBlocks.find((b) => b.label === entered)!.instrs.at(-1)!;
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': the recovered jump table's '${movpc.mnemonic} ${movpc.ops.join(', ')}' at '${entered}' ` +
          `is still reachable — a case of the table dispatched at '${at.label}' enters its dispatch block past the bounds check`,
      );
    }
  }
  // The far-jump lowering's last question, askable only now: a recovered table dispatching to the
  // entry would re-run the lr save after a relay clobbered lr (see `lowerFarJumpRelays`).
  const entryLabel = rawBlocks[0]?.label;
  if (relayed && [...tables.values()].some((t) => [...t.caseLabels, t.defaultLabel].includes(entryLabel))) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ${sayRelay(relayed)} is in a function ` +
        `whose jump table dispatches back to its entry '${entryLabel}', past the lr save — lowering it to a branch ` +
        `would drop the lr write a \`bl\` makes`,
    );
  }

  // TRUSTWORTHINESS: loud-fail on a control transfer this frontend cannot model, rather than
  // silently dropping it. A computed/loaded PC write (`mov pc, rN`, `ldr pc, …`, `add/sub pc`,
  // `ldmia rN!,{…,pc}` with rN≠sp) is a jump table / computed goto / register tail call — decode
  // ends the block at it, but it has no static successor, so it must be a catchable "out of scope"
  // signal, not a vanished branch. Mirrors MIPS `jr`/PPC `bctr`. (A RECOGNISED jump table's
  // dispatch block is already elided or cut to its extras above, so it is not scanned here.)
  //
  // The same rule for a `blx` whose target is inside this function's own text, and for a `bl` that
  // reached here unlowered. agbcc relays a conditional branch past Thumb's ±256-byte reach through
  // an unconditional one, and past THAT branch's own ±2 KB reach the relay becomes `bl .Lfar` — an
  // intra-function long branch wearing the call mnemonic. Read as a call, the lift emits a call to a
  // block label (`.L3(a0, a1, a2)`): not a branch that vanished but a transfer turned into something
  // that RETURNS, and syntactically not C.
  //
  // Every `bl` to a code label of this function is a relay candidate (`withRelayCandidates`), and
  // `lowerFarJumpRelays` has already lowered it to `b` behind a proof that the lr it writes is never
  // read, or declined. So what is left is a `blx` to such a label — a mode switch into the
  // function's own text, which no compiler emits — or a label that only became a block of this
  // function after decoding read the slice; both decline rather than lift as a call.
  //
  // DECLARED function starts are excluded: a `.thumb_func`/`thumb_func_start` label is a function
  // by declaration, so `bl` to one is a call however the slice came to contain it — the entry
  // itself (recursion), or a sibling a shared-tail slice extends through.
  for (const ab of asmBlocks) {
    for (const ins of ab.instrs) {
      // Asked of the SELECTED function's blocks, not of the file as it is parsed: an upper-case
      // register in some other function's body is not this one's problem.
      const upper = upperCaseRegIn(ins.ops);
      if (upper !== null) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': register '${upper}' in '${ins.mnemonic} ${ins.ops.join(', ')}' is spelled in ` +
            `upper case — this frontend identifies registers by spelling and models the lower-case forms only`,
        );
      }
      if (classifyXfer(ins) === 'indirect') {
        const why = tableRefusals.get(ab);
        const detail =
          why === undefined ? '' : ` — this one is a jump table whose dispatch carries code it refuses: ${why}`;
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': indirect/computed jump '${ins.mnemonic} ${ins.ops.join(', ')}' ` +
            `— jump tables / computed gotos / register tail calls not supported${detail}`,
        );
      }
      const callee = (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') && ins.ops.length === 1 ? ins.ops[0] : undefined;
      if (callee !== undefined && !funcLabels.has(callee) && blockLabels.has(callee)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': '${ins.mnemonic} ${callee}' targets a label inside this function ` +
            `and not a declared function, and is not a relay this frontend lowers to the branch it stands for — ` +
            `read as a call it would return into a block`,
        );
      }
    }
  }
  return { blocks: asmBlocks, tables, dataWords, nonWordData, poolNamesSymbols };
}

/** The control-flow graph every stage after the text indexes. */
interface ThumbCfg {
  /** The blocks lifted, by index: the text's, behind a synthetic preheader where the entry block
   *  is a loop header. */
  readonly asmBlocks: readonly AsmBlock[];
  readonly labelIndex: ReadonlyMap<string, number>;
  /** Each block's predecessors, one entry per edge. */
  readonly preds: number[][];
  /** Each block's successors, `preds` turned around. */
  readonly succs: readonly (readonly number[])[];
  readonly entryReachable: ReadonlySet<number>;
}

function thumbCfg(name: string, blocks: readonly AsmBlock[], tables: ReadonlyMap<AsmBlock, JumpTable>): ThumbCfg {
  // A function whose ENTRY block is itself a loop header (some block branches back to it — the tight
  // `strcpy`/`strlen`/`memset` shape where block 0 IS the loop) has no preheader to carry the
  // incoming argument registers into the header's phis. Braun SSA would then build each loop-carried
  // register's phi from the back-edge ALONE, dropping the entry value → a use-before-def on the
  // header's first op. Insert a synthetic EMPTY preheader that falls through to the old entry: it
  // becomes the true entry (its arg-register reads create the params), and the old header now has a
  // forward predecessor supplying the entry operand of each phi. Guarded on `preds[0]` so ordinary
  // functions (entry not a branch target) are untouched.
  let { labelIndex, preds } = buildCfg(name, blocks, tables);
  let asmBlocks = blocks;
  if (preds[0].length > 0) {
    let ph = '.Lasmlift_preheader';
    while (labelIndex.has(ph)) {
      ph += '_';
    }
    asmBlocks = [{ label: ph, instrs: [] }, ...blocks];
    ({ labelIndex, preds } = buildCfg(name, asmBlocks, tables));
  }

  // ENTRY-REACHABLE BLOCKS. Dead code is not evidence about anything: a reload in a block that
  // never executes is not a read of the slot, and an instruction there is not a fact about the
  // frame this function actually builds. Two frame analyses rest on that, so it is computed once
  // rather than once each — the second one was written without it and a single unreachable
  // `mov r0, sp; bl use` appended to a five-argument forwarder was enough to turn a loud decline
  // into a call with every argument dropped.
  const entryReachable = ((): Set<number> => {
    const live = new Set<number>([0]);
    for (let changed = true; changed;) {
      changed = false;
      for (let b = 0; b < asmBlocks.length; b++) {
        if (!live.has(b) && preds[b].some((q) => live.has(q))) {
          live.add(b);
          changed = true;
        }
      }
    }
    return live;
  })();
  const succs: number[][] = asmBlocks.map(() => []);
  preds.forEach((ps, at) => ps.forEach((p) => succs[p].push(at)));
  return { asmBlocks, labelIndex, preds, succs, entryReachable };
}

// --- CFG (successors per block) as label lists; fallthrough + branch targets (via classifyXfer) ---
function buildCfg(
  name: string,
  blocks: readonly AsmBlock[],
  tables: ReadonlyMap<AsmBlock, JumpTable>,
): { labelIndex: Map<string, number>; preds: number[][] } {
  const labelIndex = new Map<string, number>();
  blocks.forEach((b, i) => labelIndex.set(b.label, i));
  const succLabels: string[][] = blocks.map((b, i) => {
    // The block emitting a recovered table's switch dispatches to its case blocks + default. For a
    // BOUNDS block (the dispatch elided) that replaces its `bhi`/fall-through successors entirely; a
    // kept dispatch block had no static successor of its own.
    const jt = tables.get(b);
    if (jt) {
      return [...jt.caseLabels, jt.defaultLabel];
    }
    const last = b.instrs[b.instrs.length - 1];
    const fall = i + 1 < blocks.length ? blocks[i + 1].label : null;
    const kind = last ? classifyXfer(last) : null;
    if (kind === 'return') {
      return [];
    } // bx lr / pop {…,pc} / mov pc,lr
    if (kind === 'uncond') {
      return [last!.ops[0]];
    } // unconditional
    if (kind === 'cond') {
      return [last!.ops[0], fall!];
    } // taken, fallthrough
    return fall ? [fall] : []; // fallthrough (or non-transfer last op / EMPTY synthetic block)
  });
  const preds: number[][] = blocks.map(() => []);
  // A branch to a label that is not a code block (a data label, or a target outside the sliced
  // function) cannot be modelled — fail loud, mirroring the MIPS/PPC non-block-boundary guards.
  succLabels.forEach((ss, i) =>
    ss.forEach((s) => {
      const ti = labelIndex.get(s);
      if (ti === undefined) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': branch target '${s}' is not a code block in this function (a data label, or outside the sliced function)`,
        );
      }
      preds[ti].push(i);
    }),
  );
  return { labelIndex, preds };
}

/** A `bl` passes a pair in two argument words, a struct-return pointer in r0, and the words past r3
 *  in the outgoing block `analyzeOutgoingArgs` licensed; a call through rN passes r0..r(N-1). */
const THUMB_CALL_LOWERING: CallLowering = {
  pairs: true,
  memoryReturn: true,
  stackArgs: true,
  voidReturn: false,
  argRegisterBoundsArity: true,
};

/** Every fact about the frame the lift reads before it fills a block, measured off the text. */
interface ThumbFrame {
  readonly localArea: number;
  readonly savedRegs: ReadonlySet<string>;
  /** the prologue's `mov rLow, rHi` that only stage a high register for its `push` (see
   *  `prologueSavedRegs`); the fill does not lift them */
  readonly saveCarriers: ReadonlySet<Instr>;
  readonly capturedObjectIsTheWholeFrame: boolean;
  /** the offsets of the escaped frame addresses the outgoing-argument verdict leans on, which the
   *  audit re-proves of the lifted IR; empty where the verdict leans on none */
  readonly escapesReliedOn: ReadonlySet<number>;
  /** the calls that hand out an escape the verdict leans on; empty where it leans on none */
  readonly callsReliedOn: ReadonlySet<Instr>;
  /** the frame offset each instruction leaves a register holding, where `heldFrameWalk` follows it */
  readonly captureOffsetOf: ReadonlyMap<Instr, number>;
  /** at each call, the frame addresses its argument registers may and must hold (`frameAddressesAt`) */
  readonly frameAddressesAtCall: ReadonlyMap<Instr, FrameAddressesAtCall>;
  readonly outgoingArgs: OutgoingArgs<Instr>;
  /** the loaded-word bound both `outgoingArgs` and the frame-object audit take
   *  (`FrameObjectAudit.loadedWords`); absent where the target states no start offset */
  readonly loadedWords: FrameObjectAudit['loadedWords'];
  /** why the word-slot model is off, or null when it is on (`slotModelBlocker`) */
  readonly slotsOffReason: string | null;
  readonly slotsOk: boolean;
  /** the frame depth at every instruction outside the entry block, or null where it is not proven
   *  one number (`frameDepthBlocker`) */
  readonly settledDepth: number | null;
  readonly partition: Readonly<Pick<FrameObjectAudit, 'ownedLocals' | 'declaredLocals'>>;
  isFrameObjectAccess(base: string, off: number, regOff: string | undefined, width: number): boolean;
  isOwnFrameWordSlot(base: string, off: number, regOff: string | undefined, width: number): boolean;
  /** the word slot each narrow reload through a copy of sp reads the low-order part of
   *  (`narrowSlotReloads`), and the copies those reloads consume, which name no object */
  readonly narrowReloadOf: ReadonlyMap<Instr, number>;
  readonly narrowReloadCopies: ReadonlySet<Instr>;
  /** the argument homes whose narrow reloads were kept as captures for the one-object answer alone
   *  (`argumentHomes`), which the audit may ask to release (`FrameObjectAudit.releasableHomes`) */
  readonly releasableHomes: ReadonlySet<number>;
  /** each callee nothing declares whose body's exact stack words (`stackWordsExactOf`) decided this
   *  frame: a staged word past the ones it loads licensed to its call, or a read through an index
   *  before its call cleared */
  readonly exactBodies: ReadonlyMap<string, number>;
}

/** The frame offset of each word of a declared call's outgoing block, or null where it stages none.
 *
 *  WHERE THE BLOCK IS is `compilerBehaviors.stagesOutgoingArgsInFrame`, not an assumption: the area
 *  sits at the bottom of the frame this function reserved because agbcc's thumb.h defines
 *  ACCUMULATE_OUTGOING_ARGS. A compiler that does not claim it stages nothing, and a call past the
 *  registers keeps its refusal.
 *
 *  THE BLOCK IS WORDS: the area holds arguments |argRegs|..n at [sp,#0] upward, one WORD each, and
 *  the lowering maps word k to slot k - |argRegs|. A 64-BIT PARAMETER TAKES THE NEXT TWO ARGUMENT
 *  WORDS WHEREVER THEY FALL, with no even alignment: two registers, r3 and [sp,#0], or two words of
 *  the block. That is agbcc's placement for a `long long` and a `double` alike — FUNCTION_ARG places
 *  by word offset (thumb.h:632), FUNCTION_ARG_PARTIAL_NREGS splits a pair across r3 and the stack
 *  (:636), FUNCTION_ARG_ADVANCE rounds to a word (:647); `test/corpus/agbcc-double-args.s` compiles
 *  all three. `wordsOf` counts the same way, and `lowerCall` reads each word where it falls.
 *
 *  Null for an arity that fits in registers, where there IS no outgoing block. */
function outgoingBlock(widths: readonly number[], target: TargetDescription): number[] | null {
  const words = wordsOf(widths, target) - target.argRegs.length;
  return words > 0 && target.compilerBehaviors.stagesOutgoingArgsInFrame === true
    ? Array.from({ length: words }, (_, i) => 4 * i)
    : null;
}

/** The register a call goes through, or null for one that names its callee: `blx rN` calls the
 *  address in rN, and so does a `bl` to one of the compiler's call thunks (`callThunks`). Undefined
 *  for a call through a register that holds no function's address: `sp`, `lr`, `pc`, or a thunk the
 *  target does not list. */
function calleeRegister(ins: Instr, target: TargetDescription): string | null | undefined {
  const [op] = ins.ops;
  if (ins.mnemonic === 'blx' && op !== undefined && REG_SPELLINGS.test(op)) {
    return /^r[0-7]$/.test(op) || HIGH_REGS.has(op) ? op : undefined;
  }
  const thunks = target.compilerBehaviors.callThunks;
  if (ins.mnemonic !== 'bl' || thunks === undefined || op === undefined || !op.startsWith(thunks.prefix)) {
    return null;
  }
  const r = op.slice(thunks.prefix.length);
  return thunks.regs.includes(r) ? r : undefined;
}

function measureThumbFrame({
  name,
  target,
  cfg: { asmBlocks, preds, succs, entryReachable },
  calls,
  oneObject,
  homesReleased = false,
  own,
  dropsVoidReturn,
  stackWordsOf,
  stackWordsExactOf,
}: {
  name: string;
  target: TargetDescription;
  cfg: ThumbCfg;
  calls: CallDeclarations;
  oneObject: FrameRange | undefined;
  /** whether a first audit released the argument homes to the slot model (`releasableHomes`) */
  homesReleased?: boolean;
  /** the function's own declaration (`ownDeclarationOf`), read only where it `proves` */
  own: OwnDeclaration | undefined;
  /** whether the lift's `ret` reads nothing: a STATED void entry (`prototypes[name]`), the one
   *  pipeline.ts `raiseRecovered` drops ret operands for. The context's own entry, proving or not,
   *  leaves the operand in place. */
  dropsVoidReturn: boolean;
  /** the incoming stack words a callee nothing declares loads, off its own body
   *  (`LiftOptions.calleeBody`'s `stackWords`): the outgoing-argument analysis's `bodyReads`, which
   *  asks it only where the code stages a block */
  stackWordsOf?: CalleeStackWords;
  /** …and the incoming stack words its body reads with none past them (`LiftOptions.calleeBody`'s
   *  `stackWordsExact`): the analysis's `bodyReadsExact` */
  stackWordsExactOf?: CalleeStackWordsExact;
}): ThumbFrame {
  // THE FRAME BASE PASSED TO A CALLEE. What this computes is exactly what its name says and nothing
  // more: somewhere in entry-reachable code a bare `mov rD, sp` copies the frame base into a
  // register that is still an ARGUMENT register at a `bl`. It is a fact about a REGISTER, not about
  // the frame's layout — an earlier cut of this treated it as proof that "[sp,#0] is an addressable
  // local", and agbcc falsified that outright. The layout question is settled by the gate this
  // feeds (`capturedObjectIsTheWholeFrame`, below `localArea`), not here.
  //
  // ARGUMENT registers only: the frame base merely live across a call is not evidence that it was
  // passed to one, and for `blx rN` the TARGET register is not an argument either. Which registers
  // a call reads, and which stores send a word outside the frame, are ONE rule for every escape
  // this function asks about — `frameAddressReceivers` — so the three walks that ask differ only
  // in the kill rule, and `heldFrameWalk` says why that one differs.
  const frameAddressesAtStore = frameAddressesAt(asmBlocks, preds, entryReachable, calls.callClobbers, {
    at: (ins) => ins.mnemonic === 'str',
    indexSums: false,
  });
  const handedOutRegs = (ins: Instr): readonly string[] =>
    frameAddressReceivers(ins, target, calls, frameAddressesAtStore);
  const frameBasePassedToCallee = heldFrameWalk(asmBlocks, entryReachable, mentionsReg, (ins, held) => {
    if (ins.mnemonic !== 'bl' && ins.mnemonic !== 'blx') {
      return false;
    }
    const handed = handedOutRegs(ins);
    return [...held].some(([r, off]) => off === 0 && handed.includes(r));
  });

  // THE FRAME BASE PUBLISHED TO MEMORY — the other way an agbcc frame address escapes, and the
  // one the corpus's GBA code is full of. `*(vu32 *)REG_DMA3SAD = (u32)&tmp` hands the address to
  // a DEVICE, which then reads the object; no `bl` is involved and the function may contain none
  // at all. `sa3:sa2__sub_80078D4` is exactly that shape and nothing else.
  //
  // THE AUDIT ALREADY KNOWS THIS ESCAPE. `published` is a first-class set there, distinct from
  // `passedToCallee`, with its own `volatile` stamp and its own `readsThrough` exemption for a
  // device source. What was narrower than the audit was the PRE-LIFT licence that decides whether
  // [sp,#0] is an object at all — so a published frame base had its object re-modelled as an SSA
  // slot, and the audit then correctly refused the collision it had just been handed.
  //
  // THE SOUNDNESS ARGUMENT IS A PRODUCER TABLE, like its sibling's, and it is a different table
  // because the escape is different. `capturedObjectIsTheWholeFrame`'s worry is that [sp,#0] is
  // really an outgoing argument slot, a by-value struct argument's block-copy base or a struct
  // return's hidden pointer. Every producer in its table is `bl`-shaped. Compiled, agbcc
  // 2.9-arm-000512, `-Wimplicit -Wparentheses -fhex-asm -mthumb-interwork -O2`:
  //
  //   the publish itself, `vu32 x = v; *(vu32*)0x040000D4 = (u32)&x;`
  //     → `add sp,#-4 / str r0,[sp] / ldr r0,.L3 / mov r1,sp / str r1,[r0]` — frame 4, PUBLISHED
  //   by-value struct argument past r0-r3, `take1(1,2,3,4,*p)`
  //     → 1 word: `ldr r0,[r0] / str r0,[sp]` — NO capture at all, nothing to publish
  //     → 2 words: two `str`s to [sp] and [sp,#4] — frame 8, still no capture
  //     → 13 words: `mov r1,sp / ldmia/stmia` — frame 0x24, the capture is a copy BASE and is
  //       never stored to memory
  //   struct return through a hidden pointer, `struct R4 r = mk4(x);` (non-integer-like, 1 word)
  //     → `mov r0,sp / bl mk4` — frame 4, the capture goes to a CALLEE, never to a store
  //
  // So at a one-word frame no agbcc shape publishes a block-copy base or a hidden return pointer
  // to memory: a block copy needs two frame words before the base is named with a register at
  // all, and a hidden return pointer is argument 0 of a `bl`, which is not a store.
  //
  // AND THE OUTGOING-ARGUMENT CONFUSION IS EXCLUDED BY THAT TABLE AND BY NOTHING ELSE HERE, which
  // is worth saying plainly because it is the one place this escape is weaker than its sibling. A
  // frame that BOTH stages a fifth argument and publishes a local's address is not a one-word
  // frame — agbcc reserves eight bytes and puts the local ABOVE the argument, where its address is
  // spelled `add rD, sp, #4` and not `mov rD, sp`: `void h(s32 x, u32 v){ vu32 t = v;
  // *(vu32*)0x040000D4 = (u32)&t; five(1,2,3,4,x); }` compiles to `add sp,#-8 / str r1,[sp,#4] /
  // ldr r1,.L3 / add r2,sp,#4 / str r2,[r1] / str r0,[sp] / … / bl five` (measured, both call
  // orders, and under a block scope and a conditional scope too).
  //
  // What it does NOT get is the sibling's structural coincidence. The callee escape needs the base
  // live in an argument register AT a `bl`, so the call that would stage a fifth argument is the
  // same call whose argument register holds the frame base — the two facts contradict at one
  // instruction. A publish is decoupled from every call in the function, so hand-written asm with
  // `localArea === 4`, a bare `mov rD, sp` published to a pool address, and four argument
  // registers set before a `bl` satisfies this and drops the outgoing argument at [sp,#0]. It is
  // a stated residual cost and not a refuted one: no agbcc source shape produces that frame (the
  // table above is what rules it out), the playground lifts it and no oracle referees it.
  //
  // WHICH IS ALSO WHY `localArea === 4` IS NOT WIDENED FOR THIS ESCAPE EITHER, and the reason is
  // sharper here than for the callee one: `struct B { s32 a[17]; } b = gK; *(vu32*)0x040000D4 =
  // (u32)&b;` compiles to `add sp,#-0x44 / mov r0,sp / mov r2,#0x44 / bl memcpy / ldr r0,.L9+4 /
  // mov r1,sp / str r1,[r0]` — a block-copy base that IS published to memory (measured). At a
  // wider frame the publish escape admits exactly the shape the callee escape's table warns
  // about; at one word it cannot occur. A wider frame's publish is read by the outgoing-argument
  // `escape` event instead (below), per program point, which is the reading that survives a block
  // copy: see "ONE DECISION, FOUR LICENCES" above `capturedObjectIsTheWholeFrame`.
  //
  // THE WALK IS `heldFrameWalk`, the same one the callee escape is spelled with, because the
  // question is the same one and only the consuming event differs. Here that event is a WORD store
  // whose SOURCE operand is a held capture — a `strh` hands over half an address, so the device's
  // source is not this object — through a base that is neither sp nor another held capture: a
  // frame address written back INTO its own frame is a different question and keeps its refusal.
  // Both of those exclusions are conditions of the licence, so the post-lift audit re-proves them
  // rather than the weaker "reached memory somehow" (`publishedOutward`, in `auditFrameObjects`).
  //
  // EACH OF THE THREE CLAUSES HAS ITS OWN ROW, including the one a reader skips: a word store
  // through a pool address, in a function that holds a capture, whose stored VALUE is an ordinary
  // argument publishes nothing, and dropping that clause leaves the whole battery green while the
  // refusal it produces stops being the two-models-for-one-byte one and becomes the audit's. A
  // clause without a row is decoration until an input says otherwise.
  //
  // THE AUDIT'S RE-PROOF IS NOT THIS PREDICATE RE-SPELLED, but its BASE clause is the same fact on
  // both sides. The stored VALUE must be held here (block-local); the BASE must be no register that
  // may hold a frame address AT THE STORE on any path from the entry (`frameAddressesAt`, across
  // blocks), the audit's per-value `taint` read off the instructions. So a base captured in an
  // earlier block is refused by the licence itself, before the audit sees it. Pinned as a row.
  const frameBasePublishedToMemory = heldFrameWalk(
    asmBlocks,
    entryReachable,
    mentionsReg,
    (ins, held) => ins.mnemonic === 'str' && handedOutRegs(ins).some((r) => held.get(r) === 0),
  );

  const localArea = reservedLocalArea(asmBlocks[0]);
  const { saved: savedRegs, carriers: saveCarriers } = prologueSavedRegs(asmBlocks[0]);

  // …AND THE FRAME IS THAT OBJECT. The two escape scans above are facts about a REGISTER — that a
  // bare `mov rD, sp` is still held when a callee is entered, or when it is stored to memory.
  // This is the LAYOUT fact, and it is the one that licenses turning the outgoing-argument
  // refusals off. Either escape will do: the address leaving this function is what makes [sp,#0]
  // an object other code can reach, and whether it left through r0 at a `bl` or through a device
  // register changes nothing about the layout. What each escape DOES change is which producers
  // could have emitted the same instructions, so each carries its own compiled table — the
  // publish one sits at `frameBasePublishedToMemory`, and this is the callee one.
  //
  // The reason it is needed at all: a bare `mov rD, sp` names frame offset 0, but agbcc emits one
  // for TWO different things, and only one of them is an addressable local. The other is a
  // BLOCK-COPY BASE — the destination of a by-value struct argument (which IS the outgoing argument
  // area) and the hidden return pointer of a struct-returning call. Both compiled, agbcc
  // 2.9-arm-000512, `-O2 -mthumb-interwork -Wimplicit -fhex-asm -fprologue-bugfix`:
  //
  //   by-value struct argument, `void f(struct S *p){ take(*p); }`, by stack words beyond r0-r3:
  //     1 word  → `ldr r0,[r3,#0x10]; str r0,[sp]`  — no capture at all, frame 4
  //     2 words → `mov r1, sp; ldmia r0!,{…}; stmia r1!,{…}` — frame 8
  //     13+     → `mov r0, sp; mov r2,#0x44; bl memcpy` — frame 0x44 and up
  //   struct return, `void f(int x){ struct R r = mk(x); use2(r.a[0]); }`:
  //     1 word, INTEGER-LIKE (`{int a;}`, `{int a[1];}`, `{float f;}`) → r0, no frame temp
  //     1 word, otherwise (`{char a,b,c,d;}`, `{short a,b;}`) → `mov r0, sp; bl mk` — frame 4
  //     2 words → `mov r0, sp; bl mk` — frame 8
  //
  // Left unguarded that cost an argument: `void g3(struct Huge *p, int x){ takesH(*p);
  // five(1,2,3,4,x); }` puts `str r5,[sp]` — argument 5 of `five` — in a frame whose offset 0 the
  // memcpy also names, and the lift emitted `five(1, 2, 3, 4)` with the fifth argument written into
  // a fabricated 4-byte local, in a frame declared 4 bytes where the machine reserves 0x90. Order
  // is not the discriminator either: with the five-argument call FIRST the same thing happens.
  //
  // So the gate is the MODEL'S OWN EXTENT. This frontend models the captured object as the single
  // word at [sp,#0] (`isFrameObjectAccess` below), and a one-word model is a description of the
  // frame only when the frame IS that word. `localArea === 4` says exactly that. It excludes every
  // block-copy base — each needs two frame words before agbcc names its base with a register at
  // all — and the two-word struct returns with them. Any larger frame has bytes this model does not
  // describe, and they are either the rest of a wider object the callee writes or another call's
  // argument slots. Neither is provable from the frame alone, so THIS licence stays at one word,
  // and a larger frame is left to the `escape` event, which does not have to decide it.
  //
  // What the frame size does NOT exclude is the one-word struct return in the table above, which is
  // instruction-for-instruction an out-parameter call. That one is settled after the lift, by the
  // premise re-check in the frame-object audit — which is also where the licence's other half is
  // re-proven.
  //
  // WHAT THIS GATE IS NOT. It switches the outgoing-argument refusals off, and nothing else. The
  // object model runs on ANY frame — the `laddrs` path in the audit below — so a `u8 buf[12]`
  // handed to a callee arrives there through a frame this conjunct never looks at, and what bounds
  // its extent is the audit's frame-accounting rule rather than anything here.
  //
  // WHY THIS FLOW-INSENSITIVE LICENCE IS NOT WIDENED, since a wider frame is the obvious next
  // change (the `escape` event reads a wider frame instead). Three shapes, each compiled with agbcc 2.9-arm-000512, `-O2 -mthumb-interwork -Wimplicit -fhex-asm
  // -fprologue-bugfix`, and only the first is about extent at all:
  //
  // UNDECIDABLE — a slot THIS FUNCTION stores and reloads. Two sources that disagree about who
  // owns [sp,#4] compile to one instruction stream, byte for byte, with eight values live across
  // the calls so one of them spills:
  //
  //   s32 loc; s32 t0..t7;                   loc = x;  t0 = h(0); … g(&loc); k(loc + t0 + …);
  //   struct P { s32 a, b; } p; s32 t1..t7;  p.a = x;  p.b = h(0); … g(&p);   k(p.a + p.b + …);
  //
  // The first says a callee may not touch [sp,#4]; the second says it may, and the reload after the
  // call must read what it wrote. Nothing distinguishes them, so a licence over THAT slot would be
  // a guess — which is why the slot rule in the audit refuses the shape rather than deciding it.
  //
  // PINNED, and refused by the MODEL — sub-word members. Thumb has no sp-relative `strb`, so a
  // byte or halfword member is reached through a copy of sp, and the access at +4 witnesses that
  // the object reaches past its first word: `struct Q { u8 a; u8 pad[3]; u8 b; }` filled and then
  // handed over compiles to `mov r1, sp / strb r0, [r1] / strb r0, [r1, #0x4] / mov r0, sp / bl g`.
  // The escape is a use that is not an access, so the capture cannot be split per offset, and the
  // audit judges the [+4] access against the one object it does model — "only a scalar at the
  // captured address is modelled", and the SAME message when this conjunct is widened to
  // `localArea >= 4` (measured).
  //
  // PINNED, and ambiguous in its ROLE — a frame-covering block copy. `struct Big { s32 a[17]; };
  // b = gK; g(&b);` compiles to `add sp,#-0x44 / mov r0,sp / mov r2,#0x44 / bl memcpy`: the copy
  // bounds the object from below and the reservation from above, so the extent is exact. What is
  // NOT pinned is what the object IS — the producer table above records those same instructions
  // for a by-value struct ARGUMENT block and for a struct-return temp. Widening this conjunct
  // moves it exactly there: it then declines at "which is how a hidden struct-return pointer
  // looks" (measured), never at anything about extent.
  //
  // So a wider frame licence admits nothing this model can describe. `extent` is one scalar width
  // from one access, and the second access that would build a wider object is a `[+k]` the audit
  // refuses first: widened, the sub-word shape declines on the very same message and the
  // block-copy one moves onto the struct-return refusal (both measured).
  //
  // RESIDUE: the producer table is agbcc's, so hand-written asm that reserves one word, stages it
  // as a call's fifth argument and ALSO puts sp in an argument register defeats this — the same
  // producer assumption the contiguity filter below makes. The producer is named in the gate
  // rather than left to the prose, and it is named as DATA — `compilerBehaviors
  // .oneWordFrameIsTheCapturedObject`, declared in `target.ts` beside the layout facts it belongs
  // with, because a compiler fact is one field and not a `compiler ==` branch
  // (`docs/level-tower.md`). `armv4t` has one compiler entry today, and a second one free to
  // overlay a dead one-word local with a one-word outgoing area has to state this itself rather
  // than inherit an acceptance whose only evidence is an agbcc compile table.
  //
  // WHICH CONJUNCT REFUSES WHAT, for a reader arriving with a wide frame in hand. klonoa's
  // `LoadBGTilemapData` (a checkout function, not a benchmark row) reserves 0x3C and fails on the
  // SIZE alone: its `mov r5, sp` is the DMA-fill PUBLISH (`strh r7, [r5]` / `mov r0, sp` /
  // `str r0, [r2]`, r2 = 0x040000D4), which satisfies the escape conjunct, and it arrives with
  // localArea=60. It does not need this gate: it lifts through the `laddrs` path with the object
  // modelled as `volatile u16 sp0`, and its lift is byte-identical with this conjunct widened to
  // `localArea >= 4` (measured). Nothing about the frame size moves it either way — which is what
  // makes it the wrong function to reason about a wider licence from.
  //
  // ONE DECISION, FOUR LICENCES. This gate and the outgoing-argument `escape` event (fed below,
  // under `compilerBehaviors.escapedFrameAddressNamesALocal`) read the same escapes
  // (`frameAddressReceivers`) and differ only in flow-sensitivity. This gate is flow-INSENSITIVE —
  // one escape anywhere and no frame word is any call's argument — which is sound only where no
  // block-copy base fits, a one-word frame. The event ends only the stores pending where the address
  // leaves, at any frame size; that field says why that survives a block copy. So what this gate
  // adds is a store that reaches an undeclared call BEFORE the address leaves (the CONTROL of "a
  // capture in an unreachable block proves nothing"), and every "not widened" above is about it.
  //
  // The THIRD is the [sp,#0] struct-return capture (`frameBaseIsReturnStorage`, below): flow-
  // insensitive at any frame size, but only for the hidden pointer of a callee declared to return a
  // struct through memory, which a block copy's base never is (why: the field's comment). It
  // matters only where some call may take a stack word: the hidden pointer is r0, which
  // `frameAddressReceivers` hands over, so such a base always escapes and the fourth licence
  // admits it everywhere else.
  //
  // The FOURTH is the [sp,#0] capture where no call takes a stack word (`frameBaseIsTheObject`,
  // below): flow-insensitive at any frame size too. It reads "no call takes a stack word" two ways.
  // By DECLARATION (`noCallTakesAStackWord && frameBaseEscapes`), for any escape: sound for a block
  // copy's base as well, because with no outgoing area no frame word is any call's argument at all.
  // Or, for a base PUBLISHED to memory under `escapedFrameAddressNamesALocal`, by the outgoing-
  // argument analysis's MEASURED area (`frameBasePublished && outgoingArgs.area === 0`), where a
  // call nothing sizes is undeclared; why that half is a publish's only is at `frameBaseIsTheObject`.
  const capturedObjectIsTheWholeFrame =
    target.compilerBehaviors.oneWordFrameIsTheCapturedObject === true &&
    (frameBasePassedToCallee || frameBasePublishedToMemory) &&
    localArea === 4;

  // THE FRAME ADDRESS EACH INSTRUCTION DEFINES, off `heldFrameWalk` — and the lift's mov and add
  // arms fold a capture at an offset only where this says so, so the offsets the slot model and
  // the outgoing-argument analysis set aside below are, by construction, the ones the lift names.
  // What the walk cannot follow (a move in another block than the capture) the lift does not
  // fold either; the audit folds it from the IR, and refuses it by that name where the object
  // lands on a word this left keyed as a slot.
  //
  // …AND THE LOWEST FRAME ADDRESS EACH INSTRUCTION HANDS OUT, off the same walk: one held in an
  // argument register the callee's declaration reads at a call (every one, where nothing declares
  // it), or stored as a word to memory outside the frame — the two escapes above, at any offset.
  // This walk keeps a capture addressed through (`mov r0, sp / strb r3, [r0, #8] / bl use`, sa3's
  // `sub_8060940`), because the question here is what the receiver CAN read, and the outgoing-
  // argument analysis only lets it end a word's pending store (`escapeEvent`, below). Its receivers
  // are `handedOutRegs`, the rule the two licences above read too.
  // Where every call's declaration places all of its arguments in registers (no call at all
  // included), no frame word is any call's argument: an address handed out BELOW sp (`a - 1` with `a`
  // at [sp,#0), `mov r5, sp / sub r5, #0x4`) then reaches the frame from [sp,#0] up, as nothing of it
  // lies beneath. A call nothing sizes may take [sp,#0] as a staged word instead (`kr(a - 2, 2, 3, 4,
  // gC)`), which such an address names nothing of, so there it hands out nothing.
  const noCallTakesAStackWord = [...entryReachable].every((b) =>
    asmBlocks[b].instrs.every((ins) => {
      if (ins.mnemonic !== 'bl' && ins.mnemonic !== 'blx') {
        return true;
      }
      const declared = calleeRegister(ins, target) === null ? calls.declaredCall(ins.ops[0] ?? '?') : null;
      // the declaration alone, not `outgoingBlock`: a call whose arguments run past the registers
      // takes a stack word whether or not the target claims agbcc's staging premise (the measured
      // area is the published base's half of the licence, `frameBaseIsTheObject`, not this one's)
      return declared !== null && wordsOf(declared.widths, target) <= target.argRegs.length;
    }),
  );
  const captureOffsetOf = new Map<Instr, number>();
  const escapedOffsetOf = new Map<Instr, number>();
  // …AND WHERE EACH DECLARED STRUCT-RETURN CALL'S TEMP LIVES: a callee declared to return a struct
  // through memory owns `[off, off + sizeof)` of the frame address it is handed in r0, and the
  // caller reads the members back with direct sp loads (`mov r0, sp / bl mk8 / ldr r1, [sp] / ldr
  // r2, [sp, #4]`), so a word there is that temp's, not a slot (`isFrameObjectAccess`). `to` is
  // undefined where nothing states the struct's size: then only the temp's START is known, which is
  // all the [sp,#0] licence asks (`frameBaseIsReturnStorage`), and its other words are left to the
  // slot model, and the audit's collision.
  const returnStorage: { readonly from: number; readonly to: number | undefined }[] = [];
  // …AND EVERY LOAD THROUGH A RUNTIME INDEX INTO THE FRAME, with the frame offset its address is
  // based at — what the outgoing-argument analysis reads as an `indexed-read` event. agbcc's `a[i]`
  // over a frame array is `lsl r0, r4, #2 / add r0, r0, sp / ldr r0, [r0]`, and for an array above
  // [sp,#0] it adds the array's offset AFTER the index (`add r0, r0, sp / add r0, r0, #8 / ldr r0,
  // [r0]`): the base `frameAddressDefined` carries, plus the load's own displacement. A
  // register-offset load off a held constant capture (`mov r1, sp / ldr r0, [r1, r2]`) is the same
  // read, based at the capture, where the other register holds no frame address.
  const indexedReadOf = new Map<Instr, number>();
  heldFrameWalk(asmBlocks, entryReachable, mayWriteReg, (ins, held, indexedAt) => {
    if (SINGLE_LOAD.test(ins.mnemonic) && ins.ops[1] !== undefined) {
      const { base, off, regOff } = parseAddr(ins.ops[1]);
      const captured = (r: string): number | undefined => {
        const o = isSpReg(r) ? 0 : held.get(reg(r));
        return o !== undefined && Number.isFinite(o) ? o : undefined;
      };
      const plain = (r: string): boolean => !isSpReg(r) && !held.has(reg(r));
      const at =
        regOff === undefined
          ? isSpReg(base)
            ? undefined
            : indexedAt.get(reg(base))
          : plain(regOff)
            ? captured(base)
            : plain(base)
              ? captured(regOff)
              : undefined;
      if (at !== undefined && off >= 0) {
        indexedReadOf.set(ins, at + off);
      }
    }
    const returned =
      ins.mnemonic === 'bl' && calleeRegister(ins, target) === null
        ? calls.declaredCall(ins.ops[0] ?? '?')?.returned
        : undefined;
    const at = typeof returned === 'object' ? held.get(target.argRegs[0]) : undefined;
    if (typeof returned === 'object' && at !== undefined && Number.isFinite(at) && at >= 0) {
      const size = returned.type.kind === 'struct' ? returned.type.size : undefined;
      returnStorage.push({ from: at, to: size !== undefined && size > 0 ? at + size : undefined });
    }
    const handed = handedOutRegs(ins);
    const offs = [...held]
      .filter(([r, off]) => handed.includes(r) && (off >= 0 || (noCallTakesAStackWord && Number.isFinite(off))))
      .map(([, off]) => Math.max(0, off));
    if (offs.length > 0) {
      escapedOffsetOf.set(ins, Math.min(...offs));
    }
    const defined = frameAddressDefined(ins, held);
    if (defined !== null && Number.isFinite(defined[1])) {
      captureOffsetOf.set(ins, defined[1]);
    }
    return false;
  });
  const frameBaseIsReturnStorage = returnStorage.some((r) => r.from === 0);
  // …and the offsets themselves. A word whose address is taken is not an outgoing argument —
  // C gives an argument no address — so the outgoing-argument analysis below does not see these
  // offsets either: a store there reaching a call unread is the object being filled for the
  // callee that is handed it.
  //
  // THE FRAME BASE, ONLY WHERE ITS ADDRESS ESCAPES AND NO CALL TAKES A STACK WORD, OR AS A
  // DECLARED CALL'S RETURN STORAGE. A bare `mov rD, sp` is also the base of a by-value argument's
  // block copy into the outgoing area, and [sp,#0] is then a call's fifth argument word (the
  // producer table above `capturedObjectIsTheWholeFrame`, which keeps its own licence for a
  // one-word frame). Where every call's declaration places all of its arguments in registers — no
  // call at all included — there is no outgoing area on any compiler, so a frame base handed out
  // (`escapedOffsetOf`: to a call, or stored as a word to memory) is a local's address whoever
  // receives it: a struct-return temp (`mov r0, sp / bl mk`), or a DMA fill's source published to
  // the device's registers (`dmafill_wh`). A direct `str rX, [sp]` is then that local's store, as
  // one at [sp,#4] beside `add rD, sp, #4` is. A frame base only ADDRESSED THROUGH (`mov r3, sp /
  // strh r1, [r3, #4]`, Thumb's sole spelling of a sub-word frame access) hands nothing out and
  // leaves [sp,#0] a slot. By DECLARATION, a call nothing declares, a call through a register, or a
  // declaration nothing sizes may take a stack word, and keeps offset 0 out of the analysis here —
  // unless the base is a struct-return callee's hidden pointer and
  // `compilerBehaviors.escapedFrameAddressNamesALocal` holds (its second reader). Where the base is
  // PUBLISHED, the same licence reads the analysis's measured area instead, after it
  // (`frameBaseIsTheObject`, which says why only a publish may).
  //
  // THUMB ONLY: the MIPS and PPC frontends (`inLocalArea`) route every local-area access through
  // memory once any frame address is taken, so a direct store at the frame base is already the
  // object's there.
  const frameBaseEscapes = [...escapedOffsetOf.values()].includes(0);

  // A STRUCT PASSED BY VALUE, LOADED OFF THE FRAME A WORD AT A TIME. agbcc builds the argument in
  // the frame — through a copy of sp, Thumb having no sp-relative halfword or byte store — and
  // then loads its words into the argument registers the declaration places it in (`struct A
  // {u16 a,b,c,d; s8 e,f;} a; a.a = x; … take2(a);` is `mov r2, sp / strh r0, [r2] / … / ldr r0,
  // [sp] / ldr r1, [sp, #0x4] / ldr r2, [sp, #0x8] / bl take2`). Those words are the object's, not
  // slots: each `[sp,#k]` inside such a block is routed through an `laddr` (`isFrameObjectAccess`),
  // and the loads are folded into the object passed whole or refused (call-plan.ts
  // `foldByValueArgs`). A block is read only where every one of its registers is
  // last written, in the call's own block, by a word load at the next word of one frame range.
  const byValueBlocks: FrameRange[] = [];
  for (const b of entryReachable) {
    const instrs = asmBlocks[b].instrs;
    instrs.forEach((call, at) => {
      if (call.mnemonic !== 'bl' || calleeRegister(call, target) !== null) {
        return;
      }
      const declared = calls.declaredCall(call.ops[0] ?? '?');
      for (const arg of declared?.byValue ?? []) {
        // `word` indexes the call's widths, where a 64-bit argument is one entry of two registers
        const reg = wordsOf(declared!.widths.slice(0, arg.word), target);
        const offs = target.argRegs.slice(reg, reg + arg.words).map((r) => {
          const def = instrs
            .slice(0, at)
            .reverse()
            .find((ins) => mayWriteReg(ins, r));
          const acc = def !== undefined && def.mnemonic === 'ldr' && def.ops[0] === r ? spMemAccess(def) : null;
          return acc !== null && !acc.regOff && acc.width === 4 ? acc.off : null;
        });
        if (offs.every((o, i) => o !== null && o === offs[0]! + 4 * i)) {
          byValueBlocks.push({ from: offs[0]!, to: offs[0]! + 4 * arg.words });
        }
      }
    });
  }
  const inByValueBlock = (off: number, width: number): boolean =>
    byValueBlocks.some((r) => off >= r.from && off + width <= r.to);

  // THE NARROW RELOADS OF A WORD SLOT (`narrowSlotReloads`), kept only where the word is a slot
  // and no object's: a word `str` to [sp,#slot] in live code writes it — without one the bytes are
  // a sub-word local's (`mov r3, sp / strh r2, [r3, #4]`), which the object model owns — no other
  // copy of sp names the slot's offset, and neither a by-value block nor the one object covers it.
  // The one-word frame object (`capturedObjectIsTheWholeFrame`) needs no test of its own: its
  // escape is a copy of sp at offset 0 handed out, which no candidate's copy can be (that one dies
  // in its load), so it is another capture at the slot's offset.
  //
  // …AND THE WORD IS NOT AN INCOMING ARGUMENT'S HOME. A by-value struct parameter is the other
  // producer of these instructions: agbcc stores its argument registers word by word on entry and
  // reads each member at its width through a copy of sp (`struct P { u16 a, b, c, d; s8 e; }; int
  // b2(struct P p){ return p.a + p.c - p.e; }` is `str r0, [sp] / … / mov r0, sp / ldrh r0, [r0]`),
  // and there the frame is the parameter, one object whose union recompiles byte-exact
  // (cli/test/matching/frame-union.test.ts) where the words narrowed recompile with no frame at
  // all. A word the entry block stores straight from an argument register it has not written is
  // that home, and its reloads keep the object model. A spilled promoted local is stored from the
  // value it was computed as. That test reads the asm alone, and the function's own declaration
  // overrules it where it proves the register holds one integer word (`proto.ts`
  // `ownLeadingWordRegisters`): a `u32 k` spilled on entry and read back as `(u8)k` is no struct's
  // home, and lifts as the slot narrowed. A copy kept here is no capture, so its offset leaves
  // `constantCaptureOffsets` and the slot's own `str`/`ldr` stay slot accesses; one dropped stays a
  // capture. A home is held for the one-object answer alone, so the audit may hand it back: where
  // that answer is withheld (a struct-return temp escapes beside the home) and the audit declines
  // with the home held, the second lift reads it as any other slot (`releasableHomes`,
  // `homesReleased`). The hold decides how the LIFT reads a home's reloads, not whether the word
  // is reloaded: the stack-argument analysis takes a held home's narrow reload as that word's
  // reload (`capturedReloadOf`) in every lift, as it takes a narrow reload inside the bytes a
  // first audit asked to keep as one object, which that relift keeps as a capture too. Read as no
  // reload, a home at the frame's bottom would decline as a possible outgoing argument, and agbcc
  // compiles that shape: reload spills a DImode struct's registers above the locals, but
  // `assign_parms` stores a BLKmode one (over 8 bytes) at the frame's bottom, below any temp
  // (`str r0, [sp] / … / add r0, sp, #0xc / bl mk0 / … / mov r0, sp / ldrb r0, [r0]`). Below an
  // escaping temp the first lift would decline before any audit could release the home; with a
  // call and no temp (`g(); return p.m0 + p.m8;`) the one-object relift would.
  //
  // A COPY THAT OUTLIVES ITS LOAD. Where reload hands the load another register (`add r3, sp, #0x28
  // / ldrb r1, [r3]`, the left operand of a `?:` join whose hard register is r1), rD still holds the
  // address after it. The copy is not lifted, so rD must be DEAD there: no path from the load reads
  // it before writing it (`readsBeforeWrite`), a return that may hand it back counting as a read.
  // The lift holds to that proof: the dropped copy leaves a marker in rD (`writeNarrowCopyMarker`),
  // and a read of it declines. A CALL READS WHAT IT IS HANDED, the one receiver rule
  // (`frameAddressReceivers`: a declared callee's argument words, every argument register where
  // nothing declares it), plus the register it calls through (`calleeRegister`). Any other register
  // it clobbers, r0 among them, is dead past it, and a callee-saved one still holds the copy. Read
  // as `readsBeforeWrite` reads a call for the save analysis (every register but r12), kleod
  // sub_08016EEC keeps two copies live, in r3 and in r6.
  //
  // A RETURN HANDS BACK WHAT THE OWN DECLARATION RETURNS. Where a STATED entry declares a void
  // return, a return reads neither r0 nor r1 (pipeline.ts `dropVoidReturnOperands`, the exemption
  // `refuseStaleIdiomReads` makes for the marker), and where the own declaration proves a return no
  // wider than a word, it reads r0 alone: `add r1, sp, #4 / ldrb r0, [r1] / … / pop {r0} / bx r0` in
  // a `void f(u32)` leaves no read of r1. Undeclared, a return may hand back the pair r0:r1. The void
  // reading of r0 is the stated entry's alone because the drop is: under the context's `void f(u32)`
  // the lifted `ret` still reads r0, and an r0 copy dropped there would print as `return uninit_r0`.
  // The reading of r1 needs no such care, under a void or a one-word declaration from either source,
  // as the lifted `ret` reads r1 only through a pair the asm builds (`wideReturn`), where the marker
  // declines.
  const narrowCallReads = (call: Instr): readonly string[] => {
    const through = calleeRegister(call, target);
    return typeof through === 'string' ? [...handedOutRegs(call), through] : handedOutRegs(call);
  };
  // `callClobbers` leaves out r0, which the lift writes with what the call returns
  const narrowCallClobbers = [...calls.callClobbers, target.returnReg];
  const ownProven = own?.proves === true ? own.proto : undefined;
  const returnMayHand = (r: string): boolean =>
    !dropsVoidReturn &&
    !(
      r !== target.returnReg &&
      (declaresVoidReturn(ownProven) || (ownReturnWidth(ownProven) ?? Number.POSITIVE_INFINITY) <= 32)
    );
  const narrowCandidates = narrowSlotReloads(
    asmBlocks,
    entryReachable,
    localArea,
    target.capabilities.endianness === 'little',
    (b, from, r) => {
      const use = readsBeforeWrite(asmBlocks, succs, b, from, r, {
        reads: narrowCallReads,
        clobbers: narrowCallClobbers,
      });
      return use === false || (use === 'returned' && !returnMayHand(r));
    },
  );
  const candidateCopies = new Set([...narrowCandidates.values()].map((n) => n.copy));
  const otherCaptureOffsets = new Set(
    [...captureOffsetOf].filter(([ins]) => !candidateCopies.has(ins)).map(([, off]) => off),
  );
  const wordStoredSlots = new Set(
    [...entryReachable].flatMap((b) =>
      asmBlocks[b].instrs.flatMap((ins) => {
        const a = spMemAccess(ins);
        return ins.mnemonic === 'str' && a !== null && !a.regOff ? [a.off] : [];
      }),
    ),
  );
  const argumentHomes = new Set<number>();
  {
    const proving = own?.proves === true ? own.proto : undefined;
    const wordArgRegs = new Set(target.argRegs.slice(0, ownLeadingWordRegisters(name, proving)));
    const written = new Set<string>();
    for (const ins of asmBlocks[0].instrs) {
      const a = spMemAccess(ins);
      const src = reg(ins.ops[0] ?? '');
      if (
        ins.mnemonic === 'str' &&
        a !== null &&
        !a.regOff &&
        target.argRegs.includes(src) &&
        !wordArgRegs.has(src) &&
        !written.has(src)
      ) {
        argumentHomes.add(a.off);
      }
      for (const r of target.argRegs) {
        if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx' || mayWriteReg(ins, r)) {
          written.add(r);
        }
      }
    }
  }
  const narrowReloadOf = new Map<Instr, number>();
  const releasableHomes = new Set<number>();
  // the narrow reloads the lift keeps as captures (a held home's, and every one inside the bytes
  // a first audit asked to keep as one object), which are still reloads of that word for the
  // outgoing-argument analysis below
  const capturedReloadOf = new Map<Instr, number>();
  for (const [load, { slot }] of narrowCandidates) {
    if (oneObject !== undefined && slot < oneObject.to && slot + 4 > oneObject.from) {
      capturedReloadOf.set(load, slot);
    } else if (wordStoredSlots.has(slot) && !otherCaptureOffsets.has(slot) && !inByValueBlock(slot, 4)) {
      if (argumentHomes.has(slot) && !homesReleased) {
        releasableHomes.add(slot);
        capturedReloadOf.set(load, slot);
      } else {
        narrowReloadOf.set(load, slot);
      }
    }
  }
  const narrowReloadCopies: ReadonlySet<Instr> = new Set(
    [...narrowCandidates].filter(([load]) => narrowReloadOf.has(load)).map(([, n]) => n.copy),
  );
  const constantCaptureOffsets: ReadonlySet<number> = new Set(
    [...captureOffsetOf]
      .filter(([ins]) => !narrowReloadCopies.has(ins))
      .map(([, o]) => o)
      .filter(
        (o) =>
          o > 0 ||
          (o === 0 &&
            ((noCallTakesAStackWord && frameBaseEscapes) ||
              (frameBaseIsReturnStorage && target.compilerBehaviors.escapedFrameAddressNamesALocal === true))),
      ),
  );

  // THE OUTGOING STACK-ARGUMENT AREA. `frontend/stackargs.ts` holds the licence and every refusal;
  // what belongs HERE is the decoding it deliberately does not do — which accesses are whole frame
  // slots, which instructions are calls, and what each callee's DECLARATION asks for. `blx rN`
  // names a REGISTER in the operand slot, so it matches no prototype and its block is null, which
  // is correct: nothing here knows what an indirect call takes.
  //
  // A WHOLE WORD OF THE RESERVED LOCAL AREA is the same bytes `isOwnFrameWordSlot` models, minus
  // `slotsOk` — which is the answer this analysis is being asked to help compute.
  const slotAcc = (ins: Instr): number | null => {
    const a = spMemAccess(ins);
    return a && !a.regOff && a.width === 4 && a.off % 4 === 0 && a.off >= 0 && a.off + 4 <= localArea ? a.off : null;
  };
  //
  // AN ESCAPED FRAME ADDRESS IS READ BY ITS RECEIVER, and the event says so just before the call or
  // the store that hands it over — but only where the target declares the layout premise that
  // makes the words from that address up a local's (`escapedFrameAddressNamesALocal`).
  const escapesHere = target.compilerBehaviors.escapedFrameAddressNamesALocal === true;
  const escapeEvent = (ins: Instr): StackArgsEvent<Instr>[] => {
    const off = escapedOffsetOf.get(ins);
    return escapesHere && off !== undefined ? [{ kind: 'escape', off }] : [];
  };
  const stagesOutgoing = target.compilerBehaviors.stagesOutgoingArgsInFrame === true;
  const indexedReadsHere = target.compilerBehaviors.stagedStackWordReachesOnlyItsCall === true;
  // …AND HOW HIGH WHAT IT READS MAY CLEAR, under `stagedStackWordReachesOnlyItsCall` (`target.ts`
  // says why). A read may run between a staged word's store and its call — agbcc loads a by-value
  // struct's register words there (`kr(p[i], 3, gI)` stores gI at [sp,#0], then loads `p[i]` from
  // [sp,#0] up into r0..r2) — so its ceiling (`below`) is the lowest, over EVERY call reachable from
  // it, of the stack words that call's declaration states: none for a call nothing declares or
  // sizes, so a read with one anywhere ahead clears nothing. A call a typed parameter list declares
  // bounds nothing, as a word it takes that the read clears is missing at the call and refuses
  // there, but it ends no path either: a word staged for a later call may have been stored before
  // it. A store on the way raises no ceiling: a store after the read is a staged word only if
  // nothing reads it back, and a read back can hide past a block, a call or a capture's writeback
  // (agbcc's own reload spills an indirect call's address there and loads it straight back,
  // `fpspill`), so the ceiling does not ask. `Infinity` where no call that bounds it lies ahead; at
  // or below the read's base, and the read is no event, where one nothing sizes does.
  const isCall = (ins: Instr): boolean => ins.mnemonic === 'bl' || ins.mnemonic === 'blx';
  // each callee whose body's exact stack words decided this frame, with the words it reads
  // (`ThumbFrame.exactBodies`): recorded where a read's ceiling is raised by it, not where the
  // ceiling asks of it (`exactCalleesAfter`)
  const exactBodies = new Map<string, number>();
  // the words a call's declaration states it takes, `Infinity` where a typed parameter list states
  // them exactly, 0 where nothing states them. Where `exact` is asked, a call nothing declares whose
  // callee's body reads NO incoming stack word, with none past (`stackWordsExactOf`,
  // frontend/callee-body.ts `CalleeStackWordsExact`), bounds nothing either: a word the read clears
  // that the call was handed is one its callee never reads, so whether it is the call's ignored
  // argument or the object's element is one behaviour (frontend/stackargs.ts, "AN EXACT BODY"). A
  // body that reads some stack words is not taken: a word it reads that the read clears would be
  // missing at the call, and where nothing else is pending there no refusal names it, so the call
  // would print without the word its body reads. Asked only where a read through an index exists,
  // so a function with none lifts no body for it.
  const { reads: steppedReads, moved: frameAddressMoved } = steppedFrameReads(
    asmBlocks,
    preds,
    entryReachable,
    narrowCallClobbers,
  );
  const readsThroughIndex = escapesHere && indexedReadsHere && (indexedReadOf.size > 0 || steppedReads.size > 0);
  const statedStackEnd = (ins: Instr, exact: boolean): number => {
    const callee = ins.ops[0] ?? '?';
    const declared = calleeRegister(ins, target) === null ? calls.declaredCall(callee) : null;
    if (declared === null) {
      return exact && readsThroughIndex && calleeRegister(ins, target) === null && stackWordsExactOf?.(callee) === 0
        ? Infinity
        : 0;
    }
    if (calls.declaredParams(callee)?.every((p) => p.spelling !== '') === true) {
      return Infinity;
    }
    return 4 * (outgoingBlock(declared.widths, target)?.length ?? 0);
  };
  // the ceiling from instruction `i` of block `b`, given the ceiling at each block's start
  const clearsBelowFrom = (b: number, i: number, atStart: readonly number[], exact: boolean): number => {
    const here = asmBlocks[b].instrs
      .slice(i)
      .filter(isCall)
      .map((ins) => statedStackEnd(ins, exact));
    return Math.min(...here, ...succs[b].filter((q) => entryReachable.has(q)).map((q) => atStart[q]));
  };
  // …at each block's start, with the exact bodies' calls bounding nothing (`exact`) or not. Only a
  // block some read reaches is ever asked for its ceiling, so only those are computed where `exact`
  // asks callees' bodies: a call no read reaches lifts no body.
  const readBlocks = new Set([...steppedReads.values()].map(({ b }) => b));
  for (const b of entryReachable) {
    if (asmBlocks[b].instrs.some((ins) => indexedReadOf.has(ins))) {
      readBlocks.add(b);
    }
  }
  const afterReads = new Set<number>();
  for (const work = [...readBlocks].flatMap((b) => succs[b]); work.length > 0;) {
    const q = work.pop()!;
    if (entryReachable.has(q) && !afterReads.has(q)) {
      afterReads.add(q);
      work.push(...succs[q]);
    }
  }
  const clearsBelowAtStartOf = (exact: boolean): number[] => {
    const atStart = asmBlocks.map(() => Infinity);
    for (let changed = true; changed;) {
      changed = false;
      for (const b of exact ? afterReads : entryReachable) {
        const v = clearsBelowFrom(b, 0, atStart, exact);
        if (v < atStart[b]) {
          atStart[b] = v;
          changed = true;
        }
      }
    }
    return atStart;
  };
  const clearsBelowAtStart = clearsBelowAtStartOf(false);
  const exactClearsBelowAtStart = readsThroughIndex ? clearsBelowAtStartOf(true) : clearsBelowAtStart;
  // …and the callees a read's ceiling was raised past, once it was: every call reachable after the
  // read that only its callee's body unbounds, as any one of them would have held the ceiling at 0
  const exactCalleesAfter = (b: number, i: number): void => {
    const seen = new Set<number>();
    for (const work: [number, number][] = [[b, i]]; work.length > 0;) {
      const [q, from] = work.pop()!;
      asmBlocks[q].instrs
        .slice(from)
        .filter((ins) => isCall(ins) && statedStackEnd(ins, false) === 0 && statedStackEnd(ins, true) === Infinity)
        .forEach((ins) => exactBodies.set(ins.ops[0] ?? '?', 0));
      for (const r of succs[q]) {
        if (entryReachable.has(r) && !seen.has(r)) {
          seen.add(r);
          work.push([r, 0]);
        }
      }
    }
  };
  // …AND ONLY A READ IN agbcc'S OWN `a[i]` SPELLING: the index added to sp itself (`lsl r0, r4, #2
  // / add r0, r0, sp`), then the array's offset (`add r0, #8`), so the base is where agbcc put the
  // array. An index added to a frame address held in a register (`mov r4, sp` or `add r4, sp, #4`,
  // then `add r2, r2, r4`) is a pointer's, and a pointer the source forms below its array (`(struct
  // S12 *)(w - 1)`) bases its read beneath the array, on words a call's declaration may leave
  // unstated; no event clears from such a base. Traced back within the read's block: `mov` copies
  // and constant `add`s carry it, anything else ends it.
  const indexAddedToSp = (b: number, i: number, r: string): boolean => {
    const instrs = asmBlocks[b].instrs;
    let want = r;
    for (let k = i - 1; k >= 0; k--) {
      const ins = instrs[k];
      if (!mayWriteReg(ins, want)) {
        continue;
      }
      const [d, s1, s2] = ins.ops.map((o) => (o === undefined ? o : reg(o)));
      if (d !== want) {
        return false;
      }
      if (/^movs?$/.test(ins.mnemonic) && s2 === undefined && s1 !== undefined && !isSpReg(s1)) {
        want = s1;
        continue;
      }
      if (/^adds?$/.test(ins.mnemonic)) {
        const [src, by] = s2 === undefined ? [d, s1] : [s1, s2];
        if (src === undefined || by === undefined) {
          return false;
        }
        if (isSpReg(src) || isSpReg(by)) {
          // `add rD, sp, #k` is a capture, not an index added to sp
          return !(isSpReg(src) ? by : src).startsWith('#') && !(isSpReg(by) && isSpReg(src));
        }
        if (by.startsWith('#')) {
          want = src;
          continue;
        }
      }
      return false;
    }
    return false;
  };
  const indexedReadBelow = new Map<Instr, number>();
  for (const b of entryReachable) {
    asmBlocks[b].instrs.forEach((ins, i) => {
      const base = ins.ops[1] === undefined ? undefined : parseAddr(ins.ops[1]);
      if (
        indexedReadOf.has(ins) &&
        base !== undefined &&
        base.regOff === undefined &&
        indexAddedToSp(b, i, reg(base.base))
      ) {
        const below = clearsBelowFrom(b, i + 1, exactClearsBelowAtStart, true);
        indexedReadBelow.set(ins, below);
        if (below > indexedReadOf.get(ins)! && below !== clearsBelowFrom(b, i + 1, clearsBelowAtStart, false)) {
          exactCalleesAfter(b, i + 1);
        }
      }
    });
  }
  // …AND A LOAD THROUGH A POINTER STEPPED UP FROM A CAPTURE, ACROSS BLOCKS: agbcc's loop over a
  // local array is `mov r5, sp` before the loop and `ldmia r5!, {r0}` inside it (`steppedFrameReads`
  // says why the base it reports is the lowest word the load can read). Such a read is an event
  // only where its ceiling is `Infinity` — every call reachable after it is stated exactly by a
  // typed parameter list, so a word it clears that one of them takes is missing at that call and
  // refuses there. It is an `indexed-read` like any other, so it lowers the loaded-word bound to
  // its base on the same store-read-back proof (frontend/stackargs.ts `loadedWordBound`).
  // …and where its ceiling is `Infinity` only because the calls ahead that nothing declares have
  // bodies reading no stack word (`exact` above), it reads from its LOWEST word (`low`), not the
  // capture's: such a read is no event under the declarations' ceiling, so its coarse base would claim words
  // it never reaches — pokeemerald's `InitJump` reads its local y through `mov r6, sp; add r6, #0xe`
  // after a call licensed [sp,#0], and the base 0 would name that word the object's and refuse.
  const steppedReadOf = new Map<Instr, number>();
  for (const [ins, { at, low, b, i }] of steppedReads) {
    if (clearsBelowFrom(b, i + 1, clearsBelowAtStart, false) === Infinity) {
      steppedReadOf.set(ins, at);
    } else if (clearsBelowFrom(b, i + 1, exactClearsBelowAtStart, true) === Infinity) {
      steppedReadOf.set(ins, low);
      exactCalleesAfter(b, i + 1);
    }
  }
  // THE FRAME BASE PUBLISHED TO MEMORY: a word store hands `sp + 0` to memory outside the frame
  // (`escapedOffsetOf`, a `str`), under the premise that an escaped frame address names a local's
  // words from it up. The fourth [sp,#0] licence's second half reads it (`frameBaseIsTheObject`).
  const frameBasePublished =
    escapesHere && [...escapedOffsetOf].some(([ins, off]) => off === 0 && ins.mnemonic === 'str');
  const eventBlocks = asmBlocks.map((ab) => ({
    events: ab.instrs.flatMap((ins): StackArgsEvent<Instr>[] => {
      const escaped = escapeEvent(ins);
      if (escaped.length > 0 && ins.mnemonic === 'str') {
        return escaped;
      }
      // …and a load through a runtime index reads the object it is based in, under the same premise
      // and the staging-order one (`stagedStackWordReachesOnlyItsCall`; `indexedReadOf`, and
      // the event's doc for what its base does and does not prove), clearing only beneath
      // `indexedReadBelow`
      const indexedAt = escapesHere && indexedReadsHere ? indexedReadOf.get(ins) : undefined;
      if (indexedAt !== undefined) {
        // a read not in the `a[i]` spelling has no ceiling recorded, and clears nothing
        const below = indexedReadBelow.get(ins) ?? -Infinity;
        return below <= indexedAt
          ? []
          : [{ kind: 'indexed-read', off: indexedAt, ...(below === Infinity ? {} : { below }) }];
      }
      // …and a narrow reload of a word slot is that slot's reload, as its word reload would be,
      // one the lift keeps as a capture included (a held argument home's, or one inside the
      // one-object bytes): that decides how the lift reads the load, not whether the word is
      // loaded, and a word this function loads is no outgoing argument
      const off = slotAcc(ins) ?? narrowReloadOf.get(ins) ?? capturedReloadOf.get(ins) ?? null;
      if (off !== null && !constantCaptureOffsets.has(off) && !inByValueBlock(off, 4)) {
        return [{ kind: /^str/.test(ins.mnemonic) ? 'store' : 'load', off }];
      }
      const steppedAt = escapesHere && indexedReadsHere ? steppedReadOf.get(ins) : undefined;
      if (steppedAt !== undefined) {
        return [{ kind: 'indexed-read', off: steppedAt }];
      }
      if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
        const callee = ins.ops[0] ?? '?';
        const declared = calleeRegister(ins, target) === null ? calls.declaredCall(callee) : null;
        return [
          ...escaped,
          {
            kind: 'call',
            call: ins,
            callee,
            declared: declared === null ? null : outgoingBlock(declared.widths, target),
            params: declared?.params,
            // where nothing declares a named call, what its callee's body loads of the stack words
            ...(declared === null && calleeRegister(ins, target) === null && stagesOutgoing
              ? {
                  bodyReads: () => stackWordsOf?.(callee),
                  // …and every word it reads, where a staged word reaches only its own call and
                  // no frame address was moved where nothing tracks it: a pointer walked down from
                  // a local's capture may read the words beneath it after the call, and no event
                  // says so (`steppedFrameReads`), so a local's word would pass as one the callee
                  // ignores
                  ...(indexedReadsHere && !frameAddressMoved
                    ? { bodyReadsExact: () => stackWordsExactOf?.(callee) }
                    : {}),
                }
              : {}),
          },
        ];
      }
      return [];
    }),
  }));
  // THE LOADED-WORD BOUND, read once (`outgoingAreaNeverLoadedFrom`, 0 on agbcc): the outgoing
  // argument analysis and the frame-object audit both take this number.
  const loadedFrom = target.compilerBehaviors.outgoingAreaNeverLoadedFrom;
  const loadedBound = loadedWordBound(eventBlocks, preds, entryReachable, loadedFrom);
  const outgoingArgsOver = (blocks: readonly StackArgsBlock<Instr>[]): OutgoingArgs<Instr> =>
    analyzeOutgoingArgs<Instr>({
      blocks,
      preds,
      live: entryReachable,
      localArea,
      argRegs: target.argRegs.length,
      capturedWholeFrame: capturedObjectIsTheWholeFrame,
      loadedWordBound: loadedBound,
      addressesFrame: [...entryReachable].some((b) =>
        asmBlocks[b].instrs.some((ins) => capturesSp(ins) || computesFrameAddress(ins)),
      ),
    });
  const outgoingArgs = outgoingArgsOver(eventBlocks);
  // …and each whose call was handed a staged word past the ones its body reads, as the analysis
  // licensed it (`OutgoingArgs.passedUnread`)
  for (const ev of eventBlocks.flatMap((b) => b.events)) {
    const reads = ev.kind === 'call' ? outgoingArgs.passedUnread?.get(ev.call) : undefined;
    if (ev.kind === 'call' && reads !== undefined) {
      exactBodies.set(ev.callee, reads);
    }
  }
  // THE FOURTH [sp,#0] LICENCE, ONE RULE: the frame-base capture is the object where no call takes
  // a stack word — by declaration (`noCallTakesAStackWord`, any escape), or, for a published base,
  // by the area this analysis measured. Two places only because of ORDER: the declaration is known
  // before the analysis, so its half also keeps offset 0 out of the events
  // (`constantCaptureOffsets`); the measured area is the analysis's output, so the published half
  // leaves [sp,#0] an outgoing-argument event, the publish ends only what is pending where it
  // fires, and a word staged at [sp,#0] for a call after it still reaches that call pending and
  // refuses there (corpus/agbcc-dmafill.s `dfive`, where agbcc moves the temp to [sp,#4]).
  //
  // WHY THE MEASURED AREA IS A PUBLISH'S ONLY. An area of 0 says no word was STAGED for a call by a
  // store; it does not say no call takes [sp,#0]. A block copy writes the outgoing area with no
  // slot store (`mov r0, sp / mov r2, #0x44 / bl memcpy` for a by-value argument, the producer
  // table above `capturedObjectIsTheWholeFrame`), and its base escapes to the copying CALLEE, so a
  // callee escape at [sp,#0] proves nothing over a measured 0. A publish cannot be that base: C
  // gives an argument word no address, so no compiler stores the outgoing area's address to
  // memory, and a published [sp,#0] is a local — the DMA fill's source temp, `vu32 t = 0;
  // *(vu32 *)REG_DMA3SAD = (u32)&t;`, in a frame wider than its one word (`dtwo`).
  const frameBaseIsTheObject =
    (noCallTakesAStackWord && frameBaseEscapes) || (frameBasePublished && outgoingArgs.area === 0);
  // THE ESCAPES THE VERDICT LEANS ON, re-asked of the lifted IR (`auditFrameObjects`'
  // `escapesReliedOn`). The `escape` event is read off what a REGISTER holds at a `bl` or a `str`,
  // and it switches refusals OFF; the lift then decides what the call is really handed, and an
  // arity that shrinks after the event was read (a guess, then the trim) can leave the address out
  // of the call while its stores stay excused. The one-word licence has this re-check
  // (`recheckWholeFramePremise`); this is the same one at any frame size. Only where the analysis
  // would refuse WITHOUT the escapes, so an escape that excused nothing asks nothing of the IR.
  // The ablation removes escapes only: an `indexed-read` rests on nothing the lift decides again
  // (`StackArgsIndexedRead`, frontend/stackargs.ts).
  const escapeOffsets = new Set(
    [...entryReachable].flatMap((b) => eventBlocks[b].events.flatMap((ev) => (ev.kind === 'escape' ? [ev.off] : []))),
  );
  const escapesReliedOn: ReadonlySet<number> =
    outgoingArgs.blocker === null &&
    escapeOffsets.size > 0 &&
    outgoingArgsOver(eventBlocks.map((b) => ({ events: b.events.filter((ev) => ev.kind !== 'escape') }))).blocker !==
      null
      ? escapeOffsets
      : new Set();
  const callsReliedOn: ReadonlySet<Instr> = new Set(
    escapesReliedOn.size === 0
      ? []
      : [...escapedOffsetOf.keys()].filter((ins) => ins.mnemonic === 'bl' || ins.mnemonic === 'blx'),
  );

  const slotsOffReason = slotModelBlocker(asmBlocks, localArea, outgoingArgs);
  const slotsOk = slotsOffReason === null;

  // THE DEPTH EVERY OTHER BLOCK RUNS AT: what the entry block leaves, where `frameDepthBlocker`
  // proves no block but a returning one moves sp again. Not where the entry is itself a loop
  // target (its prologue would run twice) or returns (no block runs after it).
  const entry = asmBlocks[0];
  const entryWalk = makeFrameWalk({ argRegs: target.argRegs, start: 0 });
  for (const ins of entry.instrs) {
    if (!classifyXfer(ins)) {
      entryWalk.step(ins);
    }
  }
  const entryEnd = entry.instrs[entry.instrs.length - 1];
  const settledDepth =
    frameDepthBlocker(asmBlocks) === null &&
    preds[0].length === 0 &&
    !(entryEnd !== undefined && classifyXfer(entryEnd) === 'return')
      ? entryWalk.depthNow()
      : null;

  // …AND THE ONE OFFSET THAT MUST NOT BE A SLOT. When `capturedObjectIsTheWholeFrame` holds, the
  // frame is one word and a callee is being handed its address, so an `[sp,#0]` access is an access
  // to THAT OBJECT — provisionally, since the audit is what proves the object is a local at all. Keying it as an SSA slot instead moves the value into a
  // register and deletes the store from memory — and the callee reading it through the pointer is
  // invisible to every check the slot model makes, so the deletion would be silent.
  //
  // The frame-object audit does catch the collision today ("one byte, two models"), as a DECLINE.
  // Routing the access through an `laddr` here is what turns that decline into the lift, and it
  // hands the audit the same object it would have judged anyway — offset, width and escape all
  // come from the machine.
  //
  // Word accesses only, and only while the slot model is on: a sub-word or register-offset
  // `[sp,#k]` anywhere turns the whole model off (slotModelBlocker), and the `mov rD, sp` arm then
  // declines the capture rather than reaching this.
  //
  // THE SAME HOLDS AT EVERY OFFSET A CONSTANT CAPTURE NAMES. `vu32 t = -1; CpuSet(&t, …)` above an
  // outgoing block is `str r4, [sp, #0x4] / add r0, sp, #0x4 / bl CpuSet`: the store is to the
  // object whose address the call is handed. Those offsets are read off the text before the lift
  // (`constantCaptureOffsets`), from the same walk the lift folds captures by. Above the outgoing
  // block only — a word staged there is an argument the call reads as a slot — and inside the
  // reserved area, where a slot could have been.
  //
  // …AND EVERY WORD OF THE BYTES A FIRST AUDIT ASKED TO KEEP AS ONE OBJECT (`oneObject`), where a
  // device may read the frame, or a callee write it, without bound: a word there is memory the
  // device reads or the callee writes, not a slot.
  const isFrameObjectAccess = (base: string, off: number, regOff: string | undefined, width: number): boolean =>
    slotsOk &&
    isSpReg(base) &&
    regOff === undefined &&
    width === 4 &&
    ((capturedObjectIsTheWholeFrame && off === 0) ||
      (constantCaptureOffsets.has(off) && off >= outgoingArgs.area && off + 4 <= localArea) ||
      (off === 0 && frameBaseIsTheObject && localArea >= 4) ||
      (escapesHere &&
        off >= outgoingArgs.area &&
        off + 4 <= localArea &&
        returnStorage.some((r) => r.to !== undefined && off >= r.from && off + 4 <= r.to)) ||
      (inByValueBlock(off, 4) && off >= outgoingArgs.area && off + 4 <= localArea) ||
      (oneObject !== undefined && off >= oneObject.from && off + 4 <= oneObject.to));

  // LOCAL STACK SLOTS. A spill or a local that never has its address taken is transparent to
  // dataflow: `str rX,[sp,#k]` … `ldr rY,[sp,#k]` moves a value, it does not touch memory anyone
  // else can see. Modelling it as an SSA variable keyed by the offset (the same `sp@<off>` spelling
  // the MIPS frontend uses) makes it exactly that, and Braun's phi construction handles a slot that
  // is read-modify-written across a loop with no extra machinery.
  //
  // What Thumb does NOT inherit from MIPS: keying by the RAW sp offset is only sound while sp holds
  // the same value at every access, and MIPS gets that for free (IDO establishes sp with one
  // `addiu` and never moves it). Thumb's `push` moves sp, so constancy has to be PROVEN here.
  //
  // A WHOLE WORD OF THIS FUNCTION'S OWN RESERVED LOCAL AREA — the shape the ldr and str arms model
  // as an SSA slot (`sp@<off>`) instead of memory. The two arms spelled these seven terms out
  // twice — the ldr arm with the reaching-def test as an eighth — which is one edit away from
  // disagreeing about which bytes are private.
  //
  // Each term is a refusal:
  //   * `slotsOk`      — the frame must be proven private and immovable (slotModelBlocker)
  //   * sp base, no register index — `[sp, rX]` names no fixed slot
  //   * word width, word-aligned, non-negative — the model keys whole aligned words and nothing else
  //   * `off + 4 <= localArea` — strictly inside the EXPLICITLY reserved area. Not merely inside the
  //     frame: above it sits the callee-saved block the epilogue pops, and above THAT the incoming
  //     argument area, so a slot straying up there would either fight the `pop` or claim the
  //     caller's word.
  //
  // What is NOT here, deliberately: the load side's reaching-def test. That one is impure (it asks
  // the SSA builder) and one-sided — a store needs no reaching def — so it stays at the ldr arm.
  const isOwnFrameWordSlot = (base: string, off: number, regOff: string | undefined, width: number): boolean =>
    slotsOk &&
    isSpReg(base) &&
    regOff === undefined &&
    width === 4 &&
    off % 4 === 0 &&
    off >= 0 &&
    off + 4 <= localArea;

  // THE LIVE-IN PARTITION (frontend/ssa.ts, LiveInModel). `[0, localArea)` is the whole of what this
  // function owns: an incoming stack argument is keyed `@sarg<k>` rather than `sp@<off>` precisely
  // because it sits at or above this frame, so `callerParams` is empty. `localArea` is 0 whenever
  // the prologue walk cannot measure the frame, and the empty range then refuses every slot —
  // `slotOff` applies the same bound when minting keys, so this is the independent check. It is
  // stated once, as ranges, for the two consumers that read it: the SSA builder and the frame-object
  // audit (`auditFrameObjects`), which is ISA-neutral because of it.
  const partition = {
    ownedLocals: { from: 0, to: localArea },
    // NOT THE SAME RANGE, AND NOT THE SAME CLAIM. `ownedLocals` answers "is a def-less read here
    // an uninitialised local?" — and the outgoing stack-argument area IS owned, so it starts at 0.
    // `declaredLocals` answers "is a spill here a DECLARATION RANK?", which `ir/core.ts`
    // `SlotHomes` and `l3/slotorder.ts` consume, and an argument slot's offset is an ABI POSITION,
    // not an `expand_decl` rank. Under agbcc's ACCUMULATE_OUTGOING_ARGS that area sits at the
    // BOTTOM of `localArea`, so the declared range starts where the largest licensed block ends
    // (`frontend/stackargs.ts`). A refusal there licenses nothing and reports `area` 0, so the two
    // ranges coincide exactly when no argument word was proved, and the narrowing can only ever
    // skip offsets a callee's declaration and this function's own stores agreed on.
    declaredLocals: { from: outgoingArgs.area, to: localArea },
  };
  return {
    localArea,
    savedRegs,
    saveCarriers,
    capturedObjectIsTheWholeFrame,
    escapesReliedOn,
    callsReliedOn,
    captureOffsetOf,
    frameAddressesAtCall: frameAddressesAt(asmBlocks, preds, entryReachable, calls.callClobbers, {
      at: (ins) => ins.mnemonic === 'bl' || ins.mnemonic === 'blx',
      indexSums: true,
    }),
    outgoingArgs,
    loadedWords: loadedFrom === undefined ? undefined : { from: loadedFrom, bound: loadedBound },
    slotsOffReason,
    slotsOk,
    settledDepth,
    partition,
    isFrameObjectAccess,
    isOwnFrameWordSlot,
    narrowReloadOf,
    narrowReloadCopies,
    releasableHomes,
    exactBodies,
  };
}

// WHICH FRAME ADDRESS DOES EACH REGISTER HOLD WHEN `consumes` FIRES? Every question this file
// asks of a captured frame address before the lift is this one — the two frame-base escapes, and
// which offsets a constant capture names — so they get ONE walk, the same rule `definiteRegList`
// and `regListOf` are written down for, and for the same reason: two
// hand-rolled copies of a safety walk drift to unequal strength, and the one a future editor
// does not fix is an ACCEPTANCE that over-approximates. `held` maps a register to the frame
// offset its value is sp plus; `consumes` is called on every instruction, before the call clear.
//
// ENTRY-REACHABLE, BLOCK-LOCAL AND KILLED WHERE `ends` SAYS, because this feeds ACCEPTANCES and
// so may never over-approximate. Unreachable blocks are skipped for the same reason (a)'s reload
// scan skips them — an instruction that never executes is not a fact about the frame, and one
// appended `mov r0, sp; bl use` after the return would license a whole function. A block is
// straight-line, so a capture that is still held when the consuming instruction is decoded is
// held on every execution that reaches it; and a register is dropped at any instruction `ends`
// says ends it, which over-kills wherever it cannot name the written register and over-killing
// only costs a decline.
//
// TWO KILL RULES, because the walk answers two questions. WHICH OFFSET A REGISTER HOLDS changes
// only at a write (`mayWriteReg`): agbcc addresses through a capture and then moves it (`mov r2,
// sp / adds r2, #5 / strb r0, [r2] / … / adds r2, #2`), so the `strb` must not end the walk
// before the second move. WHETHER THE FRAME BASE WAS HANDED OVER is the escape licences'
// question, and there the capture has to reach the consumer UNTOUCHED (`mentionsReg`): a copy
// addressed through and still live at a call is an addressing copy, not an argument —
// `EReader_Reset` is `mov r1, sp / strh r0, [r1] / … / bl` into callees that take nothing.
// WHAT THE RECEIVER CAN READ is the third question, the outgoing-argument analysis's `escape`
// event, and it reads the first rule: sa3's `sub_8060940` fills its object through the very copy it
// passes (`mov r0, sp / strb r3, [r0, #8] / bl use`). What keeps `EReader_Reset` out there is the
// receiver rule both share (`frameAddressReceivers`): a callee declared to take nothing is handed
// no register. And an undeclared callee that took a stack word needs all four argument registers
// written for it first, which the write rule sees, so a capture still held in one at the `bl` is
// passed to it.
//
// A `bl` CLEARS EVERY HELD REGISTER, and for the callee escape that is the ABI — the argument
// registers are the only ones it tests and the callee clobbers them. The publish escape can hold
// r4-r7, which AAPCS says the callee PRESERVES, so there the clear is not an ISA fact but a
// deliberate blunt over-kill in the direction that costs a decline; a test pins the decline so
// the over-approximation is a decision on the record rather than a regression found later.
//
// `indexedAt` is the second half of what a register holding an INDEXED frame address (offset NaN in
// `held`) is known to hold: the frame offset the address was based at before the index was added,
// where `frameAddressDefined` can say. It is killed with `held`, by the same rule, so the one walk
// that reads it (a load through an index, the outgoing-argument `indexed-read` event) and the ones
// that ask what a register holds cannot disagree about which register holds a frame address.
function heldFrameWalk(
  asmBlocks: readonly AsmBlock[],
  entryReachable: ReadonlySet<number>,
  ends: (ins: Instr, r: string) => boolean,
  consumes: (ins: Instr, held: ReadonlyMap<string, number>, indexedAt: ReadonlyMap<string, number>) => boolean,
): boolean {
  for (const b of entryReachable) {
    const ab = asmBlocks[b];
    const held = new Map<string, number>();
    const indexedAt = new Map<string, number>();
    for (const ins of ab.instrs) {
      if (consumes(ins, held, indexedAt)) {
        return true;
      }
      if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
        held.clear();
        indexedAt.clear();
        continue;
      }
      const carried = frameAddressDefined(ins, held, indexedAt);
      for (const r of [...held.keys()]) {
        if (ends(ins, r)) {
          held.delete(r);
          indexedAt.delete(r);
        }
      }
      if (carried !== null) {
        held.set(carried[0], carried[1]);
        if (carried[2] === undefined) {
          indexedAt.delete(carried[0]);
        } else {
          indexedAt.set(carried[0], carried[2]);
        }
      }
    }
  }
  return false;
}

// THE LOADS THROUGH A POINTER STEPPED UP FROM A FRAME CAPTURE, each with the lowest frame offset it
// can read and where it sits. agbcc strength-reduces `for (i = 0; i < n; i++) use(a[i])` over a
// local array to a pointer captured before the loop and stepped by the load itself: `mov r5, sp`
// … `.L6: ldmia r5!, {r0}` … `blt .L6`. The load is in another block than the capture, so
// `heldFrameWalk`, block-local because it feeds acceptances, never sees it.
//
// A MUST-HOLD ACROSS BLOCKS, the greatest fixpoint: a register is held at a block's start only
// where EVERY live predecessor leaves it held with the SAME base, and the entry starts empty (an
// incoming argument register holds the caller's value). The base is where the pointer was formed —
// a capture of known offset, `mov rD, sp` (0) or `add rD, sp, #k` (k) — and it is kept only by
// what moves the pointer UP: `ldmia rN!` with rN not in its list (Thumb-1 writes the base back
// whatever the `!` says), `add rN, #c` / `add rD, rN, #c` with c > 0, and a copy `mov rD, rN` /
// `add rD, rN, #0`. Every other write of the register ends it (`mayWriteReg`, which over-answers),
// a call ends what it clobbers (`clobbers`; r4-r7 are callee-saved), and any write of sp ends
// everything. So every address the register can hold is at or above its base, and a load through
// it at displacement d >= 0 reads from base + d up. A pointer formed BELOW its array (`a - 1`) is
// a capture whose own offset is that lower word, which this reports as the base.
//
// …AND THE LOWEST WORD IT CAN READ, `low`: the capture's offset plus every constant `add` since, the
// least over the paths that meet (a loop's back edge brings the stepped value, so its header keeps
// the entry's). `base` is the coarser bound its callers have always read; `low` is what a read
// past a call nothing sizes reads (`steppedReadOf`): `mov r6, sp; add r6, #0xe` then `ldrh r2, [r6]`
// reads from [sp,#14] up, not from [sp,#0].
//
// Only a load through a register that has been STEPPED is reported: one through an unmoved capture
// is the slot model's and `heldFrameWalk`'s, which read its exact offset.
//
// …AND WHETHER A HELD FRAME ADDRESS WAS MOVED WHERE NO STEP TRACKS IT (`moved`): a data-processing
// instruction that computes a new value from a held register other than by a copy or a constant
// `add` of at least 0 — agbcc's reverse loop `add r2, sp, #0xc` ... `ldr r1, [r2]; sub r2, r2, #4`,
// or an index added to a held capture — or a store of a held register, whose reload nothing here
// follows. Such a pointer may read any word beneath its capture, and
// nothing here reports the read, so the frontend withholds every licence that rests on no word
// below a capture being read (frontend/stackargs.ts "AN EXACT BODY"). Over-answers: a value
// computed from a frame address that is no address (a compare's difference) counts too.
function steppedFrameReads(
  asmBlocks: readonly AsmBlock[],
  preds: readonly (readonly number[])[],
  entryReachable: ReadonlySet<number>,
  clobbers: readonly string[],
): { reads: Map<Instr, { at: number; low: number; b: number; i: number }>; moved: boolean } {
  type Hold = { base: number; low: number; stepped: boolean };
  type Held = ReadonlyMap<string, Hold>;
  let moved = false;
  const step = (ins: Instr, held: Map<string, Hold>): void => {
    // …a store of a held register (`str r2, [sp, #8]`, `push {r2}`): a reload of it is a register
    // nothing here holds, so a step of that would go unseen
    const stored = /^str[bh]?$/.test(ins.mnemonic)
      ? [ins.ops[0]]
      : /^(?:push|stmia)$/.test(ins.mnemonic)
        ? (regListOf(ins.mnemonic === 'push' ? ins.ops : ins.ops.slice(1)) ?? [...held.keys()])
        : [];
    if (stored.some((r) => r !== undefined && held.has(reg(r)))) {
      moved = true;
    }
    if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
      clobbers.forEach((r) => held.delete(r));
      return;
    }
    if (modifiesSp(ins)) {
      held.clear();
      return;
    }
    const [d, s1, s2] = ins.ops.map((o) => (o === undefined ? o : reg(o).replace(/!$/, '')));
    let def: [string, Hold] | null = null;
    // the registers a data-processing instruction reads: every operand past the first, and the
    // first too in Thumb's two-operand form (`sub r2, #4`, `add r2, r3`) unless it only writes it
    const sources =
      !WRITES_OPERAND_0.test(ins.mnemonic) || d === undefined
        ? []
        : s2 !== undefined || /^(?:mov|mvn|neg)s?$/.test(ins.mnemonic)
          ? [s1, s2]
          : [d, s1];
    if (ins.mnemonic === 'ldmia' && d !== undefined && held.has(d)) {
      const list = regListOf(ins.ops.slice(1));
      if (list !== null && !list.includes(d)) {
        def = [d, { ...held.get(d)!, stepped: true }];
      }
    } else if (d !== undefined && !isSpReg(d)) {
      if (capturesSp(ins)) {
        def = [d, { base: 0, low: 0, stepped: false }];
      } else if (/^movs?$/.test(ins.mnemonic) && s2 === undefined && s1 !== undefined && held.has(s1)) {
        def = [d, held.get(s1)!];
      } else if (/^adds?$/.test(ins.mnemonic)) {
        const [src, by] = s2 === undefined ? [d, s1] : [s1, s2];
        if (src !== undefined && by !== undefined && IMM_LITERAL.test(by)) {
          const c = imm(by);
          if (isSpReg(src) && c >= 0) {
            def = [d, { base: c, low: c, stepped: false }];
          } else if (held.has(src) && c >= 0) {
            const from = held.get(src)!;
            def = [d, c === 0 ? from : { base: from.base, low: from.low + c, stepped: true }];
          }
        }
      }
    }
    if (def === null && sources.some((r) => r !== undefined && held.has(r))) {
      moved = true;
    }
    for (const r of [...held.keys()]) {
      if (mayWriteReg(ins, r)) {
        held.delete(r);
      }
    }
    if (def !== null) {
      held.set(def[0], def[1]);
    }
  };
  const meet = (a: Held | undefined, b: Held): Map<string, Hold> => {
    const out = new Map<string, Hold>();
    for (const [r, v] of b) {
      const u = a === undefined ? v : a.get(r);
      if (u !== undefined && u.base === v.base) {
        out.set(r, { base: v.base, low: Math.min(u.low, v.low), stepped: u.stepped || v.stepped });
      }
    }
    return out;
  };
  const same = (a: Held | undefined, b: Held): boolean =>
    a !== undefined &&
    a.size === b.size &&
    [...b].every(([r, v]) => a.get(r)?.base === v.base && a.get(r)?.low === v.low && a.get(r)?.stepped === v.stepped);
  // undefined = not yet reached by the fixpoint: the top, which every meet ignores
  const atStart: (Held | undefined)[] = asmBlocks.map(() => undefined);
  const atEnd: (Held | undefined)[] = asmBlocks.map(() => undefined);
  for (let changed = true; changed;) {
    changed = false;
    for (let b = 0; b < asmBlocks.length; b++) {
      if (!entryReachable.has(b)) {
        continue;
      }
      let start: Held | undefined = b === 0 ? new Map() : undefined;
      if (b !== 0) {
        for (const q of preds[b]) {
          const out = entryReachable.has(q) ? atEnd[q] : undefined;
          if (out !== undefined) {
            start = meet(start, out);
          }
        }
      }
      if (start === undefined) {
        continue;
      }
      const held = new Map(start);
      for (const ins of asmBlocks[b].instrs) {
        step(ins, held);
      }
      atStart[b] = start;
      if (!same(atEnd[b], held)) {
        atEnd[b] = held;
        changed = true;
      }
    }
  }
  const reads = new Map<Instr, { at: number; low: number; b: number; i: number }>();
  for (const b of entryReachable) {
    const start = atStart[b];
    if (start === undefined) {
      continue;
    }
    const held = new Map(start);
    asmBlocks[b].instrs.forEach((ins, i) => {
      const through = (r: string | undefined, d: number): void => {
        const h = r === undefined ? undefined : held.get(reg(r).replace(/!$/, ''));
        if (h !== undefined && h.stepped && d >= 0) {
          reads.set(ins, { at: h.base + d, low: h.low + d, b, i });
        }
      };
      if (ins.mnemonic === 'ldmia') {
        through(ins.ops[0], 0);
      } else if (SINGLE_LOAD.test(ins.mnemonic) && ins.ops[1] !== undefined) {
        const addr = parseAddr(ins.ops[1]);
        if (addr.regOff === undefined) {
          through(addr.base, addr.off);
        }
      }
      step(ins, held);
    });
  }
  return { reads, moved };
}

// The register an instruction leaves holding a frame address, and that address's offset, or
// null. The shapes that carry one: the capture itself (`mov rD, sp`, `add rD, sp, #k`), a copy
// of a held register (`mov rD, rS`, and agbcc's `add rD, rS, #0`), and a held register moved by
// a constant (`add rD, rS, #c`, `add rD, #c`, and `sub rD, rS, #c` / `sub rD, #c`, which is how
// agbcc prints a negative one: thumb.md addsi3, `mov r5, sp / sub r5, #0x4` for `a - 1`). The
// offset may then lie below sp, where nothing of this frame lives. Everything else only kills.
//
// …AND A FRAME ADDRESS MOVED BY A REGISTER, at an offset nothing here knows (NaN): sp or a held
// register plus a runtime index, `add r2, r2, sp` — agbcc's `&buf[i]` — or `mov r1, sp / add r0,
// r1, r4`. It names no one word, so no walk that asks for an offset can credit it (NaN equals
// none, and an escape at NaN is no escape); what it is carried for is the "may hold a frame
// address" questions: without it an undeclared call's guessed arity drops `&buf[i]` with no
// refusal (`g3(a, b, &buf[i])` as `g3()`).
//
// …WITH THE OFFSET IT WAS BASED AT, the third element, where that is known (`indexedAt` holds the
// sources'): sp or a held constant capture plus a register that holds no frame address, an indexed
// address plus a further plain index, a copy, or a constant move — agbcc adds an array's offset
// after the index (`add r0, r0, sp / add r0, #8`), and moves `(b - 3)[i]`'s down after it (`add r1,
// sp, #8 / add r1, r0, r1 / sub r1, #0xc`), so the base is sp's offset at the index add plus every
// constant moved by after it. Two frame addresses summed leaves it unknown. The base is where the
// address was formed, not proof of an object there: a pointer the source forms below its array (`a
// - 1`) is based beneath it, below sp itself where the array is at [sp,#0) (frontend/stackargs.ts
// `loadedWordBound` says what that costs).
function frameAddressDefined(
  ins: Instr,
  held: ReadonlyMap<string, number>,
  indexedAt: ReadonlyMap<string, number> = new Map(),
): [string, number, number?] | null {
  const [d, s1, s2] = ins.ops;
  if (d === undefined || isSpReg(d)) {
    return null;
  }
  if (capturesSp(ins)) {
    return [reg(d), 0];
  }
  if (/^movs?$/.test(ins.mnemonic) && s2 === undefined && s1 !== undefined && held.has(reg(s1))) {
    const base = indexedAt.get(reg(s1));
    return base === undefined ? [reg(d), held.get(reg(s1))!] : [reg(d), held.get(reg(s1))!, base];
  }
  const subtracts = /^subs?$/.test(ins.mnemonic);
  if (/^adds?$/.test(ins.mnemonic) || subtracts) {
    const [src, by] = s2 === undefined ? [d, s1] : [s1, s2];
    if (src === undefined || by === undefined || (subtracts && !IMM_LITERAL.test(by))) {
      return null;
    }
    const at = (r: string): number | undefined => (isSpReg(r) ? 0 : held.get(reg(r)));
    // where the frame address in `r` was based: its own offset, or its index's base
    const basedAt = (r: string): number | undefined => {
      const o = at(r);
      return o !== undefined && Number.isFinite(o) ? o : isSpReg(r) ? undefined : indexedAt.get(reg(r));
    };
    if (!IMM_LITERAL.test(by)) {
      const [a, c] = [at(src), at(by)];
      if (a === undefined && c === undefined) {
        return null;
      }
      const base = a !== undefined && c !== undefined ? undefined : basedAt(a !== undefined ? src : by);
      return base === undefined ? [reg(d), NaN] : [reg(d), NaN, base];
    }
    const from = at(src);
    if (from === undefined) {
      return null;
    }
    const k = subtracts ? -imm(by) : imm(by);
    const moved = Number.isFinite(from) ? undefined : indexedAt.get(reg(src));
    return moved === undefined ? [reg(d), from + k] : [reg(d), NaN, moved + k];
  }
  return null;
}

// A NARROW RELOAD OF A WORD SLOT, read through a copy of sp. agbcc promotes a `u8`/`u16` local to
// a word (thumb.h PROMOTE_MODE), spills it with `str`, and where a use is narrow it reloads only
// the narrow part. Thumb has no sp-relative `ldrb`/`ldrh`, so that reload goes through a copy of
// sp made for it alone: `add r3, sp, #0x28 / ldrb r3, [r3]` (a byte slot past the `ldrb` offset
// range), `mov r2, sp / ldrh r2, [r2, #0x4]`. The narrow bytes are the slot's LOW-ORDER part —
// on a little-endian target its own address, on a big-endian one its last `width` bytes — so the
// load reads the stored word's value narrowed, `zext(sp@<slot>)`, and the copy names no object.
//
// What this finds is a shape and not yet a licence; the copy is a capture everywhere it fails:
//   * the copy is `mov rD, sp` or `add rD, sp, #c`, entry-reachable, and in ONE block it is read
//     by exactly one instruction, a zero-extending `ldrb`/`ldrh` at an immediate offset from rD,
//     after which the address is dead: the load writes rD itself, or it writes another register
//     and the caller's `diesAfter` proves no path from it reads rD before writing it. Anything else
//     that mentions rD before the load (a second load, a store through it, an escape), a call, a
//     control transfer or a write of sp ends the search, and the copy stays a capture.
//   * the load's bytes are the low-order part of a whole aligned word of the reserved local area.
//     A load at any other byte of the word is not that word's value narrowed, whatever it reads.
//   * `ldrsb`/`ldrsh` exist only register-offset in Thumb-1, and agbcc's signed use reloads a word
//     and shifts (measured), so no signed shape is taken.
// What the caller then adds, because it needs the frame model: a word `str` to the slot in live
// code, the slot named by no other capture, no argument's home, outside a by-value block and
// outside the one object (`measureThumbFrame`), and at the lowering a slot the word reload would
// read (`lowerLoad` `readsOwnSlot`). A narrow STORE into
// the slot through any other address is the frame-object audit's: it sees that slot used and the
// object overlapping it, the "one byte, two models" refusal. Inside the one object the same
// reading is frame-objects.ts `narrowReadsOfWords`, on the object's members, after this pass.
function narrowSlotReloads(
  asmBlocks: readonly AsmBlock[],
  entryReachable: ReadonlySet<number>,
  localArea: number,
  littleEndian: boolean,
  diesAfter: (b: number, from: number, r: string) => boolean,
): Map<Instr, { copy: Instr; slot: number }> {
  const found = new Map<Instr, { copy: Instr; slot: number }>();
  for (const b of entryReachable) {
    const instrs = asmBlocks[b].instrs;
    instrs.forEach((copy, at) => {
      const [d, s1, s2] = copy.ops;
      const from = capturesSp(copy)
        ? 0
        : /^adds?$/.test(copy.mnemonic) && isSpReg(s1) && s2 !== undefined && IMM_LITERAL.test(s2)
          ? imm(s2)
          : null;
      if (from === null || d === undefined || isSpReg(d)) {
        return;
      }
      const rD = reg(d);
      for (let li = at + 1; li < instrs.length; li++) {
        const ins = instrs[li];
        if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx' || classifyXfer(ins) !== null || modifiesSp(ins)) {
          return;
        }
        if (!mentionsReg(ins, rD)) {
          continue;
        }
        const width = ins.mnemonic === 'ldrb' ? 1 : ins.mnemonic === 'ldrh' ? 2 : 0;
        const addr = ins.ops[1] === undefined ? null : parseAddr(ins.ops[1]);
        if (width === 0 || addr === null || reg(addr.base) !== rD || addr.regOff) {
          return;
        }
        if (reg(ins.ops[0] ?? '') !== rD && !diesAfter(b, li + 1, rD)) {
          return;
        }
        const slot = from + addr.off - (littleEndian ? 0 : 4 - width);
        if (slot % 4 === 0 && slot >= 0 && slot + 4 <= localArea) {
          found.set(ins, { copy, slot });
        }
        return;
      }
    });
  }
  return found;
}

// THE FRAME ADDRESSES REGISTERS HOLD AT EACH CALL — and, asked again, at each word store — two
// ways. The shapes carried are `frameAddressDefined`'s, and a write of anything else ends one, as in
// `heldFrameWalk`.
//   - `may`: on SOME path from the entry, ACROSS blocks, joined by union — the question is a
//     refusal's, so a capture made in one block and handed over in the next (`mov r5, sp` / … /
//     `.L3: add r3, r5, #0` / `bl`) must count, and a call ends only what it clobbers, because a
//     capture in r4-r7 outlives it. Two paths that disagree on the offset leave it unknown (NaN).
//     The entry block starts empty, which keeps an incoming argument register from counting:
//     nothing arrives in it but the caller's value.
//   - `must`: defined in the instruction's own block, which every path to it runs.
//
// `indexSums` says whether a frame address moved by a register (`&buf[i]`, offset NaN) is carried.
// The calls' question carries it: an undeclared call's guessed arity must not drop `&buf[i]`. The
// stores' question (`frameAddressReceivers`: is this store's base a frame address, so the store
// writes INTO this frame?) does not, and a register holding only an index sum is then no frame
// address there: measured, klonoa's `DmaControllerInit` sums a frame address into the register it
// later loads its DMA register's address into, and its publish stopped counting as one. A store
// through `&buf[i]` stays the counted-as-leaving imprecision `frameAddressReceivers` states. The
// index sum is the INSTRUCTION, not the NaN offset: an address two paths left at different offsets
// is NaN too and still a frame address (a loop's `add r2, #4` over a capture).
function movedByARegister(ins: Instr): boolean {
  const [d, s1, s2] = ins.ops;
  const by = s2 === undefined ? s1 : s2;
  return /^adds?$/.test(ins.mnemonic) && d !== undefined && by !== undefined && !IMM_LITERAL.test(by);
}
interface FrameAddressesAtCall {
  readonly may: ReadonlyMap<string, number>;
  readonly must: ReadonlyMap<string, number>;
}
function frameAddressesAt(
  asmBlocks: readonly AsmBlock[],
  preds: readonly (readonly number[])[],
  entryReachable: ReadonlySet<number>,
  clobbers: readonly string[],
  { at, indexSums }: { readonly at: (ins: Instr) => boolean; readonly indexSums: boolean },
): ReadonlyMap<Instr, FrameAddressesAtCall> {
  const atCall = new Map<Instr, FrameAddressesAtCall>();
  const out = asmBlocks.map(() => new Map<string, number>());
  const step = (ins: Instr, held: Map<string, number>): void => {
    if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
      clobbers.forEach((r) => held.delete(r));
      return;
    }
    const carried = frameAddressDefined(ins, held);
    for (const r of [...held.keys()]) {
      if (mayWriteReg(ins, r)) {
        held.delete(r);
      }
    }
    if (carried !== null && (indexSums || !movedByARegister(ins))) {
      held.set(carried[0], carried[1]);
    }
  };
  const flow = (b: number, record: boolean): Map<string, number> => {
    const may = new Map<string, number>();
    for (const p of preds[b] ?? []) {
      for (const [r, off] of out[p]) {
        may.set(r, !may.has(r) || may.get(r) === off ? off : NaN);
      }
    }
    const must = new Map<string, number>();
    for (const ins of asmBlocks[b].instrs) {
      if (record && at(ins)) {
        atCall.set(ins, { may: new Map(may), must: new Map(must) });
      }
      step(ins, may);
      step(ins, must);
    }
    return may;
  };
  const same = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>) =>
    a.size === b.size && [...a].every(([r, off]) => b.has(r) && Object.is(b.get(r), off));
  for (let changed = true; changed;) {
    changed = false;
    for (const b of entryReachable) {
      const next = flow(b, false);
      if (!same(next, out[b])) {
        out[b] = next;
        changed = true;
      }
    }
  }
  for (const b of entryReachable) {
    flow(b, true);
  }
  return atCall;
}

// THE REGISTERS AN INSTRUCTION HANDS TO CODE OUTSIDE THIS FUNCTION — the one definition of a frame
// address escaping, which every escape walk in `measureThumbFrame` reads, so which registers a
// callee reads and which stores leave the frame are decided once.
//
// A CALL hands over the argument registers its callee's DECLARATION reads — one per 32-bit word,
// so `g(void)` is handed nothing — and every argument register where nothing declares it. A call
// through a register (`blx r3`, a `_call_via_r3` thunk) branches THROUGH that register; it does not
// pass it, and through argument register rK it hands over r0..r(K-1) alone, the bound the lowering
// reads it at (agbcc's `*call_indirect` puts the address in a register no argument is live in, and
// fills the arguments from r0 up). "Every register" is wider than what the lift passes an
// undeclared callee — a guessed count — and the two agree on a frame address only because the
// lowering refuses to leave one out (`lowerCall`'s `leftOut`, over `frameAddressesAt`, which holds
// at each call a superset of what the walks here hold) — of
// the registers its guess leaves out, of those the trim cuts afterwards (`GuessedCallSite.
// trimmed`), and of those the call's own block wrote that the ranked `/setup-args` reading would
// cut, which is withheld for that site instead (it runs in the ranker, after the audit below). Where
// the outgoing-argument verdict leans on an escape, the audit re-proves it of the lifted IR as well
// (`escapesReliedOn`), which catches a shrink inside the lift that bypassed the question, and
// `/setup-args` is not offered at a call that hands out such an escape (`lowerCall`'s
// `withholdsSetupArgs`), since this definition read every argument register it holds as handed
// over; at the function's other calls the reading asks `leftOut` of every register it cuts
// (`asksEveryCut`), an earlier block's frame address included. Elsewhere that a value an EARLIER
// block left is dead is the whole guess of that reading, and agbcc does leave a dead `mov r3, sp`
// base in a call's argument registers (sa3 sub_805DADC). Those cuts are asked of the lifted IR instead: the reading is withheld where the cut leaves the object
// it addresses with no reader (`frontend/call-arity.ts` cutsUnreadFrameObjects).
//
// A WORD `str` hands its source register to whoever reads the memory it writes, unless the base is
// sp or a register that may hold a frame address AT THAT STORE (`frameAddressesAt`'s `may`, over
// every path from the entry): then the address is written INTO this frame, and nothing outside has
// been handed it. Asked per store, not of the register's name: agbcc reuses one register for both
// inside a function — `DmaFill32(0, gP, n); g(); use(&w);` publishes through `ldr r0, =0x040000D4 /
// mov r1, sp / str r1, [r0]` and later passes `add r0, sp, #4` in the same r0, and the publish is
// a pool constant's store whatever r0 holds elsewhere; so is one through a pointer loaded from a
// global or a call's result. The audit's re-proof (`publishedOutward`) asks it per VALUE too. A
// frame address the base reached through memory is the one this misses, and it counts as leaving,
// as does a store through `&buf[i]` (`indexSums`). A `strh`/`strb` hands over part of an address,
// which no reader can follow.
function frameAddressReceivers(
  ins: Instr,
  target: TargetDescription,
  calls: CallDeclarations,
  frameAddressesAtStore: ReadonlyMap<Instr, FrameAddressesAtCall>,
): readonly string[] {
  if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
    const targetReg = calleeRegister(ins, target);
    const declared = targetReg === null ? calls.declaredCall(ins.ops[0] ?? '?') : null;
    // …and through argument register rK, r0..r(K-1) alone: the lowering reads no more, from the
    // same answer (`argRegisterBound` of `THUMB_CALL_LOWERING`), and agbcc passes no more
    // (`_call_via_rK`)
    const through = typeof targetReg === 'string' ? argRegisterBound(THUMB_CALL_LOWERING, target, targetReg) : -1;
    const words =
      declared?.widths.reduce((n, w) => n + Math.ceil(w / 32), 0) ?? (through < 0 ? target.argRegs.length : through);
    return target.argRegs.slice(0, words).filter((r) => r !== targetReg);
  }
  if (ins.mnemonic !== 'str') {
    return [];
  }
  const { base } = parseAddr(ins.ops[1] ?? '');
  return isSpReg(base) || frameAddressesAtStore.get(ins)?.may.has(reg(base)) !== false ? [] : [reg(ins.ops[0] ?? '')];
}

// Is the word-slot model safe for THIS function? Every disqualifier below leaves every `[sp,#k]`
// access on the old path, which declines — so the answer to "not sure" is the loud one.
// Returns null when the word-slot model is SAFE for this function, else the reason it is off —
// which the sp declines append, so a refused function names the capability actually missing
// instead of the generic "local stack frames". The gap histogram is the improvement loop's
// work-list; a misattributed refusal sends that loop to build the wrong thing.
function slotModelBlocker(
  asmBlocks: readonly AsmBlock[],
  localArea: number,
  outgoing: OutgoingArgs<Instr>,
): string | null {
  for (const ab of asmBlocks) {
    for (const ins of ab.instrs) {
      const acc = spMemAccess(ins);
      // A SUB-WORD access aliasing a word slot is the hazard MIPS paid for the hard way: routing
      // the word store to an SSA slot while the byte reload stays on the memory path drops the
      // store and reads uninitialised memory. One anywhere disables the model for the whole
      // function. A register offset can alias any slot, so it disqualifies the same way.
      if (acc && (acc.width !== 4 || acc.regOff)) {
        return acc.regOff
          ? 'a register-offset sp access can alias any slot'
          : 'a sub-word sp access aliases the word-slot model';
      }
      // sp escaping into a register is NOT a blocker. A plain COPY (`mov rD, sp`), a CONSTANT
      // offset from it (`add rD, sp, #k`) and a RUNTIME one (`add rD, sp, rX`, `add rD, sp`) are
      // the address-taken-local capability — the mov and add arms emit a `laddr`, plus the
      // index for the runtime form, and the post-lift frame-object audit proves every use. The
      // model's remaining precondition is a reserved local area for the object to live in: a
      // frameless function taking sp's address has nothing to model and refuses in those arms.
    }
  }
  const depthBlocker = frameDepthBlocker(asmBlocks);
  if (depthBlocker !== null) {
    return depthBlocker;
  }
  // OUTGOING ARGUMENTS — one analysis, and its refusals are this guard's. `analyzeOutgoingArgs`
  // decides per call whether the words staged at the bottom of the frame are a callee's
  // arguments; everything it cannot license refuses here, so a `[sp,#k]` access in such a
  // function still declines loud.
  if (outgoing.blocker !== null) {
    return outgoing.blocker;
  }
  // A `pop`/`ldm` off sp READS frame memory, and push/pop are transparent to dataflow, so a pop
  // taken while the local area is still reserved reads a slot this model has retargeted into SSA
  // — the load simply disagrees with the store. A real epilogue releases the locals first
  // (`add sp,#N; pop {…}`), which is what this requires; `pop {r1}` mid-frame does not.
  for (const ab of asmBlocks) {
    let released = 0;
    for (const ins of ab.instrs) {
      if ((ins.mnemonic === 'pop' || ins.mnemonic === 'ldmia') && released < localArea) {
        const base = ins.mnemonic === 'pop' ? 'sp' : (ins.ops[0] ?? '').replace(/!$/, '');
        if (isSpReg(base)) {
          return 'a pop reads the frame while the local area is still reserved';
        }
      }
      if ((ins.mnemonic === 'add' || ins.mnemonic === 'sub') && isSpReg(ins.ops[0])) {
        const d = spAdjust(ins);
        if (d !== null && d > 0) {
          released += d;
        }
      }
    }
  }
  return null;
}

// Is sp ONE VALUE at every frame access of this function, the one its prologue leaves? Null when it
// is, else why not. The slot model needs it because a slot's key IS the raw offset, and an incoming
// stack argument read outside the entry block needs it because its index is the offset less the
// depth (`makeFrameWalk`).
//
// Two shapes are legitimate and everything else refuses: a PROLOGUE (sp moves before the block
// touches the frame) and an EPILOGUE (sp moves after it has finished touching it, and the block
// returns, so nothing downstream can key a slot against the changed sp). A modification BETWEEN two
// accesses moves the frame under a slot already keyed, and only the entry block may deepen —
// elsewhere a pre-access modification would put the block at a different depth from the one the
// prologue established. So every block but the entry starts at the depth the entry leaves, and
// only a block that returns moves sp.
function frameDepthBlocker(asmBlocks: readonly AsmBlock[]): string | null {
  for (let bi = 0; bi < asmBlocks.length; bi++) {
    const ins = asmBlocks[bi].instrs;
    const mems = ins.map((x, i) => (touchesFrame(x) ? i : -1)).filter((i) => i >= 0);
    const mods = ins.map((x, i) => (modifiesSp(x) ? i : -1)).filter((i) => i >= 0);
    if (mods.length === 0) {
      continue;
    }
    const last = ins[ins.length - 1];
    const returns = last !== undefined && classifyXfer(last) === 'return';
    if (mems.length === 0) {
      // moves sp and never keys a slot itself: safe only if nothing downstream can key one
      if (!returns && bi !== 0) {
        return 'sp moves in a block that neither returns nor is the entry';
      }
      continue;
    }
    for (const m of mods) {
      if (m < mems[0]) {
        if (bi !== 0) {
          return 'a non-entry block establishes its own frame depth'; // not the prologue's
        }
      } else if (m > mems[mems.length - 1]) {
        if (!returns) {
          return 'sp unwinds mid-function and execution continues';
        }
      } else {
        return 'the frame moves between two accesses that keyed slots against it';
      }
    }
  }
  return null;
}

// THE EXPLICITLY RESERVED LOCAL AREA — the prologue's `add sp,sp,#-N`, and the frame the body
// sees. "Prologue" is everything before the entry block first touches the frame (or the whole
// block if it never does). A frame this cannot measure yields 0, which disables every slot
// (`off + 4 <= localArea` is then false).
//
// A slot must live strictly inside this, not merely inside the whole frame: the rest of the frame
// is the callee-saved block the entry `push` wrote, which belongs to the epilogue's `pop`, so a
// `str` there is retargeted away from the memory the pop will read. Which is also why this is NOT
// the walk `argIndex` uses — `makeFrameWalk`'s `delta` counts a `push` at 4 bytes per register and
// this skips it, because the callee-saved block sits ABOVE the local area. The cost of that
// difference is the push/pop arm below.
function reservedLocalArea(entry: AsmBlock): number {
  // The PROLOGUE only — everything before the entry block first touches the frame. Summing the
  // whole block instead let a store made BEFORE the reservation fall inside the window, so
  // `str r0,[sp]; add sp,sp,#-4; …` claimed a write to the CALLER's frame as a private local and
  // deleted it.
  //
  // NET, not the sum of the negatives. Counting only reservations and discarding releases leaves
  // localArea larger than the region that is actually below the callee-saved block, and `off <
  // localArea` then claims the SAVED REGISTERS as private locals — which the epilogue's `pop`
  // reads back. `push {lr}; add sp,#-8; add sp,#8; str r0,[sp]; pop {r1}; bx r1` deleted the
  // store and rendered a computed `bx` as an ordinary return, and it fooled the pop gate too
  // (`released` is compared against this number). Not corpus-reachable — 0 of 2805 Thumb
  // functions adjust sp upward before their first frame access — which is exactly why only a
  // probe finds it. That 2805 is a CHECKOUT sweep this repo does not vendor, not a benchmark
  // count, and it has not been re-run since.
  //
  // An sp write this cannot read poisons the whole thing to 0, disabling every slot, rather than
  // being skipped as if it were no movement: the same rule `makeFrameWalk`'s `delta` follows.
  const ins = entry.instrs;
  const firstMem = ins.findIndex((x) => touchesFrame(x));
  let reserved = 0;
  let reservedYet = false;
  for (const x of ins.slice(0, firstMem === -1 ? ins.length : firstMem)) {
    const d = spAdjust(x);
    if (d !== null) {
      reserved -= d; // d > 0 = sp rises = the frame shrinks
      reservedYet ||= reserved > 0;
    } else if (x.mnemonic === 'push' || x.mnemonic === 'pop') {
      // BEFORE any reservation this is the callee-saved block, measured from below — the
      // ordinary agbcc prologue, and why push/pop are skipped at all. AFTER one it slides sp
      // under the window just measured, so `[0, localArea)` stops naming the reserved area and
      // starts naming the pushed words. Those words ARE written, by an instruction that is
      // dataflow-transparent, so nothing downstream can tell:
      // `push {r4,lr}; add sp,#-8; push {r0}; … ldr r1,[sp]` reads back the pushed `r0` on every
      // path and the def-less shape renders it as an uninitialised local — 0 from the machine,
      // garbage from the C. Poisoned to 0 rather than corrected by subtracting the push bytes,
      // the same rule the sp-write arm follows. Not corpus-reachable — agbcc pushes before it
      // reserves in all 2343 Thumb functions of the same un-vendored CHECKOUT sweep as the 2805
      // above, not re-run since — which is why only a probe finds it.
      if (reservedYet) {
        return 0;
      }
    } else if (isSpReg((x.ops[0] ?? '').replace(/!$/, ''))) {
      return 0; // an sp write of a shape this does not model
    }
  }
  return Math.max(0, reserved);
}

/** the low registers agbcc's callers expect back intact (r0-r3 are argument and scratch) */
const CALLEE_SAVED_LOW_REGS: ReadonlySet<string> = new Set(['r4', 'r5', 'r6', 'r7']);

// WHAT THE PROLOGUE SAVED — the second half of the register partition (frontend/ssa.ts,
// LiveInModel.uninitRegs), in operand spellings. "The ABI does not pass arguments here" is a fact
// about the CALLER and cannot on its own make a def-less read an uninitialised local; what does is
// that the compiler homed a local in the register, which it may only do after saving it. Asm that
// saves nothing follows no such convention, and some of it really is handed live values there:
// the MP2K engine's hand-written `ChnVolSetAsm`, vendored in klonoa, sa3 and pokeemerald alike,
// reads r4/r5 with no prologue at all — classified by the ABI alone it stored through reads of
// registers nothing ever wrote. Unsaved, they are global register variables
// (`LiveInModel.globalRegs`), which is what agbcc compiles `register u8 *p asm("r4")` to.
//
// PER REGISTER, because saving r5 says nothing about r4 — a mid-function fragment reached by
// agbcc's `bl`-as-a-long-branch saves what it uses and is handed the rest.
//
// The prologue is the LEADING run of saves and reservations, so a `push` in the body cannot join
// the set. `HIGH_REGS` have no `push` encoding, so agbcc saves them as `mov rLow, rHi; push
// {rLow}` and the source of such a `mov` joins the set when its low register is pushed — every
// high-register inhabitant in the corpus goes through that idiom.
//
// THAT `mov` IS THE SAVE'S, NOT THE FUNCTION'S, and is returned as `carriers` for the fill to
// skip. Lifted, it leaves the low register holding the high one's entry value, so where a local
// homed in each is left uninitialised on one path (`synthetic:dma_fill_uninit`: a switch with no
// default, ten locals spread over r5-r7 and r8-sl) the two read as one undefined value, and
// frontend/ssa.ts `markCopiedUndefs` spells that relation as an assignment between two locals the
// source never related. What the machine relates there is the CALLER's register to its own save
// copy; no statement of this function computed it. Skipped, the low register's def-less read is
// its own undefined value, which the push has saved (so it is in `saved`). The blind side, which
// the relation this drops is: a body that reads the low register before writing it and compares
// it with the high one sees two unrelated values where the machine holds one — agbcc only does
// this for two distinct uninitialised locals, which no statement of the source relates.
//
// ONLY A CALLEE-SAVED LOW REGISTER THAT AN EARLIER `push` ALREADY SAVED IS A CARRIER. That is the
// shape agbcc emits (`push {r4-r7, lr}; mov r7, sl; mov r6, r8; push {r6, r7}`): the low register's
// own entry value is safe in the first save, so the `mov` destroys nothing the function could
// read. Hand-written asm may stage through anything — `mov r3, r8; push {r3}; add r0, r0, r3`
// reads r3 as the high register's value, and skipping that `mov` there would turn r3 into the
// caller's fourth argument. Such a `mov` is lifted as the function's own; the high register still
// joins `saved`, as it always has.
function prologueSavedRegs(entry: AsmBlock): { saved: ReadonlySet<string>; carriers: ReadonlySet<Instr> } {
  const saved = new Set<string>();
  const carriers = new Set<Instr>();
  const carries = new Map<string, { mov: Instr; carrier: boolean }>(); // low register ← the `mov` that moved a high one into it
  for (const x of entry.instrs) {
    if (x.mnemonic === 'push') {
      const list = regListOf(x.ops);
      if (list === null) {
        break; // a list this cannot read is a save set this cannot vouch for
      }
      for (const r of list) {
        saved.add(r);
        const staged = carries.get(r);
        if (staged !== undefined) {
          saved.add(staged.mov.ops[1]);
          if (staged.carrier) {
            carriers.add(staged.mov);
          }
          carries.delete(r);
        }
      }
    } else if (/^movs?$/.test(x.mnemonic) && HIGH_REGS.has(x.ops[1] ?? '') && !HIGH_REGS.has(x.ops[0] ?? '')) {
      carries.set(x.ops[0], { mov: x, carrier: CALLEE_SAVED_LOW_REGS.has(x.ops[0]) && saved.has(x.ops[0]) });
    } else if (spAdjust(x) === null) {
      break;
    }
  }
  return { saved, carriers };
}

/** WHAT A `push` SAVES AROUND EVERY USE, ON EVERY PATH — the prologue's (`prologueSavedRegs`) and
 *  any other. A register the function names nowhere before a `push` of it, nor after the `pop`
 *  that restores it, along any path from the entry, and that every path restores before it
 *  returns, is saved as surely as one the prologue saves (`saved`): its writes are undone and its
 *  entry value is the caller's, so it is a local's home like the prologue's
 *  (`LiveInModel.uninitRegs`). Hand-written asm saves late: `cmp r0, #0; beq .L1; push {r4}; …;
 *  pop {r4}; .L1: bx lr` uses r4 only between its save and its restore. A `push` is nothing but a
 *  save and a `pop` nothing but a restore, which is what lets this read them anywhere; MIPS's `sw`
 *  and PPC's `stw` also store a value (a global register variable passed on the stack is
 *  `sw s0,16(sp)`), so those frontends read saves only in the entry block.
 *
 *  A high register is saved through the `mov rLow, rHi` that stages it, and that `mov` is the
 *  save's, provided `rLow` reaches the `push` unchanged — PROLOGUESAVEDREGS' RULE, here past the
 *  leading run too, so the two readings of one idiom agree: `mov r0, r8; add r0, #1; push {r0}`
 *  saves no r8. It is restored by `pop {rLow}; mov rHi, rLow` likewise, and that `pop` restores no
 *  `rLow`: agbcc's `pop {r3, r4}; mov r8, r3; mov sl, r4; pop {r4-r7}` hands r4 sl's word first.
 *  Where the word it loads is rHi's own, that `mov` is the restore's and is returned as
 *  `restoreCopies` for the fill to skip: lifted, it reads rLow, which some path may never have
 *  written, and an unwritten r3 there is the caller's fourth argument.
 *
 *  THE RESTORE ENDS THE SAVE. Past it the register holds the caller's value again, so a read there
 *  is the caller's value and a write there is one the caller sees, neither of them a local's —
 *  and the fill keeps the `pop` transparent, so a read would see the function's last write
 *  (`push {r4}; mov r4, #5; pop {r4}; mov r0, r4` would lift `return 5;`). For the same reason a save
 *  that some path carries unrestored to a return the frame is balanced at — a `push` whose word is
 *  popped into another register or dropped with `add sp` — saved nothing on that path. A return
 *  with the word still on the stack is an input whose epilogue was left out, and is not asked: the
 *  blind side is hand-written asm that returns with its frame unbalanced, which no caller survives.
 *
 *  A RESTORE IS THE REGISTER'S OWN WORD, not its name. The walk keeps the stack word by word —
 *  whose entry value each pushed word holds — and a `pop` (or a staging pop's `mov rHi, rLow`)
 *  restores a register only when the word it loads is that register's: `push {r4, r5}; pop {r5};
 *  pop {r4}` names both and swaps the caller's r4 and r5, and agbcc's staging with its two `mov`s
 *  crossed swaps r8 and r9. A push labels a word with a register only while that register still
 *  holds its entry value (`dirty`): pushed again after a write, a foreign pop or a save dropped
 *  with `add sp`, it pushes a value of the function's, and the pop of that word restores nothing.
 *  Where paths as deep disagree about a word, the word is no register's. Such a pop is a write the
 *  caller sees that the fill, reading the `pop` as transparent, never shows, so a callee-saved
 *  register one reaches a balanced return with is `leaked`, and refused outright (after the
 *  return proof, `poppedForeign`). The blind side: where the stack is not known — paths that
 *  disagree about its depth, a move of sp the frame walk cannot follow, a store through a
 *  register-indexed sp address — a restore is read by name, and a store through a copy of sp
 *  into a pushed word is not seen. `refuseReturnsNotThroughCallersLr`
 *  asks the same word question of lr alone, on its own walk.
 *
 *  `misSaved` is every register a save or a restore names that some path uses outside a save, or
 *  returns with still saved: a `pop {r4}` with no `push` before it (`mov r0, r4; pop {r4}; bx lr`),
 *  a `push` past a read, a use past the restore, a staged `push {r3}` of r8 popped into r1. Its
 *  writes are not all the caller's and its entry value is no global's, so `registerLiveIns`
 *  refuses it rather than spell it either way. "Uses" is any naming in an operand, read or write. */
const CALL_CLOBBERS = ['r0', 'r1', 'r2', 'r3', 'r12', 'r14'];
const ALL_REGS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12', 'r14'];
function bodySavedRegs(
  blocks: readonly AsmBlock[],
  preds: readonly (readonly number[])[],
  succs: readonly (readonly number[])[],
): {
  saved: ReadonlySet<string>;
  misSaved: ReadonlySet<string>;
  leaked: ReadonlyMap<string, Instr>;
  copied: ReadonlyMap<string, Instr>;
  returned: ReadonlyMap<string, Instr>;
  restoreCopies: ReadonlySet<Instr>;
} {
  // What each instruction saves, restores and otherwise names; the staging `mov`s first.
  const savesHi = new Map<Instr, string>(); // `mov rLow, rHi` ⇒ rHi, where rLow is pushed unchanged
  const restoresHi = new Set<Instr>(); // `mov rHi, rLow` where rLow was popped unchanged
  const stagingPops = new Map<Instr, Set<string>>(); // a `pop`'s rLow that a `mov rHi, rLow` restores through
  for (const b of blocks) {
    const staged = new Map<string, Instr>(); // low register ← the `mov` that put a high one there
    const popped = new Map<string, Instr>(); // low register ← the `pop` that filled it
    for (const x of b.instrs) {
      const list = x.mnemonic === 'push' || x.mnemonic === 'pop' ? (regListOf(x.ops) ?? []) : [];
      if (x.mnemonic === 'push') {
        list.forEach((r) => staged.has(r) && savesHi.set(staged.get(r)!, staged.get(r)!.ops[1]));
      }
      const isMov = /^movs?$/.test(x.mnemonic);
      const from = isMov && HIGH_REGS.has(x.ops[0] ?? '') ? popped.get(x.ops[1] ?? '') : undefined;
      if (from !== undefined) {
        restoresHi.add(x);
        stagingPops.set(from, (stagingPops.get(from) ?? new Set()).add(x.ops[1]));
      }
      const writes = x.mnemonic === 'push' ? [] : x.mnemonic === 'pop' ? list : regWritesOf(x);
      if (writes === 'all') {
        staged.clear();
        popped.clear();
      } else {
        for (const w of writes) {
          staged.delete(w);
          popped.delete(w);
        }
      }
      if (x.mnemonic === 'pop') {
        list.forEach((r) => popped.set(r, x));
      } else if (isMov && HIGH_REGS.has(x.ops[1] ?? '') && !HIGH_REGS.has(x.ops[0] ?? '')) {
        staged.set(x.ops[0], x);
      }
    }
  }
  const namedBy = (x: Instr): string[] => [
    ...(x.ops.join(',').match(/(?<![\w.#])(r1[0-5]|r\d|sb|sl|fp|ip)(?![\w])/g) ?? []),
    ...(/^(ldm|stm)/.test(x.mnemonic) ? (regListOf(x.ops.slice(1)) ?? []) : []),
  ];
  const savedSomewhere = new Set<string>();
  const restoredSomewhere = new Set<string>();
  const usedUnsaved = new Set<string>();
  const unrestored = new Set<string>(); // still saved at a balanced return on some path
  // Forward dataflow over two sets: the registers saved on EVERY path into each block (`cur`, a
  // must-set; null: not reached yet) and on SOME path (`open`, a may-set) — a use needs the first,
  // a return must find the second empty — and the frame depth (`makeFrameWalk`; null where paths
  // disagree or it is not exact).
  //
  // And the STACK, word by word (`stack`, top last; null where paths disagree about its depth or a
  // move of sp is not exact; a word null where they disagree about it): whose entry value each pushed word holds, so that a restore is a restore only when the
  // word its `pop` loads is that register's own. `pop {r5}; pop {r4}` after `push {r4, r5}` NAMES
  // both registers and restores neither — it swaps the caller's r4 and r5.
  type Stack = readonly (string | null)[];
  // `clobbered` (a may-set) is each callee-saved register a pop has loaded another word into since
  // its last restore, with that pop: the fill reads a `pop` as transparent, so no write of the body
  // shows it, and one that reaches a balanced return is refused here (`leaked`).
  type State = {
    cur: Set<string>;
    open: Set<string>;
    depth: number | null;
    stack: Stack | null;
    clobbered: Map<string, Instr>;
    dirty: Set<string>;
  };
  // `dirty` (a may-set) is each register that may no longer hold its entry value: written, or loaded
  // by a pop from a word not its own, since the entry or its last restore. A push labels a word with
  // a register only while it is not: `push {r4}; mov r4, r0; add sp, #4; push {r4}; pop {r4}` pushes
  // a0 the second time, and that pop is no restore — however its push named the register.
  const stateIn: (State | null)[] = blocks.map((_, i) =>
    i === 0 ? { cur: new Set(), open: new Set(), depth: 0, stack: [], clobbered: new Map(), dirty: new Set() } : null,
  );
  const leaked = new Map<string, Instr>();
  const copied = new Map<string, Instr>();
  const returned = new Map<string, Instr>();
  const restoreCopies = new Set<Instr>();
  const word = (r: string) => canonReg(r) ?? r;
  const walk = (b: number, record: boolean): State => {
    const cur = new Set(stateIn[b]!.cur);
    const open = new Set(stateIn[b]!.open);
    const clobbered = new Map(stateIn[b]!.clobbered);
    const dirty = new Set(stateIn[b]!.dirty);
    const frame = makeFrameWalk({ argRegs: [], start: stateIn[b]!.depth });
    let stack: (string | null)[] | null = stateIn[b]!.stack === null ? null : [...stateIn[b]!.stack!];
    const holds = new Map<string, string>(); // low register ← the high one a save's staging `mov` copied
    const loaded = new Map<string, string | null>(); // a staging pop's low register ← whose word it loaded
    for (const [i, x] of blocks[b].instrs.entries()) {
      const before = frame.depthNow();
      frame.step(x);
      const after = frame.depthNow();
      const saves = x.mnemonic === 'push' ? (regListOf(x.ops) ?? []) : savesHi.has(x) ? [savesHi.get(x)!] : [];
      const named =
        x.mnemonic === 'pop'
          ? (regListOf(x.ops) ?? []).filter((r) => !stagingPops.get(x)?.has(r))
          : restoresHi.has(x)
            ? [x.ops[0]]
            : [];
      // Which of them the word they load really restores: all, by name, where the stack is not known.
      let own: ((r: string) => boolean) | null = null;
      const list = x.mnemonic === 'push' || x.mnemonic === 'pop' ? byRegNumber(regListOf(x.ops) ?? []) : null;
      if (x.mnemonic === 'push') {
        // a push stores its highest-numbered register deepest
        // a word is a register's own only while that register holds its entry value (`dirty`)
        const label = (r: string) => (dirty.has(holds.get(r) ?? r) ? null : (holds.get(r) ?? r));
        stack = stack === null || list === null ? null : [...stack, ...list.map(label).reverse()];
      } else if (x.mnemonic === 'pop') {
        if (stack === null || list === null || stack.length < list.length) {
          stack = null;
        } else {
          const popped = new Map(list.map((r) => [r, stack!.pop()!] as const));
          own = (r) => popped.get(word(r)) === word(r);
          stagingPops.get(x)?.forEach((r) => loaded.set(word(r), popped.get(word(r)) ?? null));
        }
      } else if (restoresHi.has(x)) {
        const from = loaded.get(word(x.ops[1]));
        own = stack === null || from === undefined ? null : (r) => from === word(r);
      } else if (stack !== null && /^str[bh]?$/.test(x.mnemonic) && isSpReg(parseAddr(x.ops[1] ?? '').base)) {
        // a store into a pushed word replaces what it holds
        const { off, regOff } = parseAddr(x.ops[1] ?? '');
        if (regOff !== undefined) {
          stack = null;
        } else if (Math.floor(off / 4) < stack.length) {
          stack[stack.length - 1 - Math.floor(off / 4)] = null;
        }
      } else if (stack !== null && before !== after) {
        // any other move of sp (`sub sp, #8`, `add sp, #4`) pushes or drops whole anonymous words
        const words = before === null || after === null || (after - before) % 4 !== 0 ? null : (after - before) / 4;
        stack =
          words === null || stack.length + words < 0
            ? null
            : words > 0
              ? [...stack, ...Array<null>(words).fill(null)]
              : stack.slice(0, stack.length + words);
      }
      const writes = x.mnemonic === 'push' ? [] : x.mnemonic === 'pop' ? (regListOf(x.ops) ?? []) : regWritesOf(x);
      if (writes === 'all') {
        holds.clear();
        // a call leaves the registers the ABI has it preserve; anything else unread may write any
        (/^(bl|blx|swi)$/.test(x.mnemonic) ? CALL_CLOBBERS : ALL_REGS).forEach((r) => dirty.add(r));
      } else {
        writes.forEach((r) => {
          holds.delete(word(r));
          dirty.add(word(r));
        });
      }
      if (savesHi.has(x)) {
        holds.set(word(x.ops[0]), word(savesHi.get(x)!));
      }
      const restores = own === null ? named : named.filter(own);
      if (record && own !== null && restoresHi.has(x) && restores.length > 0) {
        restoreCopies.add(x);
      }
      const uses =
        x.mnemonic === 'push'
          ? []
          : savesHi.has(x)
            ? [x.ops[0]]
            : [...named, ...namedBy(x), ...(x.mnemonic === 'pop' ? (regListOf(x.ops) ?? []) : [])];
      if (record) {
        saves.forEach((r) => savedSomewhere.add(r));
        named.forEach((r) => restoredSomewhere.add(r));
        uses.filter((r) => !cur.has(r)).forEach((r) => usedUnsaved.add(r));
      }
      saves
        .filter((r) => !uses.includes(r))
        .forEach((r) => {
          cur.add(r);
          open.add(r);
        });
      restores.forEach((r) => {
        cur.delete(r);
        open.delete(r);
        clobbered.delete(word(r));
        dirty.delete(word(r));
      });
      // A pop that loads another register's word writes this one and restores nothing: it is no
      // longer saved, and its own save, still open, is unrestored at a balanced return.
      named
        .filter((r) => !restores.includes(r))
        .forEach((r) => {
          cur.delete(r);
          if (/^r([4-9]|1[01])$/.test(word(r))) {
            clobbered.set(word(r), x);
          } else if (record && own !== null && /^r([0-3]|12)$/.test(word(r))) {
            // a scratch register: the fill never makes the copy, so a later use of it is refused
            const use = readsBeforeWrite(blocks, succs, b, i + 1, word(r));
            const into = use === 'read' ? copied : use === 'returned' ? returned : undefined;
            if (into !== undefined && !into.has(word(r))) {
              into.set(word(r), x);
            }
          }
        });
      // Only a return the frame is balanced at: one with the `push` still on the stack is an
      // input whose epilogue was left out (a fragment, a fixture), which the prologue's reading
      // has always taken as restored.
      if (record && classifyXfer(x) === 'return' && frame.depthNow() === 0) {
        open.forEach((r) => unrestored.add(r));
        clobbered.forEach((at, r) => leaked.has(r) || leaked.set(r, at));
      }
    }
    return { cur, open, depth: frame.depthNow(), stack, clobbered, dirty };
  };
  const sameStack = (x: Stack | null, y: Stack | null) =>
    x === null || y === null ? x === y : x.length === y.length && x.every((w, i) => w === y[i]);
  // Paths whose stacks are as deep keep each word they agree on, and the rest is no register's: a
  // pop of it restores nothing. Paths that disagree about the depth leave the stack unknown.
  const joinStacks = (xs: readonly (Stack | null)[]): Stack | null =>
    xs.some((x) => x === null || x.length !== xs[0]!.length)
      ? null
      : xs[0]!.map((w, i) => (xs.every((x) => x![i] === w) ? w : null));
  const sameSet = (x: ReadonlySet<string>, y: ReadonlySet<string>) =>
    x.size === y.size && [...x].every((r) => y.has(r));
  for (let changed = true; changed;) {
    changed = false;
    for (let b = 1; b < blocks.length; b++) {
      const ins = preds[b].filter((p) => stateIn[p] !== null).map((p) => walk(p, false));
      if (ins.length === 0) {
        continue;
      }
      const cur = new Set([...ins[0].cur].filter((r) => ins.every((s) => s.cur.has(r))));
      const open = new Set(ins.flatMap((s) => [...s.open]));
      const depth = ins.every((s) => s.depth === ins[0].depth) ? ins[0].depth : null;
      const stack = joinStacks(ins.map((s) => s.stack));
      const clobbered = new Map(ins.flatMap((s) => [...s.clobbered]));
      const dirty = new Set(ins.flatMap((s) => [...s.dirty]));
      const was = stateIn[b];
      if (
        was === null ||
        was.cur.size !== cur.size ||
        was.open.size !== open.size ||
        was.depth !== depth ||
        !sameStack(was.stack, stack) ||
        was.clobbered.size !== clobbered.size ||
        !sameSet(was.dirty, dirty)
      ) {
        stateIn[b] = { cur, open, depth, stack, clobbered, dirty };
        changed = true;
      }
    }
  }
  blocks.forEach((_, b) => stateIn[b] !== null && walk(b, true));
  const mis = (r: string) => usedUnsaved.has(r) || unrestored.has(r);
  return {
    saved: new Set([...savedSomewhere].filter((r) => !mis(r))),
    misSaved: new Set([...savedSomewhere, ...restoredSomewhere].filter(mis)),
    leaked,
    copied,
    returned,
    restoreCopies,
  };
}

/** Whether some path from instruction `from` of block `b` uses what scratch register `reg` holds
 *  there as a VALUE before writing it: 'read' for an operand that reads it (a `push` of it among
 *  them) or a call (which may be handed r0-r3), else 'returned' where a return may hand it back (r0
 *  or r1), which is a use only in a function not declared to return nothing. A `bx` through it is
 *  the return idiom `pop {r1}; bx r1` (agbcc's `pop {r3}; add sp, #0x10; bx r3` after a variadic
 *  save), which uses the word as where to go; a write that reads no `reg` ends the path. Any
 *  spelling of the register counts (`ip` is r12).
 *
 *  `calls`, where a caller passes it, reads a `bl`/`blx` by what it is handed instead: a call that
 *  names `reg` or whose `reads` include it reads it, one that clobbers it (`clobbers`) ends the
 *  path, and past one that does neither the callee preserved it and the walk goes on. A `swi` is
 *  read as without it. */
function readsBeforeWrite(
  blocks: readonly AsmBlock[],
  succs: readonly (readonly number[])[],
  b: number,
  from: number,
  reg: string,
  calls?: { readonly reads: (call: Instr) => readonly string[]; readonly clobbers: readonly string[] },
): 'read' | 'returned' | false {
  const names = (x: Instr): boolean =>
    expandRegList(
      x.ops
        .join(' ')
        .toLowerCase()
        .replace(/[[\]{}!#]/g, ' ')
        .split(/[,\s]+/)
        .filter(Boolean),
    ).some((t) => canonReg(t) === reg);
  const seen = new Set<number>();
  let returned = false;
  // true where this path reads it; a path that returns it notes so and reads nothing
  const path = (at: number, start: number): boolean => {
    for (const x of blocks[at].instrs.slice(start)) {
      const mn = x.mnemonic;
      if (classifyXfer(x) === 'return') {
        returned ||= !(mn === 'bx' && canonReg(x.ops[0] ?? '') === reg) && (reg === 'r0' || reg === 'r1');
        return false;
      }
      if (calls !== undefined && (mn === 'bl' || mn === 'blx')) {
        if (names(x) || calls.reads(x).some((r) => canonReg(r) === reg)) {
          return true;
        }
        if (calls.clobbers.some((r) => canonReg(r) === reg)) {
          return false;
        }
        continue;
      }
      if (/^(bl|blx|swi)$/.test(mn)) {
        return reg !== 'r12';
      }
      if (names(x)) {
        const dest = canonReg(x.ops[0] ?? '');
        // Thumb's three-operand forms (`add rD, rN, #i`, `add rD, sp, #k`, `lsl rD, rM, #s`, `sub rD,
        // rN, rM`) read only their sources; the two-operand ones (`add rD, #i`, `mul rD, rM`) read rD.
        const writesOnly =
          mn === 'pop' ||
          ((DEST_ONLY.test(mn) || SINGLE_LOAD.test(mn) || (WRITES_OPERAND_0.test(mn) && x.ops.length === 3)) &&
            dest === reg &&
            !names({ ...x, ops: x.ops.slice(1) }));
        return !writesOnly;
      }
    }
    return succs[at].some((s) => !seen.has(s) && (seen.add(s), path(s, 0)));
  };
  return path(b, from) ? 'read' : returned ? 'returned' : false;
}

/** How the fill reads and writes an operand: the guards that keep sp, pc and a data label from
 *  being read or written as a register, and the function-scope statics a pool word names. */
interface ThumbOperands {
  localStatic(symbol: string): string;
  anonymousObject(label: string): string;
  constVal(n: number, b: number): Value;
  spAsDataError(): FrontendUnsupportedError;
  readData(r: string, b: number): Value;
  writeData(r: string, b: number, v: Value): void;
}

function thumbOperands({
  name,
  asm,
  text: { dataWords, nonWordData },
  ssa: { irBlocks, readVar, writeVar },
  statics,
  slotsOffReason,
}: {
  name: string;
  asm: string;
  text: ThumbText;
  ssa: SsaBuilder;
  statics: LocalStatics;
  slotsOffReason: string | null;
}): ThumbOperands {
  /** A function-scope static a pool word names, its definition read out of this same asm and
   *  recorded — or a decline naming why there is none, or why it is not this function's alone. */
  const localStatic = (symbol: string): string => {
    const read = readGasLocalObject(asm, symbol);
    if ('refused' in read) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': literal-pool load of a pool word that names a function-scope static ` +
          `('${symbol}') ${read.refused}`,
      );
    }
    const others = [...gasPoolReferrers(asm, symbol)].filter((f) => f !== name);
    if (others.length > 0) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': literal-pool load of a pool word that names a function-scope static ` +
          `('${symbol}') that ${others.join(', ')} also names — it is not this function's alone`,
      );
    }
    return statics.define(read);
  };

  /** The compiler's anonymous constant a pool word names (agbcc's `.LC0`), read out of this same
   *  asm and recorded beside the statics — or a decline naming why it is not one. Unlike a static,
   *  it need not be this function's alone: agbcc places one image for every identical constant in
   *  a unit (varasm.c `output_constant_def` hashes them), and each function that copies it spells
   *  its own initializer, which the recompiled unit shares again. */
  const anonymousObject = (label: string): string => {
    const read = readGasAnonymousObject(asm, label);
    if ('refused' in read) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': literal-pool load of a pool word that names the compiler's anonymous data ` +
          `('${label}') ${read.refused}`,
      );
    }
    return statics.define(read);
  };

  const constVal = (n: number, b: number): Value => {
    const v = mkValue(T.unk(32));
    irBlocks[b].ops.push(mkOp('const', { results: [v], attrs: { value: n } }));
    return v;
  };

  // Writing sp is transparent frame bookkeeping ONLY in the one shape that cannot change anything
  // observable: `sp = sp ± immediate`. Two producers feed this frontend and each emits exactly ONE
  // spelling, which is why both must work and why handling only one silently halved the input:
  //
  //     producer                                    `add sp, #N`   `add sp, sp, #N`
  //     agbcc's own .s (checkouts/*/build/src)            0                98
  //     disassembly (klonoa asm/ · sa3 asm/)           203 · 1250           0
  //
  // So this is not "one tool with two spellings" — it is the compiler's convention against the
  // disassembler's, and asmlift reads both kinds of file.
  //
  // Everything else that writes sp is a
  // frame change this frontend cannot model: a register-sized adjustment (`add sp, r4`, agbcc's
  // way of spelling a frame too large for the 7-bit immediate), a computed stack pointer
  // (`add sp, r0, #4`), or `mov sp, rN`. Those must DECLINE, not vanish — dropping them deletes a
  // frame change with no diagnostic, which is the exact
  // loud-becomes-silent trade this frontend's guards exist to prevent.
  //
  // Flag-setting spellings (`adds`/`subs`) are excluded deliberately: ARMv4T's SP-adjust encoding
  // does not set flags, so a flag-setting one can only come from hand-written asm, where dropping
  // it would leave a stale compare for a following conditional branch to fold. There are 0 in the
  // benchmark corpus and 0 across the klonoa and sa3 checkouts, so excluding them costs nothing.
  // The decline names WHY the slot model is off when it is (`slotsOffReason`). The gap
  // histogram is the improvement loop's work-list, and "local stack frames not supported" was a
  // false attribution for a function whose frame IS modelled but whose blocker is, say, an
  // address-taken local or an outgoing stack argument — it sent the loop to build the wrong thing.
  const spAsDataError = () =>
    new FrontendUnsupportedError(
      `cannot lift '${name}': stack pointer used as data — ` +
        (slotsOffReason ?? 'not a modelled slot (address-taken local / frame arithmetic / above the local area)'),
    );

  // Reading sp as a DATA operand means an address-taken local (`add rD, sp, #N` = `&local`),
  // an sp-relative spill slot (`ldr/str …, [sp, #N]`), or frame-pointer arithmetic — none
  // modellable without a stack abstraction. Without this guard Braun SSA would materialize sp as a
  // fabricated PHANTOM parameter that scrambles the signature. Fail LOUD instead, mirroring MIPS
  // (`isStackPtr`) and PPC (`r1`).
  //
  // sp is never WRITTEN either — but by `writeData` declining, NOT because sp-dest ops are inert.
  // Five decode arms (`lsl`/`neg`/`mvn` with an sp destination, `ldr sp`, `ldmia` with sp in the
  // list) reach a write with no arm-local sp check of their own, so the guard has to sit on the
  // write itself. The single transparent shape is `sp = sp ± imm`, whitelisted in the add/sub arms.
  // Read and write are guarded symmetrically.
  const readData = (r: string, b: number): Value => {
    if (isSpReg(r)) {
      throw spAsDataError();
    }
    if (r === 'pc' || r === 'r15') {
      // A pc-relative literal load is rewritten to a pool label before reaching here (decode's
      // isPcRelLdr pass); a `pc`/`r15` base that survives to a data read is an unmodelled shape
      // (`ldr [pc]` with no `#imm`, computed-pc arithmetic) — decline, never fabricate a param.
      throw new FrontendUnsupportedError(`cannot lift '${name}': program counter used as a data base — not modelled`);
    }
    // DOES THIS OPERAND NAME A DATA LABEL? Read through POOL_LABEL_LEAD, the same reader `poolRef`
    // uses, because an operand can carry an offset — `sTab+0x4`, `[sTab+0x4]` — and an exact
    // `Map.has` answers "no" for it. That answer is not a decline, it is `readVar`, which
    // materialises the label as a phantom pointer parameter the function does not have. One
    // question, one reader: the two have drifted apart twice, and both times the drift was silent.
    const lead = r.match(POOL_LABEL_LEAD)?.[0];
    if (lead !== undefined && nonWordData.has(lead)) {
      // The label heads data this pass did not read into words, used as a BASE (`ldrh rD, [sHw]`).
      // It may be absent from `dataWords` entirely, or present at offsets the unread directive
      // shifted; either way the guard below cannot answer it. Named separately because answering
      // it means reading that directive's bytes, not widening a label check.
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': data label '${lead}', which carries a '.${nonWordData.get(lead)}' directive this reader does not read as words, is used as a register — not modelled`,
      );
    }
    if (lead !== undefined && dataWords.has(lead)) {
      // The operand is a literal-pool / data LABEL, not a register — reading it as dataflow would
      // fabricate a phantom parameter. `poolRef` resolves upstream exactly the whole-word load it
      // models; everything else reaching here declines — a label used in arithmetic, a load
      // narrower than the word the pool resolver reads, a base spelled at an offset.
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': data label '${lead}' used as a register — not modelled`,
      );
    }
    // …and anything else that is not a register — an immediate this frontend cannot evaluate
    // (`#(4)`, `#SYM`) reaching an arm that reads a register operand — is the same phantom.
    if (!REG_SPELLINGS.test(r)) {
      throw new FrontendUnsupportedError(`cannot lift '${name}': operand '${r}' read as a register — not modelled`);
    }
    return readVar(r, b);
  };

  // The WRITE dual of readData, and it guards the WRITE rather than the arms that perform one,
  // because an enumeration of arms can only cover the arms someone thought of. Checking sp in the
  // mov/add/sub arms alone leaves `lsl sp, r4, #2`, `neg sp, r4`, `mvn sp, r4`, `ldr sp, [r0,#4]`
  // and `ldmia r0!, {sp}` lifting, each dropping the sp write silently. Guarding the write ITSELF
  // cannot be incomplete.
  //
  // sp is writable in exactly one shape — the frame adjust the add/sub arms `break` on before
  // reaching here (see isFrameAdjust). Anything else that writes sp is a frame change this frontend
  // cannot model, and dropping it silently deletes that change while the function keeps compiling.
  //
  // Known residual, zero inhabitants: `pop {sp}` never reaches here (push/pop are skipSafe in the
  // opaque policy), so it stays silently transparent. ARMv4T Thumb cannot encode sp in a pop reglist.
  const writeData = (r: string, b: number, v: Value): void => {
    if (isSpReg(r)) {
      throw spAsDataError();
    }
    writeVar(r, b, v);
  };
  return { localStatic, anonymousObject, constVal, spAsDataError, readData, writeData };
}

/** The 64-bit pairs a lift builds and reads back: the halves it projected and the returns judged
 *  once every block is filled. */
interface ThumbPairs {
  readonly halfOf: ReadonlyMap<Value, PairHalf<Instr>>;
  readonly wordReturns: { bi: number; lo: Value; widerEpilogue: boolean }[];
  /** what r1 may hold at each word return, where no declaration pins the width (dead-reads.ts
   *  `unreadPairHalf`) */
  readonly unreadHigh: Set<Value>;
  projectHalf(irb: Block, whole: Value, half: 'lo' | 'hi', at?: Instr): Value;
  fuseHalves(irb: Block, lo: Value, hi: Value): Value;
  wideReturn(lo: Value, bi: number): Value | null;
  /** record a return of one word in block `bi`, for `refuseWordReturns` and the dead-read pin */
  noteWordReturn(bi: number, lo: Value, widerEpilogue: boolean): void;
  refuseWordReturns(): void;
}

function thumbPairs({
  name,
  target,
  own,
  ownReturn,
  ownMemoryReturn,
  ssa,
  asmBlocks,
  callClobbers,
}: {
  name: string;
  target: TargetDescription;
  own: FnProto | undefined;
  /** what the own declaration says of a pair return (register-pair.ts `ownReturnWords`) */
  ownReturn: OwnReturnWords;
  ownMemoryReturn: LiftOptions['ownMemoryReturn'];
  ssa: SsaBuilder;
  asmBlocks: readonly AsmBlock[];
  callClobbers: readonly string[];
}): ThumbPairs {
  // THE 64-BIT VALUE each `lo32`/`hi32` this lift emitted projects, and the INSTRUCTION that put
  // the pair in registers (frontend/register-pair.ts). The instruction is what `wideReturn` walks
  // forward from, since half of the question it asks is about the machine rather than about the
  // value graph.
  const { halfOf, projectHalf, fuseHalves } = registerPairs<Instr>(() => ssa.irBlocks[0]);
  // the pair's second return register, which holds the high half (`pairWords`: r0:r1, low first)
  const highReg = pairWordsOf(target).returnRegs[1];
  /** The 64-bit value a `ret` is really returning, or null. The return register has to hold the LOW
   *  half of some `v`, and the pair's high register has to still hold that same `v`'s high half when
   *  the function returns.
   *
   *  THE SECOND HALF IS READ OFF THE VALUE GRAPH AND THE ASM TOGETHER, because each is blind to
   *  what the other sees. The value graph follows the high half through register copies — agbcc
   *  returns `s64 f(s64 a, s32 b){ return a + b; }` through `add r1,r3,#0`, which writes r1 with the
   *  very value `hi32` named. The asm sees what the value graph cannot (`highRegisterHeld`).
   *
   *  ASKED WITHOUT READING r1, through `hasReachingDef`: a read of a register some path leaves
   *  undefined mints a live-in, which is a PARAMETER. The answer is exact here because the pair was
   *  built in this block, so its `hi32` can only reach r1 through this block's own definition.
   *
   *  BLOCK-LOCAL, like every other acceptance here: a pair built in another block is
   *  `refuseWordReturns`'s to judge.
   *
   *  NEVER WHERE THE OWN DECLARATION KEEPS THE RETURN A WORD (`OwnReturnWords.keepsWord`): a stated
   *  or context `int` return is not widened to the pair its registers hold. Only a stated one returns
   *  the low word then; under the context's alone the pair refuses, as MIPS and PowerPC refuse it.
   *
   *  WHERE THE EPILOGUE DOES NOT DISCRIMINATE, THE WIDTH IS NOT PINNED, and this widens. Without
   *  `-mthumb-interwork` both spellings compile to `push {lr}; bl __muldi3; pop {pc}`, byte for
   *  byte, and a LEAF returns through `bx lr` whatever its width: nothing in such a function
   *  distinguishes them, so what is published recompiles to the target either way and only a
   *  PROTOTYPE copied out of it can be wrong. */
  const wideReturn = (lo: Value, bi: number): Value | null => {
    const a = halfOf.get(lo);
    if (a?.half !== 'lo') {
      return null;
    }
    const sameHigh = (v: Value) => halfOf.get(v)?.half === 'hi' && halfOf.get(v)?.whole === a.whole;
    if (!ssa.hasReachingDef(highReg, bi, sameHigh)) {
      return null;
    }
    const from = a.at === undefined ? -1 : asmBlocks[bi].instrs.indexOf(a.at);
    const pair = from >= 0 && highRegisterHeld(asmBlocks[bi], from + 1, highReg, callClobbers) ? a.whole : null;
    if (pair !== null && ownReturn.keepsWord) {
      if (!ownReturn.clearsDropRule) {
        refuseContextWordReturn(bi);
      }
      return null;
    }
    return pair;
  };
  const refuseContextWordReturn = (bi: number): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': the return in '${asmBlocks[bi].label}' holds halves of a 64-bit pair this lift ` +
        "built, and only the context's own entry declares a word return, which would drop its other word",
    );
  };
  // The returns `wideReturn` answered null for — the value in the return register, and whether the
  // epilogue says the return type is 5 to 8 bytes — judged by `refuseWordReturns` once every block
  // is filled.
  const wordReturns: ThumbPairs['wordReturns'] = [];
  const unreadHigh = new Set<Value>();
  /** THE WORD RETURNS THAT WOULD DROP A HIGH HALF, refused. Run after every block is filled and
   *  before `ssa.finish()`: a join's phi operands are wired by then, and not yet folded away.
   *
   *  A PAIR BUILT IN ANOTHER BLOCK THAT REACHES THE RETURN, because `wideReturn` is block-local:
   *  `if (c) return a * b; return 0;` joins `lo32(a*b)`/0 in r0 and `hi32(a*b)`/0 in r1, and
   *  returning r0 alone drops the high half of a function that computed it. So where the return
   *  register holds a low half and the high register a high half, each through any join, and the
   *  return block leaves the high register held, asmlift cannot decide the width. A 64-bit phi is the
   *  capability this stands in for. The classes are `mergeClasses`'s, whose undirected closure can
   *  only over-approximate a half reaching the return — which costs a decline — and, as in
   *  `wideReturn`, r1 is asked about and never read. A STATED word return clears this, and one only
   *  the context declares keeps the pair a word return (`wideReturn`) and refuses here whichever
   *  block built it (register-pair.ts `ownReturnWords`, as MIPS and PowerPC read it).
   *
   *  AN EPILOGUE THAT SAYS THE RETURN TYPE IS 5 TO 8 BYTES (`compilerBehaviors.
   *  eightByteReturnScratch`), over r0:r1 that hold no pair this lift built — a high word computed
   *  from shifts, a `double`, or an 8-byte aggregate returned through memory, which agbcc sizes
   *  the same way. A word return drops r1 in the first two, and the third is a false decline the
   *  epilogue cannot tell apart from them — save where the function's own declaration says it
   *  returns a struct of 5 to 8 bytes through memory (`ownMemoryReturn`): the refusal is then
   *  deferred to the pipeline, which throws it unless the lift proves r0 is only that struct's
   *  storage (frontend/own-struct-return.ts), and that proof is what tells the third case apart. */
  const refuseWordReturns = () => {
    const classes = halfOf.size ? mergeClasses({ blocks: ssa.irBlocks }) : new Map<Value, readonly Value[]>();
    const carries = (v: Value, half: 'lo' | 'hi') => (classes.get(v) ?? [v]).some((m) => halfOf.get(m)?.half === half);
    for (const { bi, lo, widerEpilogue } of wordReturns) {
      if (
        halfOf.size &&
        !ownReturn.clearsDropRule &&
        carries(lo, 'lo') &&
        highRegisterHeld(asmBlocks[bi], 0, highReg, callClobbers) &&
        ssa.hasReachingDef(highReg, bi, (v) => carries(v, 'hi'))
      ) {
        if (ownReturn.keepsWord) {
          refuseContextWordReturn(bi);
        }
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the return in '${asmBlocks[bi].label}' holds halves of a 64-bit pair ` +
            'another block built, and asmlift decides a 64-bit return only in the block that builds it',
        );
      }
      if (widerEpilogue) {
        const label = asmBlocks[bi].label;
        // `unproved`: why the declared struct, which would explain the epilogue, is not shown to be it
        const refuse = (unproved?: string): never => {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': the epilogue of '${label}' says the return type is 5 to 8 bytes ` +
              '(a 64-bit integer, a double, or an 8-byte aggregate), and no 64-bit pair this lift built is in r0:r1' +
              (unproved === undefined
                ? ''
                : `; the ${ownMemoryReturn!.bytes}-byte struct its own declaration returns through r0 would explain it, ` +
                  `but the lift cannot show r0 is only that struct's storage: ${unproved}`),
          );
        };
        if (ownMemoryReturn !== undefined && ownMemoryReturn.bytes > 4 && ownMemoryReturn.bytes <= 8) {
          ownMemoryReturn.defer(refuse);
          continue;
        }
        refuse();
      }
    }
  };
  const noteWordReturn = (bi: number, lo: Value, widerEpilogue: boolean): void => {
    wordReturns.push({ bi, lo, widerEpilogue });
    unreadPairHalf(ssa, own, highReg, bi, unreadHigh);
  };
  return { halfOf, wordReturns, unreadHigh, noteWordReturn, projectHalf, fuseHalves, wideReturn, refuseWordReturns };
}

/** Whether, from instruction `from` of block `bi` to its end, nothing puts into the pair's high
 *  register a value the value graph misnames — the asm half of `wideReturn`'s question, and the
 *  half the value graph cannot answer.
 *
 *  TWO WRITES THE VALUE GRAPH CANNOT SEE. A `pop`, since the frame is transparent to it — so a pop
 *  or a control transfer naming the high register ends the question (`pop {r1}; bx r1` is agbcc's
 *  interworking epilogue for a WORD return); a pop of anything else leaves what it loaded
 *  unknown. And a CALL, which destroys every caller-saved register while `ssa.ts` goes on
 *  answering its pre-call value. (A pair-returning call's r1 is one the frontend names; taking it
 *  as unknown too errs toward a word return, and only a return block that makes such a call
 *  after the pair it returns could see the difference.)
 *
 *  SO WHAT A REGISTER HOLDS IS KNOWN ONLY THROUGH IDENTITIES. agbcc returns a pair it held across
 *  a call by parking the halves in r4:r5 and copying them back (`s64 x = a*b; g(); return x;`).
 *  The value graph reads a register copy, and a store to a stack slot and its reload, as the same
 *  value moving, so a register is known exactly when it is a copy or a reload of a known one;
 *  every other write leaves it unknown, since no other write can put a pair's half there in the
 *  value graph's eyes. Registers are keyed by spelling, as `ssa.ts` keys them (`ip` is not
 *  `r12`), and a slot by its offset until `sp` moves, after which a reload is unknown. */
function highRegisterHeld(ab: AsmBlock, from: number, hi: string, callClobbers: readonly string[]): boolean {
  const regTok = (t: string | undefined): t is string =>
    t !== undefined && (isThumbReg(t) || HIGH_REGS.has(t) || t === 'lr');
  const unknown = new Set<string>();
  const slots = new Map<number, boolean>(); // offset -> whether what was stored there is unknown
  let spMoved = false;
  const slotOff = (t: string | undefined): number | null => {
    const m = /^\[sp(?:,\s*#([^\]]*))?\]$/i.exec(t ?? '');
    return m ? (m[1] === undefined ? 0 : gasIntLiteral(m[1])) : null;
  };
  for (const ins of ab.instrs.slice(from)) {
    const [d, src, k] = ins.ops;
    if (ins.mnemonic === 'bl' || ins.mnemonic === 'blx') {
      callClobbers.forEach((r) => unknown.add(r));
      continue;
    }
    if ((ins.mnemonic === 'pop' || classifyXfer(ins) !== null) && mentionsReg(ins, hi)) {
      return false;
    }
    if (ins.mnemonic === 'pop' || ins.mnemonic === 'push' || isSpReg(d ?? '')) {
      (ins.mnemonic === 'pop' ? (regListOf(ins.ops) ?? []) : []).forEach((r) => unknown.add(r));
      spMoved = true;
      continue;
    }
    const copy = /^movs?$/.test(ins.mnemonic) ? k === undefined : /^adds?$/.test(ins.mnemonic) && immEq(k, 0);
    if (copy && regTok(d) && regTok(src)) {
      if (unknown.has(src)) {
        unknown.add(d);
      } else {
        unknown.delete(d);
      }
    } else if (ins.mnemonic === 'str' && regTok(d) && slotOff(src) !== null) {
      slots.set(slotOff(src)!, unknown.has(d));
    } else if (ins.mnemonic === 'ldr' && regTok(d) && slotOff(src) !== null) {
      const stored = slots.get(slotOff(src)!);
      if (stored === false || (stored === undefined && !spMoved)) {
        unknown.delete(d);
      } else {
        unknown.add(d);
      }
    } else if (/^ldmia$/.test(ins.mnemonic)) {
      [reg(d ?? '').replace(/!$/, ''), ...(regListOf(ins.ops.slice(1)) ?? [])].forEach((r) => unknown.add(r));
    } else if (regTok(d) && !/^(str|stm|cmp|cmn|tst)/.test(ins.mnemonic)) {
      unknown.add(d);
    }
  }
  return !unknown.has(hi);
}

/** What each block leaves in the flags, and what a block inherits from its predecessor. */
interface ThumbFlagCarry {
  readonly exitCmp: Map<number, PendingCmp | string>;
  inheritedCmp(bi: number): PendingCmp | string;
  /** every value a `cmp` compared, whether or not a branch reads the flags it set: a compare
   *  nothing reads leaves no op, so this is the only record that the value was consumed (the
   *  dead-read pin's `compared`, frontend/dead-reads.ts) */
  readonly compared: Set<Value>;
}

function thumbFlagCarry({ asmBlocks, preds }: ThumbCfg, tables: ReadonlyMap<AsmBlock, JumpTable>): ThumbFlagCarry {
  // What each block leaves in the flags for a successor to pick up: the live compare, or — when
  // there is none — THE SENTENCE SAYING WHY, which crosses the edge with the state rather than
  // being re-invented on the far side. Minting a fresh reason at the edge is how a block whose
  // `sub` wrote the flags came to be described as a block that set none: the successor could see
  // that nothing arrived, and not what stopped it.
  //
  // Every such sentence names the block it is about, so it needs no re-pointing as it travels and
  // one gap reads the same however the labels fall. Written as the block is filled, so a lookup
  // can only find a block filled EARLIER — which is what makes an unlifted predecessor answer "not
  // known" rather than "none".
  const exitCmp = new Map<number, PendingCmp | string>();

  /** The compare a block starts with, inherited from its predecessor — or the sentence saying why
   *  it starts with none. The rule is `inheritFlags` (frontend/flags-edge.ts), shared with the
   *  PowerPC frontend; what is Thumb's here is only the answer to its last question. Thumb's `b<cc>`
   *  preserves the flags, so carrying across a conditional edge would be sound, but no ARM row
   *  inhabits that shape, so this side refuses it as UNBUILT. */
  const inheritedCmp = (bi: number): PendingCmp | string =>
    inheritFlags(bi, {
      preds,
      exit: exitCmp,
      label: (i) => asmBlocks[i].label,
      dispatches: (i) => tables.has(asmBlocks[i]),
      // `cond` is the only kind left to refuse. A `return` block has no successors at all, so it
      // is in nobody's `preds`, and an `indirect` one throws before the CFG is built, so asking
      // about either would be a question no input reaches. `uncond` and a fall-through (`null`)
      // are the edges the rule exists to carry.
      refusesConditional: (i) => {
        const plast = asmBlocks[i].instrs[asmBlocks[i].instrs.length - 1];
        return plast !== undefined && classifyXfer(plast) === 'cond';
      },
    });
  return { exitCmp, inheritedCmp, compared: new Set<Value>() };
}

/** The two frame facts the fill accumulates and the frame-object audit reads: every offset the
 *  body keys as an SSA slot (the address-taken object cannot overlap one — two models for one byte
 *  is a silent disagreement), and every capture the add arm moved by a constant (the audit drops
 *  one nothing else reads). */
interface ThumbFrameUses {
  readonly usedSlotOffsets: Set<number>;
  readonly movedCaptures: Set<Value>;
  /** the blocks other than the entry that read an incoming stack argument
   *  (`ThumbFrame.settledDepth`), which `lowerCall`'s `withholdsSetupArgs` reads */
  readonly offEntryArgReads: Set<number>;
}

/** WHAT THE FILL OF A BLOCK READS: the records of the stages before it, the SSA builder it writes
 *  through, and the frame uses it accumulates for the audit. */
interface ThumbFill {
  readonly name: string;
  readonly target: TargetDescription;
  readonly symbols: SymbolMap | undefined;
  /** the declarations a context states, read for the type of a pointer a call goes through */
  readonly context: ContextGlobals | undefined;
  /** the function's own declaration, read for the type of a parameter a call goes through */
  readonly own: OwnDeclaration | undefined;
  readonly text: ThumbText;
  readonly cfg: ThumbCfg;
  readonly calls: CallDeclarations;
  readonly frame: ThumbFrame;
  readonly ssa: SsaBuilder;
  readonly operands: ThumbOperands;
  readonly pairs: ThumbPairs;
  readonly flags: ThumbFlagCarry;
  /** the function-scope statics the operands define, finished into the lifted function's objects */
  readonly statics: LocalStatics;
  readonly frameUses: ThumbFrameUses;
  /** What an elided or kept dispatch left in its idiom's registers, by the value standing for each. */
  readonly staleIdiomValues: Map<Value, StaleIdiomRead>;
  /** What an elided dispatch left at each case target's entry, by block index. */
  readonly caseEntries: ReadonlyMap<number, CaseEntry>;
  /** Each callee-saved register a `pop` loads another word into and that reaches a balanced return
   *  so (`bodySavedRegs`'s `leaked`), with that pop: refused once the return proof has run. */
  readonly poppedForeign: ReadonlyMap<string, Instr>;
  /** Each caller-saved register a `pop` loads another word into and some path then reads as a value
   *  before writing it (`bodySavedRegs`'s `copied`, `readsBeforeWrite`), with that pop: refused once
   *  the return proof has run. */
  readonly poppedCopies: ReadonlyMap<string, Instr>;
  /** …and each one a return may hand back so (`bodySavedRegs`'s `returned`): refused unless the
   *  function's own declaration returns nothing. */
  readonly poppedReturns: ReadonlyMap<string, Instr>;
  /** Each staged restore's `mov rHi, rLow` that loads rHi's own saved word (`bodySavedRegs`'s
   *  `restoreCopies`): the restore's, not the function's, so the fill skips it. */
  readonly restoreCopies: ReadonlySet<Instr>;
}

/** EVERY STAGE BEFORE THE FILL, in their refusal order: the text, the CFG, the target's scratch
 *  registers, each callee's declaration, the frame, the SSA builder and its live-in model, the
 *  operands, the pairs and the flag carry. The scratch-register check comes before the call
 *  declarations because both refuse a malformed target, and the scratch register is the one named. */
function thumbFillOf(
  name: string,
  asm: string,
  target: TargetDescription,
  prototypes: Prototypes,
  symbols: SymbolMap | undefined,
  context: ContextGlobals | undefined,
  oneObject: FrameRange | undefined,
  {
    contextOwnWords,
    contextOwnProto,
    ownMemoryReturn,
    calleeBody,
    stackSized,
    exactBodyRead,
    entryReadCalls,
    asmIncludes,
  }: Pick<
    LiftOptions,
    | 'contextOwnWords'
    | 'contextOwnProto'
    | 'ownMemoryReturn'
    | 'calleeBody'
    | 'stackSized'
    | 'exactBodyRead'
    | 'entryReadCalls'
    | 'asmIncludes'
  > = {},
  homesReleased = false,
): ThumbFill {
  const text = readThumbText(name, asm, target.compilerBehaviors.farJumpRelay?.comment, asmIncludes);
  const cfg = thumbCfg(name, text.blocks, text.tables);
  assertScratchRegsPartitioned(target); // first, for the refusal order; `registerLiveIns` asks again
  const calls = callDeclarations(
    name,
    target,
    prototypes,
    THUMB_CALL_LOWERING,
    (message) => {
      throw new FrontendUnsupportedError(message);
    },
    () => ownDeclarationOf(name, prototypes, contextOwnProto),
    calleeBody,
    entryReadCalls,
    stackSized,
  );
  const frame = measureThumbFrame({
    name,
    target,
    cfg,
    calls,
    oneObject,
    homesReleased,
    own: ownDeclarationOf(name, prototypes, contextOwnProto),
    dropsVoidReturn: declaresVoidReturn(prototypes[name]),
    stackWordsOf: (callee) =>
      asksCalleeBody(Object.hasOwn(prototypes, callee) ? prototypes[callee] : undefined)
        ? calleeBody?.stackWords?.(callee)
        : undefined,
    stackWordsExactOf: (callee) =>
      asksCalleeBody(Object.hasOwn(prototypes, callee) ? prototypes[callee] : undefined)
        ? calleeBody?.stackWordsExact?.(callee)
        : undefined,
  });
  frame.exactBodies.forEach((reads, callee) => exactBodyRead?.(callee, reads));

  // --- ISA-neutral SSA construction (shared Braun builder) ---
  // THE LIVE-IN MODEL is the frame's partition (`ThumbFrame.partition`) and a register half.
  // The register half needs both of its facts, and they come from different places. The target says
  // which registers no caller can hand a value over in; `savedRegs` says which ones THIS function
  // saved, and so could have homed a local in — in its prologue, or by a `push` ahead of every use
  // (`bodySavedRegs`). A register in only the first is one the function shares with every other: a
  // global register variable, or a refusal where the target cannot spell one. The save is asked only
  // of the registers the ABI requires preserving: `target.scratchRegs` need none, so demanding one
  // there would refuse a local the compiler was entitled to put in place with no prologue at all.
  // `registerLiveIns` (frontend/ssa.ts) composes it, as it does for PPC. The function's own
  // declaration bounds the argument registers (`ownArgumentWordsOn`): agbcc homes a local in r3 past
  // a two-parameter one.
  // A prologue save that some path uses past its restore, or carries to a return unrestored, is
  // `misSaved` and no save: the prologue's reading of it sees only the `push`.
  const body = bodySavedRegs(cfg.asmBlocks, cfg.preds, cfg.succs);
  const liveIns = registerLiveIns(
    target,
    new Set([...frame.savedRegs, ...body.saved].filter((r) => !body.misSaved.has(r))),
    contextOwnWords ?? ownArgumentWordsOn(name, prototypes[name], target),
    body.misSaved,
  );
  const ssa = makeSsaBuilder(
    name,
    cfg.asmBlocks.length,
    cfg.preds,
    () => ({ ...frame.partition, ...liveIns, saveSite: '`push` ahead of every use' }),
    undefined,
    liveIns.globalRegs,
  );
  // Where agbcc put each block (ir/core.ts `AsmLayout`), read off the text the CFG was cut from:
  // the transfer `classifyXfer` names is the block's branch, and everything before it its body.
  ssa.fn.asmLayout = recordAsmLayout(
    ssa.irBlocks,
    cfg.asmBlocks.map((ab) => {
      const xfer = ab.instrs.length ? classifyXfer(ab.instrs[ab.instrs.length - 1]) : null;
      const branch = xfer === 'uncond' || xfer === 'cond';
      return {
        body: branch ? ab.instrs.slice(0, -1) : ab.instrs,
        endsInJump: xfer === 'uncond',
        // a far-jump relay wears `bl` and is a branch (`classifyXfer`)
        isCall: (ins) => (ins.mnemonic === 'bl' && !(ins as Instr).farJump) || ins.mnemonic === 'blx',
      };
    }),
  );
  const statics = makeLocalStatics();
  const operands = thumbOperands({
    name,
    asm,
    text,
    ssa,
    statics,
    slotsOffReason: frame.slotsOffReason,
  });
  const pairs = thumbPairs({
    name,
    target,
    own: prototypes[name],
    ownReturn: ownReturnWords(name, prototypes, contextOwnProto),
    ownMemoryReturn,
    ssa,
    asmBlocks: cfg.asmBlocks,
    callClobbers: calls.callClobbers,
  });
  const flags = thumbFlagCarry(cfg, text.tables);
  return {
    name,
    target,
    symbols,
    context,
    own: ownDeclarationOf(name, prototypes, contextOwnProto),
    text,
    cfg,
    calls,
    frame,
    ssa,
    operands,
    pairs,
    flags,
    statics,
    frameUses: {
      usedSlotOffsets: new Set(),
      movedCaptures: new Set(),
      offEntryArgReads: new Set(),
    },
    staleIdiomValues: new Map(),
    caseEntries: elidedCaseEntries(cfg, text.tables),
    poppedForeign: body.leaked,
    poppedCopies: body.copied,
    restoreCopies: body.restoreCopies,
    poppedReturns: body.returned,
  };
}

/** Each case target of an ELIDED dispatch, with what the idiom left at its entry (jump-table.ts
 *  `caseEntries`). A kept dispatch's block is lifted and leaves its markers at its own end
 *  (`lowerTerminator`), where the default path never goes. */
function elidedCaseEntries(cfg: ThumbCfg, tables: ReadonlyMap<AsmBlock, JumpTable>): Map<number, CaseEntry> {
  const at = (label: string) => cfg.labelIndex.get(label)!;
  return caseEntries(
    [...tables]
      .filter(([, jt]) => jt.extras.length === 0)
      .map(([ab, jt]) => ({
        at: at(ab.label),
        scrutReg: jt.scrutReg,
        cases: jt.caseLabels.map(at),
        defaultBlock: at(jt.defaultLabel),
        leaves: jt.leaves,
      })),
    cfg.preds,
  );
}

type FrameWalk = ReturnType<typeof makeFrameWalk>;

/** ONE BLOCK BEING FILLED, and the three things that change as its instructions are read: the
 *  compare the flags hold (`pendingCmp`), why they hold none (`noCmpWhy`), and the carry
 *  instruction `carryPair` already decoded (`consumed`), skipped when the loop reaches it. */
interface BlockCursor {
  readonly ab: AsmBlock;
  readonly bi: number;
  readonly irb: Block;
  readonly walk: FrameWalk;
  pendingCmp: PendingCmp | null;
  noCmpWhy: string;
  consumed: Instr | null;
  /** A kept jump-table dispatch's scrutinee, read at the block's entry (`lowerTerminator`). */
  readonly dispatchScrutinee: Value | null;
}

function openBlockCursor(fill: ThumbFill, ab: AsmBlock, bi: number): BlockCursor {
  const { target, text, cfg, ssa, flags, frame } = fill;
  const irb = ssa.irBlocks[bi];
  // A case target of an elided dispatch is entered with what the idiom left in its registers.
  const entry = fill.caseEntries.get(bi);
  if (entry !== undefined) {
    enterCaseTarget(
      entry,
      irb.ops,
      {
        key: reg,
        scrutinee: (r) => ssa.readVar(reg(r), bi),
        dispatchScrutinee: (r) => ssa.readAtEnd(reg(r), entry.at),
        write: (r, v) => ssa.writeVar(reg(r), bi, v),
      },
      fill.staleIdiomValues,
    );
  }
  // Seeded at the block's FIRST instruction, not at its terminator, so an inherited compare is
  // judged by the in-block clear (`retireFlags`) exactly as one this block made itself would be: a
  // block that inherits flags and then writes its own must lose them.
  const inherited = flags.inheritedCmp(bi);
  const pendingCmp = typeof inherited === 'string' ? null : inherited;
  // Why there are no flags to fold, kept alongside the `null` that says there are none. A block
  // that made a compare and then overwrote it is a different gap from one that never had a
  // compare at all, and a single message for both makes two gaps read as one.
  const noCmpWhy = typeof inherited === 'string' ? inherited : '';
  // Tracks the frame through this block's linear instruction order, from the depth the block starts
  // at: 0 for an entry block nothing branches back to (its params are parameters, not phis), and
  // the depth the entry leaves for every other block where the frame is proven settled
  // (`ThumbFrame.settledDepth`). Elsewhere a `[sp,#N]` access declines.
  const start = bi === 0 ? (cfg.preds[0].length > 0 ? null : 0) : frame.settledDepth;
  const walk = makeFrameWalk({ argRegs: target.argRegs, start });
  const jt = text.tables.get(ab);
  const dispatchScrutinee = jt && jt.extras.length > 0 ? ssa.readVar(reg(jt.scrutReg), bi) : null;
  if (jt && dispatchScrutinee !== null) {
    enterKeptDispatch(jt.leaves, dispatchScrutinee, irb.ops, (r, v) => ssa.writeVar(reg(r), bi, v));
  }
  return { ab, bi, irb, walk, pendingCmp, noCmpWhy, consumed: null, dispatchScrutinee };
}

/** Fill block `bi`: lower each instruction in order, record what the block leaves in the flags,
 *  then its terminator. */
function fillThumbBlock(fill: ThumbFill, ab: AsmBlock, bi: number): void {
  const { flags } = fill;
  const { constVal, readData, writeData } = fill.operands;
  const cur = openBlockCursor(fill, ab, bi);
  const { irb, walk } = cur;
  for (const [ii, ins] of ab.instrs.entries()) {
    // Control transfers (branches, returns) are emitted by `lowerTerminator` — skip them
    // here so a return-form PC write (`mov pc, lr`, `pop {…,pc}`) is not decoded as a data write to a
    // phantom `pc` register (a silent drop of the return). `cmp` is not a transfer, so it still runs.
    if (classifyXfer(ins)) {
      continue;
    }
    retireFlags(cur, ins);
    walk.step(ins);
    if (ins === cur.consumed) {
      cur.consumed = null;
      continue;
    }
    const [a, b, c] = ins.ops;
    switch (ins.mnemonic) {
      case 'mov':
      case 'movs': {
        if (fill.frame.saveCarriers.has(ins) || fill.restoreCopies.has(ins)) {
          break; // the save's or the restore's staging copy, not the function's
        }
        lowerMov(fill, cur, ins);
        break;
      }
      case 'add':
      case 'adds': {
        lowerAdd(fill, cur, ins, ii);
        break;
      }
      case 'sub':
      case 'subs': {
        lowerSub(fill, cur, ins, ii);
        break;
      }
      case 'lsr':
      case 'lsl':
      case 'asr':
      case 'lsrs':
      case 'lsls':
      case 'asrs': {
        const shiftMn = ins.mnemonic.replace(/s$/, ''); // pret spells the flag-setting forms lsls/lsrs/asrs
        const opc = shiftMn === 'lsr' ? 'shr_u' : shiftMn === 'asr' ? 'shr_s' : 'shl';
        // A missing SECOND operand is malformed — degrade to a loud opaque like emit2op does.
        if (b === undefined) {
          emitOpaqueDest(fill, cur, ins);
          break;
        }
        const res = mkValue(T.unk(32));
        if (c === undefined) {
          // 2-operand register form `lsl rD, rS` → rD = rD << rS
          irb.ops.push(mkOp(opc, { operands: [readData(reg(a), bi), readData(reg(b), bi)], results: [res] }));
        } else if (c.startsWith('#')) {
          // immediate form `lsl rD, rS, #n`
          irb.ops.push(mkOp(opc, { operands: [readData(reg(b), bi)], results: [res], attrs: { imm: imm(c) } }));
        } else {
          // register form `lsl rD, rS, rN` → rD = rS << rN
          irb.ops.push(mkOp(opc, { operands: [readData(reg(b), bi), readData(reg(c), bi)], results: [res] }));
        }
        writeData(reg(a), bi, res);
        break;
      }
      case 'neg':
      case 'negs': {
        // `neg rD, rS` (and `rsb rD, rS, #0`) = arithmetic negation → -x
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp('neg', { operands: [readData(reg(b), bi)], results: [res] }));
        writeData(reg(a), bi, res);
        break;
      }
      case 'rsb':
      case 'rsbs': {
        // Reverse subtract. `rsb rD, rS, #0` is the negate idiom (0 - rS) → -x. Any other form
        // (`rsb rD, rS, #N`, N≠0 — not a Thumb-1 encoding, but be safe) is NOT modelled: degrade
        // to a loud `opaque` rather than silently leaving rD unwritten (a silent miscompile).
        if (immEq(c, 0)) {
          const res = mkValue(T.unk(32));
          irb.ops.push(mkOp('neg', { operands: [readData(reg(b), bi)], results: [res] }));
          writeData(reg(a), bi, res);
        } else {
          emitOpaqueDest(fill, cur, ins);
        }
        break;
      }
      case 'mvn':
      case 'mvns': {
        // `mvn rD, rS` = bitwise NOT → ~x
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp('not', { operands: [readData(reg(b), bi)], results: [res] }));
        writeData(reg(a), bi, res);
        break;
      }
      case 'bic':
      case 'bics': {
        // `bic rD, rM` (2-op) / `bic rD, rD, rM` (agbcc's redundant 3-op spelling) = rD & ~rM —
        // emitted verbatim by agbcc for the C idiom `x & ~y` (kleod's ReadKeyInput
        // key-transition mask), so the not+and pair recompiles to bic.
        if (b === undefined) {
          emitOpaqueDest(fill, cur, ins);
          break;
        }
        const [xr, mr] = c !== undefined ? [reg(b), reg(c)] : [reg(a), reg(b)];
        const inv = mkValue(T.unk(32));
        irb.ops.push(mkOp('not', { operands: [readData(mr, bi)], results: [inv] }));
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp('and', { operands: [readData(xr, bi), inv], results: [res] }));
        writeData(reg(a), bi, res);
        break;
      }
      case 'ror':
      case 'rors': {
        // `ror rD, rS` (2-op) / `ror rD, rD, rS` (redundant 3-op) = rotate right → the rotr
        // op; the structurer spells the C rotate idiom, which agbcc compiles back to this ror.
        if (b === undefined) {
          emitOpaqueDest(fill, cur, ins);
          break;
        }
        const [xr, nr] = c !== undefined ? [reg(b), reg(c)] : [reg(a), reg(b)];
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp('rotr', { operands: [readData(xr, bi), readData(nr, bi)], results: [res] }));
        writeData(reg(a), bi, res);
        break;
      }
      case 'ldmia':
      case 'stmia': {
        lowerBlockTransfer(fill, cur, ins);
        break;
      }
      case 'mul':
      case 'muls':
      case 'and':
      case 'ands':
      case 'orr':
      case 'orrs':
      case 'eor':
      case 'eors': {
        const opc = ALU_OPCODE[ins.mnemonic]!;
        // 3-operand (rD, rS, rM) or 2-operand (rD, rM) flag-setting form. A 1-operand form is
        // malformed — loud opaque, not a crash.
        if (b === undefined) {
          emitOpaqueDest(fill, cur, ins);
          break;
        }
        const [x, y] =
          c !== undefined ? [readData(reg(b), bi), readData(reg(c), bi)] : [readData(reg(a), bi), readData(reg(b), bi)];
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp(opc, { operands: [x, y], results: [res] }));
        writeData(reg(a), bi, res);
        break;
      }
      case 'cmp': {
        if (a === undefined || b === undefined) {
          emitOpaqueDest(fill, cur, ins);
          break;
        }
        const rhs = b.startsWith('#') ? constVal(imm(b), bi) : readData(reg(b), bi);
        cur.pendingCmp = { lhs: readData(reg(a), bi), rhs };
        fill.flags.compared.add(cur.pendingCmp.lhs).add(rhs);
        break;
      }
      case 'cmn': {
        lowerCmn(fill, cur, ins);
        break;
      }
      case 'ldr':
      case 'ldrb':
      case 'ldrh':
      case 'ldrsb':
      case 'ldrsh': {
        lowerLoad(fill, cur, ins);
        break;
      }
      case 'str':
      case 'strb':
      case 'strh': {
        lowerStore(fill, cur, ins);
        break;
      }
      case 'bl':
      case 'blx': {
        lowerCall(fill, cur, ins);
        break;
      }
      default:
        // Control transfers are already skipped above; any other unmodelled op fails loud (opaque)
        // instead of silently dropping its destination.
        emitOpaqueDest(fill, cur, ins);
        break;
    }
  }

  // What this block leaves in the flags, for a single successor to inherit — the compare, or the
  // reason there is none. Recorded for EVERY block, including those whose outgoing edge
  // `inheritedCmp` will refuse: the edge rule lives in one place, and a second copy of it here
  // could disagree with the first. No terminator form writes flags, so the state after the loop
  // above is the state at the block's last instruction.
  //
  // `noCmpWhy` is non-empty exactly when `pendingCmp` is null — it is set on every path that
  // nulls one, and the only path that starts null is the one that took it from `inheritedCmp`'s
  // sentence — so this never stores an empty reason for a successor to repeat.
  flags.exitCmp.set(bi, cur.pendingCmp ?? cur.noCmpWhy);

  lowerTerminator(fill, cur);
}

/** `cmn rA, rB` as the compare it stands for, `cmp rA, -rB`: it records both registers' values and
 *  the terminator mints the negation once it knows which branch reads it (`CMN_EXACT`). Thumb-1
 *  encodes `cmn` on low registers only; hand-written text with any other operand takes the flags
 *  with nothing modelled, exactly as `tst` does. */
function lowerCmn(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { readData } = fill.operands;
  const [a, b] = ins.ops;
  if (a === undefined || b === undefined || !/^r[0-7]$/.test(reg(a)) || !/^r[0-7]$/.test(reg(b))) {
    cur.noCmpWhy = `the flags it tests were written by 'cmn' in '${cur.ab.label}', and only a register 'cmn' is modelled`;
    cur.pendingCmp = null;
    emitOpaqueDest(fill, cur, ins);
    return;
  }
  const lhs = readData(reg(a), cur.bi);
  const rhs = readData(reg(b), cur.bi);
  cur.pendingCmp = { lhs, rhs, cmn: true };
  fill.flags.compared.add(lhs).add(rhs);
}

/** What an instruction does to the flags the block holds: a writer retires the compare, and
 *  `noCmpWhy` names it. */
function retireFlags(cur: BlockCursor, ins: Instr): void {
  const { ab } = cur;
  // A Thumb-1 data-processing instruction on LOW registers writes the condition flags whether or
  // not the mnemonic carries the `s` (agbcc spells `adds r0,r0,r3` as `add r0,r0,r3`, and the
  // assembler picks the flag-setting encoding) — so an instruction between a `cmp` and its branch
  // REPLACES the flags the branch will test. Folding the earlier `cmp` in anyway would emit a
  // condition on the wrong operands: silently wrong C with no marker. Drop the pending compare
  // and let the terminator's "no reaching compare" decline fire, naming this instruction — the
  // loud answer, since modelling arithmetic flags is a capability asmlift does not have.
  //
  // THE TEST BELOW READS THE DESTINATION, AND THAT IS AN OVER-APPROXIMATION, not the ISA rule.
  // Thumb-1 picks the high-register encoding — which writes no flags — whenever EITHER operand
  // is high, so `mov r7, sl` and `add r0, r8` are transparent on the machine and a clobber
  // here. The error's direction is a decline, never a condition on the wrong operands, so it
  // is sound; it is not free by construction, and `mov rLow, rHigh` is not exotic — it is
  // literally agbcc's callee-saved shuffling.
  //
  // Measured on the population it can reach, by ablating the guard to the operand-wide test:
  // across the 450 agbcc rows of the benchmark there are 405 such sites, in 62 rows, and 0 of
  // them are reached with a compare still live — so 0 of the 450 rows change outcome. It costs
  // nothing today, and what would earn the accurate test is a row where one of those 405 sits
  // between a compare and its branch. `add rD, sp, #imm` and `add rD, pc, #imm` are the same
  // over-approximation with the same sign.
  //
  // The inhabitant the guard itself exists for is hand-written asm in the playground, where
  // there is no oracle to catch a lie.
  //
  // `tst` takes them with no destination to read at all (`FLAG_ONLY`, above). `cmn` is a compare
  // and seeds its own (`lowerCmn`), as `cmp` does.
  //
  // A CALL takes them too, and this is the one flag writer that is not an instruction: `bl`
  // writes no flags, but the function it enters retires compares of its own, and the ABI lets
  // it — AAPCS lists N/Z/C/V as corruptible across a call. So a branch after a call tests the
  // CALLEE's last compare. `cmp r0,r1 / bl f / bge .L` emitted `if (a0 < a1)`: the caller's
  // operands under the callee's flags, with nothing to show it.
  const tookFlags =
    FLAG_ONLY.has(ins.mnemonic) || (FLAG_SETTING.has(ins.mnemonic) && /^r[0-7]$/.test(reg(ins.ops[0] ?? '')))
      ? `'${ins.mnemonic}'`
      : ins.mnemonic === 'bl' || ins.mnemonic === 'blx'
        ? 'a call'
        : null;
  if (tookFlags) {
    // THE SAME SITE DECIDES AND EXPLAINS, on every path through it. Assigning the reason only
    // when a compare was displaced left the inherited reason standing behind an instruction
    // that had since written the flags, and the decline then asserted that nothing in the
    // block sets them — of a block whose `sub` sets them, and whose branch tests exactly that.
    // The gap named has to be the one the reader would have to close: arithmetic flags, not an
    // edge. Whether a compare was displaced is a detail of the same sentence, not a second one.
    //
    // Named "reaching it" rather than "in its block": the displaced compare may have been made
    // here or inherited from the predecessor, and a reader sent to the wrong block finds no
    // `cmp` and concludes the message is broken.
    //
    // THE WRITER'S BLOCK IS NAMED EVEN WHEN IT IS THE BRANCH'S OWN, and that is what lets the
    // sentence cross an edge unchanged: one gap gets one sentence whether the `sub` sits above
    // the branch or a `b` away from it. Leaving it out meant the successor had to invent its
    // own wording, and what it invented blamed the edge.
    cur.noCmpWhy =
      `the flags it tests were written by ${tookFlags} in '${ab.label}'` +
      (cur.pendingCmp ? ', over the compare that reached it' : '') +
      `, and only a compare's are modelled`;
    cur.pendingCmp = null;
  }
}

// TRUSTWORTHINESS GUARD (mirrors the MIPS/PPC frontends): an unmodelled instruction must not
// silently drop its destination register — emit an honest `opaque`, which fails LOUD at
// assertResolved whether or not anything reads that register (see frontend/opaque.ts). Push/pop and sp
// adjustments have no low-register data destination, so they fall through harmlessly;
// terminators are handled by `lowerTerminator`.
function emitOpaqueDest(
  fill: ThumbFill,
  cur: BlockCursor,
  ins: { mnemonic: string; ops: string[]; asWritten?: string },
): void {
  const { name } = fill;
  const { bi, irb } = cur;
  const { readVar } = fill.ssa;
  const { writeData } = fill.operands;
  // storeClass: unmodelled Thumb stores are str*/stm* — `stmia rN!, {…}`'s dest token `r0!`
  // fails isReg, so without this it would be skipped as "no reg dest", silently deleting the
  // memory writes AND the base writeback. push/pop stay transparent frame ops (they don't match).
  // skipSafe: push/pop stay transparent frame ops (the deliberate policy);
  // everything else with no register destination (swi, …) throws in opaqueDest.
  const od = opaqueDest(ins.mnemonic, ins.ops, {
    isReg: isThumbReg,
    normalize: reg,
    // ARMv4T HAS NO FPU, and that is a decision rather than an omission — the fields are
    // required so it has to be written down. agbcc routes every `float` and `double` through the
    // soft-float helpers (`__addsf3`, `__adddf3` and friends), which reach the lift as calls, so
    // a GBA float never reaches this path as an instruction at all.
    fpReg: null,
    fpControl: null,
    storeClass: /^(str|stm)/i,
    skipSafe: /^(push|pop|nop)$/i,
    context: name,
    display: ins.asWritten,
  });
  if (!od) {
    return;
  }
  const operands = od.srcRegs.map((r) => readVar(r, bi));
  const res = mkValue(T.unk(32));
  // carry the mnemonic so annotate mode can name the gap (`ASMLIFT_ERROR("unmodelled 'rsb'")`)
  irb.ops.push(mkOp('opaque', { operands, results: [res], attrs: { mnemonic: ins.asWritten ?? ins.mnemonic } }));
  writeData(od.dst, bi, res);
}

// 2-operand ALU form `op rD, op2` (rD = rD ⟨op⟩ op2). `op2` is an immediate (`#N`) or a
// register. A destination that is NOT a low data register (`add sp, #8` / `sub sp, #N` frame
// adjustments) is transparent to dataflow — the frame is push/pop-based — so it falls through
// harmlessly, matching the documented sp handling. A malformed operand (missing / non-register
// non-immediate) degrades to a loud opaque rather than a crash or a silent data-dest drop.
function emit2op(fill: ThumbFill, cur: BlockCursor, opc: Opcode, dReg: string, op2: string | undefined): void {
  const { constVal, spAsDataError, readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  // The one sp guard writeData CANNOT supply: this path returns without ever producing a value
  // to write, so a bad sp destination would never reach the write. It is only reachable from the
  // add/sub arms, which have already let the whitelisted frame adjust `break` out — so an sp
  // destination here is by construction NOT that shape (`add sp, r4`: a register-sized frame
  // adjustment, how agbcc spells a frame too large for the 7-bit immediate).
  //
  // This IS the site that declines `add sp, r4` today — traced 2026-09-06, the throw comes from
  // here, not from `writeData` and not from an arm. The add/sub arms let only the whitelisted
  // `sp = sp ± imm` break out, so everything else with an sp destination and no third operand
  // arrives here.
  //
  // Honesty about what that is worth on real input: the 4 `add sp, rN` sites in the sa3
  // checkout all sit in functions that ALSO do `mov rN, sp` 70+ times, so they declined before
  // this guard existed and decline after it. No wrong C was ever emitted by this shape.
  if (isSpReg(dReg)) {
    throw spAsDataError();
  }
  if (!isThumbReg(reg(dReg))) {
    return;
  } // pc: claimed by classifyXfer first
  if (op2 === undefined) {
    emitOpaqueDest(fill, cur, { mnemonic: opc, ops: [dReg] });
    return;
  }
  const rhs = op2.startsWith('#') ? constVal(imm(op2), bi) : readData(reg(op2), bi);
  const res = mkValue(T.unk(32));
  irb.ops.push(mkOp(opc, { operands: [readData(reg(dReg), bi), rhs], results: [res] }));
  writeData(reg(dReg), bi, res);
}

// A 64-BIT ADD OR SUBTRACT OVER TWO REGISTER PAIRS. Thumb-1 has no 64-bit arithmetic, so the
// machine spells one as a flag-setting `add`/`sub` on the low words and an `adc`/`sbc` on the
// high words that consumes its carry — and agbcc emits the two as ONE insn (`adddi3`/`subdi3`,
// thumb.md), so nothing is ever scheduled between them. Read together they are exactly
// `concat(lo1, hi1) ± concat(lo2, hi2)`, projected back into the two destinations: no new op,
// because `add`/`sub` already carry their width in their operand types. The `concat`s are what
// `raise/pairparams.ts` fuses into a 64-bit parameter and what the structurer spells as a widen
// or refuses, and the projections are what `wideReturn` reads a pair return from.
//
// `adc` does NOT mean the source wrote `+` — agbcc also reaches `adddi3` from a signed division
// bias and from `a*3` as `(a<<1)+a`. It means a 64-bit add, which is what this builds, exactly;
// where the halves it is fed are neither a widen nor a parameter pair, their `concat` is the
// structurer's loud gap.
//
// Refused — the carry instruction then decodes as an unmodelled opaque — unless every one holds:
//   * the carry consumer is the NEXT instruction. The carry is the flags, and every Thumb-1
//     data-processing instruction writes them; adjacency is what agbcc guarantees and the only
//     thing that proves the `adc` reads THIS add's carry;
//   * add feeds adc, sub feeds sbc. The other two pairings compute a value, but not a 64-bit
//     add or subtract;
//   * every register is LOW (r0-r7). A high-register `add` is the encoding that writes no
//     flags, and Thumb-1 has no `adc`/`sbc` on a high register at all;
//   * the `adc` is `adc rH, rX` or `adc rH, rH, rX` — the only form Thumb-1 encodes;
//   * the add's destination is neither high-half operand: `add r0,r0,r2 ; adc r1,r0` reads the
//     low SUM as a high half, which is no half of either operand.
function carryPair(fill: ThumbFill, cur: BlockCursor, ins: Instr, next: Instr | undefined): boolean {
  const { pairs } = fill;
  const { constVal, readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  const op = ins.mnemonic.replace(/s$/, '') as 'add' | 'sub';
  if (next?.mnemonic.replace(/s$/, '') !== (op === 'add' ? 'adc' : 'sbc')) {
    return false;
  }
  const [d, s1, s2] = ins.ops.map(reg);
  const [lhs, rhs] = s2 === undefined ? [d, s1] : [s1, s2];
  const [hd, h1, h2] = next.ops.map(reg);
  if (h2 !== undefined && h1 !== hd) {
    return false;
  }
  const hx = h2 ?? h1;
  const low = (r: string | undefined): r is string => /^r[0-7]$/.test(r ?? '');
  if (!low(d) || !low(lhs) || !low(hd) || !low(hx) || !(low(rhs) || /^#/.test(rhs ?? ''))) {
    return false;
  }
  if (d === hd || d === hx || next.ops.length > 3) {
    return false;
  }
  // Every read before either write: the machine reads the high halves after the low write,
  // and the guard above is what makes that the same thing.
  const a = pairs.fuseHalves(irb, readData(lhs, bi), readData(hd, bi));
  const b = pairs.fuseHalves(irb, rhs.startsWith('#') ? constVal(imm(rhs), bi) : readData(rhs, bi), readData(hx, bi));
  const v = mkValue(T.unk(64));
  irb.ops.push(mkOp(op, { operands: [a, b], results: [v] }));
  writeData(d, bi, pairs.projectHalf(irb, v, 'lo', next));
  writeData(hd, bi, pairs.projectHalf(irb, v, 'hi', next));
  return true;
}

/** `mov rD, op`: a copy, or the capture of the frame base. */
function lowerMov(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { frame } = fill;
  const { constVal, spAsDataError, readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  const [a, b] = ins.ops;
  // `mov rD, sp` captures the address of the frame's local area — the DMA-fill idiom
  // (`DmaFill16` expands to `vu16 tmp; DmaSet(…, &tmp, …)`) and any `&local` argument.
  // Emitted as `laddr`, gaddr's local twin; every use is proven by the frame-object audit
  // after the blocks are filled, and any use it cannot vouch for declines the function
  // loudly there. Gated on the slot model (the frame must be private and immovable) and on
  // a reserved local area for the object to live in.
  if (!b?.startsWith('#') && isSpReg(b ?? '') && !isSpReg(a ?? '')) {
    if (frame.slotsOk && frame.localArea > 0) {
      // a copy only a narrow slot reload reads names no object; the reload reads the slot
      if (frame.narrowReloadCopies.has(ins)) {
        writeNarrowCopyMarker(fill, cur, reg(a));
        return;
      }
      const res = mkValue(T.unk(32));
      irb.ops.push(mkOp('laddr', { results: [res], attrs: { off: 0 } }));
      writeData(reg(a), bi, res);
      return;
    }
    throw spAsDataError();
  }
  const v = b?.startsWith('#') ? constVal(imm(b), bi) : readData(reg(b), bi);
  writeData(reg(a), bi, v);
}

/** What a narrow reload's unlifted copy of sp leaves in `r`: an address no C spells.
 *  `measureThumbFrame` accepts the copy only where `r` is dead past its load, and the marker holds
 *  the lift to that: a read of it declines (`refuseStaleIdiomReads`) rather than reading what `r`
 *  held before the copy. */
function writeNarrowCopyMarker(fill: ThumbFill, cur: BlockCursor, r: string): void {
  fill.operands.writeData(
    r,
    cur.bi,
    staleMarker(cur.irb.ops, r, { reg: r, form: 'narrow', parks: false }, fill.staleIdiomValues),
  );
}

/** `add`: a frame adjustment, a 64-bit pair with the `adc` after it, a frame capture,
 *  the copy idiom, or an add. */
function lowerAdd(fill: ThumbFill, cur: BlockCursor, ins: Instr, ii: number): void {
  const { frame } = fill;
  const { constVal, spAsDataError, readData, writeData } = fill.operands;
  const { ab, bi, irb } = cur;
  const [a, b, c] = ins.ops;
  // Frame bookkeeping first: it must outrank the `#0` copy idiom below, or `add sp, sp, #0`
  // takes the copy path and declines while `add sp, #0` is transparent — the same
  // two-spellings inconsistency one N lower down.
  if (isFrameAdjust(ins.mnemonic, a, c === undefined ? undefined : b, c ?? b)) {
    return;
  }
  if (carryPair(fill, cur, ins, ab.instrs[ii + 1])) {
    cur.consumed = ab.instrs[ii + 1];
    return;
  }
  // `add rD, sp, #k` is `mov rD, sp`'s capture at a CONSTANT frame offset: the object agbcc
  // places above an outgoing argument block or beside another local. Same gate, same
  // audit; only the offset differs.
  if (isSpReg(b ?? '') && !isSpReg(a ?? '') && c !== undefined && IMM_LITERAL.test(c)) {
    if (frame.slotsOk && frame.localArea > 0) {
      if (frame.narrowReloadCopies.has(ins)) {
        writeNarrowCopyMarker(fill, cur, reg(a)); // see lowerMov
        return;
      }
      const res = mkValue(T.unk(32));
      irb.ops.push(mkOp('laddr', { results: [res], attrs: { off: imm(c) } }));
      writeData(reg(a), bi, res);
      return;
    }
    throw spAsDataError();
  }
  // `add rD, sp, rX`, `add rD, rX, sp` and the two-operand `add rD, sp` are agbcc's
  // one-instruction spelling of `a[i]` on a frame array (sa3 `sub_8050A78`: `ands r0, r6 /
  // add r0, sp / ldrb r0, [r0]`). They are lowered as the frame base plus the index, which is
  // the IR the two-instruction spelling `mov rB, sp / add rD, rB, rX` gives, so the audit
  // judges both spellings by one rule (`indexedAccess`).
  {
    const [x, y] = c === undefined ? [a, b] : [b, c];
    if (!isSpReg(a ?? '') && x !== undefined && y !== undefined && isSpReg(x) !== isSpReg(y)) {
      const index = isSpReg(x) ? y : x;
      if (!IMM_LITERAL.test(index)) {
        if (!frame.slotsOk || frame.localArea <= 0) {
          throw spAsDataError();
        }
        const base = mkValue(T.unk(32));
        irb.ops.push(mkOp('laddr', { results: [base], attrs: { off: 0 } }));
        const res = mkValue(T.unk(32));
        irb.ops.push(mkOp('add', { operands: [base, readData(reg(index), bi)], results: [res] }));
        writeData(reg(a), bi, res);
        return;
      }
    }
  }
  if (lowerCaptureMove(fill, cur, ins)) {
    return;
  }
  // `add rD, rS, #0` is agbcc's low-register copy idiom (Thumb `mov rD, rS` between
  // low regs isn't always available). Model it as a pure copy — the SAME SSA VALUE — not
  // an `x + 0` add. Value identity is what it buys: the pattern engine matches on it
  // (`{same:'X'}`), and the structurer's pre-update loop test compares a back-edge argument
  // against an exit argument by identity, so an `x + 0` between them reads as a different
  // value and declines a loop that is perfectly ordinary.
  //
  // NOT call-argument liveness, which this comment claimed for several releases: both arms
  // end in `writeData(reg(a), …)`, and the arity machinery (`fallbackArgc`,
  // `trimClobberedCallArgs`) is keyed on the register, never on the value — measured, zero
  // arity changes across 3337 corpus functions even with this idiom ablated entirely. That
  // 3337 is a CHECKOUT sweep this repo does not vendor, not a benchmark count, and it has
  // not been re-run since.
  if (immEq(c, 0)) {
    writeData(reg(a), bi, readData(reg(b), bi));
    return;
  }
  // 2-operand form `add rD, op2` (rD = rD + op2): op2 in `b`, no third operand.
  // A malformed 1-operand `add` degrades to a loud opaque.
  if (c === undefined) {
    emit2op(fill, cur, 'add', a, b);
    return;
  }

  const rhs = c?.startsWith('#') ? constVal(imm(c), bi) : readData(reg(c), bi);
  const res = mkValue(T.unk(32));
  irb.ops.push(mkOp('add', { operands: [readData(reg(b), bi), rhs], results: [res] }));
  writeData(reg(a), bi, res);
}

// …A CAPTURE MOVED by a constant is the capture of that other offset, which is how agbcc spells
// one it cannot reach in a single `add rD, sp, #k`: `mov r2, sp / add r2, r2, #0x8`, or one below
// sp, `mov r2, sp / sub r2, #0x4` (`frameAddressDefined` says why `sub`). The two-operand `add rD,
// #c` / `sub rD, #c` moves rD itself. Where `heldFrameWalk` says so and nowhere else
// (`captureOffsetOf`); a move by 0 is the copy, one value, left to the caller.
function lowerCaptureMove(fill: ThumbFill, cur: BlockCursor, ins: Instr): boolean {
  const { readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  const [a, b, c] = ins.ops;
  const at = fill.frame.captureOffsetOf.get(ins);
  const [src, by] = c === undefined ? [a, b] : [b, c];
  if (at === undefined || a === undefined || src === undefined || by === undefined || immEq(by, 0)) {
    return false;
  }
  fill.frameUses.movedCaptures.add(readData(reg(src), bi));
  const res = mkValue(T.unk(32));
  irb.ops.push(mkOp('laddr', { results: [res], attrs: { off: at } }));
  writeData(reg(a), bi, res);
  return true;
}

/** `sub`: a frame adjustment, a 64-bit pair with the `sbc` after it, a capture moved down, or a
 *  subtract. */
function lowerSub(fill: ThumbFill, cur: BlockCursor, ins: Instr, ii: number): void {
  const { constVal, readData, writeData } = fill.operands;
  const { ab, bi, irb } = cur;
  const [a, b, c] = ins.ops;
  if (isFrameAdjust(ins.mnemonic, a, c === undefined ? undefined : b, c ?? b)) {
    return;
  }
  if (carryPair(fill, cur, ins, ab.instrs[ii + 1])) {
    cur.consumed = ab.instrs[ii + 1];
    return;
  }
  if (lowerCaptureMove(fill, cur, ins)) {
    return;
  }
  if (c === undefined) {
    emit2op(fill, cur, 'sub', a, b);
    return;
  } // `sub rD, op2` → rD = rD - op2

  const rhs = c?.startsWith('#') ? constVal(imm(c), bi) : readData(reg(c), bi);
  const res = mkValue(T.unk(32));
  irb.ops.push(mkOp('sub', { operands: [readData(reg(b), bi), rhs], results: [res] }));
  writeData(reg(a), bi, res);
}

/** `ldmia` / `stmia`: one word access per listed register, and the base writeback. */
function lowerBlockTransfer(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { name } = fill;
  const { constVal, readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  const [a, b] = ins.ops;
  // Load/store-multiple with writeback: `ldmia rN!, {rA, rB…}` = one word access per
  // listed register at ascending offsets, then rN += 4×count. splitOperands is
  // brace-depth-aware, so the register list arrives as ONE token ('{rA, rB}'); the
  // rejoin below also tolerates a split list defensively. Thumb-1 LDMIA skips the
  // writeback when rN is itself in the list (the loaded value wins) — modelled; any
  // malformed shape degrades to the loud opaque.
  // There is NO no-writeback form in Thumb-1, so the `!` is decoration and must not drive
  // the model. Four sources agree:
  //   * ARM DDI 0029G Table 1-7 gives the canonical syntax as `LDMIA Rb!, <reglist>` and
  //     `STMIA Rb!, <reglist>` — the `!` is part of the mnemonic, not an option, and
  //     Figure 1-6 Format 15 has no bit that could encode its absence;
  //   * GNU as assembles `ldm r1,{r0}` and `ldm r1!,{r0}` to the same halfword, 0xc901,
  //     and warns "this instruction will write back the base register";
  //   * gba-kit executes both with the base advanced by 4;
  //   * GBATEK, THUMB.15: "Both STM and LDM are incrementing the Base Register".
  // An earlier version of this comment called the `!`-less spelling "the valid
  // no-writeback form — same transfers, base unchanged", which is false, and the code
  // below acted on it. A missing register list is malformed → loud opaque.
  const baseTok = a;
  const writeback = !!baseTok?.endsWith('!');
  if (baseTok === undefined || b === undefined || !b.startsWith('{')) {
    emitOpaqueDest(fill, cur, ins);
    return;
  }
  const baseReg = reg(writeback ? baseTok.slice(0, -1) : baseTok);
  // Anything but a list of definite registers — an unexpandable range (alias endpoint,
  // e.g. `r4-lr`), a token naming no register, an empty list — leaves the transfer set
  // ambiguous, so degrade to the loud opaque rather than guess. Checking only for the
  // leftover `-` let `{foo}` through and fabricated a parameter out of it.
  const list = regListOf(ins.ops.slice(1));
  if (list === null) {
    emitOpaqueDest(fill, cur, ins);
    return;
  }
  // An STM whose base is in its own list, but is not the LOWEST entry, stores a value this
  // frontend must not guess — because the available references DISAGREE about what it is.
  //
  //   ARM:      UNPREDICTABLE, "the stored value cannot be relied upon".
  //   GNU as:   warns "value stored for rN is UNKNOWN".
  //   GBATEK:   version-specific — "Store OLD base if Rb is FIRST entry in Rlist,
  //             otherwise store NEW base (STM/ARMv4), always store OLD base (STM/ARMv5)".
  //   mGBA:     stores the OLD base unconditionally, on an ARMv4T core — its STM_LOOP
  //             reads gprs[i] during the loop and the writeback runs after it.
  //
  // So GBATEK's ARMv4 rule and the reference emulator's behaviour do not agree, and no
  // hardware test result was found either way. This frontend used to emit the old base,
  // i.e. it silently picked one side of that disagreement. Declining is the contract:
  // where the architecture declines to define a value, so do we.
  //
  // (One site in the Klonoa corpus, in unreachable code after a `pop`/`bx`, and it already
  // declines for an unrelated pc-relative-pool reason — so this costs nothing today.)
  if (ins.mnemonic === 'stmia' && list.some((r) => reg(r) === baseReg) && reg(list[0]) !== baseReg) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': stm with the base register in its own list, not as the lowest ` +
        `entry — the value stored for that register is UNPREDICTABLE and differs between ` +
        `ARMv4 (new base) and ARMv5 (old base)`,
    );
  }
  // SNAPSHOT the base ONCE: hardware performs every transfer from the ORIGINAL base, but
  // a base-in-list ldmia overwrites that register mid-list — re-reading it per iteration
  // loaded the siblings from the freshly-loaded value instead (silent wrong addresses,
  // adversarially reproduced). All accesses and the writeback read this snapshot.
  const base0 = readData(baseReg, bi);
  list.forEach((r, i) => {
    if (ins.mnemonic === 'ldmia') {
      const res = mkValue(T.unk(32));
      irb.ops.push(
        // `listOrder: true` — this load's stream position is the LIST position, not the
        // order the source evaluated it (structure.ts's def-order re-spelling must not
        // trust it; the aload rebuilds in raise/arrays.ts and raise/struct-arrays.ts
        // must carry it forward)
        mkOp('load', {
          operands: [base0],
          results: [res],
          attrs: { off: 4 * i, signed: true, width: 4, listOrder: true },
        }),
      );
      writeData(reg(r), bi, res);
    } else {
      irb.ops.push(mkOp('store', { operands: [base0, readData(reg(r), bi)], attrs: { off: 4 * i, width: 4 } }));
    }
  });
  // Writeback advances the base by 4×count. It is suppressed ONLY for an ldmia whose base
  // is in its own list — the loaded value wins. GBATEK, THUMB.15: "no writeback
  // (LDM/ARMv4/ARMv5; at this point, THUMB opcodes work different than ARM opcodes)".
  // The `!` is NOT what decides it: see above, there is no encoding without writeback.
  const wroteBase = ins.mnemonic === 'ldmia' && list.some((r) => reg(r) === baseReg);
  if (!wroteBase) {
    const adv = mkValue(T.unk(32));
    irb.ops.push(mkOp('add', { operands: [base0, constVal(4 * list.length, bi)], results: [adv] }));
    writeData(baseReg, bi, adv);
    // agbcc's block copy leaves this dead in an argument register before a call (`ssa.ts`
    // `noteIncidentalWrite`), so it proves no argument there.
    fill.ssa.noteIncidentalWrite(adv);
  }
}

/** `ldr` and its narrow forms: a pool reference, an incoming stack argument, a frame object, a
 *  frame slot reload, or a load through a base. */
function lowerLoad(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { name, symbols, text, frame, ssa } = fill;
  const { readVar } = ssa;
  const { usedSlotOffsets } = fill.frameUses;
  const { localStatic, anonymousObject, readData, writeData } = fill.operands;
  const { bi, irb, walk } = cur;
  const [a, b] = ins.ops;
  // A word load whose operand NAMES a literal pool is a pool reference, not a memory base:
  // a numeric word → `const`, a bare global → `gaddr` (structure.ts lowers a load/store
  // through it to `gSym`), anything else → loud decline. It must NEVER fall to the load
  // path below, which would materialise the pool label as a phantom pointer parameter.
  if (ins.mnemonic === 'ldr' && b !== undefined) {
    const ref = poolRef(b, text.dataWords, text.nonWordData);
    // A function-scope static is the address of an object this function DEFINES: the
    // `gaddr` below under its linker name, with the definition recorded beside the Fn.
    const pr: PoolRef | null =
      ref?.kind === 'local-static'
        ? { kind: 'gaddr', sym: localStatic(ref.symbol), addend: ref.addend }
        : ref?.kind === 'anonymous'
          ? { kind: 'gaddr', sym: anonymousObject(ref.label), addend: 0 }
          : ref;
    if (pr?.kind === 'const') {
      // Numeric-pool PROMOTION (symbols.ts): a pool-loaded word whose value the
      // project's symbol map knows becomes the NAMED global's address — the same
      // `gaddr` the symbol-pool path emits, so everything downstream is the existing
      // named-global machinery. Only pool-loaded words promote (an address built by
      // arithmetic never reaches here); a promoted `code` symbol carries `code: true`
      // so the structurer spells it `(u32)Name`, not `&Name`.
      //
      // VETOED when this asm's pool names other symbols (poolNamesASymbol): agbcc would
      // have emitted THIS word symbolically too had the source named it, so promoting it
      // spells a name the source did not use.
      //
      // …but the veto is really about RELOCATION, not about naming. An `extern` name makes
      // the compiler emit a relocated pool word, which contradicts the numeric word the
      // target shows. An address-cast MACRO expands to that same numeric literal, so it is
      // COMPATIBLE with the evidence by construction and is never vetoed — indeed it is
      // the spelling the numeric word is evidence FOR (klonoa's true source reaches these
      // cells through exactly such macros). Nothing is guessed in either case: a vetoed
      // word stays the raw constant the target says it is.
      const found = symbols ? lookupSymbol(symbols, pr.value) : null;
      const si = found && (!text.poolNamesSymbols || found.macroBody !== undefined) ? found : null;
      if (si) {
        const res = mkValue(T.unk(32));
        irb.ops.push(
          mkOp('gaddr', {
            results: [res],
            // `fromMap`: the NAME is asmlift's reading of a numeric word, not the asm's own
            // spelling (raise/offsetnames.ts `cellSpelledTwice` asks which), and `mapAddr` the
            // word itself — the one address of a name the map places at several that this
            // spelling denotes. A macro expands to the numeric literal the asm holds, so it is
            // not marked.
            attrs: {
              sym: si.name,
              ...(si.kind === 'code' ? { code: true } : {}),
              ...(si.macroBody === undefined ? { fromMap: true, mapAddr: pr.value >>> 0 } : {}),
            },
          }),
        );
        writeData(reg(a), bi, res);
        return;
      }
      // INTERIOR attribution: a value strictly inside a sized data symbol becomes
      // `gaddr sym + offset` — the `&gSym + K` tree structure.ts already lowers (and,
      // with a struct layout, spells as the named field). Sized symbols only; an
      // unattributed address stays a raw const — nothing guesses.
      // Interior attribution is always an `&gSym + K` spelling — extern-shaped, hence
      // relocated — so the veto applies to it without the macro exemption above.
      const interior = symbols && !text.poolNamesSymbols ? lookupInterior(symbols, pr.value) : null;
      if (interior) {
        const g = mkValue(T.unk(32));
        const k = mkValue(T.unk(32));
        const res = mkValue(T.unk(32));
        irb.ops.push(
          mkOp('gaddr', {
            results: [g],
            attrs: { sym: interior.info.name, fromMap: true, mapAddr: (pr.value - interior.offset) >>> 0 },
          }),
        );
        irb.ops.push(mkOp('const', { results: [k], attrs: { value: interior.offset } }));
        irb.ops.push(mkOp('add', { operands: [g, k], results: [res] }));
        writeData(reg(a), bi, res);
        return;
      }
      const res = mkValue(T.unk(32));
      irb.ops.push(mkOp('const', { results: [res], attrs: { value: pr.value } }));
      writeData(reg(a), bi, res);
      return;
    }
    if (pr?.kind === 'gaddr') {
      const res = mkValue(T.unk(32));
      irb.ops.push(mkOp('gaddr', { results: [res], attrs: { sym: pr.sym } }));
      if (pr.addend !== 0) {
        // `.word gSym+N` = the machine loads gSym's address plus N. Emitted as an explicit
        // add so the addend is a VALUE, not an attribute a renderer could re-scale.
        const k = mkValue(T.unk(32));
        irb.ops.push(mkOp('const', { results: [k], attrs: { value: pr.addend } }));
        const sum = mkValue(T.unk(32));
        irb.ops.push(mkOp('add', { operands: [res, k], results: [sum] }));
        writeData(reg(a), bi, sum);
        return;
      }
      writeData(reg(a), bi, res);
      return;
    }
    if (pr?.kind === 'unmodelled') {
      throw new FrontendUnsupportedError(`cannot lift '${name}': literal-pool load of ${pr.why} — not modelled`);
    }
  }
  // rD, [base, #off] — a typed load. Width/signedness come from the mnemonic; the
  // base becomes a pointer to that element type during type recovery.
  if (a === undefined || b === undefined) {
    emitOpaqueDest(fill, cur, ins);
    return;
  }
  const width = /b/.test(ins.mnemonic) ? 1 : /h/.test(ins.mnemonic) ? 2 : 4;
  const signed = ins.mnemonic === 'ldr' || /s/.test(ins.mnemonic.slice(3));
  const { base, off, regOff } = parseAddr(b);
  // `[rB, rX]` register-offset: lower EXACTLY as `rB + rX` then a load at offset 0 —
  // the same address arithmetic the encoding performs. (parseAddr used to silently
  // read `[rB]`, dropping the index — a silent miscompile; ldrsh exists ONLY in this
  // form in Thumb-1, so every ldrsh went through here.)
  // An incoming stack argument, read before its base becomes an sp decline. Every refusal
  // `argIndex` can make, and the soundness proof that each one is needed for, lives on the
  // predicate itself — restating them here is how the two copies drifted.
  {
    const index = walk.argIndex({ base, off, regOff }, width);
    if (index !== null) {
      if (bi !== 0) {
        fill.frameUses.offEntryArgReads.add(bi);
      }
      writeData(reg(a), bi, readVar(stackArgKey(index), bi));
      return;
    }
  }
  // WHICH RELOADS OF THIS FUNCTION'S OWN FRAME ARE SLOT READS — the dual of the spill in the str
  // arm, and the whole soundness of it. The narrow reload next and the word reload below both ask
  // it.
  //
  // One a store reaches on some path reads that store, and a path that brings none reads an
  // uninitialised local: the frame is `ownedLocals`, so `readVar` answers that path with `undef`,
  // never with a parameter (frontend/ssa.ts `LiveInModel`).
  //
  // A slot NO store reaches, on any path, is the same local read before any store — `if (k > 5)
  // use(v0); … v0 = p[0];`, or a local the source never initialises. Only two kinds of callee
  // could have written it instead. One that assigned the word as its own stack parameter ran
  // before the load, so the load is after a call, which the after-call layout claim
  // (`localsAboveOutgoingArea`) says no word of the outgoing area is; with no call reaching the
  // load there is no such callee. Without the claim it may be one, and falls through to the
  // decline. The stronger `outgoingAreaNeverLoadedFrom` adds nothing here: a load BEFORE a call reads
  // a staged word, and a staged word has a reaching store. The other is a callee holding an
  // address of the frame, which the frame-object audit refuses: an `undef` slot an escaped writer
  // reaches (`writer-over-undef`), or one a captured object overlaps.
  const readsOwnSlot = (at: string, o: number, ro: string | undefined, w: number): boolean =>
    frame.isOwnFrameWordSlot(at, o, ro, w) &&
    (ssa.hasReachingDef(stackSlotKey(o), bi) || fill.target.compilerBehaviors.localsAboveOutgoingArea === true);
  // A NARROW RELOAD OF A WORD SLOT through a copy of sp nothing else reads (`narrowSlotReloads`):
  // the low-order part of the word the slot holds, so the slot's value narrowed — taken where the
  // word reload of the slot would be, and the slot is no object's. Its copy was not lifted, so a
  // reload this cannot take refuses here rather than reading through a register never set.
  {
    const slot = frame.narrowReloadOf.get(ins);
    if (slot !== undefined) {
      if (!readsOwnSlot('sp', slot, undefined, 4) || frame.isFrameObjectAccess('sp', slot, undefined, 4)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': narrow reload of a stack local through a copy of sp — ` +
            `'${ins.mnemonic} ${ins.ops.join(', ')}' reads the word slot [sp,#${slot}], which the word-slot model does not key here`,
        );
      }
      usedSlotOffsets.add(slot);
      const res = mkValue(T.unk(32));
      irb.ops.push(
        mkOp('zext', { operands: [readVar(stackSlotKey(slot), bi)], results: [res], attrs: { width: 8 * width } }),
      );
      writeData(reg(a), bi, res);
      return;
    }
  }
  // An address-taken object comes FIRST: it is memory, not a slot, so it is
  // read with a real `load` through its `laddr` (see isFrameObjectAccess). No
  // reaching-def test — the callee holding the address is a writer this function cannot
  // see, so "never stored here" is not "holds nothing".
  if (frame.isFrameObjectAccess(base, off, regOff, width)) {
    const addr = mkValue(T.unk(32));
    irb.ops.push(mkOp('laddr', { results: [addr], attrs: { off } }));
    const res = mkValue(T.unk(32));
    irb.ops.push(mkOp('load', { operands: [addr], results: [res], attrs: { off: 0, width, signed } }));
    writeData(reg(a), bi, res);
    return;
  }
  // A word reload from this function's own frame (`readsOwnSlot`, above).
  if (readsOwnSlot(base, off, regOff, width)) {
    usedSlotOffsets.add(off);
    writeData(reg(a), bi, readVar(stackSlotKey(off), bi));
    return;
  }
  let baseVal = readData(base, bi);
  if (regOff !== undefined) {
    const sum = mkValue(T.unk(32));
    irb.ops.push(mkOp('add', { operands: [baseVal, readData(regOff, bi)], results: [sum] }));
    baseVal = sum;
  }
  const res = mkValue(T.unk(32));
  irb.ops.push(mkOp('load', { operands: [baseVal], results: [res], attrs: { off, width, signed } }));
  writeData(reg(a), bi, res);
}

/** `str` and its narrow forms: a frame object, a frame slot spill, or a store through a base. */
function lowerStore(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { frame } = fill;
  const { writeVar } = fill.ssa;
  const { usedSlotOffsets } = fill.frameUses;
  const { readData } = fill.operands;
  const { bi, irb } = cur;
  const [a, b] = ins.ops;
  // rS, [base, #off] — a typed store (a side-effecting statement, no result).
  if (a === undefined || b === undefined) {
    emitOpaqueDest(fill, cur, ins);
    return;
  }
  const width = /b/.test(ins.mnemonic) ? 1 : /h/.test(ins.mnemonic) ? 2 : 4;
  const { base, off, regOff } = parseAddr(b);
  // A word spill into this function's own frame: record the slot's value in SSA rather than
  // emitting a store through sp (which bytes qualify: see isOwnFrameWordSlot). A spill that
  // is never reloaded becomes a dead def and drops.
  // …unless the offset is an address-taken object (see isFrameObjectAccess), where the
  // store is a real write to memory that the callee holding the address reads back.
  if (frame.isFrameObjectAccess(base, off, regOff, width)) {
    const addr = mkValue(T.unk(32));
    irb.ops.push(mkOp('laddr', { results: [addr], attrs: { off } }));
    irb.ops.push(mkOp('store', { operands: [addr, readData(reg(a), bi)], attrs: { off: 0, width } }));
    return;
  }
  if (frame.isOwnFrameWordSlot(base, off, regOff, width)) {
    usedSlotOffsets.add(off);
    writeVar(stackSlotKey(off), bi, readData(reg(a), bi));
    return;
  }
  let storeBase = readData(base, bi);
  if (regOff !== undefined) {
    // register-offset store: same exact `rB + rX` lowering as the load path above
    const sum = mkValue(T.unk(32));
    irb.ops.push(mkOp('add', { operands: [storeBase, readData(regOff, bi)], results: [sum] }));
    storeBase = sum;
  }
  irb.ops.push(mkOp('store', { operands: [storeBase, readData(reg(a), bi)], attrs: { off, width } }));
}

/** WHERE A READER FINDS A CALL IN THE .s, for a refusal that names it: a Thumb `Instr` carries no
 *  address. A block the .s labels (the function's own entry, a `.L3`) names it by that label and
 *  the call; a block the splitter opened after a branch has only a label it made up (`.L_anon0`),
 *  which appears nowhere in the .s, so the call is named by its ordinal among the calls to the same
 *  callee in the function, in the order the .s lists them. */
function thumbCallLocator(blocks: readonly AsmBlock[], bi: number, ins: Instr): string {
  const call = `'${ins.mnemonic} ${ins.ops[0]}'`;
  const label = blocks[bi].label;
  if (!label.startsWith(ANON_BLOCK_PREFIX)) {
    return `${call} in block '${label}'`;
  }
  const same = blocks.flatMap((b) => b.instrs).filter((i) => i.mnemonic === ins.mnemonic && i.ops[0] === ins.ops[0]);
  const k = same.indexOf(ins);
  if (k < 0 || same.length === 1) {
    return `${call} in '${blocks[0].label}'`;
  }
  return `${call} in '${blocks[0].label}' (the ${ordinal(k + 1)} of its ${same.length} calls there)`;
}

const ordinal = (n: number): string =>
  `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;

/** `bl` / `blx`: the call its callee's declaration plans, lowered by `CallDeclarations.lower`. */
function lowerCall(fill: ThumbFill, cur: BlockCursor, ins: Instr): void {
  const { name, target, text, calls, frame, ssa, pairs } = fill;
  const { usedSlotOffsets } = fill.frameUses;
  const { spAsDataError, readData, writeData } = fill.operands;
  const { bi, irb } = cur;
  const [callee] = ins.ops;
  // A BRANCH TO A DATA LABEL THIS ASM DEFINES IS NOT A CALL. Lifting it emits `sTab()` —
  // a call to a `.rodata` object, which compiles wherever the name is declared as anything
  // callable and is then wrong in a way that reads as right. The label check is by exact
  // name because a branch operand carries no offset spelling. Both maps, because the
  // directive under the label decides nothing here: `.word` or `.short`, it is data.
  if (callee !== undefined && (text.dataWords.has(callee) || text.nonWordData.has(callee))) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${ins.mnemonic} ${callee}' branches to '${callee}', which this asm defines as a data label — not modelled`,
    );
  }
  // A CALL THROUGH A REGISTER calls the address in it, which is no argument (`IndirectCallee`). One
  // through a register that cannot hold an address is not a call a source wrote.
  const through = calleeRegister(ins, target);
  if (through === undefined) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${ins.mnemonic} ${callee}' calls through a register that holds no function's address — not modelled`,
    );
  }
  // …planned through the pointer's declared type where one is proven (frontend/indirect-callee.ts):
  // the declaration, not the register the address landed in, states the arity
  const address = through === null ? undefined : readData(through, bi);
  const { own } = fill;
  const declared =
    address === undefined
      ? undefined
      : declaredPointerOf(ssa.irBlocks, address, fill.context, target, {
          paramReg: ssa.paramReg,
          name,
          own: own?.proves === true ? own.proto : undefined,
        });
  calls.lower({
    callee:
      through === null ? callee : { address: address!, reg: through, ...(declared === undefined ? {} : { declared }) },
    ssa,
    bi,
    // what an elided or kept dispatch left in an argument register is no argument
    parked: parkedIn(fill.staleIdiomValues, reg),
    marker: markerIn(fill.staleIdiomValues, reg),
    // …and the scrutinee an elided pointer-sum dispatch scaled in place (`recoverJumpTable`'s
    // `keepsIndex`) is no argument a guess may count: `h()` and `h(i << 2)` compile alike there
    scaledIndex: scaledIndexIn(fill.staleIdiomValues, reg),
    read: (r) => ssa.readVar(r, bi),
    write: (r, v) => writeData(r, bi, v),
    // ARGUMENT WORD `k` past the registers is a word of this frame's outgoing area, at [sp,#0]
    // upward — the block `analyzeOutgoingArgs` licensed for THIS call, and only that block.
    // Reaching one with no block means the slot model is off for another reason, and the decline
    // names it rather than reading `r4` as if it were argument 5.
    stackWord: (k) => {
      const off = frame.slotsOk ? frame.outgoingArgs.blocks.get(ins)?.[k - target.argRegs.length] : undefined;
      if (off === undefined) {
        throw spAsDataError();
      }
      usedSlotOffsets.add(off);
      return ssa.readVar(stackSlotKey(off), bi);
    },
    // …and that block is the arity of a call nothing declares, where its callee's body licensed it
    stackWords: frame.slotsOk ? frame.outgoingArgs.blocks.get(ins)?.length : undefined,
    // A FRAME ADDRESS AN UNDECLARED ARITY LEAVES OUT IS AN ARGUMENT ALL THE SAME. The frame walks
    // read the call as handed every argument register it holds (`frameAddressReceivers`), and the
    // lift reads the object as written by that receiver (`isFrameObjectAccess`, with no reaching-
    // definition test). A count that leaves out a register holding one lifts the call without the
    // address, and the object's reads come back as a local nothing wrote (`func(p0, p1, p2, &d[1])`
    // as `func()`, then `*data = sp1`). A GUESSED count leaves one out only past a register it did
    // not set, which is a gap the guess refuses first (`guess` below); what reaches here is the
    // `/setup-args` cut (`asksEveryCut`) and the trim (`GuessedCallSite.trimmed`). Which count is
    // right the register file cannot say, so this refuses. A call through argument register rK is
    // not asked: no register at or past rK is an argument of it (`frameAddressReceivers`).
    //
    // …UNLESS A REGISTER IT DOES PASS HOLDS THE SAME ADDRESS, in the call's own block: the callee is
    // handed the object either way, and agbcc leaves a capture it addressed through in r3 beside
    // the copy it passes in r0 (`mov r3, sp / str r0, [r3] / mov r0, sp / bl g`).
    leftOut: (regs, passed) => {
      const at = frame.frameAddressesAtCall.get(ins);
      // …and an address at an offset nothing knows (NaN, `&buf[i]`) is the same as no other one
      const handed = new Set(
        passed.flatMap((p) => (at?.must.has(p) && Number.isFinite(at.must.get(p)) ? [at.must.get(p)] : [])),
      );
      const r = regs.find((r) => at?.may.has(r) && !handed.has(at.may.get(r)!));
      if (r !== undefined) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the call '${ins.mnemonic} ${callee}' has no prototype, and the arity lifted ` +
            `without one leaves out ${r}, which may hold a frame address — so whether the callee is handed the ` +
            `object is not decidable`,
        );
      }
    },
    // NO `/setup-args` READING at a call whose escape the outgoing-argument verdict leaned on (an
    // escaped `sp+k` excuses every frame word from k up as the callee's to read). That verdict read
    // every argument register the call holds as handed over (`frameAddressReceivers`), so a reading
    // that cuts one contradicts it, whatever the register holds: `&t` an earlier block formed, a
    // second `mov r3, sp` the `leftOut` exception excuses beside a passed `sp`, or the `mov r2, #0`
    // agbcc reuses from the frame's initialisation (`g(a, s, 0, 0)` would narrow to `g(a, s)`).
    //
    // …NOR AT ANY CALL OF A FUNCTION WHOSE BLOCK OTHER THAN THE ENTRY READS AN INCOMING STACK
    // ARGUMENT. That is a conservative guard, not a property of the cut: the licence that lifts such a
    // read (`ThumbFrame.settledDepth`) reads no argument register. It keeps the guess off the
    // functions only that licence lifts (`if (a) g(n, w, e)` with `&w` left in r1 by the entry would
    // narrow to `g(n)`). The same leftover still narrows where agbcc schedules the stack argument's
    // load into the entry block instead (`w[1] = e; if (a) g(n, w)` as `g(n)`, which assembles to the
    // same bytes), as it does with four parameters.
    withholdsSetupArgs: () => frame.callsReliedOn.has(ins) || fill.frameUses.offEntryArgReads.size > 0,
    // A GAP IN THE ARGUMENT REGISTERS REFUSES (`fallbackArgc`) UNLESS IT IS DECIDED: `logv(s, 1)`
    // sets r1 alone and leaves `s` in r0, so a count that stops at r0 would lift `logv()`. The gap is
    // decided where r1 surely is an argument (frontend/call-plan.ts `decideGap`: a value nothing but
    // the call reads and no memory read produced). agbcc fills argument words in order, so `s` is
    // then passed on and the call lifts `logv(a0, 1)`. A run of incoming arguments
    // passed on with no register set up past it (`g2(a, b)`) leaves no gap, is the same machine code
    // as `g2()`, and is lifted as the shorter call. The instruction carries no address, so the
    // refusal names the call by where the .s puts it (`thumbCallLocator`).
    //
    // No `refuse`: a guess that fills r0..r3 asks nothing of the outgoing area here. A word agbcc
    // stages at [sp, #k] for the call is an argument only where `analyzeOutgoingArgs` licensed the
    // block, and the frame model refuses any other store there. agbcc's `g5(1, 2, 3, 4, a)` to an
    // undeclared `g5` declines as "stack pointer used as data" before any call is lowered.
    guess: { at: thumbCallLocator(fill.cfg.asmBlocks, bi, ins) },
    // …AND AT EVERY OTHER CALL OF A FUNCTION WHOSE VERDICT LEANED ON AN ESCAPE, the reading asks
    // `leftOut` of every register it cuts, not only of those this block wrote. The verdict read every
    // argument register as possibly handed over, so a frame address an EARLIER block left there is
    // not the dead base the reading guesses at: `g(b, s)` escapes, then `&t` formed before a branch
    // reaches `if (a) h(b, a, t); else *q = t[0];` in r2, and the cut `h(b, a)` would drop it while
    // the else arm still reads `t`. The question refuses only frame addresses, so a call that cuts
    // none (a sibling `f2()`) still narrows.
    asksEveryCut: () => frame.escapesReliedOn.size > 0,
    pairs: {
      fuse: (lo, hi) => pairs.fuseHalves(irb, lo, hi),
      project: (whole, half) => pairs.projectHalf(irb, whole, half, ins),
      halfOf: pairs.halfOf,
    },
  });
}

/** The block's control transfer, via classifyXfer — the single source of truth shared with
 *  decode/succLabels. */
function lowerTerminator(fill: ThumbFill, cur: BlockCursor): void {
  const { name, target, text, cfg, ssa, pairs } = fill;
  const { irBlocks, readVar } = ssa;
  const { ab, bi, irb } = cur;
  const last = ab.instrs[ab.instrs.length - 1];
  const kind = last ? classifyXfer(last) : null;
  const succ = (label: string): Successor => ({ block: irBlocks[cfg.labelIndex.get(label)!], args: [] });
  const jt = text.tables.get(ab);
  if (jt) {
    // Regime B: a `switch_br` over the scrutinee — N case blocks (values 0..N-1, dense) followed by
    // the default block (last successor). From the bounds block, the `cmp`/`bhi` are subsumed. A
    // kept dispatch (`JumpTable.extras`) switches on the scrutinee its block was entered with: the
    // idiom read it first, and the extras after it may overwrite the register. Its bounds test stays
    // a branch and already sent every value past N-1 to the default, so its switch is `exhaustive`.
    const scrut = cur.dispatchScrutinee ?? readVar(reg(jt.scrutReg), bi);
    // What the unlifted idiom left in the registers no extra rewrote is no value the lift models: on
    // the hardware the case blocks see the table's address and the case's own code address, and the
    // scaled index where the sum or the load rewrote it. Each is a marker here, and a read of one
    // declines (`refuseStaleIdiomReads`). A scaled index the idiom left intact was written at the
    // block's entry (`enterKeptDispatch`), and is the value it holds unless an extra rewrote it. The
    // elided form cannot put them here, since its bounds block's default path never ran the idiom: it
    // writes them at each case target's entry instead (`openBlockCursor`).
    if (cur.dispatchScrutinee !== null) {
      const opaque = [...jt.leaves].filter(([, left]) => left === 'opaque').map(([r]) => r);
      // a `str` extra (a frame-home store) READS its first operand, so it rewrites nothing
      const rewritten = (r: string): boolean => jt.extras.some((ins) => ins.mnemonic !== 'str' && ins.ops[0] === r);
      for (const r of opaque.filter((r) => !rewritten(r))) {
        ssa.writeVar(
          reg(r),
          bi,
          staleMarker(irb.ops, reg(r), { reg: r, form: 'kept', parks: true }, fill.staleIdiomValues),
        );
      }
    }
    pushSwitchBr(irb.ops, scrut, [...jt.caseLabels.map(succ), succ(jt.defaultLabel)], cur.dispatchScrutinee !== null);
  } else if (!last) {
    // an EMPTY block is only ever the synthetic entry preheader (decoded blocks are non-empty):
    // fall through to the real entry, whose loop-header phis take their entry operand from here.
    irb.ops.push(mkOp('br', { attrs: { fallthrough: true }, successors: [succ(fallLabel(cfg.asmBlocks, name, bi))] }));
  } else if (kind === 'return') {
    // bx lr / pop {…,pc} / mov pc,lr
    //
    // A `bx rN` BRANCHES THROUGH rN, so at that instruction rN holds the RETURN ADDRESS. When rN
    // is the return-VALUE register the two uses collide, and the address wins by definition —
    // whatever value was in r0 is gone, so the function cannot be returning one. agbcc spells an
    // interworking return that way (`push {lr}` … `pop {r0}; bx r0`), and reading r0 as a value
    // there invents a return the machine provably cannot make: a phantom `return`, a non-`void`
    // signature that would contradict the project's own prototype, and a live range that keeps
    // otherwise-dead computation alive.
    //
    // The other return forms are untouched, because none of them writes the return register:
    // `bx lr` and `bx r1`/`bx r2` branch through a different one, and `pop {…,pc}` / `mov pc,lr`
    // load PC directly. Only the register actually branched through is disqualified.
    const viaReturnReg = last.mnemonic === 'bx' && last.ops[0] === target.returnReg;
    if (viaReturnReg) {
      // stamped, as a bare return no path wrote r0 for would hand the caller's first argument back
      // (frontend/callee-body.ts `returnsUntouched`), and this one hands back the return address
      irb.ops.push(mkOp('ret', { attrs: { viaReturnReg: true } }));
    } else {
      const lo = readVar(target.returnReg, bi);
      const whole = pairs.wideReturn(lo, bi);
      if (whole === null) {
        const scratch = target.compilerBehaviors.eightByteReturnScratch;
        const prev = ab.instrs[ab.instrs.length - 2];
        const widerEpilogue =
          scratch !== undefined &&
          last.mnemonic === 'bx' &&
          last.ops[0] === scratch &&
          prev?.mnemonic === 'pop' &&
          regListOf(prev.ops)?.join() === scratch;
        pairs.noteWordReturn(bi, lo, widerEpilogue);
      }
      irb.ops.push(mkOp('ret', { operands: [whole ?? lo] }));
    }
  } else if (kind === 'uncond') {
    irb.ops.push(mkOp('br', { successors: [succ(last.ops[0])] }));
  } else if (kind === 'cond') {
    // `pendingCmp` is block-local; a `cmp` split from its branch by a label means the flags
    // cross a block boundary — not modelled. Decline loud, naming which gap this is.
    if (!cur.pendingCmp) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': conditional branch '${last.mnemonic}' has no reaching compare: ${cur.noCmpWhy}`,
      );
    }
    const { lhs, cmn } = cur.pendingCmp;
    let { rhs } = cur.pendingCmp;
    if (cmn) {
      if (!CMN_EXACT.has(last.mnemonic)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': conditional branch '${last.mnemonic}' tests the carry of a 'cmn', and the carry ` +
            'out of a + b is not a >=u -b (they differ at b == 0)',
        );
      }
      // The signed branches read the TRUE sign of a + b, so the negation they compare against is
      // the mathematical one (`neg_s`, ir/opcodes.ts). `beq`/`bne` read the wrapped sum, which the
      // plain wrapping `neg` spells (see `CMN_EXACT` for the one `s32` input it leaves undefined).
      const negated = mkValue(T.unk(32));
      const signed = last.mnemonic !== 'beq' && last.mnemonic !== 'bne';
      irb.ops.push(mkOp(signed ? 'neg_s' : 'neg', { operands: [rhs], results: [negated] }));
      rhs = negated;
    }
    const cond = mkValue(T.unk(32));
    irb.ops.push(mkOp(COND_OPCODE[last.mnemonic], { operands: [lhs, rhs], results: [cond] }));
    irb.ops.push(
      mkOp('cond_br', { operands: [cond], successors: [succ(last.ops[0]), succ(fallLabel(cfg.asmBlocks, name, bi))] }),
    );
  } else {
    // fallthrough (last instruction is a call / data op, no control transfer)
    irb.ops.push(mkOp('br', { attrs: { fallthrough: true }, successors: [succ(fallLabel(cfg.asmBlocks, name, bi))] }));
  }
}

// The fall-through label after block `bi` — a LAST block needing one means control runs off
// the end of the function (truncated/misparsed input): decline loud, never a TypeError.
function fallLabel(asmBlocks: readonly AsmBlock[], name: string, bi: number): string {
  const nb = asmBlocks[bi + 1];
  if (!nb) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': control falls off the end (block '${asmBlocks[bi].label}' has no terminator and no successor)`,
    );
  }
  return nb.label;
}

/** Whether some return of `callee` in `text` that its entry reaches is a `bx` through the return
 *  register (agbcc's `pop {r0}; bx r0`), every return read as the lift reads it: a `bx` the CFG
 *  cannot show to jump to the caller's lr is no return, and answers false
 *  (`refuseReturnsNotThroughCallersLr`), as does a text the lift's decode refuses. */
function returnsThroughReturnReg(callee: string, text: string, target: TargetDescription): boolean {
  try {
    const read = readThumbText(callee, text, target.compilerBehaviors.farJumpRelay?.comment);
    const cfg = thumbCfg(callee, read.blocks, read.tables);
    refuseReturnsNotThroughCallersLr(callee, cfg);
    return [...cfg.entryReachable].some((b) => {
      const last = cfg.asmBlocks[b].instrs.at(-1);
      return last?.mnemonic === 'bx' && last.ops[0] === target.returnReg;
    });
  } catch {
    return false;
  }
}

/** The ARMv4T / Thumb (agbcc) frontend, registered for the `armv4t` target. */
export const thumbFrontend: Frontend = {
  id: 'thumb',
  inputFormat: 'gnu-as',
  lift,
  entryStackWords: thumbEntryWordsFromText,
  // `argIndex` mints a whole-word load at or above the frame top as a stack parameter and refuses
  // every other access there by sp; a store, a branch out of the function and sp rising above its
  // entry value (`refuseReturnsNotThroughCallersLr`) each refuse the lift. A frame address the body
  // forms (`mov rD, sp`, `add rD, sp, #k`, an index added to sp) is not refused, and reaches past
  // the frame top where an index runs past its object: agbcc spills a by-value struct's register
  // words beside its stack words and reads `s.a[i]` through `add r1, r1, sp`. So a lift that formed
  // one says nothing.
  liftsIncomingStackAsParams: (fn) =>
    someLayoutInstr(fn, (ins) => capturesSp(ins) || computesFrameAddress(ins)) === false,
  returnsThroughReturnReg,
};

/** Internal surface for this module's own tests, and for nothing else. `@asmlift/core` exports
 *  every source path under `./*`, so a plain `export` here would put the pad table, the pad predicate, the witness serialisation and the lift's stages into the
 *  package's public API, where no consumer should be able to depend on them. The name says what it
 *  is; nothing in `src` reads it. */
export const __testing = {
  decode,
  readGasLines,
  sectionMask,
  PAD_ENCODINGS,
  isPadInstr,
  factKey,
  sayFact,
  readThumbText,
  thumbCfg,
  assertScratchRegsPartitioned,
  thumbFillOf,
  openBlockCursor,
  lowerCall,
};
