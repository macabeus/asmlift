// asmlift ISA frontend — MIPS-II (IDO 7.1, N64). Input is DISASSEMBLED text
// (`mips-linux-gnu-objdump -d --no-show-raw-insn`), since IDO emits no textual asm.
//
// The MIPS-specific concern is the DELAY SLOT: the instruction textually AFTER a control
// transfer executes BEFORE the transfer takes effect (on both the taken and fall-through
// paths). It is therefore lifted into the branching block, sequenced right before the branch —
// EXCEPT that a conditional branch reads its comparison operands as of the branch, so those
// SSA values are captured BEFORE the delay slot runs, then the delay slot executes, then the
// `cond_br` is emitted. A `jr ra` return's delay slot (which computes the return value) runs
// first, then the value is read. A call's (`jal`) delay slot runs before the call, so it can set
// an argument up. A branch-likely (`beql`/`bnel`…) annuls its slot when not taken, so the slot is
// a block of its own on the taken edge (`toBlocks`) — unless it is a copy of the word before the
// target, when the branch is retargeted there with an empty slot (`normaliseBranchLikely`, which
// does the same for a `b`/`j` whose slot is that copy).
//
// Comparison model: MIPS fuses compare-and-branch, so a branch lowers directly to an icmp
// (the branch mnemonics are signed/equality only). `bltz/bgez/blez/bgtz` compare against zero; `beq/bne`
// compare two registers; `beqz/bnez` test a register (or fold a preceding `slt` — `slt at,rs,
// rt; beqz at,L` means "branch when !(rs<rt)", i.e. the negated compare). A materialised `slt`
// with no consuming branch (e.g. `return a>b` → `slt v0,a1,a0`) stays an icmp value. Unsigned
// compares (`sltu`/`sltiu`) lower to `icmp_ult`; recover types their operands u32 so the backend
// re-emits `sltu` (the operator is the same `<` — the signedness lives in the operand types).
import { ownArgumentWordsOn, ownLeadingWordParamsOn } from '../aggregate';
import { constWord } from '../ir/bits';
import { type Block, Fn, Op, Successor, Value, mkOp, mkValue } from '../ir/core';
import { NEGATED_FCMP, NEGATED_ICMP, type Opcode } from '../ir/opcodes';
import { type IrType, T, typeEquals, typeToString } from '../ir/types';
import { type Prototypes, declaredWordSlots, declaresVoidReturn, wordsOf } from '../proto';
import type { ContextGlobals } from '../proto-context';
import type { SymbolMap } from '../symbols';
import { O32_REGISTER_ALIASES, type TargetDescription } from '../target';
import {
  type AsmData,
  type ConstantBits,
  dataSectionKind,
  readAnonymousConstant,
  readJumpTable,
  readU32,
  textRelocAt,
} from './asmdata';
import { type IndirectCallee, callDeclarations } from './call-plan';
import { asksCalleeBody } from './callee-body';
import {
  type DisasmInstr,
  type DisasmReloc,
  parseImm,
  parseMem,
  parseDisasm as parseSharedDisasm,
  sliceSymbol,
  symbolStart,
} from './disasm';
import { mkEmitKit, pushSwitchBr } from './emit';
import { type FrontendRefusal, FrontendUnsupportedError } from './errors';
import { finishLift } from './finish';
import { assertInputFormat } from './format';
import {
  type FpAccessOf,
  type HomeTouch,
  type ReturnHomeRule,
  absoluteValueOp,
  argumentDemands,
  callFpAccess,
  carryFloatHome,
  constantLiteral,
  declaredArgumentPrecisions,
  declaredPrecision,
  declaredReturnPrecision,
  deletableFloatWork,
  floatHomeAt,
  fpMemoryOp,
  fpPrecision,
  fpuArgSlots,
  precisionsAtEntry,
  readFloatHome,
  refuseFloatArgumentOutsideFpu,
  refuseFloatFrameSlot,
  refuseFloatLiteralReads,
  refuseFpWordCrossings,
  refuseJoinedPrecisions,
  returnHomeRule,
  settleReturnHome,
  settleReturnPrecision,
  singleLiteral,
} from './fpu';
import {
  type FrameObjectRelift,
  type FrameRange,
  areaAboveOutgoing,
  keptInRelift,
  landsOnArea,
  liftWithRelift,
} from './frame-objects';
import { type Frontend, type LiftOptions, ownDeclarationOf, ownFpuArgumentBound } from './frontend';
import { gasIntLiteral } from './gas-int';
import { makeHighHalves } from './high-half';
import { declaredPointerOf } from './indirect-callee';
import {
  type HoistedDispatch,
  type IdiomLeft,
  type StaleIdiomRead,
  type TableKey,
  agreedTable,
  caseEntries,
  enterCaseTarget,
  entersBetween,
  idiomLeaves,
  makeTableBases,
  markerIn,
  parkedIn,
  refuseReachableDispatch,
  refuseStaleIdiomReads,
  scaledIndexIn,
} from './jump-table';
import { opaqueDest } from './opaque';
import {
  type ArgumentPairing,
  type PairNaming,
  argumentSlotOf,
  dropsLowHalf,
  liftReadingArgumentPairs,
  lowHalfHeldAtReturn,
  nameablePair,
  ownReturnWords,
  registerPairs,
} from './register-pair';
import {
  MIPS_FP_REG,
  O32_GPR_NAME,
  isSplatMips,
  mipsEvenFpKey,
  parseSplatMips,
  readSplatFloat,
  splatReadOnlyFloats,
} from './splat';
import {
  type ArgSlots,
  incomingStackArgKey,
  mintArgSlotHoles,
  someLayoutInstr,
  stackArgSlots,
  stackSlotKey,
} from './ssa';
import {
  makeSsaBuilder,
  recordAsmLayout,
  refuseSavedRegisterLeaks,
  registerLiveIns,
  unifyRegisterSpellings,
} from './ssa';
import { bodyBlockAgrees, exactBodyBlock } from './stackargs';

type Instr = DisasmInstr;

// A control transfer with its comparison opcode for "branch taken" (against a second register
// or, for the *z forms, against zero).
const COND_Z: Record<string, Opcode> = {
  beqz: 'icmp_eq',
  bnez: 'icmp_ne',
  blez: 'icmp_sle',
  bgtz: 'icmp_sgt',
  bltz: 'icmp_slt',
  bgez: 'icmp_sge',
};
const COND_RR: Record<string, Opcode> = { beq: 'icmp_eq', bne: 'icmp_ne' };
// BRANCH-LIKELY → the ordinary branch it tests the same way. The difference is the delay slot:
// a likely branch NULLIFIES its slot when the branch is not taken, so the slot is conditional code
// (see `toBlocks`, which gives it its own block on the taken edge). `beqzl`/`bnezl` are objdump's
// printing of `beql`/`bnel` against `$0`; both spellings appear in the corpus.
const LIKELY_BASE: Record<string, string> = {
  beql: 'beq',
  bnel: 'bne',
  beqzl: 'beqz',
  bnezl: 'bnez',
  blezl: 'blez',
  bgtzl: 'bgtz',
  bltzl: 'bltz',
  bgezl: 'bgez',
  bc1tl: 'bc1t',
  bc1fl: 'bc1f',
};
// A coprocessor-1 branch tests the FP condition code (`fcc`) that a `c.cond.s/d` sets: `bc1t` is
// taken when it is set, `bc1f` when it is clear. MIPS I-III have one code and the branch names it
// by its target alone; a MIPS IV `bc1t $fccN, L` names one of eight, which is not modelled.
const isFpCondBranch = (m: string) => m.startsWith('bc1');
const FP_COND_BRANCH: Readonly<Record<string, boolean>> = { bc1t: true, bc1f: false };

/** The FPU arithmetic this frontend lifts, onto the float opcodes (`mov.s`/`mov.d` are copies and
 *  have none), with the precision each computes in: `.s` single, `.d` double, one per function
 *  (`frontend/fpu.ts` `fpPrecision`). With the conversions and compares below, the loads and stores
 *  (`FP_MEMORY`), and `mfc1`/`mtc1`, that is the decode; every other FPU instruction — the
 *  conversions between the precisions, the indexed loads and stores — keeps the register-file
 *  refusal `opaqueDest` gives it, and so does one of these naming an odd register (a double's second
 *  half, or a single this frontend does not key) or a target with no `fpu` homes.
 *  `docs/floating-point.md` §6 says what is built and what still declines. */
const FP_ARITH: Readonly<Record<string, { op: Opcode | 'copy'; width: 32 | 64 }>> = {
  'add.s': { op: 'fadd', width: 32 },
  'sub.s': { op: 'fsub', width: 32 },
  'mul.s': { op: 'fmul', width: 32 },
  'div.s': { op: 'fdiv', width: 32 },
  'neg.s': { op: 'fneg', width: 32 },
  'abs.s': { op: 'fabs', width: 32 },
  'mov.s': { op: 'copy', width: 32 },
  'add.d': { op: 'fadd', width: 64 },
  'sub.d': { op: 'fsub', width: 64 },
  'mul.d': { op: 'fmul', width: 64 },
  'div.d': { op: 'fdiv', width: 64 },
  'neg.d': { op: 'fneg', width: 64 },
  'abs.d': { op: 'fabs', width: 64 },
  'mov.d': { op: 'copy', width: 64 },
};
/** The moves between the FPU's file and the integer file's VALUES, onto the conversions: `trunc.w`
 *  truncates a float to the integer word it leaves in an FPU register (`mfc1` moves it out), and
 *  `cvt.s.w`/`cvt.d.w` convert the integer word `mtc1` moved in. Each is one precision, like the
 *  arithmetic. The `cvt.w` and `cfc1`/`ctc1` rounding-mode sequence IDO converts an UNSIGNED word
 *  with, `cvt.s.d`/`cvt.d.s` between the precisions, and the other roundings stay refused. */
const FP_CONVERT: Readonly<Record<string, { op: Opcode; width: 32 | 64 }>> = {
  'trunc.w.s': { op: 'fptosi', width: 32 },
  'trunc.w.d': { op: 'fptosi', width: 64 },
  'cvt.s.w': { op: 'sitofp', width: 32 },
  'cvt.d.w': { op: 'sitofp', width: 64 },
};
/** The conversions between the precisions, onto C's (`fptrunc` rounds a double to the nearest
 *  single, `fpext` widens a single exactly): the width each reads and the one it writes. A function
 *  holding one is in both precisions, and is typed value by value (frontend/fpu.ts
 *  `precisionsAtEntry`). */
const FP_RESIZE: Readonly<Record<string, { op: 'fptrunc' | 'fpext'; from: 32 | 64; to: 32 | 64 }>> = {
  'cvt.s.d': { op: 'fptrunc', from: 64, to: 32 },
  'cvt.d.s': { op: 'fpext', from: 32, to: 64 },
};
/** The compares that set the condition code, onto the float compares. Only the ORDERED three are
 *  here, because only they are what IDO, KMC and GCC 2.7.2 emit for C's relations (compiled, every
 *  relation in both precisions): `a > b` is `c.lt.s b, a`, `a != b` is `c.eq.s` with the branch
 *  sense flipped, and a NaN answers false to all three. */
const FP_COMPARE: Readonly<Record<string, { op: Opcode; width: 32 | 64 }>> = {
  'c.eq.s': { op: 'fcmp_oeq', width: 32 },
  'c.lt.s': { op: 'fcmp_olt', width: 32 },
  'c.le.s': { op: 'fcmp_ole', width: 32 },
  'c.eq.d': { op: 'fcmp_oeq', width: 64 },
  'c.lt.d': { op: 'fcmp_olt', width: 64 },
  'c.le.d': { op: 'fcmp_ole', width: 64 },
};
/** The FPU loads and stores, decoded through frontend/fpu.ts `fpMemoryOp`: the bytes each moves, and
 *  the precision it states. IDO 7.1, KMC and gcc 2.7.2 move a `float` lvalue with `lwc1`/`swc1` and
 *  a `double` with `ldc1`/`sdc1`, and never an aggregate or a `long long` (compiled: a struct of
 *  floats is copied with `lw`/`sw`). AN ACCESS THROUGH `sp` STATES NO PRECISION, and
 *  `statesPrecision` leaves it out: it is a frame slot or the save of a callee-saved FPR (IDO and gcc
 *  save `$f20` with `sdc1 $f20,8(sp)` in a function computing in single), and refuses on its own
 *  reason (`fpAddress`) rather than as "both precisions". */
const FP_MEMORY: Readonly<Record<string, { kind: 'load' | 'store'; bytes: 4 | 8; width: 32 | 64 }>> = {
  lwc1: { kind: 'load', bytes: 4, width: 32 },
  ldc1: { kind: 'load', bytes: 8, width: 64 },
  swc1: { kind: 'store', bytes: 4, width: 32 },
  sdc1: { kind: 'store', bytes: 8, width: 64 },
};
/** Whether an FPU load or store states the precision of the function it is in (`FP_MEMORY`): one
 *  through `sp` does not, and neither does one moving an integer word (`wordMoves`). */
const statesPrecision = (ins: Instr, words: ReadonlySet<Instr>): boolean =>
  FP_MEMORY[ins.mnemonic] === undefined || (!isStackPtr(parseMem(ins.ops[1] ?? '').base) && !words.has(ins));

/** THE `lwc1`/`swc1` THAT MOVE AN INTEGER WORD, not a float. KMC and gcc 2.7.2 convert an `int` in
 *  memory to a float by loading it straight into the FPU, and store a truncation from there (compiled,
 *  `-O1`/`-O2`): `*p = (float)*q` over `int *q` is `lwc1 $f0,0(a1); cvt.s.w $f0,$f0`, and
 *  `*p = (int)f` is `trunc.w.s $f2,$f0; swc1 $f2,0(a0)`. IDO uses `lw`+`mtc1` and `mfc1`+`sw` for the
 *  same source. The bits are a word either way, so the word load or store is the integer access the
 *  `lw`/`sw` would have been. Read off the listing, inside one straight run of it (no branch target
 *  and no transfer between, save that a delay slot runs before its transfer lands, so a store in one
 *  reads past it and a load's reader may sit in one): a load
 *  whose next reader of its register is the source of a `cvt.s.w`/`cvt.d.w`, and a store whose
 *  register a `trunc.w` wrote last. Nothing else is: a load any other instruction reads first is a
 *  float, and a word read as one refuses (`readFloat`); any other store is a float's, and `fpMemoryOp`
 *  refuses a word there. The one list both the lowering (`emitFpMemory`) and the precision
 *  (`statesPrecision`) read. */
function wordMoves(instrs: readonly Instr[]): Set<Instr> {
  const targets = new Set(instrs.flatMap((ins) => (ins.target === undefined ? [] : [ins.target])));
  const words = new Set<Instr>();
  const names = (ins: Instr, key: string) => ins.ops.some((o) => fpPairKey(o) === key);
  instrs.forEach((ins, i) => {
    const m = FP_MEMORY[ins.mnemonic];
    const key = mipsEvenFpKey(ins.ops[0] ?? '');
    if (m === undefined || m.bytes !== 4 || key === null) {
      return;
    }
    if (m.kind === 'load') {
      for (let j = i + 1; j < instrs.length && !targets.has(instrs[j].addr); j++) {
        // a transfer that does not name the register ends the run past its delay slot, which runs
        // before it lands: `lwc1 $f0,4(a0); jr ra; cvt.s.w $f0,$f0` (KMC and gcc 2.7.2)
        const slot = isControlTransfer(instrs[j]) && !names(instrs[j], key) ? instrs[j + 1] : undefined;
        const o = slot ?? instrs[j];
        if (isControlTransfer(o) || names(o, key)) {
          if (FP_CONVERT[o.mnemonic]?.op === 'sitofp' && fpPairKey(o.ops[1] ?? '') === key) {
            words.add(ins);
          }
          return;
        }
        if (slot !== undefined) {
          return;
        }
      }
      return;
    }
    for (let j = i - 1; j >= 0 && !targets.has(instrs[j + 1].addr); j--) {
      const o = instrs[j];
      if (isControlTransfer(o) && j === i - 1) {
        continue; // the store is this transfer's delay slot, which runs before it lands
      }
      if (isControlTransfer(o) || names(o, key)) {
        if (FP_CONVERT[o.mnemonic]?.op === 'fptosi' && fpPairKey(o.ops[0] ?? '') === key) {
          words.add(ins);
        }
        return;
      }
    }
  });
  return words;
}
/** A key the SSA builder holds for the FPU's file: `mipsEvenFpKey`'s canonical spelling. */
const isFpKey = (k: string) => /^\$f\d+$/.test(k);

/** The even key of the PAIR an FPU register token belongs to, in either dialect: `$f1` and Splat's
 *  `$fv0f` are `$f0`'s odd half. Null for a token that names no FPU register. */
function fpPairKey(tok: string): string | null {
  const n = /^\$f(\d+)$/i.exec(tok)?.[1];
  if (n !== undefined) {
    return Number(n) < 32 ? `$f${Number(n) & ~1}` : null;
  }
  return MIPS_FP_REG.test(tok) ? mipsEvenFpKey(tok.replace(/f$/i, '')) : null;
}

/** A DOUBLE LOADED AS ITS TWO WORDS: gcc 2.7.2 at Mario Party 3's flags moves a double from memory
 *  with two `lwc1`, the high word (first, big-endian) into the pair's odd register and the low into
 *  its even one (`lwc1 $f5,%lo(D)($at)`; `lwc1 $f4,%lo(D+4)($at)`, func_8008DDDC_8E9DC). Each such
 *  pair, the two loads one after the other in one block's body (neither a delay slot, nothing
 *  between them), both `%lo` halves of one symbol through one base register, the odd register's 4
 *  bytes below the even's, neither an integer word (`wordMoves`), maps its first load to `first`
 *  and its second to `second`: together they are one double load (`mipsFpAccess`), which only the
 *  literal reader reads (`rodataLiteral`), and a pair it does not read refuses. A big-endian target
 *  only. */
function doubleWordPairs(blocks: readonly MipsBlock[], words: ReadonlySet<Instr>): Map<Instr, 'first' | 'second'> {
  const pairs = new Map<Instr, 'first' | 'second'>();
  for (const { body } of blocks) {
    for (let i = 0; i + 1 < body.length; i++) {
      const [a, b] = [body[i], body[i + 1]];
      if (
        a.mnemonic !== 'lwc1' ||
        b.mnemonic !== 'lwc1' ||
        pairs.has(a) ||
        words.has(a) ||
        words.has(b) ||
        a.reloc?.type !== 'R_MIPS_LO16' ||
        b.reloc?.type !== 'R_MIPS_LO16' ||
        a.reloc.sym !== b.reloc.sym ||
        fpPairKey(a.ops[0] ?? '') === null ||
        fpPairKey(a.ops[0] ?? '') !== fpPairKey(b.ops[0] ?? '') ||
        isOddFpr(a.ops[0] ?? '') === isOddFpr(b.ops[0] ?? '')
      ) {
        continue;
      }
      const [high, low] = isOddFpr(a.ops[0] ?? '') ? [a, b] : [b, a];
      const [h, l] = [parseMem(high.ops[1] ?? ''), parseMem(low.ops[1] ?? '')];
      if (h.base === l.base && h.off + 4 === l.off) {
        pairs.set(a, 'first');
        pairs.set(b, 'second');
      }
    }
  }
  return pairs;
}

/** The FPU registers an instruction reads and writes, each in the precision its mnemonic names
 *  (frontend/fpu.ts `FpAccessOf`): a word in none (`mfc1`, `cvt.s.w`'s source, a word load or store
 *  of `wordMoves`), an `mtc1` writes a single (`movedInPrecision`), `trunc.w` an integer word, and
 *  an instruction no decode reads writes something no float decode types. */
function mipsFpAccess(
  ins: Instr,
  words: ReadonlySet<Instr>,
  pairs: ReadonlyMap<Instr, 'first' | 'second'>,
): FpAccessOf {
  const m = ins.mnemonic;
  const keys = ins.ops.map((o) => fpPairKey(o));
  const at = (k: string | null | undefined, width: 32 | 64 | null) =>
    k === null || k === undefined ? [] : [{ key: k, width }];
  // a double's two word loads write the pair once, as a double, at the second (`doubleWordPairs`)
  const half = pairs.get(ins);
  if (half !== undefined) {
    return { reads: [], writes: half === 'first' ? [] : at(keys[0], 64) };
  }
  if (FP_COMPARE[m] !== undefined) {
    return { reads: [...at(keys[0], FP_COMPARE[m].width), ...at(keys[1], FP_COMPARE[m].width)], writes: [] };
  }
  if (FP_MEMORY[m] !== undefined) {
    const width = words.has(ins) ? null : FP_MEMORY[m].width;
    return FP_MEMORY[m].kind === 'store'
      ? { reads: at(keys[0], width), writes: [] }
      : { reads: [], writes: at(keys[0], width) };
  }
  if (m === 'mfc1') {
    return { reads: at(keys[1], null), writes: [] };
  }
  if (m === 'mtc1') {
    return { reads: [], writes: at(keys[1], 32) };
  }
  const from =
    FP_ARITH[m]?.width ??
    FP_RESIZE[m]?.from ??
    (FP_CONVERT[m] === undefined ? null : FP_CONVERT[m].op === 'fptosi' ? FP_CONVERT[m].width : null);
  const to = FP_ARITH[m]?.width ?? FP_RESIZE[m]?.to ?? (FP_CONVERT[m]?.op === 'sitofp' ? FP_CONVERT[m].width : null);
  return { reads: keys.slice(1).flatMap((k) => at(k, from)), writes: at(keys[0], to) };
}

/** Every touch of the float return register `home` (either half) by `list`, in order, for
 *  frontend/fpu.ts `homeWritesOnlyReturned`. A write is DELETABLE where the op it decodes to is float
 *  work (frontend/fpu.ts `deletableFloatWork`, the list `floatLeavesFile` reads too): the arithmetic
 *  or a copy, a conversion into a float, or an `mtc1` that wrote a single literal (`literals`); a call
 *  writes it and is not. A compare, an `mfc1` and a store read the home; any other instruction naming it
 *  reads it and writes something no compiler deletes for being unread, which only answers no more. */
function homeTouchesOf(home: string, list: readonly Instr[], literals: ReadonlySet<Instr>): HomeTouch[] {
  const touches: HomeTouch[] = [];
  for (const ins of list) {
    if (isCallInstr(ins)) {
      // the callee's result, or what it destroys: no float work deleted for being unread, so a write
      // into the home before a call proves nothing, and a return a call reaches answers no
      touches.push({ kind: 'write', deletable: false });
      continue;
    }
    const at = ins.ops.flatMap((o, i) => (fpPairKey(o) === home ? [i] : []));
    if (at.length === 0) {
      continue;
    }
    const m = ins.mnemonic;
    const reads = FP_COMPARE[m] !== undefined || m === 'mfc1' || /^s[wd]c1$/.test(m);
    const dst =
      FP_ARITH[m] !== undefined ||
      FP_CONVERT[m] !== undefined ||
      FP_RESIZE[m] !== undefined ||
      FP_MEMORY[m]?.kind === 'load'
        ? 0
        : m === 'mtc1'
          ? 1
          : -1;
    if (reads || at.some((i) => i !== dst)) {
      touches.push({ kind: 'read' });
    }
    if (!reads && (dst === -1 || at.includes(dst))) {
      const op = literals.has(ins) ? 'fconst' : (FP_ARITH[m] ?? FP_CONVERT[m] ?? FP_RESIZE[m])?.op;
      const deletable = dst !== -1 && op !== undefined && deletableFloatWork(op);
      touches.push({ kind: 'write', deletable });
    }
  }
  return touches;
}

/** The precision of a function its FPU instructions state (`fpPrecision`), and SINGLE where they
 *  state none and some `mtc1` moves a word in. Every MIPS FPU instruction but the moves names its
 *  precision, so a function that only moves words, `float sg(int x){ return x > 0 ? 1.0f : 0.0f; }`
 *  (`lui at,0x3f80; mtc1 at,$f0` and `mtc1 zero,$f0`), states none, and its literals would stay words
 *  (frontend/fpu.ts `singleLiteral`). A word moved in makes it a single: a double is two words, and
 *  the high one goes into the ODD register of the pair, whose `mtc1` this frontend refuses (IDO 7.1,
 *  KMC and gcc 2.7.2 compile `double d0(void){ return 0.0; }` to `mtc1 zero,$f1` and `mtc1
 *  zero,$f0`). A word that is no constant still refuses where a float read finds it (§3's carrier
 *  decode, `docs/floating-point.md`). */
function movedInPrecision(stated: IrType | null, instrs: readonly Instr[]): IrType | null {
  return stated !== null && typeEquals(stated, T.fUnstated()) && instrs.some((ins) => ins.mnemonic === 'mtc1')
    ? T.f32()
    : stated;
}

const isZero = (r: string) => r === 'zero' || r === '$0';
// The stack pointer (`$29`). A `sw/lw` through it is not a store/load through a data pointer — it
// is a spill/reload of a stack SLOT (an argument home slot or a local). See emitStore/emitLoad.
const isStackPtr = (r: string) => r === 'sp' || r === '$sp' || r === '$29';
// Where O32 puts a call's argument k ≥ 4: the caller's outgoing area keeps `[0,16)` as the home of
// a0..a3, and argument k is the word at `16 + 4(k − 4)` above the `sp` the call is made at.
// Compiled on ido7.1, gcc2.7.2kmc and gcc2.7.2: `g(a, b, 1, 2, 3)` stores the 3 to `16(sp)`.
const STACK_ARGS_AT = 16;
/** Every load whose last operand is `off(base)`: integer, unaligned and FPU
 *  (`outgoing-area-probes.test.ts` classifies every memory mnemonic of the committed probes against it). */
export const MIPS_FRAME_LOAD = /^(lb|lbu|lh|lhu|lw|lwl|lwr|lwu|ll|ld|ldl|ldr|lwc1|ldc1)$/;
// An FPU register token naming an ODD register, which holds a word or a double's other half.
const isOddFpr = (tok: string) => MIPS_FP_REG.test(tok) && mipsEvenFpKey(tok) === null;

// Every store: integer, unaligned, conditional and FPU.
const MIPS_STORE = /^(sb|sh|sw|sc|swc1|swl|swr|sd|sdc1|sdl|sdr)$/i;
// Every load and store by its primary opcode, the top six bits of its word.
const MEMORY_OPCODES: Readonly<Record<number, string>> = {
  0x1a: 'ldl',
  0x1b: 'ldr',
  0x20: 'lb',
  0x21: 'lh',
  0x22: 'lwl',
  0x23: 'lw',
  0x24: 'lbu',
  0x25: 'lhu',
  0x26: 'lwr',
  0x27: 'lwu',
  0x28: 'sb',
  0x29: 'sh',
  0x2a: 'swl',
  0x2b: 'sw',
  0x2c: 'sdl',
  0x2d: 'sdr',
  0x2e: 'swr',
  0x30: 'll',
  0x31: 'lwc1',
  0x35: 'ldc1',
  0x37: 'ld',
  0x38: 'sc',
  0x39: 'swc1',
  0x3d: 'sdc1',
  0x3f: 'sd',
};

// The sections an object's debug and bookkeeping data live in: what they address is never read or
// written by the program. Every other section's relocation (`.init` code, a `.mydata` word) may reach
// the entry.
const BOOKKEEPING_SECTION =
  /^\.(?:z?debug(?:_\w+)?|mdebug(?:\.\w+)?|pdr|comment|reginfo|options|gnu\.attributes|MIPS\.(?:abiflags|options)|note(?:\.[\w.]+)?|line|stab|stabstr|gptab\.\w+)$/;
/** WHY AN ANONYMOUS READ-ONLY ENTRY IS AN OBJECT AND NOT A LITERAL, read off every relocation in the
 *  object that names its section, or undefined where every one of them only loads. IDO 7.1 lists no
 *  symbol for a file-scope static, so `static const float tbl[2]` is read by the `.rodata` section
 *  symbol exactly as a literal is (COMPILED, `-mips2 -O2 -G0`), and only its other uses tell it from
 *  one: `*(float *)&tbl[1] = a` elsewhere is `swc1 $f12,%lo(.rodata+4)`, and `w((float *)tbl)` is
 *  `addiu a0,a0,%lo(.rodata)`. Neither is placed by its offset: an indexed store carries the index in
 *  the `%hi` half (`addu at,at,t6; swc1 $f12,%lo(.rodata)(at)` for `((float *)tbl)[i] = v`), and an
 *  address formed past the entry reaches back below it (`p = (float *)&tbl[2]; p[i] = a`, `i = -1`).
 *  So every relocation of the section in the object, against its section symbol or a symbol it holds,
 *  but this load and the `%hi` halves, must be a LOAD: a store, an address formed anywhere in the section, a data-section word pointing into it,
 *  or a relocation kind this reader does not place refuses. That costs a literal sharing its section
 *  with an object the unit takes the address of (a string it passes). A relocation in this function
 *  is read off its instruction, one elsewhere off the code bytes, and refuses without them. */
function readOnlyEntryEscapes(ad: AsmData, sym: string, self: Instr, instrs: readonly Instr[]): string | undefined {
  for (const r of ad.relocs) {
    // a symbol the section holds (`RO_B`, a named `const` object beside the entry) forms an address
    // in it as the section symbol does: `addiu a1,%lo(RO_B); swc1 $f12,-4(a1)` writes the entry
    const inSection = r.sym === sym || ad.symbols.get(r.sym)?.section === sym;
    if (!inSection || r.type === 'R_MIPS_HI16' || (r.section === '.text' && r.offset === self.addr)) {
      continue;
    }
    if (r.section !== '.text' && !r.section.startsWith('.text.')) {
      if (BOOKKEEPING_SECTION.test(r.section)) {
        continue; // debug and bookkeeping data addresses nothing the program runs
      }
      return r.type === 'R_MIPS_32' && dataSectionKind(r.section) !== undefined
        ? `may be reached through an address '${r.section}' holds`
        : `is named by a '${r.type}' relocation in '${r.section}' this reader does not place`;
    }
    if (r.type !== 'R_MIPS_LO16') {
      return `is named by a '${r.type}' relocation this reader does not place`;
    }
    const own = r.section === '.text' ? instrs.find((o) => o.addr === r.offset) : undefined;
    let mnemonic: string;
    if (own !== undefined) {
      mnemonic = own.mnemonic.toLowerCase();
    } else {
      const text = ad.sections.get(r.section);
      if (text === undefined || r.offset + 4 > text.length) {
        return `is named at ${r.section}+0x${r.offset.toString(16)}, whose code bytes are not in hand`;
      }
      mnemonic = MEMORY_OPCODES[readU32(text, r.offset, ad.bigEndian) >>> 26] ?? 'an address';
    }
    if (MIPS_STORE.test(mnemonic)) {
      return `is written by the '${mnemonic}' at ${r.section}+0x${r.offset.toString(16)}`;
    }
    if (!MIPS_FRAME_LOAD.test(mnemonic)) {
      return `may be reached through the address the instruction at ${r.section}+0x${r.offset.toString(16)} forms`;
    }
  }
  return undefined;
}
// SSA-variable name for the stack slot at a constant `sp`-offset. Distinct namespace from the
// register names (which are alphabetic / `$N`), so it never collides with a real register var.
const stackSlot = stackSlotKey; // shared spelling: frontend/ssa.ts
// Sub-word memory mnemonics (widths 1 and 2). Used by the `spSlotSafe` guard in `lift`: a sub-word
// `sp`-relative access means the word stack-slot model is unsafe for that function.
const SUBWORD_MEM = new Set(['lb', 'lbu', 'lh', 'lhu', 'sb', 'sh']);
// A MIPS register operand — a named reg (`a0`,`v0`,`t7`,`at`,`sp`,`ra`,`zero`) or `$N`. Excludes
// immediates, hex, memory `off(base)`, and branch targets, so the unhandled-op guard only taints a
// genuine register destination.
const isMipsReg = (s: string | undefined): s is string =>
  /^(\$\d+|[a-z][a-z0-9]*)$/i.test(s ?? '') && !/^0x/i.test(s ?? '');
// `jr ra`. A non-ra `jr` also lands here, but by block-fill time it is either a recovered
// switch dispatch (its block is pruned as unreachable, which `refuseReachableDispatch` checks) or
// has already loud-failed in `lift`.
const isReturn = (ins: Instr) => ins.mnemonic === 'jr';
const isUncond = (ins: Instr) => ins.mnemonic === 'b' || ins.mnemonic === 'j';
const isCond = (ins: Instr) => ins.mnemonic in COND_Z || ins.mnemonic in COND_RR || ins.mnemonic in FP_COND_BRANCH;
const isXfer = (ins: Instr) => isReturn(ins) || isUncond(ins) || isCond(ins);
// ANY instruction that redirects control, modelled or not: on MIPS that is the whole `b*` space
// (minus the `break` trap) plus `j*`. `isXfer` is the subset this frontend models; this is the
// superset the refusals and the delay-slot guards have to reason about.
const isControlTransfer = (ins: Instr) =>
  (ins.mnemonic[0] === 'b' && ins.mnemonic !== 'break') || ins.mnemonic[0] === 'j';

// Shared objdump scaffolding (frontend/disasm.ts): parseImm/parseMem/parseDisasm. MIPS needs no
// reloc or hint-suffix handling; register-scaled indices are materialised by IDO as explicit
// `sll`+`addu` before the access, so no `base+index` addressing form appears in parseMem input.
// A zero word IS an instruction here — `sll zero,zero,0`, which objdump prints as `nop` — so the
// runs of them objdump elides as `...` (GCC's `mflo` hazard pads) come back as the nops they are.
const parseDisasm = (disasm: string): Instr[] => parseSharedDisasm(disasm, { zeroWord: 'nop' });

// Bridge an object file's `.text` relocation records onto the instructions they fill, so the
// high/low fold reads ONE carrier (`ins.reloc`) whichever dialect the input arrived in — the same
// carrier frontend/ppc.ts reads, folded by the same shared invariant (frontend/high-half.ts). The
// Splat dialect spells `%hi`/`%lo` in the operand text and writes its own records
// (frontend/splat.ts); objdump hides the symbol in the relocation table, which is what this reads.
//
// EVERY HI16/LO16 IS CARRIED, WHATEVER IT NAMES, and that includes a SECTION symbol (`.data`,
// `.rodata` — a file-static array, a string literal, any anonymous datum). A record left off the
// carrier leaves its pair raw, and raw is the `lui`'s link-time placeholder — the literal 0 in a
// relocatable object — standing in for the address, which `*(u8 *)(0 + i)` renders and the compiler
// accepts. Only a carrier that holds every record can put the fold's refusals in front of them.
//
// WHETHER THE NAME CAN BE WRITTEN DOWN is a different question, and this frontend does NOT adopt
// frontend/ppc.ts's naming-policy refusal for it. A section name is never a C identifier, so a
// recovered `.data` access is already LOUD twice over downstream: rank-declare.ts refuses the
// declaration and REPORTS the name to the caller, and the candidate's own source does not compile
// — strictly more than a frontend refusal would say, and what the mapless-decls tests are built
// around. The rest of the policy has nothing to refuse here, measured rather than assumed: of the
// 20,262 distinct symbols a `.text` HI16/LO16 names across the three N64 checkouts,
// `classifyRelocSymbol` answers `plain` for 20,245, `section-local` for 4 and `cpp-mangled` for 13
// — and all 13 are ORDINARY C NAMES (`game_GameFrame__1F`, `ovl__0078CB80_VRAM`) that the policy's
// `__<digit>` class-scope marker misreads. Adopting it would refuse 13 names C spells perfectly
// well and buy nothing: the kind it exists for, a mwcc vtable that would otherwise COMPILE, has no
// inhabitant on this ISA.
//
// A recovered JUMP TABLE's dispatch is untouched: Regime B reads the table through `asmdata.ts` and
// prunes the dispatch block, so its `lui %hi(.rodata)` never reaches `decode`.
//
// `R_MIPS_26` is a `jal`'s callee, and a `j`'s target where the jump stays in this section. objdump
// prints the field, which in a relocatable object is the addend and not the address, so the callee
// is read off this record alone.
//
// `R_MIPS_GOT16`/`R_MIPS_CALL16`/`R_MIPS_GPREL16` are PIC/small-data access, already refused by the
// `gp`-as-data guard; widening this carrier to them would trade those messages for worse ones
// without recovering an address.
//
// THE ADDEND IS NOT ON THE RECORD. MIPS objects are REL: the relocation has no addend field and the
// address's low bits live in the two instruction immediates, so a record that DOES carry an addend
// is not the format assumed here, and refuses.
function attachMipsRelocs(name: string, instrs: Instr[], ad: AsmData, freed: ReadonlySet<number>): void {
  const byAddr = new Map(instrs.map((ins) => [ins.addr, ins]));
  for (const r of ad.relocs) {
    if (r.section !== '.text' || (r.type !== 'R_MIPS_HI16' && r.type !== 'R_MIPS_LO16' && r.type !== 'R_MIPS_26')) {
      continue;
    }
    // A slot `normaliseBranchLikely` emptied holds a `nop` now; its old word's relocation
    // describes the copy at the target, which carries its own.
    if (freed.has(r.offset)) {
      continue;
    }
    const ins = byAddr.get(r.offset);
    if (!ins) {
      // A `.text` record describes the whole section, so most belong to the object's OTHER
      // functions and are not this slice's business. One that lands INSIDE the slice and still
      // matches no instruction means the relocation table and this disassembly disagree about
      // addressing, and the half it describes would stay raw — so refuse rather than skip it.
      if (r.offset >= instrs[0].addr && r.offset <= instrs[instrs.length - 1].addr) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': relocation '${r.type} ${r.sym}' at 0x${r.offset.toString(16)} falls inside the ` +
            `function (0x${instrs[0].addr.toString(16)}..0x${instrs[instrs.length - 1].addr.toString(16)}) but on no ` +
            `instruction — the relocation table and this disassembly disagree about addressing`,
        );
      }
      continue;
    }
    if (r.addend !== 0) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': relocation '${r.type} ${r.sym}' at 0x${r.offset.toString(16)} carries an addend ` +
          `(0x${r.addend.toString(16)}), but MIPS relocations are REL and hold the addend in the instruction ` +
          `fields — this object is not the assumed format`,
      );
    }
    // At most one relocation per instruction — the same invariant disasm.ts and frontend/splat.ts
    // enforce on their own inputs: the carrier is one field, so keeping the last would leave one
    // symbol standing for the other's operand.
    if (ins.reloc) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': two relocations on one instruction ('${ins.mnemonic}' at ` +
          `0x${ins.addr.toString(16)}): '${ins.reloc.type} ${ins.reloc.sym}' and '${r.type} ${r.sym}'`,
      );
    }
    ins.reloc = {
      type: r.type,
      sym: ins.mnemonic === 'jal' ? (textCallee(r.sym, r.offset, ad) ?? r.sym) : r.sym,
      addend: 0,
    };
  }
}

/** THE FUNCTION A `jal` RELOCATED AGAINST `.text` ITSELF ENTERS, by name. gcc 2.7.2 and KMC relocate a
 *  call to a function of the same object against the section, not the function's symbol (`jal 0
 *  <rnd>` over `R_MIPS_26 .text`), so the record names no callee. MIPS objects are REL: the jump's
 *  26-bit field holds the addend, the target's offset in the section shifted right by two. The
 *  symbol table names the function at that offset. Undefined, and the call keeps its section
 *  callee, which refuses: where `.text`'s bytes or the word are not in the dump, or where no one
 *  name, or more than one, starts there. Only a `jal`'s: gcc 2.7.2 and KMC relocate a `j` against
 *  `.text` too, and a leaf loop whose head is the entry jumps to its own function's first word, so
 *  naming that `j` would read the loop's back edge as a tail call. */
function textCallee(sym: string, offset: number, ad: AsmData): string | undefined {
  const text = ad.sections.get('.text');
  if (sym !== '.text' || text === undefined || offset + 4 > text.length) {
    return undefined;
  }
  const at = (readU32(text, offset, ad.bigEndian) & 0x03ffffff) * 4;
  const names = [...ad.symbols].filter(([n, s]) => s.section === '.text' && s.value === at && /^[A-Za-z_]\w*$/.test(n));
  return names.length === 1 ? names[0][0] : undefined;
}

interface MipsBlock {
  startAddr: number;
  body: Instr[]; // computation instructions (excludes the branch and its delay slot)
  branch: Instr | null; // terminating control transfer, or null for a pure fall-through
  // The word at `branch + 4`, which this block runs after its branch. NULL for a branch-LIKELY:
  // its slot is NULLIFIED when the branch is not taken, so it does not run in this block at all —
  // it is its own block at `branch + 4`, reached only by the taken edge, which then jumps on to
  // the branch's target.
  delay: Instr | null;
  delayAnnulled: boolean;
}

// Mnemonics whose FIRST operand is a source, never a destination: the stores, the branches that
// compare it, and the moves and products that read it.
const SOURCE_FIRST = /^(s[bhwd]|sw[lr]|sc|s[wd]c1|b\w*|j|jr|mult|multu|div|divu|mt\w+|ctc1|t\w+|cache|sync)$/;

/** THE INTEGER REGISTER AN INSTRUCTION WRITES, or null — the one classifier every reader here asks
 *  (the jump-table trace, the `gp` skip, the frame-depth walk, the save scan, the 64-bit return
 *  check), so no two of them can disagree on a mnemonic.
 *
 *  A DENY-LIST: every instruction writes its first operand unless it is one of `SOURCE_FIRST`'s.
 *  Every reader asks "is this the write of r?", and an unknown write answered no would be stepped
 *  past as though r still held what came before, so the default is the answer that stops them. A
 *  call writes `ra`, whatever it names first (`jal f`, and `jalr rs` with the implicit `ra`). */
const writtenReg = (ins: Instr): string | null => {
  if (ins.mnemonic === 'jalr') {
    return ins.ops.length > 1 ? ins.ops[0] : 'ra';
  }
  if (isCallInstr(ins)) {
    return 'ra';
  }
  return SOURCE_FIRST.test(ins.mnemonic) || !isMipsReg(ins.ops[0]) ? null : ins.ops[0];
};

/** A call: every instruction that links into `ra` — `jal`, `jalr`, and the linking branches. */
const isCallInstr = (ins: Instr) => /^(jal|jalr|bal|bgezall?|bltzall?)$/.test(ins.mnemonic);

/** The register a register COPY reads — `move rD,rS`, or `addu`/`add`/`or` with `zero` beside it,
 *  which is how Splat and IDO spell the same move — or undefined for any other instruction. */
const copiedReg = (ins: Instr): string | undefined => {
  const [, s, t] = ins.ops;
  if (ins.mnemonic === 'move') {
    return s;
  }
  if (!/^(addu|add|or)$/.test(ins.mnemonic) || s === undefined || t === undefined) {
    return undefined;
  }
  return isZero(t) ? s : isZero(s) ? t : undefined;
};

// A recovered dense-switch jump table (Regime B), keyed
// by the BOUNDS branch (`beqz tmp, DEF`) whose block emits the `switch_br`. The table base is one of:
//   - absolute, formed in the dispatch's block: `lui at,%hi(T) ; addu at,at,rI ; lw rV,%lo(T)(at)`,
//     the table's `%lo` folded into the load's displacement (IDO, KMC and gcc 2.7.2 non-PIC, whenever
//     the block forms the base itself);
//   - absolute, hoisted: `lui rH,%hi(T) ; addiu rB,rH,%lo(T)` in a loop's preheader, the load at
//     displacement 0 (KMC and gcc 2.7.2; `HoistedDispatch`);
//   - PIC, IDO `-KPIC`: `lw at,%got(T)(gp)` GOT16 (its displacement the `%hi`), the load carrying
//     the `%lo` LO16, and `addu rV,rV,gp` after it (the entries are gp-relative) (`inBlockTable`).
// The table must sit in a read-only section (`tableBaseOf`).
// Delay slots are honoured — the `beqz` delay slot (which on IDO carries the DEFAULT return value
// `li v0,-1`) still executes before the `switch_br`.
interface MipsJT {
  scrutReg: string;
  caseAddrs: number[];
  defaultAddr: number;
  jrAddr: number;
  /** The start of the bounds block when its `sltiu` runs on the edges into it, not inside it
   *  (`mipsBounds`); null otherwise. */
  entry: number | null;
  /** The base register and table of a dispatch whose block does not form its base (KMC and gcc
   *  2.7.2 hoist the `lui`/`addiu` pair into a loop's preheader): `lift` proves the base reaches it
   *  (frontend/jump-table.ts). Null when the pruned block forms the base itself. */
  hoisted: HoistedDispatch | null;
  /** What the pruned dispatch leaves in each register it writes (`idiomLeaves`). */
  leaves: ReadonlyMap<string, IdiomLeft>;
}

/** A MIPS jump table's bounds guard for the dispatch whose `jr` is at `i`: `sltiu tmp,scrutReg,N`
 *  then `beqz tmp,DEF`, where the beqz is the nearest transfer before the `jr`. `at` is the beqz's
 *  index.
 *
 *  The `sltiu` is the last write of `tmp` on EVERY path into the beqz, so it is found per entry of
 *  the beqz's block, and every entry must run the same one: inside the block, after nothing that
 *  writes `tmp` or the scrutinee (IDO schedules `move s0,a1` between the two); or, where the block
 *  holds none, as the last word each edge into it runs. IDO rotates a `while` loop so that both of
 *  its entries do: the bounds `sltiu` sits in the delay slot of the loop-entry `beqz` (which runs it
 *  on the fall-through) and in the LIKELY slot of the latch `bnezl` (which runs it on the taken edge
 *  alone). An edge whose last word is not that `sltiu` — the not-taken edge of a likely branch, a
 *  call's return, the function's entry — leaves `tmp` unknown, and declines. `likely` holds the
 *  branch-likely addresses `normaliseBranchLikely` rewrote. */
function mipsBounds(
  instrs: Instr[],
  i: number,
  scrutReg: string,
  likely: ReadonlySet<number>,
): { at: number; addr: number; n: number; def: number; entry: number | null } | null {
  let k = i - 1;
  while (k >= 0 && !isControlTransfer(instrs[k])) {
    k--;
  }
  const beqz = instrs[k];
  if (!beqz || beqz.mnemonic !== 'beqz' || beqz.target === undefined) {
    return null;
  }
  const tmp = beqz.ops[0];
  const isBound = (c: Instr | undefined) => c?.mnemonic === 'sltiu' && c.ops[0] === tmp && c.ops[1] === scrutReg;
  const bound = (c: Instr, entry: number | null) => {
    // `sltiu tmp, scrut, N` bounds `scrut < N`: the immediate IS the case count (PPC's `cmplwi`
    // states the max index).
    const n = gasIntLiteral(c.ops[2] ?? '');
    return n === null || n < 2 ? null : { at: k, addr: beqz.addr, n, def: beqz.target!, entry };
  };
  const isTarget = (addr: number) => instrs.some((x) => x.target === addr);
  // The beqz's block: back to a branch target, or to the word after a transfer's delay slot.
  let s = k;
  while (
    s > 0 &&
    !isTarget(instrs[s].addr) &&
    !isControlTransfer(instrs[s - 1]) &&
    !(s > 1 && isControlTransfer(instrs[s - 2]))
  ) {
    s--;
  }
  for (let j = k - 1; j >= s; j--) {
    const c = instrs[j];
    if (isBound(c)) {
      return bound(c, null);
    }
    if (writtenReg(c) === tmp || writtenReg(c) === scrutReg) {
      return null;
    }
  }
  // No `sltiu` in the block: the last word each edge into it runs.
  const last: Array<Instr | undefined> = [];
  const p = instrs[s - 1];
  const t = instrs[s - 2];
  if (p === undefined || isControlTransfer(p)) {
    return null;
  }
  if (t !== undefined && isControlTransfer(t)) {
    // `p` is a delay slot: the fall-through edge runs it after a branch that is neither likely (its
    // not-taken edge annuls the slot) nor a call (which returns here from the callee); a jump has no
    // fall-through edge at all.
    if (likely.has(t.addr) || isCallInstr(t)) {
      return null;
    }
    if (!isUncond(t) && !isReturn(t)) {
      last.push(p);
    }
  } else {
    last.push(p);
  }
  // A taken edge runs the branch's delay slot, a likely one's included.
  instrs.forEach((x, o) => {
    if (x.target === instrs[s].addr) {
      last.push(isCallInstr(x) ? undefined : instrs[o + 1]);
    }
  });
  const first = last[0];
  if (
    first === undefined ||
    !isBound(first) ||
    !last.every((c) => c !== undefined && c.ops.join() === first.ops.join() && c.mnemonic === 'sltiu')
  ) {
    return null;
  }
  return bound(first, instrs[s].addr);
}

function recoverMipsJumpTables(instrs: Instr[], ad: AsmData, likely: ReadonlySet<number>): Map<number, MipsJT> {
  // Nearest def of `reg` strictly before index `p`, not crossing a control transfer (so the trace
  // stays inside the dispatch's extended block). Returns the instruction index, or -1.
  const defBefore = (reg: string, p: number): number => {
    for (let j = p - 1; j >= 0; j--) {
      if (isXfer(instrs[j])) {
        return -1;
      }
      if (writtenReg(instrs[j]) === reg) {
        return j;
      }
    }
    return -1;
  };
  // Is `ins` a table-base materialisation (`lui rB,hi` HI16, or `lw rB,hi(gp)` GOT16) with a `.text`
  // relocation into a READ-ONLY data section? Returns {sym, addend} locating the table, or null.
  // A writable table is refused: the table is read once, at its initial contents, and a switch
  // lifted from it would ignore every store that retargets an entry. The compilers put a switch's
  // table in `.rodata`/`.rdata`; what lands in `.data` is a non-const computed-goto label table
  // (`static void *t[] = {&&a, ...}`), which its own function may write (`t[1] = &&c`).
  const tableBaseOf = (ins: Instr): { sym: string; addend: number } | null => {
    const isLui = ins.mnemonic === 'lui';
    const isGpLw = ins.mnemonic === 'lw' && ins.ops[1] !== undefined && parseMem(ins.ops[1]).base === 'gp';
    if (!isLui && !isGpLw) {
      return null;
    }
    const r = textRelocAt(ad, ins.addr);
    if (!r) {
      return null;
    }
    const sec = ad.symbols.get(r.sym)?.section ?? r.sym; // ".rodata" section symbol → ".rodata"
    if (!/^\.(rodata|rdata)$/.test(sec)) {
      return null;
    }
    return { sym: r.sym, addend: r.addend };
  };

  /** The table a base formed OUTSIDE the dispatch block addresses, as far as the instructions say:
   *  every `addiu rB,rH,%lo` in the function, with the `lui rH,%hi` nearest before it, must name
   *  one table, or the guess is left undecided. KMC and gcc 2.7.2 form the base in a loop's
   *  preheader. Only a guess — `lift` pairs the halves and proves the base reaches the dispatch
   *  (frontend/jump-table.ts). The table's offset is the pair's own `%hi`/`%lo` halves, as REL
   *  relocations carry it. */
  const hoistedTable = (rB: string): TableKey | null =>
    agreedTable(
      instrs.flatMap((x, q) => {
        const lo = x.mnemonic === 'addiu' && x.ops[0] === rB ? textRelocAt(ad, x.addr) : null;
        if (lo?.type !== 'R_MIPS_LO16') {
          return [];
        }
        let p = q - 1;
        while (p >= 0 && writtenReg(instrs[p]) !== x.ops[1]) {
          p--;
        }
        return [luiPairedWith(x, lo.sym, p) ?? { sym: '', addend: NaN }];
      }),
    );
  /** The table a `%hi` / `%lo` pair addresses: the high record's symbol and addend plus both
   *  halves' immediates, the `%lo` sign-extended — REL keeps the offset in the immediates, so a
   *  table 64 KiB into its section has a high half of 1 and one past 32 KiB has a negative `%lo`.
   *  The high half is a `lui`'s immediate (HI16) or a `lw rB,hi(gp)`'s displacement (GOT16 on the
   *  section symbol, whose GOT entry holds the 64 KiB page the LO16 completes). */
  const paired = (hi: TableKey, hiImm: number, loImm: number): TableKey => ({
    sym: hi.sym,
    addend: hi.addend + (((hiImm & 0xffff) << 16) + (((loImm & 0xffff) << 16) >> 16)),
  });
  /** The table an `addiu rB,rH,%lo(T)` (`lo`, whose LO16 names `loSym`) addresses with the `lui
   *  rH,%hi(T)` at `hiIdx`, the nearest earlier writer of rH: null where that writer is no `lui` on
   *  a table's section or names another symbol (`hoistedTable`, `formedTable`). */
  const luiPairedWith = (lo: Instr, loSym: string, hiIdx: number): TableKey | null => {
    const hi = hiIdx >= 0 && instrs[hiIdx].mnemonic === 'lui' ? tableBaseOf(instrs[hiIdx]) : null;
    return hi && hi.sym === loSym ? paired(hi, parseImm(instrs[hiIdx].ops[1]), parseImm(lo.ops[2])) : null;
  };
  /** The table a base the dispatch's block forms addresses, read with the load's displacement `off`.
   *  The base pairs with the load: IDO, KMC and gcc 2.7.2 fold the table's `%lo` into the `lw`
   *  whenever the block forms the base, so `lw rV,%lo(T+K)(at)`'s displacement is the low half of
   *  the TABLE's address, not an index offset. One rule (`paired`) for both bases: a `lui`'s HI16,
   *  and IDO `-KPIC`'s GOT16 (`lw at,%got(T)(gp)`), whose displacement is the high half — `lw
   *  at,1(gp)` for a table 64 KiB in, then `lw rV,-24576(at)` for one at 40 KiB, or `lw rV,8(at)`
   *  for a later table of the unit. Refuses (null):
   *    - a non-zero displacement with no R_MIPS_LO16 on the load — `table[i + off/4]`, the base
   *      left unpaired. No compiler emits an unpaired HI16 or GOT16 for a table; displacement 0
   *      with no LO16 is still read at the base's own half, the address the pair gives with a
   *      zero `%lo`, so the hand fixtures that carry no LO16 keep lifting. An unpaired GOT16 is
   *      read only at immediate 0: against a global symbol it names that symbol's own GOT slot,
   *      not a page, so a non-zero immediate is no high half;
   *    - a LO16 on another symbol, or any other relocation on the load. */
  const inBlockTable = (base: Instr, ld: Instr, off: number): TableKey | null => {
    const hi = tableBaseOf(base);
    if (!hi) {
      return null;
    }
    const isLui = base.mnemonic === 'lui';
    const hiImm = isLui ? parseImm(base.ops[1]) : parseMem(base.ops[1]).off;
    const lo = textRelocAt(ad, ld.addr);
    if (lo === null) {
      return off === 0 && (isLui || hiImm === 0) ? paired(hi, hiImm, 0) : null;
    }
    if (lo.type !== 'R_MIPS_LO16' || lo.sym !== hi.sym) {
      return null;
    }
    return paired(hi, hiImm, off);
  };

  /** The table a base the dispatch's block forms WHOLE addresses: `lui rH,%hi(T); addiu
   *  rB,rH,%lo(T)` ahead of the `addu`, and the load at displacement 0 with no relocation of its
   *  own — how GCC 2.7.2 and KMC spell a dispatch whose base no loop preheader holds (`lui
   *  t0,%hi(.rodata); addiu t0,t0,%lo(.rodata); addu v0,v0,t0; lw v0,0(v0); jr v0`). The two halves
   *  must name one symbol, and the `lui` joins the idiom (`hiIdx`). Refuses (null) any other `%lo`
   *  carrier, a `lui` another block wrote, and a load that carries a `%lo` of its own, which would
   *  add the low half twice. */
  const formedTable = (bi2: number, ld: Instr, off: number): { key: TableKey; hiIdx: number } | null => {
    const lo = instrs[bi2];
    const loRel = lo.mnemonic === 'addiu' ? textRelocAt(ad, lo.addr) : null;
    if (loRel?.type !== 'R_MIPS_LO16' || off !== 0 || textRelocAt(ad, ld.addr) !== null) {
      return null;
    }
    const hiIdx = defBefore(lo.ops[1], bi2);
    const key = luiPairedWith(lo, loRel.sym, hiIdx);
    return key && { key, hiIdx };
  };

  const out = new Map<number, MipsJT>();
  for (let i = 0; i < instrs.length; i++) {
    const jr = instrs[i];
    if (jr.mnemonic !== 'jr' || jr.ops[0] === 'ra') {
      continue;
    }
    let rV = jr.ops[0];
    // Optional IDO `+gp`: `addu rV, rL, gp` before the load — the loaded value is the other operand.
    let ldIdx = defBefore(rV, i);
    let gpIdx = -1;
    if (ldIdx >= 0 && instrs[ldIdx].mnemonic === 'addu') {
      const [a, b] = [instrs[ldIdx].ops[1], instrs[ldIdx].ops[2]];
      if (a === 'gp' || b === 'gp') {
        rV = a === 'gp' ? b : a;
        gpIdx = ldIdx;
        ldIdx = defBefore(rV, ldIdx);
      }
    }
    if (ldIdx < 0 || instrs[ldIdx].mnemonic !== 'lw') {
      continue;
    } // rV = *(rAddr)
    const mem = parseMem(instrs[ldIdx].ops[1]);
    const aIdx = defBefore(mem.base, ldIdx); // rAddr = base + index
    if (aIdx < 0 || instrs[aIdx].mnemonic !== 'addu') {
      continue;
    }
    const [oa, ob] = [instrs[aIdx].ops[1], instrs[aIdx].ops[2]];
    // One operand is the shifted index (`sll rIdx, scrut, 2` — identity guard), the other the table base.
    let scrutReg: string | null = null,
      table: { sym: string; addend: number } | null = null,
      sllIdx = -1,
      baseIdx = -1,
      hiIdx = -1,
      hoisted: HoistedDispatch | null = null;
    for (const [idxCand, baseCand] of [
      [oa, ob],
      [ob, oa],
    ] as const) {
      const si = defBefore(idxCand, aIdx);
      const bi2 = defBefore(baseCand, aIdx);
      // A base the dispatch's block does not form is a HOISTED one (`hoistedTable`), whose `%lo`
      // its own `addiu` carries: the load reads displacement 0 off it.
      const out = bi2 < 0 && si >= 0 && mem.off === 0 ? hoistedTable(baseCand) : null;
      if (si < 0 || (bi2 < 0 && !out)) {
        continue;
      }
      const sll = instrs[si];
      if (sll.mnemonic !== 'sll' || (sll.ops[2] !== '0x2' && sll.ops[2] !== '2')) {
        continue;
      } // index*4
      const formed = out || bi2 < 0 ? null : formedTable(bi2, instrs[ldIdx], mem.off);
      const tb = out ?? formed?.key ?? inBlockTable(instrs[bi2], instrs[ldIdx], mem.off);
      if (!tb) {
        continue;
      }
      scrutReg = sll.ops[1];
      table = tb;
      [sllIdx, baseIdx, hiIdx] = [si, bi2, formed?.hiIdx ?? -1];
      hoisted = out ? { reg: baseCand, table: out } : null;
      break;
    }
    if (!scrutReg || !table) {
      continue;
    }
    // Bounds: `sltiu tmp, scrutReg, N ; beqz tmp, DEF`, the beqz the nearest transfer before the
    // dispatch. Its block emits the `switch_br`, reading the scrutinee where the beqz reads `tmp`.
    const bounds = mipsBounds(instrs, i, scrutReg, likely);
    if (!bounds) {
      continue;
    }
    // THE DISPATCH BLOCK — after the bounds branch's delay slot, through the `jr` and its own slot —
    // is pruned unread once the table is recovered, so it may hold the idiom and nothing else:
    // anything more would be dropped. Nothing may branch into it past the bounds check, the `jr`'s
    // slot must be empty, and nothing from the bounds slot on may rewrite the scrutinee before the
    // `sll` scales it (IDO's in-place `sll` IN the slot is that `sll`).
    const k = bounds.at;
    const idiom = new Set([ldIdx, aIdx, gpIdx, sllIdx, baseIdx, hiIdx]);
    if (
      instrs[i + 1]?.mnemonic !== 'nop' ||
      entersBetween(instrs, instrs[k].addr, instrs[i + 1].addr) ||
      instrs.slice(k + 2, i).some((_, o) => !idiom.has(k + 2 + o)) ||
      instrs.slice(k + 1, sllIdx).some((x) => writtenReg(x) === scrutReg)
    ) {
      continue;
    }
    const caseAddrs = readJumpTable(ad, table.sym, table.addend, bounds.n);
    if (!caseAddrs) {
      continue;
    }
    // Only the words past the bounds branch's delay slot are pruned: the slot runs on both paths and
    // is lifted (KMC's `sll`, IDO's in-place one, a `lui` gcc puts there).
    const leaves = idiomLeaves(
      [...idiom]
        .filter((x) => x > k + 1)
        .sort((a, b) => a - b)
        .flatMap((x) => {
          const r = writtenReg(instrs[x]);
          return r === null ? [] : [{ reg: r, scaled: x === sllIdx }];
        }),
    );
    out.set(bounds.addr, {
      scrutReg,
      caseAddrs,
      defaultAddr: bounds.def,
      jrAddr: jr.addr,
      entry: bounds.entry,
      hoisted,
      leaves,
    });
  }
  // A bound read off its block's ENTRY EDGES holds only for the edges `mipsBounds` saw. A table's
  // arm is an edge too, and no table existed while it looked: one landing there declines.
  const arms = new Set([...out.values()].flatMap((jt) => [...jt.caseAddrs, jt.defaultAddr]));
  for (const [addr, jt] of out) {
    if (jt.entry !== null && arms.has(jt.entry)) {
      out.delete(addr);
    }
  }
  return out;
}

// BRANCH-LIKELY → the ordinary branch that tests the same way, in place. The mnemonic is all that
// differs in the COMPARISON; what differs in the FLOW is the delay slot, which `toBlocks` then
// places on the taken edge alone. `likely` holds the branches so placed.
//
// UNLESS THE SLOT IS THE TARGET'S OWN FIRST WORD, STOLEN — which is how IDO, KMC and GCC 2.7.2 fill
// a likely slot: `bnezl r,T; S` where the word at T-4 is also S (ido 4932 of the 4984 likely
// branches in the af splat corpus). Then the branch is retargeted to T-4 with an empty slot,
// `bnez r,T-4; nop`, and `freed` holds the slot addresses so emptied. That is exact on both paths
// WHATEVER ELSE REACHES T-4: taken runs S then T either way, and not taken annuls S either way. It
// matters because the copy otherwise becomes a block of its own on the taken edge, which reaches T
// past every join T-4 is part of — a switch arm whose `break` it skips, so the arms stop
// linearizing (ido), or a recovered switch's bounds branch that cannot annul its slot (KMC). The
// rewrite holds only while every word means what its bytes say, so it is made only when:
//   - the two words are the same instruction with the same relocation — text alone cannot tell
//     `lui at,0x0` against one symbol from the same text against another;
//   - T-4 is not the slot itself (T = branch+8, a slot that skips only itself: nothing to share);
//   - T-4 and T are both in the function, and T-4 is no transfer's delay slot — a slot runs only
//     after its own transfer, so falling into one from T-8's side is not what its bytes say;
//   - the slot completes no `%lo`. Its `%hi` is a register each path loads for itself (`lui v1;
//     b T; lw v1,%lo(g)(v1)` against `lui v1; …; lw v1,%lo(g)(v1); T:`), and retargeted, the one
//     copy at T-4 reads that register at a join, where it is the block parameter and not the half:
//     the high/low fold would refuse a function the kept slot lifts. Exact either way, so the
//     shape keeps its slot rather than trade a lift for a decline.
// A branch landing on the slot refuses below, rewrite or not; a recovered jump-table arm landing on
// a freed slot refuses in `lift`, where the tables exist.
//
// Refuses, by name, every shape that placement cannot model. A nullified slot read as an ordinary
// always-executed one is not a cosmetic error: `absi` would return `-x` for every `x >= 0`, and a
// store in such a slot would be performed on a path that never performs it. That is C which
// compiles and is wrong — strictly worse than the decline it would replace.
function normaliseBranchLikely(
  name: string,
  instrs: Instr[],
  startAddr: number,
  relocOf: (ins: Instr) => DisasmReloc | null,
  options: LiftOptions = {},
): { likely: Set<number>; freed: Set<number> } {
  const likely = instrs.filter((ins) => ins.mnemonic in LIKELY_BASE);
  const uncond = instrs.filter(isUncond);
  if (likely.length === 0 && uncond.length === 0) {
    return { likely: new Set(), freed: new Set() };
  }
  const refusal = (ins: Instr, why: string) =>
    new FrontendUnsupportedError(
      `cannot lift '${name}': branch-likely '${ins.mnemonic}' at 0x${ins.addr.toString(16)} — ${why}`,
    );
  // Every address this function branches to, the likely branches' own targets included: one that
  // jumps to its OWN slot is the same hazard as some other branch landing there. A recovered jump
  // table's arms are not in here — they do not exist until `recoverMipsJumpTables` has run, so
  // `lift` checks them against the slot addresses this returns.
  const targets = new Set(instrs.map((ins) => ins.target).filter((t): t is number => t !== undefined));
  // BY ADDRESS, never by array position: reading a branch's array NEIGHBOUR as its delay slot puts
  // an arm the function always runs onto the taken edge of a branch that never guarded it, which is
  // C that compiles and is wrong. The two readings agree only while the list has a word per
  // address, which is what `parseDisasm` guarantees by refusing a listing it cannot account for.
  const at = new Map(instrs.map((ins) => [ins.addr, ins]));
  const hex = (a: number) => `0x${a.toString(16)}`;
  const rewritten = new Set<number>();
  const freed = new Set<number>();
  // The words as listed, before any slot below is emptied.
  const listed = new Map(at);
  // `br T; S` → `br T-4; nop` when S is the word at T-4, stolen; true when it did.
  const unsteal = (br: Instr, slot: Instr): boolean => {
    const target = br.target!;
    const stolen = at.get(target - 4);
    const beforeStolen = at.get(target - 8);
    if (
      target === br.addr + 8 ||
      stolen === undefined ||
      !at.has(target) ||
      (beforeStolen !== undefined && isControlTransfer(beforeStolen)) ||
      !sameWord(slot, stolen, relocOf) ||
      relocOf(slot)?.type === 'R_MIPS_LO16'
    ) {
      return false;
    }
    br.target = target - 4;
    // The emptied slot is a fresh `nop`: the old word's relocation must not ride along with it.
    const nop: Instr = { addr: slot.addr, mnemonic: 'nop', ops: [] };
    instrs[instrs.indexOf(slot)] = nop;
    at.set(slot.addr, nop);
    freed.add(slot.addr);
    return true;
  };
  for (const br of likely) {
    const slot = at.get(br.addr + 4);
    const fallThrough = at.get(br.addr + 8);
    const prev = at.get(br.addr - 4);
    if (br.target === undefined) {
      throw refusal(br, 'the branch target is not a resolved address');
    }
    if (slot === undefined) {
      throw refusal(br, `the disassembly has no instruction at ${hex(br.addr + 4)} to be its delay slot`);
    }
    if (fallThrough === undefined) {
      throw refusal(br, `the disassembly has no instruction at ${hex(br.addr + 8)} for the not-taken edge to land on`);
    }
    if (prev === undefined && br.addr !== startAddr) {
      // WHAT PRECEDES IT DECIDES WHETHER IT MAY BE PLACED AT ALL, so an unreadable predecessor is
      // not a detail to shrug at: a likely branch sitting in some transfer's delay slot has no
      // block of its own to put a slot in. The function's own first word is the one address with
      // nothing before it, and that is read off the objdump HEADER — not off the first line
      // parsed, which is the same thing only when the listing spells that word.
      throw refusal(br, `the disassembly has no instruction at ${hex(br.addr - 4)}, so what precedes it is unknown`);
    }
    if (prev !== undefined && isControlTransfer(prev)) {
      throw refusal(br, `it sits in the delay slot of '${prev.mnemonic}', so its own slot has no block to live in`);
    }
    if (isControlTransfer(slot)) {
      throw refusal(
        br,
        `the delay slot is itself a control transfer ('${slot.mnemonic}'), which the ISA leaves undefined`,
      );
    }
    // The slot's block is entered ONLY by this branch's taken edge. Anything else arriving there
    // would run the slot with no branch conditioning it, and then take the branch's target.
    if (targets.has(slot.addr)) {
      throw refusal(br, 'another branch targets the delay slot, which would run it unconditioned');
    }
    br.mnemonic = LIKELY_BASE[br.mnemonic];
    if (!unsteal(br, slot)) {
      rewritten.add(br.addr);
    }
  }
  // AN UNCONDITIONAL `b`/`j` RUNS ITS SLOT ON ITS ONE EDGE ALONE, which is all the proof above asks
  // of the slot, and the same fill steals the target's first word into it (`b T; S` with S at T-4:
  // ido 1234, gcc 2.7.2 1075, KMC 51 in the splat corpus). Unretargeted, the copy is the `b`'s own
  // body and T-4 a separate block reaching T, so a join that the two share is split into one arm
  // per copy. Asked here only where nothing else depends on the slot: not a slot already empty, not
  // a `b` in some transfer's own delay slot, not a slot another branch lands on (entered there, the
  // word runs and the flow falls on to the `b`'s next word, not to T), and not a `j` relocated
  // against a symbol, whose printed target is a field rather than an address (it refuses below).
  for (const br of uncond) {
    const slot = at.get(br.addr + 4);
    const prev = at.get(br.addr - 4);
    const reloc = br.mnemonic === 'j' ? relocOf(br) : null;
    if (
      br.target === undefined ||
      slot === undefined ||
      slot.mnemonic === 'nop' ||
      isControlTransfer(slot) ||
      targets.has(slot.addr) ||
      (prev === undefined ? br.addr !== startAddr : isControlTransfer(prev)) ||
      (reloc !== null && !reloc.sym.startsWith('.'))
    ) {
      continue;
    }
    // A `b` THAT JUMPS OVER EXACTLY THE ONE COPY (`b T; S; S; T:`, KMC `sw_void`, ido `mergeu16`)
    // would, retargeted, jump to its own next word: the two arms are each written out, and nothing
    // was stolen from T. That is a fact of the jump, so it is answered here.
    if (br.target - 4 === br.addr + 8) {
      continue;
    }
    // A COMMON TAIL OF TWO OR MORE WORDS is the question the asm leaves open: `sll; b T; sra`
    // against `sll; sra; T:` (ido `mergenarrow`) is one sign extension per arm, written out twice,
    // or a stolen `sra` whose arms the source merged — the same object either way. Retargeted, the
    // `<< 16` stays in each arm and the `>> 16` moves past the join; kept, each arm reads as the
    // one `(s16)` it is. Neither reading wins on the corpus (over the af/mp3/sbk2 splat functions
    // with this shape, retargeting shortens 19 lifts and lengthens 3, `func_80026D34` the
    // `mergenarrow` case), so the default retargets and the kept slot is the `/kept-slot` lift
    // variation the differ referees. A likely slot emptied above the `b` is no common tail; one
    // emptied before T still counts, as the word it was. A `nop` is no tail at all.
    const before = listed.get(br.target - 8);
    const tail =
      prev !== undefined && prev.mnemonic !== 'nop' && before !== undefined && sameWord(prev, before, relocOf);
    if (tail && options.keepTailSlots === true) {
      continue;
    }
    if (unsteal(br, slot) && tail) {
      options.onTailSlot?.();
    }
  }
  return { likely: rewritten, freed };
}

/** Two words are the same instruction: one spelling and one relocation (or none on either). */
function sameWord(a: Instr, b: Instr, relocOf: (ins: Instr) => DisasmReloc | null): boolean {
  if (a.mnemonic !== b.mnemonic || a.ops.join() !== b.ops.join() || a.target !== b.target) {
    return false;
  }
  const [ra, rb] = [relocOf(a), relocOf(b)];
  return ra === null || rb === null ? ra === rb : ra.type === rb.type && ra.sym === rb.sym && ra.addend === rb.addend;
}

// EVERY control transfer this frontend models has a delay slot — the word at `branch + 4`, which
// runs after it — and every conditional branch's not-taken edge lands on the word at `branch + 8`.
// `toBlocks` places both, so a listing that does not spell them refuses here rather than there:
// with the word missing, the slot would be taken from whatever came next and the not-taken edge
// would silently lose its successor. A branch-LIKELY asks the same two questions in its own words,
// before the rewrite, because for it they decide conditional execution rather than placement.
function checkDelaySlots(name: string, instrs: Instr[]): void {
  const at = new Set(instrs.map((ins) => ins.addr));
  const hex = (a: number) => `0x${a.toString(16)}`;
  for (const ins of instrs) {
    if (!isXfer(ins)) {
      continue;
    }
    if (!at.has(ins.addr + 4)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${ins.mnemonic}' at ${hex(ins.addr)} — the disassembly has no ` +
          `instruction at ${hex(ins.addr + 4)} to be its delay slot`,
      );
    }
    if (isCond(ins) && !at.has(ins.addr + 8)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': '${ins.mnemonic}' at ${hex(ins.addr)} — the disassembly has no ` +
          `instruction at ${hex(ins.addr + 8)} for the not-taken edge to land on`,
      );
    }
  }
}

/** THE `mult`/`multu`s WHOSE TWO WORDS ARE BOTH READ — a `mflo` and a `mfhi` of the same product,
 *  in its own block, before anything else writes hi/lo (a multiply, a divide, `mthi`/`mtlo`) or a
 *  call destroys them. Such a product is one 64-bit value (`(s64)a * (s64)b`); one whose `mfhi` is
 *  read alone is the high word of a magic division (`mulh`), and one whose `mflo` is read alone a
 *  word product. Block-local as the multiply state is: every compiler measured reads both words in
 *  the multiply's own block (KMC's `mult a0,a0; mfhi a0; mflo a1`, IDO's `mult; mflo; mfhi`). */
function wideningProducts(blocks: readonly MipsBlock[], preds: readonly (readonly number[])[]): Set<Instr> {
  const out = new Set<Instr>();
  blocks.forEach((b, bi) => {
    const seq = [...b.body, ...(b.delay ? [b.delay] : [])];
    // A `mult` in a conditional branch's delay slot runs on both edges, and GCC reads its words in
    // the fall-through (sbk2's `beqz v0,…; mult a0,a0` then `mfhi a0; mflo a1`). The reads count
    // when the next block is that fall-through and is entered from this block alone, so nothing
    // else can reach its `mf*` with another hi/lo (`carriedProduct` hands the product on).
    const next = blocks[bi + 1];
    const fallsInto =
      b.delay !== null &&
      next !== undefined &&
      next.startAddr === b.delay.addr + 4 &&
      preds[bi + 1].every((p) => p === bi)
        ? [...next.body, ...(next.delay ? [next.delay] : [])]
        : [];
    seq.forEach((ins, k) => {
      if (ins.mnemonic !== 'mult' && ins.mnemonic !== 'multu') {
        return;
      }
      const read = new Set<string>();
      for (const next of [...seq.slice(k + 1), ...(ins === b.delay ? fallsInto : [])]) {
        if (next.mnemonic === 'mflo' || next.mnemonic === 'mfhi') {
          read.add(next.mnemonic);
        } else if (/^(mult|multu|div|divu|mthi|mtlo)$/.test(next.mnemonic) || isCallInstr(next)) {
          break;
        }
      }
      if (read.size === 2) {
        out.add(ins);
      }
    });
  });
  return out;
}

/** WHETHER THE RETURN ENDING BLOCK `bi` MAY HAND BACK A 64-BIT PAIR, read off the asm: O32 returns
 *  one in v0:v1, the low word in v1, and v1 is also ordinary scratch, so the question is what each
 *  write of v1 that reaches the return was made for. Two answers say "the low word":
 *
 *  - NOTHING IN THE FUNCTION READS IT, on any path from it. An optimising compiler computes no
 *    dead value, so a write no instruction reads is one the caller reads (`lw v0,16(sp);
 *    lw v1,20(sp)` for `return e;`, `mflo v1` for a product). A loop's induction update is read
 *    round the back edge, and a value one arm of a branch reads is read, so neither counts.
 *  - IT IS AN `addu`/`addiu` WHOSE SUM IS COMPARED, unsigned, against what it added: the carry out
 *    of a 64-bit add's low word into its high one (`addu v1,a3,a0; sltu t,v1,a0`, `addiu v1,a1,5;
 *    sltiu t,v1,5`). A pointer bound check compares the sum against something else (`addu v1,a1,a0;
 *    sltu v0,v0,v1`). A function that computes a carry and returns only the high word is declined
 *    with the pairs — loud, and the price of one rule.
 *  - IT IS A COPY OF A REGISTER THAT STILL HOLDS THE SAME VALUE wherever v1 is read: the reads
 *    could have named the source, so the copy is made for the caller (`move v1,a3; jr ra;
 *    sw v1,4(a0)` for `*p = x; return x;`). A copy made because its source is about to be
 *    overwritten (a swap, a pointer bumped after its old value is kept), or read past a join, is
 *    scratch.
 *
 *  A call ends a path either way: it destroys v1 (`clobberedByCall`), and its delay slot runs
 *  before it. The entry ends the backward walk, since what v1 held there is no value this
 *  function computed. */
function v1MayHoldLowWord(blocks: readonly MipsBlock[], preds: readonly (readonly number[])[], bi: number): boolean {
  const readsV1 = (ins: Instr) => {
    const dest = writtenReg(ins) !== null && writtenReg(ins) === ins.ops[0];
    return ins.ops.some((o, k) => !(dest && k === 0) && (o === 'v1' || /\(v1\)$/.test(o)));
  };
  // Each block in execution order: a call's delay slot runs before the call.
  const runs = blocks.map((b) => {
    const seq = [...b.body, ...(b.branch ? [b.branch] : []), ...(b.delay ? [b.delay] : [])];
    for (let k = 0; k + 1 < seq.length; k++) {
      if (isCallInstr(seq[k])) {
        [seq[k], seq[k + 1]] = [seq[k + 1], seq[k]];
        k++;
      }
    }
    return seq;
  });
  const succs = blocks.map((): number[] => []);
  preds.forEach((ps, to) => ps.forEach((from) => succs[from].push(to)));
  // What follows the write at `runs[at][k]` on every path, up to a call or the next write of v1:
  // the instructions that read it, and whether register `src` is written meanwhile.
  const after = (at: number, k: number, src: string | undefined) => {
    const readers: Instr[] = [];
    let srcWritten = false;
    const seen = new Set<number>();
    const from = (blk: number, start: number) => {
      for (const ins of runs[blk].slice(start)) {
        if (readsV1(ins)) {
          readers.push(ins);
        }
        if (isCallInstr(ins) || writtenReg(ins) === 'v1') {
          return;
        }
        srcWritten ||= src !== undefined && writtenReg(ins) === src;
      }
      for (const n of succs[blk]) {
        if (!seen.has(n)) {
          seen.add(n);
          from(n, 0);
        }
      }
    };
    from(at, k + 1);
    return { readers, srcWritten };
  };
  const lowWord = (at: number, k: number): boolean => {
    const ins = runs[at][k];
    const [, x, y] = ins.ops;
    // A register copy's source, unless that is zero (a constant).
    const copied = copiedReg(ins);
    const src = copied === undefined || isZero(copied) ? undefined : copied;
    const { readers, srcWritten } = after(at, k, src);
    // The carry compares the sum against what was added: `sltu t,v1,X` for `addu v1,X,Y` (either
    // addend other than v1 itself), `sltiu t,v1,k` for `addiu v1,X,k`.
    const carries = (r: Instr) =>
      r.ops[1] === 'v1' &&
      ((ins.mnemonic === 'addu' && r.mnemonic === 'sltu' && r.ops[2] !== 'v1' && [x, y].includes(r.ops[2])) ||
        (ins.mnemonic === 'addiu' &&
          r.mnemonic === 'sltiu' &&
          gasIntLiteral(r.ops[2] ?? '') !== null &&
          gasIntLiteral(r.ops[2] ?? '') === gasIntLiteral(y ?? '')));
    // A copy is judged only where its every read follows it in its own block: a read past a join
    // is where a compiler coalesces each arm's value into one register (`addu v1,a1,zero` on one
    // arm, `ori v1,a1,0xe000` on the other), which is scratch.
    const local = readers.every((r) => runs[at].indexOf(r) > k);
    return readers.length === 0 || readers.some(carries) || (src !== undefined && !srcWritten && local);
  };
  // Every write of v1 that reaches the end of `bi`, walking back.
  const seen = new Set<number>();
  const back = (at: number, end: number): boolean => {
    for (let k = end - 1; k >= 0; k--) {
      const ins = runs[at][k];
      if (isCallInstr(ins)) {
        return false;
      }
      if (writtenReg(ins) === 'v1') {
        return lowWord(at, k);
      }
    }
    return preds[at].some((p) => !seen.has(p) && (seen.add(p), back(p, runs[p].length)));
  };
  return back(bi, runs[bi].length);
}

/** THE FRAME DEPTH AT EACH INSTRUCTION: how many bytes below the `sp` the function was entered
 *  with it runs, so an `off(sp)` it makes names entry-relative byte `off - depth`. Exact or absent —
 *  null wherever one number per instruction is not proven, and every reader then keeps its refusal.
 *
 *  Proven for the frame every compiler here builds: at most one `addiu sp,sp,-N`, in the entry
 *  block (anywhere in it, IDO's leaves load before they push), and `addiu sp,sp,N` only in a block
 *  that returns, after which the block runs at depth 0. The entry runs from depth 0 and every other
 *  block from N, which holds because the entry runs once and every other block is reached through
 *  it. Refused: any other write to `sp`, a second push, a push outside the entry or in an entry a
 *  branch re-enters (the preheader's case), a pop of another size or in a block that does not
 *  return. */
function frameDepths(blocks: readonly MipsBlock[], entryReentered: boolean): ReadonlyMap<Instr, number> | null {
  const depths = new Map<Instr, number>();
  const adjust = (ins: Instr): number | null | undefined => {
    if (!isStackPtr(writtenReg(ins) ?? '')) {
      return undefined; // leaves sp alone
    }
    const by = gasIntLiteral(ins.ops[2] ?? '');
    return (ins.mnemonic === 'addiu' || ins.mnemonic === 'addi') && isStackPtr(ins.ops[1] ?? '') && by !== null
      ? by
      : null;
  };
  const pushes = blocks.flatMap((b) => [...b.body, ...(b.delay ? [b.delay] : [])]).filter((i) => (adjust(i) ?? 0) < 0);
  if (pushes.length > 1) {
    return null;
  }
  const size = pushes.length === 1 ? -adjust(pushes[0])! : 0;
  for (const [bi, b] of blocks.entries()) {
    let depth = bi === 0 ? 0 : size;
    for (const ins of [...b.body, ...(b.delay ? [b.delay] : [])]) {
      depths.set(ins, depth);
      const by = adjust(ins);
      if (by === undefined) {
        continue;
      }
      if (by === null) {
        return null;
      }
      if (by < 0 && (bi !== 0 || entryReentered || depth !== 0)) {
        return null;
      }
      if (by > 0 && (by !== depth || b.branch === null || !isReturn(b.branch))) {
        return null;
      }
      depth -= by;
    }
  }
  return depths;
}

/** What the return proof knows at one point: which registers hold the caller's return address on
 *  every path (`regs`, `ra` among them while it is untouched), the instruction that last wrote
 *  something else into `ra` on some path (`lost`), the entry-`sp` offset of the word it was saved
 *  in (`slot`), and `sp`'s signed offset from its entry value (`depth`, -24 after `addiu sp,sp,-24`;
 *  the opposite sign to `frameDepths`' positive depth), each null where unknown. */
interface RaState {
  readonly regs: ReadonlySet<string>;
  readonly lost: Instr | null;
  readonly slot: number | null;
  readonly depth: number | null;
}

/** Bytes a store mnemonic writes. Only the stores the lowering models (`emitStore`, and the FPU's
 *  `swc1`/`sdc1`, which `emitFpMemory` lowers through `sp` as a callee-saved FPR's save or refuses)
 *  are named; the proof treats any other instruction that writes no register and addresses memory
 *  through `sp` (`swl`/`swr`, `sc`, `sd`, all refused earlier by `opaqueDest`'s `storeClass`) as a
 *  store of unknown bytes, which overwrites the save word. */
const STORE_BYTES: Readonly<Record<string, [before: number, width: number]>> = {
  sb: [0, 1],
  sh: [0, 2],
  sw: [0, 4],
  swc1: [0, 4],
  sdc1: [0, 8],
};

/** Whether `r` is one of the target's `kernelRegs` (O32's `k0`/`k1`), in any spelling. */
const isKernelReg = (kernelRegs: readonly string[], r: string) =>
  kernelRegs.includes(r === '$26' ? 'k0' : r === '$27' ? 'k1' : r.replace(/^\$/, ''));

/** EVERY `jr ra` OF THIS FUNCTION JUMPS TO THE CALLER'S RETURN ADDRESS, or the lift declines — the
 *  MIPS half of what `refuseReturnsNotThroughCallersLr` asks of Thumb (frontend/thumb.ts).
 *
 *  `jr ra` reads as a return from its operand alone, and it is one only where `ra` holds the address
 *  this function was called with. It reads `ra` when it runs, before its delay slot. A forward
 *  dataflow over the blocks tracks where that address is:
 *    • `ra` holds it at entry; a call (`jal`) writes `ra`, runs its delay slot, and only then
 *      destroys every register O32 lets a callee destroy (and its home area), so a slot's write is
 *      exposed to the callee; a slot that writes `ra` refuses, since the callee then returns
 *      somewhere other than the code after the call; a copy (`move`, `addu`/`or` with `zero`)
 *      carries it on; any other write to a register — `lw ra,0(a0)`, `addiu ra,ra,8`, `lui ra` —
 *      loses it;
 *    • a `sw` of a register holding it through `sp` puts it in that word, named by its offset from
 *      the entry `sp` (this walk follows `addiu sp,sp,N`; any other write to `sp` makes the depth
 *      unknown), and a `lw` from that word copies it back out. Any other store reaching those bytes,
 *      a store through `sp` at an unknown depth or of unknown width (`STORE_BYTES`), and a call whose
 *      home area (`[sp, sp+16)` at the call) holds the word overwrite it.
 *  Paths meet by agreement: a register or the word holds the address only if it does on every path
 *  in, and a depth the paths disagree on is unknown.
 *
 *  So `move ra,a1; jr ra`, `lw ra,0(a0)`, `addiu ra,ra,8`, `lui ra,0x8000`, a `move ra` on one path
 *  only, and a `jal` whose `ra` nothing reloaded all decline, where every compiler's `sw ra,N(sp)` …
 *  `lw ra,N(sp)` and a leaf that never names `ra` are returns. A reload from a word another
 *  register was saved in already refuses (`emitLoad`). No compiler emits a violation; hand-written
 *  asm can, and it would otherwise lift as a C `return`. A tail call (`j` to another function) and an indirect
 *  `jr` already refuse in `lift`, so `jr ra` is the only exit asked.
 *
 *  A copy into a kernel register (`kernelRegs`, O32's `k0`/`k1`) holds nothing: an exception handler
 *  may overwrite it at any instruction, so `move k0,ra` … `move ra,k0` declines.
 *
 *  NOT ASKED: a store through a register holding a frame address is not traced to the save word.
 *  A compiler addresses that word only through `sp`. */
function refuseReturnsNotThroughCallersRa(
  name: string,
  blocks: readonly MipsBlock[],
  succIdx: readonly number[][],
  callerSaved: readonly string[],
  kernelRegs: readonly string[],
): void {
  const canon = (r: string) => (r === '$ra' || r === '$31' ? 'ra' : r);
  const join = (a: RaState, b: RaState): RaState => {
    const regs = new Set([...a.regs].filter((r) => b.regs.has(r)));
    const depth = a.depth !== null && a.depth === b.depth ? a.depth : null;
    return {
      regs,
      lost: regs.has('ra') ? null : ((a.regs.has('ra') ? null : a.lost) ?? (b.regs.has('ra') ? null : b.lost)),
      slot: depth !== null && a.slot !== null && a.slot === b.slot ? a.slot : null,
      depth,
    };
  };
  const same = (a: RaState, b: RaState) =>
    a.lost === b.lost &&
    a.slot === b.slot &&
    a.depth === b.depth &&
    a.regs.size === b.regs.size &&
    [...a.regs].every((r) => b.regs.has(r));

  const run = (bi: number, inState: RaState): RaState => {
    const regs = new Set(inState.regs);
    let { lost, slot, depth } = inState;
    const b = blocks[bi];
    const step = (ins: Instr): void => {
      const mn = ins.mnemonic;
      if (mn === 'jr' && canon(ins.ops[0] ?? '') === 'ra' && !regs.has('ra')) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the 'jr ra' at 0x${ins.addr.toString(16)} may not return through the caller's ` +
            `return address — ` +
            (lost === null
              ? `ra does not hold it on some path`
              : `on some path the '${lost.mnemonic}' at 0x${lost.addr.toString(16)} wrote ra, and no reload from ` +
                `the word it was saved in put it back`),
        );
      }
      const store = STORE_BYTES[mn];
      if (store !== undefined) {
        const mem = ins.ops[1] ?? '';
        if (mem.includes('(') && isStackPtr(parseMem(mem).base)) {
          const at = depth === null ? null : parseMem(mem).off + depth;
          if (mn === 'sw' && at !== null && regs.has(canon(ins.ops[0]))) {
            slot = at;
          } else if (at === null || (slot !== null && at - store[0] < slot + 4 && at - store[0] + store[1] > slot)) {
            slot = null;
          }
        }
        return;
      }
      const w = writtenReg(ins);
      if (w === null) {
        // an FPU load through `sp` writes an FPU register and no memory (a callee-saved FPR's restore)
        if (!/^l[wd]c1$/.test(mn) && ins.ops.some((op) => op.includes('(') && isStackPtr(parseMem(op).base))) {
          slot = null;
        }
        return;
      }
      const dest = canon(w);
      const mem = ins.ops[1] ?? '';
      const reload =
        mn === 'lw' &&
        slot !== null &&
        depth !== null &&
        mem.includes('(') &&
        isStackPtr(parseMem(mem).base) &&
        parseMem(mem).off + depth === slot;
      const copy = copiedReg(ins);
      const holds = !isKernelReg(kernelRegs, dest) && (reload || (copy !== undefined && regs.has(canon(copy))));
      if (isStackPtr(dest)) {
        depth =
          depth !== null &&
          /^addiu?$/.test(mn) &&
          isStackPtr(ins.ops[1] ?? '') &&
          gasIntLiteral(ins.ops[2] ?? '') !== null
            ? depth + gasIntLiteral(ins.ops[2] ?? '')!
            : null;
      }
      if (holds) {
        regs.add(dest);
      } else {
        regs.delete(dest);
        if (dest === 'ra') {
          lost = ins;
        }
      }
      if (dest === 'ra' && holds) {
        lost = null;
      }
    };
    // A call links `ra`, runs its delay slot, then enters the callee (the doc above). The lowering
    // refuses a `jal` whose slot is not the next word of its block, and every other linking transfer
    // before `toBlocks`, so this walk only asserts it.
    const seq = [...b.body, ...(b.branch ? [b.branch] : []), ...(b.delay ? [b.delay] : [])];
    for (let k = 0; k < seq.length; k++) {
      const call = seq[k];
      if (!isCallInstr(call)) {
        step(call);
        continue;
      }
      regs.delete('ra');
      lost = call;
      const delay = seq[k + 1];
      if (delay?.addr !== call.addr + 4) {
        throw new Error(
          `internal: the '${call.mnemonic}' at 0x${call.addr.toString(16)} in '${name}' reached the return proof ` +
            `without its delay slot as the next instruction of its block, which the lowering's fill loop refuses`,
        );
      }
      const w = writtenReg(delay);
      if (w !== null && canon(w) === 'ra') {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the '${delay.mnemonic}' at 0x${delay.addr.toString(16)} in the delay slot of the ` +
            `'${call.mnemonic}' at 0x${call.addr.toString(16)} writes ra, so the callee may not return through the ` +
            `caller's return address to the code after the call`,
        );
      }
      step(delay);
      k++;
      for (const r of callerSaved) {
        regs.delete(r);
      }
      if (slot !== null && (depth === null || (slot >= depth && slot < depth + STACK_ARGS_AT))) {
        slot = null;
      }
    }
    return { regs, lost, slot, depth };
  };

  if (blocks.length === 0) {
    return;
  }
  const into: Array<RaState | undefined> = blocks.map(() => undefined);
  into[0] = { regs: new Set(['ra']), lost: null, slot: null, depth: 0 };
  const work = [0];
  while (work.length) {
    const bi = work.pop()!;
    const out = run(bi, into[bi]!);
    for (const s of succIdx[bi]) {
      const prev = into[s];
      const next = prev === undefined ? out : join(prev, out);
      if (prev === undefined || !same(prev, next)) {
        into[s] = next;
        work.push(s);
      }
    }
  }
}

// Split the instruction stream into basic blocks. Delay slots are consumed into their
// branching block; leaders are the entry, every branch target, and each conditional branch's
// fall-through. A branch-LIKELY's slot is not consumed — it becomes its own block (see
// `normaliseBranchLikely`). Unreachable trailing blocks (padding `nop`s) are dropped.
function toBlocks(
  instrs: Instr[],
  jts: Map<number, MipsJT>,
  likelyAddrs: Set<number>,
): { blocks: MipsBlock[]; succAddrs: Map<MipsBlock, number[]> } {
  // BY ADDRESS, never by array position — the placement rule is the same one `normaliseBranchLikely`
  // states, and `checkDelaySlots` has already refused every transfer whose words are not there.
  const at = new Map(instrs.map((ins) => [ins.addr, ins]));
  const consumed = new Set<number>();
  for (const ins of instrs) {
    if (isXfer(ins) && !likelyAddrs.has(ins.addr)) {
      consumed.add(ins.addr + 4);
    }
  }

  const leaders = new Set<number>(instrs.length ? [instrs[0].addr] : []);
  for (const ins of instrs) {
    if ((isCond(ins) || isUncond(ins)) && ins.target !== undefined) {
      leaders.add(ins.target);
    }
    if (isCond(ins)) {
      leaders.add(ins.addr + 8);
    } // fall-through: past the branch and its slot
    if (likelyAddrs.has(ins.addr)) {
      leaders.add(ins.addr + 4);
    } // the nullified slot's own block
  }
  // A recovered jump table makes its case + default targets leaders (the bounds block's `switch_br`
  // successors); the dispatch block then becomes unreachable and is pruned below.
  for (const jt of jts.values()) {
    for (const a of jt.caseAddrs) {
      leaders.add(a);
    }
    leaders.add(jt.defaultAddr);
  }

  const blocks: MipsBlock[] = [];
  // Where a nullified slot's block goes once the slot has run: its branch's target.
  const slotGoto = new Map<number, number>();
  let cur: MipsBlock | null = null;
  for (const ins of instrs) {
    if (consumed.has(ins.addr)) {
      continue;
    } // delay slot: handled with its branch
    if (cur === null || leaders.has(ins.addr)) {
      cur = { startAddr: ins.addr, body: [], branch: null, delay: null, delayAnnulled: false };
      blocks.push(cur);
    }
    if (isXfer(ins)) {
      cur.branch = ins;
      if (likelyAddrs.has(ins.addr)) {
        cur.delayAnnulled = true;
        slotGoto.set(ins.addr + 4, ins.target!);
      } else {
        cur.delay = at.get(ins.addr + 4) ?? null;
      }
      cur = null;
    } else {
      cur.body.push(ins);
    }
  }

  // Successor addresses per block (before reachability pruning).
  const succAddrs = new Map<MipsBlock, number[]>();
  for (const b of blocks) {
    const goto = slotGoto.get(b.startAddr);
    if (goto !== undefined) {
      succAddrs.set(b, [goto]);
      continue;
    } // a nullified slot's block: run the slot, then take the branch
    const br = b.branch;
    const jt = br ? jts.get(br.addr) : undefined;
    if (jt) {
      succAddrs.set(b, [...jt.caseAddrs, jt.defaultAddr]);
      continue;
    } // switch_br dispatcher
    if (!br) {
      const lastBody = b.body[b.body.length - 1];
      succAddrs.set(b, lastBody ? [lastBody.addr + 4] : []); // fall into next block
    } else if (isReturn(br)) {
      succAddrs.set(b, []);
    } else if (isUncond(br)) {
      succAddrs.set(b, br.target !== undefined ? [br.target] : []);
    } else if (b.delayAnnulled) {
      // branch-likely: TAKEN runs the nullified slot's block, NOT-TAKEN skips straight past it
      succAddrs.set(b, [br.addr + 4, br.addr + 8]);
    } else {
      const fall = br.addr + 8; // past the branch and its delay slot
      succAddrs.set(b, br.target !== undefined ? [br.target, fall] : [fall]);
    }
  }

  // Keep only blocks reachable from the entry (drops trailing padding blocks).
  const byAddr = new Map(blocks.map((b) => [b.startAddr, b]));
  const reachable = new Set<MipsBlock>();
  const queue: MipsBlock[] = blocks.length ? [blocks[0]] : [];
  while (queue.length) {
    const b = queue.pop()!;
    if (reachable.has(b)) {
      continue;
    }
    reachable.add(b);
    for (const a of succAddrs.get(b)!) {
      const nb = byAddr.get(a);
      if (nb) {
        queue.push(nb);
      }
    }
  }
  return { blocks: blocks.filter((b) => reachable.has(b)), succAddrs };
}

/** Lift disassembled MIPS text → an L1 Fn with block-argument SSA. `prototypes` declares each
 *  callee's arity (`frontend/call-plan.ts`).
 *
 *  AT MOST TWICE, as on Thumb (`frontend/frame-objects.ts` `liftWithRelift`): where the frame-object audit answers
 *  that a callee may write the local area without bound, or that nothing escapes and the per-object
 *  model does not describe it, it asks for the area kept as one object, and the second lift's audit
 *  judges it so and refuses rather than asking again. */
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
  return liftReadingArgumentPairs((argumentPairs, onArgumentPair) =>
    liftWithRelift(name, (oneObject) =>
      liftOnce(name, asm, target, prototypes, asmData, symbols, context, oneObject, options, {
        argumentPairs,
        onArgumentPair,
      }),
    ),
  );
}

function liftOnce(
  name: string,
  asm: string,
  target: TargetDescription,
  prototypes: Prototypes,
  asmData: AsmData | undefined,
  symbols: SymbolMap | undefined,
  context: ContextGlobals | undefined,
  oneObject: FrameRange | undefined,
  options: LiftOptions,
  pairing: ArgumentPairing,
): Fn | FrameObjectRelift {
  // Two input dialects reach this frontend: `objdump -d` text (IDO/KMC — no compiler-emitted asm),
  // and Splat-disassembled `.s` (pmret-style N64 projects). Splat is normalised to the SAME
  // DisasmInstr[] shape (frontend/splat.ts) so everything below is dialect-agnostic.
  const splat = isSplatMips(asm);
  if (!splat) {
    assertInputFormat('mips', 'objdump', asm);
  }
  // ONE function only — an absent symbol declines loud (either dialect's slicer enforces this).
  const sliced = splat ? asm : sliceSymbol(asm, name);
  const instrs = splat ? parseSplatMips(asm, name, options.asmIncludes) : parseDisasm(sliced);
  // a Splat file's own read-only float entries, which only the literal reader reads (`rodataLiteral`)
  const splatFloats = splat ? splatReadOnlyFloats(asm, name, options.asmIncludes) : undefined;
  if (instrs.length === 0) {
    throw new FrontendUnsupportedError(`cannot lift '${name}': no instructions found in the input text`);
  }
  // $30 has two names, and everything below keys a register by its spelling.
  unifyRegisterSpellings(instrs, O32_REGISTER_ALIASES);
  // Headerless input — a raw fragment, and every Splat listing — says where the function starts
  // only by its first line.
  const startAddr = (splat ? undefined : symbolStart(sliced)) ?? instrs[0].addr;
  // An FP condition-code branch this frontend cannot read — one naming a MIPS IV condition code, or
  // any on a target with no FPU homes — is a DIFFERENT gap from a branch-likely, and saying so is
  // what lets each be worked on alone. Asked FIRST, before the likely rewrite, so that a function
  // carrying both reports the FP gap rather than whatever the likely placement says about it.
  for (const ins of instrs) {
    const plain = LIKELY_BASE[ins.mnemonic] ?? ins.mnemonic;
    if (isFpCondBranch(ins.mnemonic) && !(target.fpu && plain in FP_COND_BRANCH && ins.ops.length === 1)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': floating-point condition-code branch '${ins.mnemonic}' at 0x${ins.addr.toString(16)} ` +
          '— only the one condition code a `c.cond` sets, named by the target alone, is modelled',
      );
    }
  }
  // BRANCH-LIKELY is rewritten to its ordinary branch FIRST, so everything downstream — jump-table
  // recovery's block-boundary walk included — sees one branch vocabulary. What stays special is the
  // slot, and `toBlocks` is where that is placed.
  // A word's relocation is on the word in Splat text, and in the object's table for objdump.
  const relocOf = (ins: Instr): DisasmReloc | null =>
    splat ? (ins.reloc ?? null) : asmData ? textRelocAt(asmData, ins.addr) : null;
  const { likely: likelyAddrs, freed: freedSlots } = normaliseBranchLikely(name, instrs, startAddr, relocOf, options);
  // Regime B: recover jump tables from the `jr`-dispatch idiom + the AsmData table. A recovered
  // dispatch's `jr` is subsumed into a `switch_br` (emitted from its bounds block), so it is
  // exempted from the loud-fail below; an UNrecovered `jr <non-ra>` still fails loud.
  const jts = asmData ? recoverMipsJumpTables(instrs, asmData, likelyAddrs) : new Map<number, MipsJT>();
  const recoveredJr = new Set([...jts.values()].map((j) => j.jrAddr));
  // THE WAYS A RECOVERED TABLE MEETS A LIKELY SLOT, none of which `normaliseBranchLikely` can see:
  // the table does not exist while it runs. (1) The dispatch's bounds branch emits a `switch_br`,
  // which runs its delay slot unconditionally — a nullified slot is not that. KMC writes this
  // bounds branch as `beqzl at,DEF` with DEF's first word in the slot (`sw_h3`..`sw_h5`), and that
  // one was retargeted to an ordinary branch before it got here; a slot that is NOT the default's
  // stolen word still refuses. (2) An arm of the table lands ON a nullified slot, which would run
  // the slot with no branch conditioning it and then jump to that branch's target: `case 1:` would
  // take the taken arm's value where the hardware runs the slot and falls on through. (3) An arm
  // lands on a slot the rewrite EMPTIED, a likely branch's or a `b`/`j`'s, which would run the
  // `nop` where the hardware runs the word it replaced. (2) and (3) have never been seen in the
  // corpus; refuse rather than answer any of them wrong.
  const jtArms = new Set([...jts.values()].flatMap((jt) => [...jt.caseAddrs, jt.defaultAddr]));
  for (const addr of freedSlots) {
    if (jtArms.has(addr)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': a recovered switch arm lands on the delay slot at 0x${addr.toString(16)}, ` +
          'which the stolen-slot rewrite of a branch-likely or `b`/`j` emptied',
      );
    }
  }
  for (const addr of likelyAddrs) {
    if (jts.has(addr)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': branch-likely at 0x${addr.toString(16)} — a recovered switch's bounds branch cannot annul its delay slot`,
      );
    }
    if (jtArms.has(addr + 4)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': branch-likely at 0x${addr.toString(16)} — a recovered switch arm lands on its delay slot, which would run it unconditioned`,
      );
    }
  }
  // Carry the object's relocations on the instructions they fill (objdump dialect only — Splat
  // text spells the halves and writes its own records). Runs AFTER jump-table recovery, so that
  // reads `.text` relocs pristine and a recovered table base is decided before any of this.
  if (!splat && asmData) {
    attachMipsRelocs(name, instrs, asmData, freedSlots);
  }
  // TRUSTWORTHINESS: fail LOUD on a control transfer this frontend cannot model — the `opaque`
  // path cannot catch these (implicit or no register destination). A `jr` to anything but `ra` (jump
  // table / computed goto) is not a plain return. `jal` and `jalr` are lowered where their block is
  // filled (`lowerJal`).
  for (const ins of instrs) {
    // `jalr rs` calls through rs and links into ra (`lowerJal`); a link register named otherwise
    // writes it where nothing reads a return address
    if (ins.mnemonic === 'jalr' && !(ins.ops.length === 1 || (ins.ops.length === 2 && ins.ops[0] === 'ra'))) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': 'jalr ${ins.ops.join(',')}' at 0x${ins.addr.toString(16)} links into ` +
          `${ins.ops[0]}, not ra — a call that leaves its return address elsewhere is not modelled`,
      );
    }
    // A `j` relocated against a symbol leaves this section's code for another function's, which is
    // a tail call; the target objdump prints is the field, not the address.
    if (ins.mnemonic === 'j' && ins.reloc !== undefined && !ins.reloc.sym.startsWith('.')) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': 'j' at 0x${ins.addr.toString(16)} jumps to '${ins.reloc.sym}' — a tail call into ` +
          'another function is not modelled',
      );
    }
    if (ins.mnemonic === 'jr' && ins.ops[0] !== 'ra' && !recoveredJr.has(ins.addr)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': indirect jump 'jr ${ins.ops[0] ?? ''}' at 0x${ins.addr.toString(16)} — jump tables / tail calls not supported`,
      );
    }
    // CATCH-ALL (mirrors the PPC denylist): an unmodelled control-transfer mnemonic would otherwise
    // fall through to `emitOpaqueDest` and have its BRANCH silently dropped (no register dest for
    // the opaque guard to catch). `break` is a trap, not a branch.
    if (isControlTransfer(ins) && !isXfer(ins) && ins.mnemonic !== 'jal' && ins.mnemonic !== 'jalr') {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': unmodelled control transfer '${ins.mnemonic}' at 0x${ins.addr.toString(16)} ` +
          `— not a modelled branch form`,
      );
    }
  }
  checkDelaySlots(name, instrs);
  const { blocks, succAddrs } = toBlocks(instrs, jts, likelyAddrs);
  // `isReturn` reads every surviving non-`ra` `jr` as a return, which holds only while each
  // recovered dispatch's block is pruned (frontend/jump-table.ts).
  refuseReachableDispatch(name, blocks, recoveredJr, (m) => {
    throw new FrontendUnsupportedError(m);
  });
  // PREHEADER, as in frontend/ppc.ts: an entry that is a branch target gets an empty block ahead of
  // it, whose live-ins are the function's parameters. One word below the function, so it falls
  // through to it.
  const entryReentered = blocks.some((b) => succAddrs.get(b)!.includes(blocks[0].startAddr));
  if (entryReentered) {
    const ph: MipsBlock = {
      startAddr: blocks[0].startAddr - 4,
      body: [],
      branch: null,
      delay: null,
      delayAnnulled: false,
    };
    succAddrs.set(ph, [blocks[0].startAddr]);
    blocks.unshift(ph);
  }
  const idxOf = new Map(blocks.map((b, i) => [b.startAddr, i]));

  // CFG predecessors by block index.
  const preds: number[][] = blocks.map(() => []);
  blocks.forEach((b, i) => {
    for (const a of succAddrs.get(b)!) {
      const j = idxOf.get(a);
      if (j !== undefined) {
        preds[j].push(i);
      }
    }
  });

  /** This frontend's refusal, for the shared code that refuses on its behalf. */
  const fail: FrontendRefusal = (message) => {
    throw new FrontendUnsupportedError(message);
  };
  // O32 passes the words past a0..a3 on the stack, returns a word in v0, and returns every struct
  // and union through a hidden pointer in a0 (`aggregateReturn: 'memory'`). A 64-bit argument
  // travels in an even pair, high word first (a0:a1, a2:a3), and a 64-bit result comes back in
  // v0:v1, high word in v0 (`TargetDescription.pairWords`): the plan builds the pair from a
  // declaration or the runtime's table and splits the result (frontend/register-pair.ts). A call
  // through an argument register bounds no arity here: a leading float leaves a0 free.
  const calls = callDeclarations(
    name,
    target,
    prototypes,
    {
      pairs: true,
      memoryReturn: true,
      stackArgs: true,
      voidReturn: true,
      argRegisterBoundsArity: false,
      provesIndirectArity: true,
    },
    fail,
    () => ownDeclarationOf(name, prototypes, options.contextOwnProto),
    options.calleeBody,
    options.entryReadCalls,
    options.stackSized,
  );

  // THE SLOT MODEL CLAIMS ONE PARTITION, `ownedLocals` (`ownedFrame`, below): a def-less read of a
  // word this function provably owns is an uninitialised local, and any other def-less slot read
  // refuses (frontend/ssa.ts, LiveInModel) unless `emitLoad` places it. It declares no
  // `declaredLocals`, so no slot is stamped a declaration rank. A slot key is the RAW `sp@<off>`;
  // what the offset names is read through the frame depth (`frameDepths`, below): a word at or past
  // entry + 16 is incoming stack argument k, read and written as `@sarg<k>` (`incomingStackKey`;
  // O32's `<pentry offset="16">` in `mips32be.cspec`), and `[0,16)` at entry is the caller-owned
  // home of a0..a3, which is in neither range. A function that takes a frame address gets a local
  // area as well (`measureO32Frame`, `compilerBehaviors.o32LocalArea`), whose accesses are memory
  // through an `laddr` the shared frame-object audit proves, as on Thumb.
  //
  // THE REGISTER HALF of the live-in model IS claimed: a def-less read of a register O32 passes no
  // argument in, and that is scratch or the prologue saved (`prologueSavedRegs`), is an
  // uninitialised local (`registerLiveIns`, frontend/ssa.ts, as on Thumb and PPC). The saves are
  // measured HERE, before any block is lowered, because the builder evaluates the model once, at
  // its first use, while `saveSlots` below fills progressively. The function's own declaration
  // bounds the argument registers (`ownArgumentWordsOn`): KMC and gcc 2.7.2 home a local in a2/a3
  // past a two-parameter one.
  const fpWords = wordMoves(instrs);
  const wordPairs =
    target.fpu === undefined || target.capabilities.endianness !== 'big'
      ? new Map<Instr, 'first' | 'second'>()
      : doubleWordPairs(blocks, fpWords);
  // A precision the instructions state that the own declaration contradicts puts the function in
  // both (frontend/fpu.ts `declaredPrecision`): `float w(double x, float a){ return a + a; }` states
  // only single precision, and a function-wide single would type the declared double `float`. A
  // function stating none keeps its own reading (`movedInPrecision`).
  const ownFp = ownDeclarationOf(name, prototypes, options.contextOwnProto);
  // EACH CALL STATES THE PRECISIONS ITS CALLEE'S DECLARATION GIVES ITS FLOATS (frontend/call-plan.ts
  // `fpuPrecisions`), and destroys the caller-saved FPRs (`callFpAccess`).
  const callPrecisions = new Map(
    instrs.flatMap((ins) =>
      target.fpu !== undefined && isCallInstr(ins)
        ? [[ins, ins.mnemonic === 'jal' ? calls.fpuPrecisions(jalCallee(ins, splat) ?? '') : undefined] as const]
        : [],
    ),
  );
  const fpAccess = (ins: Instr): FpAccessOf =>
    callPrecisions.has(ins)
      ? callFpAccess(target.fpu!, callPrecisions.get(ins))
      : mipsFpAccess(ins, fpWords, wordPairs);
  const stated = movedInPrecision(
    fpPrecision(
      instrs.filter((ins) => statesPrecision(ins, fpWords) && !wordPairs.has(ins)),
      (m) =>
        FP_ARITH[m]?.width ??
        FP_CONVERT[m]?.width ??
        FP_COMPARE[m]?.width ??
        FP_MEMORY[m]?.width ??
        (FP_RESIZE[m] === undefined ? undefined : 'both'),
      [
        ...[...callPrecisions.values()].flatMap((c) => [
          ...(c?.args ?? []).map((a) => a.width),
          ...(c?.returns === undefined ? [] : [c.returns]),
        ]),
        // a double's two word loads state a double (`doubleWordPairs`)
        ...(wordPairs.size > 0 ? [64 as const] : []),
      ],
    ),
    instrs,
  );
  const fpType = stated?.kind === 'float' && stated.width !== null ? declaredPrecision(stated, ownFp) : stated;
  // A FUNCTION IN BOTH PRECISIONS IS TYPED VALUE BY VALUE: every MIPS FPU instruction names the
  // precision it reads and writes, so each float is typed by its own, an argument by the own
  // declaration or else by what reads it first, and a register the SSA builder mints a join for by
  // what it holds there (frontend/fpu.ts `precisionsAtEntry`). The ISA converts nothing implicitly:
  // a value read in the other precision refuses (`ofWidth`). The dataflow reads a call's delay slot
  // before the call, where it runs.
  const bodies = blocks.map((b) =>
    [...b.body, ...(b.delay ? [b.delay] : [])].map((ins, i, list) =>
      isCallInstr(ins) && list[i + 1]?.addr === ins.addr + 4
        ? list[i + 1]
        : i > 0 && isCallInstr(list[i - 1]) && ins.addr === list[i - 1].addr + 4
          ? list[i - 1]
          : ins,
    ),
  );
  const argPrecisions = new Map<string, 32 | 64>();
  if (target.fpu !== undefined && fpType === null) {
    const declared = declaredArgumentPrecisions(target.fpu, ownFp);
    for (const k of target.fpu.argRegs) {
      const read = argumentDemands(bodies, preds, k, fpAccess);
      if (read.size > 1) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the argument in ${k} is read as a single and as a double, which no compiled ` +
            'function does — not modelled',
        );
      }
      const w = declared.get(k) ?? [...read][0];
      if (w !== undefined) {
        argPrecisions.set(k, w);
      }
    }
  }
  const heldAtEntry =
    target.fpu === undefined || fpType !== null ? undefined : precisionsAtEntry(bodies, preds, argPrecisions, fpAccess);
  const mixed = heldAtEntry !== undefined;
  const savedRegs = prologueSavedRegs(
    [...blocks[0].body, ...(blocks[0].delay ? [blocks[0].delay] : [])],
    target,
    instrs,
  );
  // The frame half is measured further down (`ownedFrame`), once the frame depths are; a model the
  // builder asks for before that claims no frame, which only refuses more.
  let ownedFrameOf: (() => { from: number; to: number } | undefined) | undefined;
  const liveIns = registerLiveIns(
    target,
    savedRegs,
    options.contextOwnWords ?? ownArgumentWordsOn(name, prototypes[name], target),
    undefined,
    ownFpuArgumentBound(name, prototypes, options.contextOwnProto, target),
  );
  const ssa = makeSsaBuilder(
    name,
    blocks.length,
    preds,
    () => {
      const owned = ownedFrameOf?.();
      return {
        ...liveIns,
        saveSite: 'store in its entry block',
        ...(owned === undefined ? {} : { ownedLocals: owned }),
      };
    },
    (k, b) => {
      if (!isFpKey(k)) {
        return undefined;
      }
      const held = heldAtEntry?.[b].get(k);
      if (held === 'both') {
        return refuseJoinedPrecisions(name, k);
      }
      return held === 64 ? T.f64() : held === 32 ? T.f32() : (fpType ?? T.f32());
    },
    liveIns.globalRegs,
  );
  const { irBlocks, readVar, writeVar } = ssa;
  // Where the compiler put each block (ir/core.ts `AsmLayout`). A delay slot runs in its branch's
  // block, so it is part of the body; a branch-likely's slot is a block of its own already.
  ssa.fn.asmLayout = recordAsmLayout(
    irBlocks,
    blocks.map((b) => ({
      body: b.delay ? [...b.body, b.delay] : b.body,
      endsInJump: b.branch !== null && isUncond(b.branch),
      isCall: (ins) => isCallInstr(ins as Instr),
    })),
  );
  const RET = target.returnReg;
  // What this function's own declaration says of a return whose registers hold a 64-bit pair
  // (register-pair.ts `ownReturnWords`): a stated word return clears the asm rule
  // (`v1MayHoldLowWord`), and the context's entry only keeps the word reading (`pairReturns`). A
  // declared WIDER return is refused for every frontend after the lift (pipeline.ts
  // `refuseNarrowReturnsOfWideDeclaration`), so this only clears the asm rule, never requires it.
  const own = prototypes[name];
  const { keepsWord: ownReturnKeepsAWord, clearsDropRule: ownReturnFitsAWord } = ownReturnWords(
    name,
    prototypes,
    options.contextOwnProto,
  );
  const ARG_REGS = target.argRegs;
  const fpu = target.fpu;
  // Which home the function returns in, where its own declaration says (frontend/fpu.ts
  // `returnHomeRule`); otherwise the value at each return decides (`settleReturnHome`).
  const homeRule: ReturnHomeRule = !fpu
    ? { home: 'integer', declared: false }
    : returnHomeRule(ownDeclarationOf(name, prototypes, options.contextOwnProto));
  const floatReturn = homeRule.home === 'float';

  // The pending `%hi` halves of this function's global addresses, keyed by the SSA VALUE each `lui`
  // defines (frontend/high-half.ts holds the invariant and why a register-keyed map cannot answer
  // the question; frontend/ppc.ts folds the same one). FUNCTION-scoped, because a value is: a pair
  // split across blocks folds when SSA says the half reaches, and refuses when what arrives is the
  // block parameter standing for a merge.
  const highHalves = makeHighHalves({ hi: '%hi', hiArticle: 'a', lo: '%lo', fail });
  /** The jump-table bases a recovered dispatch reads from outside its own block — the `%lo` that
   *  completes one defines no value but the base (frontend/jump-table.ts). */
  const tableBases = makeTableBases(
    [...jts.values()].flatMap((j) => (j.hoisted ? [j.hoisted] : [])),
    fail,
  );
  /** What this frontend defines registers with that is no argument: a pending `%hi` half and a
   *  table base. */
  const placeholders = {
    has: (v: Value) => highHalves.has(v) || tableBases.has(v),
    guardRead: (n: string, r: string, v: Value) => tableBases.guardRead(n, r, highHalves.guardRead(n, r, v)),
  };
  // A table entry naming an address no block of this function starts at (another function's
  // code, read off a table that is not this dispatch's) declines here, before any arm is built.
  const armBlock = (addr: number): number => {
    const j = idxOf.get(addr);
    if (j === undefined) {
      throw new FrontendUnsupportedError(`cannot lift '${name}': jump-table target is not a block boundary`);
    }
    return j;
  };
  // What an elided dispatch left at each case target's entry (jump-table.ts `caseEntries`), and the
  // markers written there, by value. Not a placeholder: a case may copy one (`move v0,at`), and a
  // return or a call that skipped it would drop what the case handed on.
  const entries = caseEntries(
    blocks.flatMap((b, at) => {
      const jt = b.branch ? jts.get(b.branch.addr) : undefined;
      return jt === undefined
        ? []
        : [
            {
              at,
              scrutReg: jt.scrutReg,
              cases: jt.caseAddrs.map(armBlock),
              defaultBlock: armBlock(jt.defaultAddr),
              leaves: jt.leaves,
            },
          ];
    }),
    preds,
  );
  const staleIdiom = new Map<Value, StaleIdiomRead>();
  const parked = parkedIn(staleIdiom);
  const marker = markerIn(staleIdiom);
  const scaledIndex = scaledIndexIn(staleIdiom);
  // The first instruction naming the FPU's file, a data register or the control register. A call
  // in a function that has one asks its callee's declaration which FPRs it reads and returns in
  // (frontend/call-plan.ts `lower`), and refuses where that is not stated and a float may be its
  // argument. A float that crosses the call untouched in $f12 or $f0 names no register here, so
  // only the callee's declaration shows it (`plan`).
  const fpuInstr = instrs.find(
    (ins) => /^(cfc1|ctc1)$/i.test(ins.mnemonic) || ins.ops.some((o) => MIPS_FP_REG.test(o)),
  );

  // THE FRAME A CALL'S STACK ARGUMENTS ARE STAGED IN: the bytes one `addiu sp,sp,-N` pushed. Its
  // outgoing area is `[16, N)`; a word at or above N is this function's own incoming home area, which
  // IDO stores a0..a3 to, so it is never an argument of a call made here. Undefined where the
  // function pushes no frame or more than one.
  const pushes = instrs.filter(
    (ins) =>
      (ins.mnemonic === 'addiu' || ins.mnemonic === 'addi') &&
      isStackPtr(ins.ops[0]) &&
      isStackPtr(ins.ops[1] ?? '') &&
      (gasIntLiteral(ins.ops[2] ?? '') ?? 0) < 0,
  );
  const frameSize = pushes.length === 1 ? -parseImm(pushes[0].ops[2]) : undefined;
  const depthAt = frameDepths(blocks, entryReentered);
  // AN INCOMING STACK WORD HAS ONE NAME, `@sarg<k>`, for its loads AND its stores: O32 passes
  // argument word k >= 4 at entry sp + 16 + 4(k-4), above the caller's 16-byte home of a0..a3, and
  // a word slot there is keyed by that entry-relative position (`frameDepths`), never by the raw
  // `sp@<off>` of the depth it was reached at. A function that assigns to its stack parameter (IDO
  // stores it back in place: `if (a) e = b;` is `beqz a0; sw a1,40(sp)`) is then the same SSA
  // variable as one that assigns to a register parameter: a read no store reaches is the caller's
  // argument through the ordinary live-in path, and one a store reaches on some paths is the merge
  // of the two. The store keeps no memory effect, which is sound because nothing else reads the
  // word: the caller never reads its outgoing area back (`compilerBehaviors` on all three O32
  // compilers, measured), a sub-word or FPU access to it turns the slot model off or refuses
  // (`spSlotSafe`, the FP arm), and taking its address refuses (it is outside the local area).
  // Undefined for every other word, and wherever the depth walk could not measure the frame.
  const incomingStackKey = (ins: Instr, off: number): string | undefined => {
    const depth = depthAt?.get(ins);
    const entryOff = depth === undefined ? undefined : off - depth;
    return entryOff === undefined ? undefined : incomingStackArgKey(entryOff, STACK_ARGS_AT, ARG_REGS.length);
  };

  // THE FRAME'S SAVES. A word store of `ra`, or of a register O32 does not let a callee destroy,
  // made while the register still holds what the caller left in it, is a SAVE: the word holds the
  // caller's value, which no C value names, so the store mints no parameter. The reload into the
  // same register is the restore, and what it writes refuses any use, as a `%hi` half does: a read
  // at once, a use reached through a merge once the function is built. A reload into another
  // register refuses. Every other word store is a VALUE slot, and a slot is one kind for the whole
  // function. Keyed by the raw `sp` offset, as every slot here is, so a prologue save matches an
  // epilogue restore in any block.
  //
  // A CALLEE-SAVED FPR (`fpu.calleeSaved`) IS SAVED THE SAME WAY, as a double: IDO 7.1, gcc 2.7.2 and
  // KMC store `$f20` with `sdc1 $f20,K(sp)` and reload it with `ldc1` (`emitFpMemory`). Its slot
  // takes the word after it too (`bytes: 8` at K, a `tail` at K+4), so no word lands inside it unseen,
  // and a restore must reload it at the width that saved it (`saveInto`, `restoreFrom`).
  const saveSlots = new Map<number, { reg: string; bytes: 4 | 8 | 'tail' }>();
  const valueSlots = new Set<number>();
  // WHETHER EACH OUTGOING-AREA WORD IS PENDING, per block, as lowered so far: a store to it
  // (`emitStore`) makes it pending, and a call that took it as a stack argument (`lowerJal`'s
  // `stackWord`) ends it, so it is pending for no later call until it is stored again. Kept per
  // STORE, not per value: a value one call took and that is stored again for a later call, at the
  // same word or another, is staged for that call all the same, and keyed by the value it would
  // hide a word the call is handed (frontend/stackargs.ts ends its pending words per offset too).
  const outgoingWordState: Map<number, 'stored' | 'taken'>[] = blocks.map(() => new Map());
  // Whether the state of word `off` some path brings into this point of block `b` is `want`: the
  // walk `ssa.hasReachingDef` makes, over this state, so a block not filled yet is passed through.
  // `here` is `b`'s state at this point (its state so far, by default); met again round a loop, `b`
  // is its state at its end, which a back edge brings.
  const outgoingWordReaches = (
    off: number,
    b: number,
    want: 'stored' | 'taken',
    here: ReadonlyMap<number, 'stored' | 'taken'> = outgoingWordState[b],
  ): boolean => {
    const seen = new Set<number>();
    const walk = (at: number, own: 'stored' | 'taken' | undefined): boolean => {
      if (own !== undefined) {
        return own === want;
      }
      if (seen.has(at)) {
        return false;
      }
      seen.add(at);
      return preds[at].some((p) => walk(p, outgoingWordState[p].get(off)));
    };
    return walk(b, here.get(off));
  };
  // EACH CALL ITS CALLEE'S BODY LICENSED, judged again once every block is filled: while a call is
  // lowered, a block not filled yet — a loop's latch, or the call's own block met round a back
  // edge — holds no state, so a word the call itself takes is not seen reaching its loop head and a
  // word staged once before the loop passes for every iteration's. Judged again on the finished
  // state (frontend/stackargs.ts reaches the same answer by its fixpoint), a word of the block some
  // path brings in taken, or a word past it some path brings in stored, refuses the lift.
  const bodyLicences = new Map<
    Instr,
    { bi: number; here: ReadonlyMap<number, 'stored' | 'taken'>; n: number; reads: number; callee: string }
  >();
  // EACH CALL A DECLARATION SIZED, AND THE STACK WORDS IT TOOK, judged again the same way: its
  // arity is the declaration's, so a word past its block says nothing, but a word it takes that
  // some path brings in already taken by an earlier call — licensed or declared — is a word the
  // earlier callee owned and may have written, not the value stored there (frontend/stackargs.ts
  // ends a pending word at the call that takes it for either kind of call).
  const declaredTakes = new Map<
    Instr,
    { bi: number; here: ReadonlyMap<number, 'stored' | 'taken'>; offs: number[]; callee: string }
  >();
  const refuseTakenWord = (callee: string, addr: number, off: number): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': outgoing stack arguments not modelled — the call to '${callee}' at ` +
        `0x${addr.toString(16)} takes the word at ${off}(sp) as a stack argument, but it reaches the call on ` +
        'some path already taken by an earlier call and not stored again, so what the earlier callee left there ' +
        'is not known',
    );
  };
  const restores = new Map<Value, { reg: string; addr: number }>();
  // Each `lw` or `ldc1` that restores a save, and the register it restores: a save holds only while
  // every path restores it after its last write (`refuseSavedRegisterLeaks`).
  const restoredBy = new Map<Instr, ReadonlySet<string>>();
  // Every load into the register the compiler discards an unused read into at a level that keeps a
  // plain one (`compilerBehaviors.discardsUnusedReadsInto`, frontend/dead-reads.ts `discarded`):
  // IDO's `lw zero`, which `write` drops, so the load's value is recorded here or nowhere.
  const discarded = new Set<Value>();
  const discardReg = target.compilerBehaviors.discardsUnusedReadsInto;
  const discards = (r: string) => discardReg !== undefined && (r === discardReg || (isZero(r) && isZero(discardReg)));
  // A `$`-spelt operand is an FPU register or a bare number, and the target's list names neither.
  const savedByCallee = (r: string) =>
    r === 'ra' || (!r.startsWith('$') && !target.callerSaved.includes(r) && !['zero', 'sp', 'gp'].includes(r));
  const refuseMixedSlot = (ins: Instr, mem: string, off: number, kind: 'save' | 'value') => {
    if (kind === 'save' ? valueSlots.has(off) : saveSlots.has(off)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': local stack frames not supported — '${mem}' at 0x${ins.addr.toString(16)} ` +
          `is a word this function both saves a register in and stores a value to`,
      );
    }
  };
  /** Record the save word at `sp` offset `off`. A word that already holds another save — another
   *  register's, or one at another width, as a word stored over the second half of an `sdc1` save —
   *  would be overwritten, and the register saved first comes back with a word it never held, which
   *  no C spells: it refuses. The same register saved again at the same width changes nothing. */
  const claimSaveSlot = (ins: Instr, mem: string, off: number, entry: { reg: string; bytes: 4 | 8 | 'tail' }) => {
    refuseMixedSlot(ins, mem, off, 'save');
    const held = saveSlots.get(off);
    if (held !== undefined && (held.reg !== entry.reg || held.bytes !== entry.bytes)) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': the '${ins.mnemonic}' at 0x${ins.addr.toString(16)} saves ${entry.reg} over ` +
          `'${mem}', a word that already holds the caller's ${held.reg}` +
          `${held.bytes === 'tail' ? ' (the second half of its 8-byte save)' : ''}, so one of the two comes back ` +
          'with a word it never held',
      );
    }
    saveSlots.set(off, entry);
  };
  /** Save `reg`'s entry value into the slot at `sp` offset `off`: a word for a GPR, a double for an
   *  FPR, whose second word is the slot's too. */
  const saveInto = (ins: Instr, reg: string, off: number, mem: string, bytes: 4 | 8) => {
    claimSaveSlot(ins, mem, off, { reg, bytes });
    if (bytes === 8) {
      claimSaveSlot(ins, mem, off + 4, { reg, bytes: 'tail' });
    }
  };
  /** Restore `reg` from the save slot at `off`, read `bytes` wide: it must be the slot `reg` was
   *  saved into, at that width, and `reg` then holds the caller's value, which no C value names. */
  const restoreFrom = (
    ins: Instr,
    reg: string,
    off: number,
    mem: string,
    bytes: 4 | 8,
    write: (r: string, v: Value) => void,
  ) => {
    const saved = saveSlots.get(off)!;
    if (saved.reg !== reg || saved.bytes !== bytes) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': reload of '${mem}' into ${reg}, ` +
          (saved.reg !== reg
            ? `a slot ${saved.reg} was saved into — the word holds the caller's ${saved.reg}, which no C value names`
            : `the slot ${saved.reg} was saved into, ${saved.bytes === 'tail' ? 'from inside it' : `${bytes} bytes of a ${saved.bytes}-byte save`}`),
      );
    }
    const caller = mkValue(T.unk(32));
    restores.set(caller, { reg, addr: ins.addr });
    restoredBy.set(ins, new Set([reg]));
    write(reg, caller);
  };

  const code = blocks.flatMap((b) => [...b.body, ...(b.delay ? [b.delay] : [])]);
  // THE LOADED-WORD BOUND (`compilerBehaviors.outgoingAreaNeverLoadedFrom`, 16 on all three O32
  // toolchains): the lowest frame word this function LOADS at the frame's own depth from that
  // offset up, or `Infinity`. No word at or above it is any call's stack argument (the field says
  // why); below 16 a load proves nothing, since the compilers load back the a1..a3 home words they
  // stage a by-value aggregate in. Every block here is entry-reachable, so every load counted can
  // run; a load at another depth names other storage under the same raw offset and is not counted.
  // Read once, before the frame is partitioned: it caps where an unsized call's outgoing area can
  // end (`o32OutgoingArea`'s `widest`, which the local area's partition and the owned range of an
  // uninitialised read take), the a0..a3 guess below weighs only the words beneath it, and the
  // frame-object audit takes it too (`loadedWords`), counting what the IR does not show the audit:
  // the slot reloads and the epilogue's `lw ra`.
  const loadedFrom = target.compilerBehaviors.outgoingAreaNeverLoadedFrom;
  const loadedWordBound = ((): number => {
    if (loadedFrom === undefined || frameSize === undefined || depthAt === null) {
      return Infinity;
    }
    let bound = Infinity;
    for (const ins of code) {
      const last = ins.ops[ins.ops.length - 1] ?? '';
      if (!MIPS_FRAME_LOAD.test(ins.mnemonic) || !last.includes('(') || depthAt.get(ins) !== frameSize) {
        continue;
      }
      const { base, off } = parseMem(last);
      const word = off - (((off % 4) + 4) % 4);
      if (isStackPtr(base) && word >= loadedFrom) {
        bound = Math.min(bound, word);
      }
    }
    return bound;
  })();

  // THE LOCAL AREA, where a function takes a frame address (`measureO32Frame`): every `off(sp)`
  // access inside it is MEMORY, read and written through an `laddr` the frame-object audit then
  // proves, and every one outside it keeps the slot model below. Null where no frame address is
  // taken, or the frame is one this cannot partition, and then every capture keeps the
  // sp-as-data refusal.
  /** The stack words a `jal`'s callee takes, by its declaration; null where nothing declares it. */
  const stackWordsOf = (callee: string | undefined): number | null => {
    const declared = callee === undefined ? null : calls.declaredCall(callee);
    return declared === null ? null : Math.max(0, wordsOf(declared.widths, target) - ARG_REGS.length);
  };
  const frame = measureO32Frame({
    name,
    code,
    entry: [...blocks[0].body, ...(blocks[0].delay ? [blocks[0].delay] : [])],
    depthAt,
    frameSize,
    rule: target.compilerBehaviors.o32LocalArea,
    stackWordsOf,
    savedByCallee,
    splat,
    loadedWordBound,
  });
  /** Whether `off(sp)` at `ins` is an access inside the local area, refusing one that straddles its
   *  edge: half memory and half slot is neither. */
  const inLocalArea = (ins: Instr, off: number, width: number): boolean => {
    // The area is in post-push offsets, and `off` is the access's own: before the push (IDO's
    // leaves load first) or after the pop it names the byte `size - depth` higher, so an incoming
    // stack word read at entry as `lw t6,16(sp)` is not the local a later `0(sp)` stores, whatever
    // the raw numbers say. `measureO32Frame` refuses an access at another depth whose TRUE position
    // lies in the area, so one at another depth is never in it.
    if (frame === null || depthAt?.get(ins) !== frame.size) {
      return false;
    }
    if (off >= frame.area.to || off + width <= frame.area.from) {
      return false;
    }
    if (off < frame.area.from || off + width > frame.area.to) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': address-taken stack local — '${ins.mnemonic}' at 0x${ins.addr.toString(16)} reaches across an edge of the ` +
          `local area, sp+${frame.area.from} up to sp+${frame.area.to} — part memory, part slot`,
      );
    }
    // …and in a relift, only the bytes the first audit asked to keep as one object are memory: a
    // word of the area outside them is one it handed back to the slot model (`keptInRelift`)
    return (
      oneObject === undefined ||
      keptInRelift(oneObject, off, width, () => `'${ins.mnemonic}' at 0x${ins.addr.toString(16)}`, name)
    );
  };

  // SOUNDNESS GUARD. The word stack-slot model (emitLoad/emitStore) is safe ONLY when every
  // sp-relative access it keys is word-width. If a SUB-WORD sp access aliases a word slot
  // (`sw a0,4(sp)` then `lbu v0,4(sp)`), routing the word store to an SSA slot while the sub-word
  // reload stays on the memory path DROPS the store and reads uninitialised memory — a silent
  // miscompile that ALSO masks the struct-overlap loud-fail (raise/structs.ts). So if ANY sub-word
  // sp access exists OUTSIDE the local area, disable slot-modelling for the whole function:
  // everything sp-relative falls back to the memory path, which loud-fails on a genuine overlap
  // instead of miscompiling. One inside it is memory like every access there (`inLocalArea`).
  const spSlotSafe = !code.some((ins) => {
    if (!SUBWORD_MEM.has(ins.mnemonic) || ins.ops.length === 0) {
      return false;
    }
    const { base, off } = parseMem(ins.ops[ins.ops.length - 1]);
    return isStackPtr(base) && !inLocalArea(ins, off, ins.mnemonic.includes('b') ? 1 : 2);
  });

  // THE FRAME HALF of the live-in model (`LiveInModel.ownedLocals`), in the raw `sp@<off>` keys
  // the slot model uses: the words of the one frame this function pushed that it OWNS, so that a
  // def-less read of one is an uninitialised local — IDO homes `int r; if (a > 0) r = a*2;` in
  // `4(sp)` of an 8-byte leaf frame and reads it back on the path that never stored it. A word no
  // store reaches on ANY path is the same local (`uninit_spill` reads `36(sp)` and `0(sp)`, which
  // no instruction stores), as on Thumb (`lowerLoad`).
  //
  // WHAT ELSE COULD HAVE WRITTEN THE WORD is the whole soundness of it, and the claim is made only
  // where the answer is "nothing":
  //   • another function holding a frame address — none is taken (`takesFrameAddress`), so the
  //     frame-object audit has nothing to retract;
  //   • a CALLEE, which O32 lets write the bottom of this frame: it stores its a0..a3 into the
  //     home words `[0,16)` (IDO: `sw a2,40(sp)` in its own frame) and assigns a stack parameter in
  //     place (`compilerBehaviors.localsAboveOutgoingArea`'s probe). So a function that calls owns
  //     only the words past its widest call's outgoing area, `[16 + 4·words, frameSize)`. One whose
  //     callee no declaration sizes owns the words from the loaded-word bound up, which no call's
  //     stack argument reaches (`o32OutgoingArea`'s `widest`), and claims nothing where it loads
  //     no frame word from 16 up. A leaf owns the whole frame;
  //   • the same raw offset at ANOTHER depth — the key is the raw offset, so a word reached before
  //     the push or after the pop names other storage under the same spelling. Every `sp` access
  //     must run at the frame's own depth, save the incoming stack words that are keyed `@sarg<k>`.
  // The caller's home `[frameSize, frameSize + 16)` is in no range, so a def-less read there still
  // refuses. Sub-word frame traffic turns the slot model off (`spSlotSafe`) and claims nothing.
  //
  // A RELIFT takes a frame address by construction, and claims the local area alone: there the
  // bytes kept as one object are memory and key no slot, and every word outside them is one the
  // first audit handed back (`reliftRange`) only where no escape is unbounded, no copy reaches it
  // and no index runs, so nothing but its own direct accesses reaches it. kmc homes `u32 r; if (i)
  // r = gA[9]; … if (i) gA[10] = r;` in such a word beside two copied arrays, and reads it on the
  // path that never stored it.
  let ownedMemo: { range: { from: number; to: number } | undefined } | undefined;
  const ownedFrame = (): { from: number; to: number } | undefined =>
    (ownedMemo ??= { range: measureOwnedFrame() }).range;
  const measureOwnedFrame = (): { from: number; to: number } | undefined => {
    if (frameSize === undefined || depthAt === null || !spSlotSafe) {
      return undefined;
    }
    if (oneObject === undefined ? code.some(takesFrameAddress) : frame === null) {
      return undefined;
    }
    for (const ins of code) {
      const last = ins.ops[ins.ops.length - 1] ?? '';
      if (!last.includes('(') || !isStackPtr(parseMem(last).base) || depthAt.get(ins) === frameSize) {
        continue;
      }
      if (ins.mnemonic === 'lw' || ins.mnemonic === 'sw') {
        if (incomingStackKey(ins, parseMem(last).off) !== undefined) {
          continue;
        }
      }
      return undefined;
    }
    // A declaration the call lowering cannot carry out refuses THERE, in its own words; measured
    // here first, it claims nothing rather than pre-empting that refusal with another.
    let outgoing: ReturnType<typeof o32OutgoingArea>;
    try {
      outgoing = o32OutgoingArea(code, stackWordsOf, splat, loadedWordBound);
    } catch (e) {
      if (e instanceof FrontendUnsupportedError) {
        return undefined;
      }
      throw e;
    }
    const from = Math.max(outgoing.widest, oneObject === undefined || frame === null ? 0 : frame.area.from);
    const to = oneObject === undefined || frame === null ? frameSize : Math.min(frameSize, frame.area.to);
    return from < to ? { from, to } : undefined;
  };
  ownedFrameOf = ownedFrame;

  // Hardware divide state (capabilities.hwDivide). MIPS `div`/`divu rs,rt` set the hi/lo pair
  // implicitly; a later `mflo`/`mfhi` reads the quotient/remainder. FUNCTION-scoped: GCC schedules
  // the `mflo` into a SEPARATE block after the trap-check branch (`bnez rt; break 7`), so a
  // block-local record would see `null` at the cross-block `mflo` and emit an opaque `?`. The div's
  // operand Values are SSA-global, so consuming them in a later block is sound. A `mult`/`multu`
  // overwrites the same hi/lo pair, so it clears this (below) — whichever divide/multiply ran most
  // recently owns the next `mf*`, the true hardware semantics.
  let divState: { rs: Value; rt: Value; signed: boolean } | null = null;
  // 64-BIT VALUES IN REGISTER PAIRS (frontend/register-pair.ts): the halves this lift projected,
  // HIGH word first in each O32 pair (`TargetDescription.pairWords`). Function-scoped, as the
  // values are SSA-global: a return asks about the pair once every block is filled.
  const pairs = registerPairs<Instr>(() => irBlocks[0]);
  // the argument words the function's own declaration types as words, which no carry chain fuses
  const ownWordSlots = declaredWordSlots(ownDeclarationOf(name, prototypes, options.contextOwnProto)?.proto, target);
  const widening = wideningProducts(blocks, preds);
  /** A widening product a branch's delay slot computed, read in the fall-through block `to`. */
  let carriedProduct: { to: number; state: { rs: Value; rt: Value; signed: boolean; wide?: Value } } | null = null;
  /** The returns whose v0 holds the high half of a 64-bit value, judged once every block is filled
   *  (register-pair.ts `lowHalfHeldAtReturn`): `mayPair` says the asm rule `v1MayHoldLowWord`
   *  refuses the word return where the pair is not proven. */
  const pairReturns: { ret: Op; bi: number; whole: Value; addr: number; mayPair: boolean }[] = [];
  /** Every other word return the asm rule did not refuse, asked once every block is filled whether
   *  v1 holds a low word the return drops all the same (`dropsLowHalf`). */
  const wordReturns: { ret: Op; bi: number; addr: number }[] = [];
  /** Each word `addu`/`subu` this lift emitted, by its value: operands, the register it was written
   *  to, and its block — what a carry chain asks of a low word (`carryAdd`, `borrowSub`). */
  const wordSums = new Map<Value, { op: 'add' | 'sub'; x: Value; y: Value; reg: string; bi: number }>();
  /** Each `sltu` this lift emitted, by its value: what it compared, and its block. */
  const unsignedLess = new Map<Value, { x: Value; y: Value; bi: number }>();
  /** The high words of a 64-bit subtract seen before their low word (`borrowSub`). */
  const pendingBorrows: { h: Value; reg: string; a: Value; b: Value; x: Value; y: Value; bi: number }[] = [];
  // The frame offset each `laddr` this lift emitted names, and the deferred `sp + index` sums
  // (`emitLaddr`, `materialize`) — function-scoped, since a register holding one crosses blocks.
  const laddrAt = new Map<Value, number>();
  // …and of those, the ones a direct `off(sp)` access in the local area was lowered to, not a capture
  const directAccesses = new Set<Value>();
  const frameSums = new Map<Value, FrameSum>();
  // Every capture this lift moved into another (`addiu rD,rCapture,k` re-minted as the `laddr` of
  // the sum, or `addu` deferring one into a `FrameSum`), handed to the audit as Thumb hands its
  // own: a base only the move read names no object, so the audit drops it rather than judging a
  // dead `laddr` as a capture (`foldMovedCaptures`).
  const movedCaptures = new Set<Value>();

  /** Every return, as it is emitted: `settleReturnHome` may hand it the float home instead. */
  const returns: { op: Op; bi: number }[] = [];
  /** The first return that may hand back v0:v1, its refusal held while the return home is
   *  undecided (`returnsWord` below). */
  let pairReturnAt: number | undefined;
  const refusePairReturn = (addr: number): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': the return at 0x${addr.toString(16)} may hand back the halves of a 64-bit pair ` +
        'in v0:v1 (v1 is written for the caller, and nothing declares a return no wider than a word), and this ' +
        'lowering returns one word',
    );
  };
  /** The words an `mtc1` moved into an FPU register (`emitFpMove`). */
  const movedIn = new Set<Value>();
  /** The single literal an `mtc1` of a constant word wrote, to the word itself, which a WORD read of
   *  the register (`mfc1`, `cvt.s.w`) finds instead (`emitFpMove`). */
  const literalWords = new Map<Value, Value>();
  /** The `mtc1`s that wrote a single literal (`emitFpMove`), whose write of the float home is float
   *  work a compiler deletes when nothing reads it (`homeTouchesOf`). */
  const literalMoves = new Set<Instr>();
  /** The constant a word holds, where the ops that built it say (ir/bits.ts `constWord`: a `li`, a
   *  `lui` and the `ori` or `addiu` that completes it, `$zero`), over the ops filled so far.
   *  Undefined for any other word. */
  const defsSoFar = () => new Map(irBlocks.flatMap((b) => b.ops.flatMap((o) => o.results.map((r) => [r, o] as const))));
  const constantWord = (v: Value): number | undefined => constWord({ defs: defsSoFar() }, v) ?? undefined;
  /** The float loads the literal gate is asked of once every block is filled (frontend/fpu.ts
   *  `refuseFloatLiteralReads`): each load's site and the address it loads from. */
  const literalReads: { site: string; address: Value }[] = [];
  const fillBlock = (b: MipsBlock, bi: number) => {
    const ops = irBlocks[bi].ops;
    // A case target of an elided dispatch is entered with what the idiom left in its registers.
    const entry = entries.get(bi);
    if (entry !== undefined) {
      enterCaseTarget(
        entry,
        ops,
        {
          key: (r) => r,
          scrutinee: (r) => readVar(r, bi),
          dispatchScrutinee: (r) => ssa.readAtEnd(r, entry.at),
          write: (r, v) => writeVar(r, bi, v),
        },
        staleIdiom,
      );
    }
    // Materialise the address of a named global — the same `gaddr` op the Thumb frontend emits; the
    // structurer lowers a load/store through it to `SYM` (scalar) or `((T *)&SYM)[i]` (aggregate).
    const emitGaddr = (sym: string): Value => {
      const g = mkValue(T.unk(32));
      ops.push(mkOp('gaddr', { results: [g], attrs: { sym } }));
      return g;
    };
    const read = (r: string): Value => {
      if (isZero(r)) {
        return constVal(0);
      }
      // Reading `sp` as a DATA operand means frame-pointer arithmetic or an address-taken local
      // (`addiu a0,sp,8` = `&local`). Fabricating a value for `sp` invents a PHANTOM leading
      // parameter that shifts every real argument — a silent miscompile. Fail LOUD instead,
      // mirroring the PPC frontend's r1. Frame setup/teardown (`addiu sp,sp,±N`), word spill/reload
      // slots and, where `measureO32Frame` drew a local area, frame captures are handled before `read`.
      if (isStackPtr(r)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': stack pointer used as data (address-taken local / frame arithmetic) — local stack frames not supported`,
        );
      }
      // ONLY A REGISTER NAME IS A REGISTER. Anything else in a register slot is an operand the
      // assembler reads otherwise — a literal (`addu $v0, $a0, 8` is gas's `addiu v0,a0,8`), a
      // memory operand with no base (`lw $v0, 0x8` is `lw v0,8(zero)`), a numbered register — and
      // reading it as one would invent a parameter for it. Thumb refuses the same shape. An FPU
      // register passes, for the float paths' own refusals to name.
      if (!O32_GPR_NAME.test(r) && !MIPS_FP_REG.test(r)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': operand '${r}' read as a register — it names no O32 register`,
        );
      }
      // A KERNEL REGISTER (`target.kernelRegs`) holds nothing this function wrote: an exception
      // handler may overwrite it between any two instructions.
      if (isKernelReg(target.kernelRegs ?? [], r)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': ${r} read as a value — the ABI reserves it to the kernel, and an exception ` +
            'handler may overwrite it at any instruction',
        );
      }
      // `gp` writes (the PIC prologue) are skipped as transparent; a `gp` READ that survives here is a
      // PIC/small-data global access (`lw x,off(gp)`) this frontend does not model — the recovered
      // jump-table dispatch's own `lw …,0(gp)` is elided, so reaching this is a genuine decline, not a
      // switch. Fail LOUD rather than fabricate a phantom `gp` parameter (mirrors the sp guard above).
      if (r === 'gp') {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': gp used as data (PIC / small-data global access) — not supported`,
        );
      }
      // A register holding the high half of an address is NOT a value. Its legitimate consumers
      // (`addiu %lo`, a `%lo` load/store base, and `addu` adding a runtime index between the
      // halves) reach the half without this read.
      const v = readVar(r, bi);
      const sum = frameSums.get(v);
      if (sum !== undefined) {
        return materialize(sum, 0);
      }
      const restore = restores.get(v);
      if (restore) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': ${r} is read after the 'lw' at 0x${restore.addr.toString(16)} restores the ` +
            `caller's ${restore.reg} into it — no C value names it`,
        );
      }
      return placeholders.guardRead(name, r, v);
    };
    // A FRAME ADDRESS AS DATA. `addiu rD,sp,k` and `move rD,sp` name frame offset k, and lower to
    // an `laddr` the frame-object audit proves. `addu rD,sp,rX` — in either operand order — names
    // `sp + rX`, a runtime index from the frame base, and that sum is DEFERRED: the access through
    // it says which object it indexes, since `lw v0,24(v0)` after `addu v0,sp,t6` is `a[i]` on an
    // array at sp+24 (IDO), not at sp+0. So the register holds a `FrameSum`, and each use builds
    // `laddr(base + displacement) + index` there — an access at its displacement, any other use at
    // 0. A capture or sum moved by a constant is the same capture at the sum. Where a frame address
    // lies against the local area is the shared audit's to judge (`FRAME_OBJECT_AUDIT`,
    // frontend/frame-objects.ts `frameObjects`), as on Thumb: below it or above it refuses.
    const emitLaddr = (k: number): Value => {
      const v = mkValue(T.unk(32));
      ops.push(mkOp('laddr', { results: [v], attrs: { off: k } }));
      laddrAt.set(v, k);
      return v;
    };
    const materialize = (sum: FrameSum, displacement: number): Value => {
      const v = mkValue(T.unk(32));
      ops.push(mkOp('add', { operands: [emitLaddr(sum.base + displacement), sum.index], results: [v] }));
      return v;
    };
    const deferSum = (base: number, index: Value): Value => {
      const v = mkValue(T.unk(32));
      frameSums.set(v, { base, index });
      return v;
    };
    // What a register holds when it may be a frame address, unguarded — `read` then guards and
    // materializes everything else.
    const rawFrame = (r: string | undefined): Value | undefined =>
      frame === null || r === undefined || isZero(r) || isStackPtr(r) || r === 'gp' ? undefined : readVar(r, bi);
    /** Whether `r` holds a pending `%hi` half here (indexed or not), unguarded. */
    const halfIn = (r: string | undefined): boolean =>
      r !== undefined && !isZero(r) && !isStackPtr(r) && r !== 'gp' && highHalves.has(readVar(r, bi));
    // `slt`-family results, so a following `beqz`/`bnez` can fold into one compare.
    //
    // Keyed by the SSA VALUE the compare produced, never by its register. Keying by register is the
    // bug: `slt v0,a0,a1; xori v0,v0,1; beqz v0,L` (a materialised `a0 >= a1` that a branch then
    // tests — IDO's spelling, and a live benchmark row) redefines v0, and a register-keyed record
    // folds the branch against the DEAD `slt`, silently emitting the INVERTED condition. A value
    // cannot go stale that way: `condValue` resolves the branch's register to whatever value reaches
    // it and looks THAT up, so a redefinition simply misses and the honest `icmp_eq(rX, 0)` is
    // emitted. It also needs no invalidation discipline to be maintained by every future writer —
    // which matters, because `write` is NOT the only path that redefines a register (`lui
    // rD,%hi(SYM)` deliberately reassigns rD's meaning without it).
    const cmpDef = new Map<Value, { opcode: string; lhs: Value; rhs: Value }>();
    // A WRITE NAMES A REGISTER BY THE SAME LIST A READ DOES. A numbered register keeps its sigil
    // (splat.ts `registerToken`), so in a destination slot `$2` would be a variable of its own
    // beside v0 and the write to v0 lost (`addiu $v0, $zero, 5; addiu $2, $zero, 7` as `return 5;`).
    // Refused at every destination, as `read` refuses at every source.
    const write = (r: string, v: Value) => {
      if (isZero(r)) {
        return;
      }
      if (!O32_GPR_NAME.test(r) && !MIPS_FP_REG.test(r)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': operand '${r}' written as a register — it names no O32 register`,
        );
      }
      writeVar(r, bi, v);
    };
    // Shared emitter kit (frontend/emit.ts) — the ISA-specific readers/guards stay above.
    const kit = mkEmitKit(ops, write);
    const constVal = kit.cnst;
    const emitBin = kit.bin;
    // `divState` (the hardware-divide hi/lo record) is FUNCTION-scoped — see its declaration above
    // the per-block loop. It materializes the typed `sdiv`/`udiv` (lo) or `smod`/`umod` (hi) at the
    // `mf*` that consumes it, so an unused half never emits a dead op.
    // Hardware multiply state: `mult`/`multu rs,rt` (2-operand — BOTH are sources, no register
    // dest) set the hi/lo pair; a following `mflo`/`mfhi` reads the product low/high word. Distinct
    // from the 3-operand MIPS32 pseudo `mul rd,rs,rt` (writes rd directly). Block-local
    // DELIBERATELY (unlike divState), with one exception: a widening product in a branch's delay
    // slot whose words the fall-through reads, entered from this block alone (`carriedProduct`).
    // Any other cross-block `mult`/`mflo` pair degrades to a LOUD opaque, never silence.
    let mulState: { rs: Value; rt: Value; signed: boolean; wide?: Value } | null =
      carriedProduct?.to === bi ? carriedProduct.state : null;
    // The FP condition code a `c.cond` set in THIS block, as the compare it holds. Block-local like
    // `mulState`: every compare and branch the compilers emit sit in one block, and a branch with
    // none set here refuses rather than read a code across an edge.
    let fcc: { opcode: Opcode; lhs: Value; rhs: Value; value: Value } | null = null;
    const emitCmp = (opc: Opcode, d: string, lhs: Value, rhs: Value) => {
      const v = mkValue(T.unk(32));
      ops.push(mkOp(opc, { operands: [lhs, rhs], results: [v] }));
      write(d, v);
      cmpDef.set(v, { opcode: opc, lhs, rhs });
      return v;
    };
    // A 64-BIT ADD OR SUBTRACT OVER TWO REGISTER PAIRS, which O32 spells in words: the low words
    // added (`addu L,A,B`), the carry out of them compared back (`sltu C,L,B`), and the high words
    // added with it (`addu H,X,Y; addu H,H,C`, or IDO's `addu H,C,X; addu H,H,Y`); a subtract
    // takes the borrow first (`sltu C,A,B`) and subtracts it from the high difference
    // (`subu H,X,Y; subu H,H,C`), its low word `subu L,A,B` anywhere in the block.
    //
    // EXACT FOR ANY FOUR WORDS, which is what makes the fold safe: the carry of `A + B` is
    // `(A + B) <u B`, and the borrow of `A - B` is `A <u B`, so `H:L` IS
    // `concat(A, X) ± concat(B, Y)` whatever the words hold and wherever the scheduler put them.
    // The fold builds that value and writes its halves into the registers still holding `H` and `L`;
    // the word ops it replaces are left for DCE. Refused (the words stay words) unless every piece
    // is in one block, the subtract's low word is there too, and the high side adds or subtracts
    // two words besides the carry — `X + C` alone is a constant's or a widen's high word, which this
    // does not model.
    //
    // WHICH HIGH WORD GOES WITH WHICH LOW ONE does not change the sum, only its spelling: the pairs
    // are taken in operand order, swapped where that is what makes a half meet its own whole
    // (`RegisterPairs.sameWhole`).
    //
    // WHETHER TWO WORDS ARE A 64-BIT VALUE THE LIFT CAN NAME (`nameablePair`): a chain over any
    // other two words stays the exact word ops it is (snowboardkids2's `isqrt64` lifts so, over loop
    // phis).
    const naming: PairNaming<Instr> = {
      pairs,
      defOf: (v) => {
        for (const blk of irBlocks) {
          const op = blk.ops.find((o) => o.results[0] === v);
          if (op !== undefined) {
            return op;
          }
        }
        return undefined;
      },
      argumentSlot: (v) =>
        pairing.argumentPairs && preds[0].length === 0 && irBlocks[0].params.includes(v)
          ? argumentSlotOf(target, ssa.paramReg.get(v))
          : undefined,
      wordSlots: ownWordSlots,
      onArgumentPair: pairing.onArgumentPair,
    };
    const pairable = (lo: Value, hi: Value) => nameablePair(target, naming, lo, hi);
    const fold64 = (op: 'add' | 'sub', a: Value, b: Value, x: Value, y: Value): Value | undefined => {
      const irb = irBlocks[bi];
      const swap = op === 'add' && (pairs.sameWhole(a, y) !== undefined || pairs.sameWhole(b, x) !== undefined);
      const [hx, hy] = swap ? [y, x] : [x, y];
      if (!pairable(a, hx) || !pairable(b, hy)) {
        return undefined;
      }
      const wide = mkValue(T.unk(64));
      ops.push(mkOp(op, { operands: [pairs.fuseHalves(irb, a, hx), pairs.fuseHalves(irb, b, hy)], results: [wide] }));
      return wide;
    };
    // Write `half` of `wide` into `reg` where `reg` still holds `was` in this block.
    const rewriteHeld = (reg: string, was: Value, wide: Value, half: 'lo' | 'hi', ins: Instr) => {
      if (readVar(reg, bi) === was) {
        write(reg, pairs.projectHalf(irBlocks[bi], wide, half, ins));
      }
    };
    const here = <T extends { bi: number }>(r: T | undefined): T | undefined => (r?.bi === bi ? r : undefined);
    /** `addu d,x,y` as the high word of a 64-bit add, where it is one: true once written. */
    const carryAdd = (ins: Instr, d: string, x: Value, y: Value): boolean => {
      // the carry `sltu C,L,B` of a low sum `L = A + B` in this block
      const carryOf = (c: Value) => {
        const lt = here(unsignedLess.get(c));
        const low = lt && here(wordSums.get(lt.x));
        return low?.op === 'add' && (low.x === lt!.y || low.y === lt!.y) ? { low: lt!.x, ...low } : undefined;
      };
      const twoWords = (v: Value) => {
        const t = here(wordSums.get(v));
        return t?.op === 'add' ? t : undefined;
      };
      let found: { c: NonNullable<ReturnType<typeof carryOf>>; hx: Value; hy: Value } | undefined;
      for (const [c, o] of [
        [x, y],
        [y, x],
      ] as const) {
        const carry = carryOf(c);
        const t = twoWords(o);
        if (carry && t) {
          found = { c: carry, hx: t.x, hy: t.y }; // H = (X + Y) + C
          break;
        }
        // H = (C + X) + Y
        const inner = twoWords(c);
        const innerCarry = inner && (carryOf(inner.x) ?? carryOf(inner.y));
        if (inner && innerCarry) {
          found = { c: innerCarry, hx: carryOf(inner.x) ? inner.y : inner.x, hy: o };
          break;
        }
      }
      if (found === undefined) {
        return false;
      }
      const wide = fold64('add', found.c.x, found.c.y, found.hx, found.hy);
      if (wide === undefined) {
        return false;
      }
      write(d, pairs.projectHalf(irBlocks[bi], wide, 'hi', ins));
      rewriteHeld(found.c.reg, found.c.low, wide, 'lo', ins);
      return true;
    };
    /** `subu d,x,y` as either word of a 64-bit subtract: true once written. */
    const borrowSub = (ins: Instr, d: string, x: Value, y: Value): boolean => {
      const borrow = here(unsignedLess.get(y));
      const diff = here(wordSums.get(x));
      if (borrow && diff?.op === 'sub') {
        // the high word `H = (X - Y) - (A <u B)`: its low word `A - B` already in this block, or later
        const low = [...wordSums].find(
          ([, w]) => w.bi === bi && w.op === 'sub' && w.x === borrow.x && w.y === borrow.y,
        );
        const h = emitBin('sub', d, x, y);
        if (low === undefined) {
          pendingBorrows.push({ h, reg: d, a: borrow.x, b: borrow.y, x: diff.x, y: diff.y, bi });
          return true;
        }
        const wide = fold64('sub', borrow.x, borrow.y, diff.x, diff.y);
        if (wide !== undefined) {
          rewriteHeld(d, h, wide, 'hi', ins);
          rewriteHeld(low[1].reg, low[0], wide, 'lo', ins);
        }
        return true;
      }
      // the low word `A - B` of a high word seen earlier in this block
      const at = pendingBorrows.findIndex((p) => p.bi === bi && p.a === x && p.b === y);
      if (at < 0) {
        return false;
      }
      const [p] = pendingBorrows.splice(at, 1);
      const l = emitBin('sub', d, x, y);
      wordSums.set(l, { op: 'sub', x, y, reg: d, bi });
      const wide = fold64('sub', p.a, p.b, p.x, p.y);
      if (wide !== undefined) {
        rewriteHeld(p.reg, p.h, wide, 'hi', ins);
        rewriteHeld(d, l, wide, 'lo', ins);
      }
      return true;
    };

    // Where a refusal about ONE INSTRUCTION starts, spelled as frontend/ppc.ts spells it — the
    // artifact's decline text is read row by row across both ISAs.
    const site = (ins: Instr) => `cannot lift '${name}': '${ins.mnemonic}' at 0x${ins.addr.toString(16)}`;
    // Set by every case entitled to fold a relocation, cleared per instruction, and answered by
    // `relocPlaceholder`.
    let relocTaken = false;
    // The words loads into the discard register read whose pair half has not come yet (`emitLoad`):
    // each one's base register, or the symbol a relocation names, and its offset. IDO's -O1
    // scheduler puts frame reloads, argument loads and stores between the halves, a store through
    // the pair's own base among them (`s->a; s->b = x; g(x);` is `lw zero,0(t6); sw t7,8(t6);
    // lw a0,28(sp); jal g; lw at,4(t6)`). No access makes the `at` word anything but the pair half
    // — IDO never gives `at` a C value — so a word stays pending across every one of them. What ends
    // one: a write to its base register, which moves the address the half would read, and a call.
    let firstWords: { reg: string | undefined; sym: string | undefined; off: number }[] = [];
    // EVERY immediate this frontend turns into a value goes through here. objdump prints them as
    // numbers, so a non-numeric one means the operand is not an immediate at all — a relocation
    // spelling the reader failed to resolve, a label — and this refuses it naming the instruction,
    // rather than as the bare operand the shared `parseImm` would name.
    const imm = (ins: Instr, text: string | undefined): number => {
      const v = gasIntLiteral(text ?? '');
      if (v === null) {
        throw new FrontendUnsupportedError(
          `${site(ins)} has the non-numeric ` +
            `immediate '${text ?? ''}' where a number belongs — this frontend will not read it as one`,
        );
      }
      return v;
    };
    const decode = (ins: Instr) => {
      const [d, s, t] = ins.ops;
      relocTaken = false;
      if (ins.mnemonic.startsWith('jal')) {
        firstWords = [];
      } else if (ins.mnemonic !== 'lw') {
        const w = writtenReg(ins);
        firstWords = firstWords.filter((f) => f.reg === undefined || f.reg !== w);
      }
      // The GOT/small-data base register `gp` is set up by IDO's PIC prologue (`lui gp; addiu gp,gp,lo;
      // addu gp,gp,t9`, an `_gp_disp` HI16/LO16 pair). It is a RELOCATION base, never program data — and
      // reading `t9` for the `addu` would fabricate a phantom leading parameter (like the sp/r1 guards).
      // Its only real use, the GOT table-base `lw ...,0(gp)` in a jump-table dispatch, is subsumed by the
      // recovered `switch_br` (that block is elided). So a write to `gp` is transparent: skip it.
      if (writtenReg(ins) === 'gp') {
        return;
      }
      switch (ins.mnemonic) {
        case 'nop':
          break;
        case 'move': {
          // pseudo: addu/or rD,rS,zero
          if (frame !== null && isStackPtr(s)) {
            write(d, emitLaddr(0));
            break;
          }
          const raw = rawFrame(s);
          write(d, raw !== undefined && frameSums.has(raw) ? raw : read(s));
          break;
        }
        case 'li':
          write(d, constVal(imm(ins, s)));
          break; // pseudo: load immediate
        // `lui rD, hi` loads the 16-bit immediate into the UPPER half (mirrors PPC `lis`). Alone it
        // is the high half of a 32-bit literal; the following `ori`/`addiu` supplies the low half
        // and raise/const.ts folds the const/const pair into one 32-bit const — the form that
        // recompiles to this exact `lui;ori`.
        case 'lui':
          // `lui rD, %hi(SYM)` is the HIGH HALF of a global's address, so rD is defined as a
          // PLACEHOLDER value rather than a number (frontend/high-half.ts) and the `gaddr` itself
          // is emitted at the `%lo` that completes the address. Being REL, this half contributes
          // `hi_imm << 16` to the addend.
          if (ins.reloc?.type === 'R_MIPS_HI16') {
            relocTaken = true;
            const hi = mkValue(T.unk(32));
            highHalves.record(hi, {
              sym: ins.reloc.sym,
              addend: imm(ins, s ?? '0') << 16,
              addr: ins.addr,
              mnemonic: ins.mnemonic,
            });
            write(d, hi);
            break;
          }
          // `lui rD, 0x0` WITHOUT a relocation is not code any compiler wrote: `lui` of zero
          // writes zero, which `move rD,zero` says in one instruction. What does print it is a
          // relocatable object's UNRELOCATED high half, whose symbol lives in a record this lift
          // was never handed — the side table is optional, and a caller may simply not pass one.
          // Every refusal above covers a relocation that ARRIVED and was dropped; this covers the
          // one that never arrived, so `*(T *)0` is not the answer either way. A non-zero `lui` is
          // a genuine absolute address or literal high half (a linked dump, `lui;ori`).
          if (imm(ins, s) === 0) {
            throw new FrontendUnsupportedError(
              `${site(ins)} loads the high half 0x0 with no relocation on it — that is an ` +
                `unrelocated placeholder, not the value; the object's R_MIPS_HI16/LO16 records were not supplied ` +
                `with this disassembly (pass the object's \`objdump -s -r -t\` side table)`,
            );
          }
          write(d, constVal((imm(ins, s) << 16) >> 0));
          break;
        case 'addiu':
        case 'addi':
          // `addiu sp,sp,±N` is frame setup/teardown — transparent to dataflow (the stack-slot model
          // keys slots by literal sp-offset, so the frame base never needs a value). Skip it,
          // mirroring PPC's `addi r1`. Any OTHER read of sp falls through to `read`, which loud-fails.
          // Skipping is sound only for the frame every compiler builds, so the write is READ first:
          // from sp itself, by a literal (`addiu $sp, $sp, FS` or `0x18 + 0x8` refuses in `imm`),
          // and, in a function with one push, a release only of the bytes it took. A release of
          // another size leaves sp where no compiler leaves it, and skipped it reads as balanced.
          if (isStackPtr(d)) {
            const by = imm(ins, t);
            if (!isStackPtr(s ?? '') || (by > 0 && pushes.length < 2 && by !== frameSize)) {
              throw new FrontendUnsupportedError(
                `${site(ins)} moves sp ${isStackPtr(s ?? '') ? `by ${by}` : `from ${s ?? ''}`}, which ` +
                  `releases no frame this function pushed — no compiler emits it`,
              );
            }
            break;
          }
          if (frame !== null && ins.reloc === undefined) {
            if (isStackPtr(s)) {
              write(d, emitLaddr(imm(ins, t)));
              break;
            }
            const raw = rawFrame(s)!;
            const at = raw === undefined ? undefined : laddrAt.get(raw);
            if (at !== undefined) {
              movedCaptures.add(raw!);
              write(d, emitLaddr(at + imm(ins, t)));
              break;
            }
            const sum = raw === undefined ? undefined : frameSums.get(raw);
            if (sum !== undefined) {
              write(d, deferSum(sum.base + imm(ins, t), sum.index));
              break;
            }
          }
          // `addiu rD, rHi, %lo(SYM)` completes a global's address begun by a `lui %hi(SYM)`:
          // rD = &SYM (+ a byte offset into it). Emits the shared `gaddr` op.
          if (ins.reloc?.type === 'R_MIPS_LO16') {
            const at = pairLoHalf(ins, s, imm(ins, t));
            // The base of a jump table a dispatch reads from outside its block is no value but the
            // table base (frontend/jump-table.ts), which only that dispatch may take — and a table
            // base is never indexed.
            const table = { sym: ins.reloc.sym, addend: at.off };
            if (at.index === undefined && tableBases.wants(table)) {
              const base = mkValue(T.unk(32));
              tableBases.record(base, table, ins.addr);
              write(d, base);
              break;
            }
            const { base: g, off } = addressAt(ins, at);
            // `&SYM` (offset 0), or `&SYM + N` for a byte offset into the global. The `add` tree is
            // folded byte-correctly by memAccess when this address is a load/store base; if it
            // instead ESCAPES as a value, `assertDerefsTyped` declines it (the byte offset would
            // element-scale in C) — see the interior-global-pointer guard there.
            off !== 0 ? emitBin('add', d, g, constVal(off)) : write(d, g);
            break;
          }
          if (isZero(s)) {
            write(d, constVal(imm(ins, t)));
            break;
          } // li idiom
          emitBin('add', d, read(s), constVal(imm(ins, t)));
          break;
        case 'addu':
        case 'add': {
          // `addu rD,sp,zero` is Splat's spelling of objdump's `move rD,sp`: the frame base.
          if (frame !== null && isStackPtr(copiedReg(ins) ?? '')) {
            write(d, emitLaddr(0));
            break;
          }
          if (frame !== null && t !== undefined && isStackPtr(s) !== isStackPtr(t) && !isZero(isStackPtr(s) ? t : s)) {
            write(d, deferSum(0, read(isStackPtr(s) ? t : s)));
            break;
          }
          const [rs, rt] = [rawFrame(s), rawFrame(t)];
          const capturedAt = (v: Value | undefined) => (v === undefined ? undefined : laddrAt.get(v));
          const [cs, ct] = [capturedAt(rs), capturedAt(rt)];
          if ((cs === undefined) !== (ct === undefined)) {
            movedCaptures.add((cs === undefined ? rt : rs)!);
            write(d, deferSum((cs ?? ct)!, read(cs === undefined ? s : t)));
            break;
          }
          // `lui rH,%hi(S); addu rH,rH,idx; l*/s* x,%lo(S)(rH)` is ido's, KMC's and GCC 2.7.2's
          // `S[i]`: a runtime byte index added BETWEEN the halves. rD is still no value — it is an
          // indexed half (frontend/high-half.ts `index`) that only its `%lo` completes, to
          // `gaddr(S) + idx` at the halves' combined offset. Either operand order is accepted, as
          // `addu` commutes (every compiler measured puts rH first). Two halves added together
          // refuse: two addresses added is not an address. A COPY (`addu rD,rH,zero`) is no index:
          // it reads the half as a value and refuses, as `move` and `or rD,rH,zero` do.
          const [hs, ht] = copiedReg(ins) === undefined ? [halfIn(s), halfIn(t)] : [false, false];
          if (hs && ht) {
            throw new FrontendUnsupportedError(
              `${site(ins)} adds a high half to another high half — the sum of two addresses is not an address this frontend can write down`,
            );
          }
          if (hs || ht) {
            const idx = read(hs ? t! : s);
            const v = mkValue(T.unk(32));
            highHalves.index(v, readVar(hs ? s : t!, bi), idx, { addr: ins.addr, mnemonic: ins.mnemonic });
            write(d, v);
            break;
          }
          const [x, y] = [read(s), read(t)];
          if (!carryAdd(ins, d, x, y)) {
            wordSums.set(emitBin('add', d, x, y), { op: 'add', x, y, reg: d, bi });
          }
          break;
        }
        case 'subu':
        case 'sub': {
          const [x, y] = [read(s), read(t)];
          if (!borrowSub(ins, d, x, y)) {
            wordSums.set(emitBin('sub', d, x, y), { op: 'sub', x, y, reg: d, bi });
          }
          break;
        }
        case 'mul':
          emitBin('mul', d, read(s), read(t));
          break; // MIPS32 3-operand: rd = rs*rt
        case 'mult':
        case 'multu': {
          // 2-operand: hi/lo = d*s (both sources)
          const signed = ins.mnemonic === 'mult';
          mulState = { rs: read(d), rt: read(s), signed };
          divState = null;
          // A PRODUCT WHOSE TWO WORDS ARE BOTH READ IS ONE 64-BIT VALUE (`wideningProducts`): the
          // product of the two words widened as the mnemonic says — `mult` sign-extends, `multu`
          // zero-extends — whose `mflo` and `mfhi` are its halves. Spelled as the widen the
          // structurer reads (`concat(x, x >> 31)`, `concat(x, 0)`), so it prints
          // `(s64)a * (s64)b`. A `mfhi` read alone stays `mulh`, which is a magic division's.
          if (widening.has(ins)) {
            const irb = irBlocks[bi];
            const widen = (x: Value) =>
              pairs.fuseHalves(irb, x, signed ? kit.tmp('shr_s', [x], { imm: 31 }) : constVal(0));
            const wide = mkValue(T.unk(64));
            ops.push(mkOp('mul', { operands: [widen(mulState.rs), widen(mulState.rt)], results: [wide] }));
            mulState.wide = wide;
            if (ins === b.delay) {
              carriedProduct = { to: bi + 1, state: mulState };
            }
          }
          break; // overwrites hi/lo
        }
        // Hardware divide: `div zero,rs,rt` (raw two-operand form; `zero` rd = no pseudo mflo).
        // Record the operands; the following mflo/mfhi picks quotient vs remainder. The 3-operand
        // pseudo (`div rd,rs,rt`, rd≠zero) additionally writes the quotient to rd. GATED on
        // `capabilities.hwDivide`: a `div` on a target that declares no hardware divider is a
        // genuine anomaly, so it degrades to a loud `opaque` rather than being silently modelled.
        case 'div':
        case 'divu': {
          if (!target.capabilities.hwDivide) {
            divState = null;
            emitOpaqueDest(ins);
            break;
          }
          const signed = ins.mnemonic === 'div';
          divState = { rs: read(s), rt: read(t), signed };
          if (!isZero(d)) {
            emitBin(signed ? 'sdiv' : 'udiv', d, divState.rs, divState.rt);
          }
          break;
        }
        case 'mflo': // quotient, or product low word
          if (divState) {
            emitBin(divState.signed ? 'sdiv' : 'udiv', d, divState.rs, divState.rt);
          } else if (mulState?.wide !== undefined) {
            write(d, pairs.projectHalf(irBlocks[bi], mulState.wide, 'lo', ins));
          } else if (mulState) {
            emitBin('mul', d, mulState.rs, mulState.rt);
          } else {
            emitOpaqueDest(ins);
          }
          break;
        case 'mfhi': // remainder, or product HIGH word (magic-div)
          if (divState) {
            emitBin(divState.signed ? 'smod' : 'umod', d, divState.rs, divState.rt);
          } else if (mulState?.wide !== undefined) {
            write(d, pairs.projectHalf(irBlocks[bi], mulState.wide, 'hi', ins));
          } else if (mulState) {
            emitBin(mulState.signed ? 'mulh' : 'mulhu', d, mulState.rs, mulState.rt);
          } // → magicdiv
          else {
            emitOpaqueDest(ins);
          }
          break;
        case 'and':
          emitBin('and', d, read(s), read(t));
          break;
        case 'andi':
          emitBin('and', d, read(s), constVal(imm(ins, t)));
          break;
        case 'or':
          if (frame !== null && isStackPtr(copiedReg(ins) ?? '')) {
            write(d, emitLaddr(0)); // `or rD,sp,zero`, IDO's spelling of the same move
            break;
          }
          isZero(t) ? write(d, read(s)) : emitBin('or', d, read(s), read(t));
          break;
        case 'ori':
          emitBin('or', d, read(s), constVal(imm(ins, t)));
          break;
        case 'xor':
          emitBin('xor', d, read(s), read(t));
          break;
        case 'xori':
          emitBin('xor', d, read(s), constVal(imm(ins, t)));
          break;
        // `nor rD, x, zero` / `nor rD, zero, x` = ~x (GCC emits the zero in EITHER operand — e.g.
        // its branchless `x<0?0:x` uses `nor v0,zero,a0`; IDO tends to put zero second).
        case 'nor': {
          if (isZero(t)) {
            emitUn('not', d, read(s));
            break;
          }
          if (isZero(s)) {
            emitUn('not', d, read(t));
            break;
          }
          // true 2-source nor: rD = ~(rS | rT), two ops.
          const orRes = mkValue(T.unk(32));
          ops.push(mkOp('or', { operands: [read(s), read(t)], results: [orRes] }));
          emitUn('not', d, orRes);
          break;
        }
        case 'sll':
          kit.shImm('shl', d, read(s), imm(ins, t));
          break;
        case 'srl':
          kit.shImm('shr_u', d, read(s), imm(ins, t));
          break;
        case 'sra':
          kit.shImm('shr_s', d, read(s), imm(ins, t));
          break;
        // Variable shift `<op>v rD, rT, rS` = rD = rT <shift> rS: VALUE is rT (=s), AMOUNT is rS
        // (=t) — value-then-amount, unlike `slt rD,rS,rT`.
        case 'sllv':
          emitBin('shl', d, read(s), read(t));
          break; // rD = rT << rS
        case 'srlv':
          emitBin('shr_u', d, read(s), read(t));
          break;
        case 'srav':
          emitBin('shr_s', d, read(s), read(t));
          break;
        case 'negu':
        case 'neg':
          emitUn('neg', d, read(s));
          break;
        case 'not':
          emitUn('not', d, read(s));
          break; // pseudo (nor rD,rS,zero)
        case 'slt':
          emitCmp('icmp_slt', d, read(s), read(t));
          break;
        case 'slti':
          emitCmp('icmp_slt', d, read(s), constVal(imm(ins, t)));
          break;
        case 'sltu': {
          const [x, y] = [read(s), read(t)];
          unsignedLess.set(emitCmp('icmp_ult', d, x, y), { x, y, bi });
          break;
        }
        case 'sltiu':
          emitCmp('icmp_ult', d, read(s), constVal(imm(ins, t)));
          break;
        // typed memory: `off(base)` addressing. Width/signedness come from the mnemonic; the
        // base is typed a pointer-to-element during recovery, mirroring the Thumb frontend.
        case 'lw':
          emitLoad(ins, d, s, 4, true);
          break;
        case 'lh':
          emitLoad(ins, d, s, 2, true);
          break;
        case 'lhu':
          emitLoad(ins, d, s, 2, false);
          break;
        case 'lb':
          emitLoad(ins, d, s, 1, true);
          break;
        case 'lbu':
          emitLoad(ins, d, s, 1, false);
          break;
        case 'sw':
          emitStore(ins, d, s, 4);
          break; // d = source reg, s = off(base)
        case 'sh':
          emitStore(ins, d, s, 2);
          break;
        case 'sb':
          emitStore(ins, d, s, 1);
          break;
        // A call reaches here only from a delay slot (the fill loop lowers every other one), and a
        // transfer in a delay slot is one the ISA leaves undefined.
        case 'jal':
          throw new FrontendUnsupportedError(`${site(ins)} sits in the delay slot of a transfer`);
        case 'add.s':
        case 'sub.s':
        case 'mul.s':
        case 'div.s':
        case 'neg.s':
        case 'abs.s':
        case 'mov.s':
        case 'add.d':
        case 'sub.d':
        case 'mul.d':
        case 'div.d':
        case 'neg.d':
        case 'abs.d':
        case 'mov.d':
          emitFpArith(ins);
          break;
        case 'mfc1':
        case 'mtc1':
          emitFpMove(ins);
          break;
        case 'trunc.w.s':
        case 'trunc.w.d':
        case 'cvt.s.w':
        case 'cvt.d.w':
          emitFpConvert(ins);
          break;
        case 'cvt.s.d':
        case 'cvt.d.s':
          if (!mixed) {
            emitOpaqueDest(ins);
            break;
          }
          emitFpResize(ins);
          break;
        case 'c.eq.s':
        case 'c.lt.s':
        case 'c.le.s':
        case 'c.eq.d':
        case 'c.lt.d':
        case 'c.le.d':
          emitFpCompare(ins);
          break;
        case 'lwc1':
        case 'ldc1':
        case 'swc1':
        case 'sdc1':
          emitFpMemory(ins);
          break;
        default:
          emitOpaqueDest(ins);
          break; // unmodelled: an honest opaque, never a silent drop
      }
      // THE CHOKE POINT (mirrors the PPC frontend). Every case above either folded the relocation
      // or threw, so one still sitting here was DROPPED. An unmodelled `%lo` consumer (`lwc1`,
      // `swc1`, `ori`) lands here, which is what keeps "not modelled" from becoming "not emitted".
      if (ins.reloc && !relocTaken) {
        relocPlaceholder(ins);
      }
    };
    // A relocation no case folded. The printed immediate is a link-time placeholder — the literal 0
    // in a relocatable object — so finishing the lift would put that 0 where the symbol belongs.
    const relocPlaceholder = (ins: Instr): never => {
      const r = ins.reloc!;
      throw new FrontendUnsupportedError(
        `${site(ins)} carries '${r.type}' against ` +
          `'${r.sym}' but is not a modelled consumer of it — the printed immediate is a link-time ` +
          `placeholder, not the value`,
      );
    };
    // TRUSTWORTHINESS GUARD (mirrors the PPC frontend): an unmodelled instruction must not silently
    // drop its destination register — emit an honest `opaque`, which fails LOUD at assertResolved
    // whether or not anything reads that register (see frontend/opaque.ts for the policy).
    const emitOpaqueDest = (ins: Instr) => {
      // THE RELOCATION FIRST. `opaqueDest` would refuse an unmodelled `%lo` consumer for the
      // lesser reason — "no register destination" — or, for a form that HAS one, degrade it to an
      // opaque and lose the global access with it. Naming the relocation says which capability is
      // missing.
      if (ins.reloc) {
        relocPlaceholder(ins);
      }
      // storeClass: unmodelled MIPS stores, whose FIRST token is a register (a SOURCE, not a dest)
      // that would otherwise fabricate an opaque write to it while dropping the real memory write.
      // `swc1`/`sdc1` are in the list and are NOT reached by any spelling `fpReg` covers — an even
      // register is decoded (`emitFpMemory`), and an odd half, or one on a target with no float
      // homes, is an FP register by ISA, so the arm above claims it first — but that is a claim
      // about the PREDICATE, not about the ISA, and it is false for every
      // register spelling the predicate misses: the store then arrives here and is named by the
      // memory it writes instead of by the file it moves. So they are kept as a live backstop, and
      // `test/fp-refusal.test.ts` asserts the FP arm wins on each spelling rather than assuming it.
      // Everything else here is genuinely reachable: `swl`/`swr` are the unaligned pair, `sc`/`sd*`
      // the rest.
      // skipSafe `break`: the compiler-emitted divide-by-zero guard trap inside the hw-divide
      // idiom (KMC GCC `break 0x7`); recompiling the recovered `/` regenerates it, so it is
      // transparent by the same modelling as the divide itself (byte-exactness proven by the
      // hw-divide suites). Any other no-destination effect (syscall, cache, sync) throws.
      const od = opaqueDest(ins.mnemonic, ins.ops, {
        isReg: isMipsReg,
        isZero,
        // The coprocessor-1 register file. `isMipsReg` rejects `$f12` — the `$`-prefixed forms it
        // takes are the numeric GPRs (`$4`) — so without this arm an `add.s` is refused for the
        // lesser reason, "no register destination", while `mfc1 v0,$f12` has a destination it
        // ACCEPTS and would build an opaque whose source list quietly omits the register the
        // instruction actually read. The file is what is missing; say so.
        //
        // BOTH DIALECTS AND EVERY SPELLING, which is why this is `frontend/splat.ts`'s exported
        // constant and not a literal: the reader decides which tokens still carry a sigil when they
        // get here, so a predicate written twice is a predicate that can disagree with itself, and
        // each half of that disagreement is silent. Its docblock lists the spellings and says why
        // the sigil is required.
        fpReg: MIPS_FP_REG,
        // The FPU CONTROL register, which both moves spell `$31` — a GPR-shaped token no register
        // predicate can tell from an integer one. `ctc1`'s first operand is its SOURCE, so this
        // also stops an opaque being fabricated on a register the instruction only reads.
        fpControl: /^(cfc1|ctc1)$/i,
        storeClass: MIPS_STORE,
        skipSafe: /^(nop|ssnop|break)$/i,
        context: `${name} @0x${ins.addr.toString(16)}`,
      });
      if (!od) {
        return;
      } // $zero write or skip-safe (opaqueDest threw otherwise)
      const res = mkValue(T.unk(32));
      // carry the mnemonic so annotate mode can name the gap (`ASMLIFT_ERROR("unmodelled 'lwl'")`)
      ops.push(mkOp('opaque', { operands: od.srcRegs.map(read), results: [res], attrs: { mnemonic: ins.mnemonic } }));
      write(od.dst, res);
    };
    const emitUn = kit.un;
    // Arithmetic on the FPU's file, keyed by `mipsEvenFpKey` so both dialects' spellings of one
    // register are one SSA variable. Anything it cannot key — an odd half, a target with no float
    // homes — keeps the register-file refusal.
    const emitFpArith = (ins: Instr) => {
      const keys = ins.ops.map(mipsEvenFpKey);
      if (fpu === undefined || keys.length === 0 || keys.some((k) => k === null)) {
        emitOpaqueDest(ins);
        return;
      }
      const [dst, ...srcs] = keys as string[];
      const { op, width } = FP_ARITH[ins.mnemonic];
      if (op === 'copy') {
        write(dst, ofWidth(ins, readFloat(ins, srcs[0]), width));
        return;
      }
      if (op === 'fabs') {
        const x = ofWidth(ins, readFloat(ins, srcs[0]), width);
        const abs = absoluteValueOp(target, site(ins), x, (fn) => prototypes[fn]?.returns, name);
        ops.push(abs);
        write(dst, abs.results[0]);
        return;
      }
      const v = mkValue(mixed ? widthType(width) : fpType!);
      ops.push(mkOp(op, { operands: srcs.map((k) => ofWidth(ins, readFloat(ins, k), width)), results: [v] }));
      write(dst, v);
    };
    // A conversion between the precisions (`FP_RESIZE`), only in a function typed value by value.
    const emitFpResize = (ins: Instr) => {
      const keys = fpOperands(ins, [0, 1]);
      if (keys === null) {
        return;
      }
      const { op, from, to } = FP_RESIZE[ins.mnemonic];
      const v = mkValue(widthType(to));
      ops.push(mkOp(op, { operands: [ofWidth(ins, readFloat(ins, keys[1]), from)], results: [v] }));
      write(keys[0], v);
    };
    // AN FPU REGISTER HOLDS A FLOAT OR AN INTEGER WORD, and which is a fact about the instruction
    // that last wrote it: `trunc.w` and `mtc1` leave a word, everything else a float. Each read says
    // which it expects and refuses the other, so a word is never computed on as a float, nor a
    // float's bits moved out as an integer.
    const readFloat = (ins: Instr, key: string): Value => {
      const v = read(key);
      if (v.type.kind !== 'float') {
        throw new FrontendUnsupportedError(`${site(ins)} reads ${key} as a float, and it holds an integer word`);
      }
      return v;
    };
    const widthType = (width: 32 | 64) => (width === 64 ? T.f64() : T.f32());
    /** `v` as read by an instruction naming `width`: in a function typed value by value, a float of
     *  the other precision refuses, since a MIPS FPU instruction converts nothing it reads — a
     *  double's register read as a single is its low word's bits. A one-precision function's floats
     *  are all of its precision. */
    const ofWidth = (ins: Instr, v: Value, width: 32 | 64): Value => {
      if (mixed && !typeEquals(v.type, widthType(width))) {
        throw new FrontendUnsupportedError(
          `${site(ins)} reads a ${typeToString(v.type)} as a ${typeToString(widthType(width))}, which no compiled ` +
            'function does — not modelled',
        );
      }
      return v;
    };
    const readWord = (ins: Instr, key: string): Value => {
      const held = read(key);
      const v = literalWords.get(held) ?? held;
      if (v.type.kind === 'float') {
        throw new FrontendUnsupportedError(
          `${site(ins)} reads ${key} as an integer word, and it holds a float — moving a float's bits is not modelled`,
        );
      }
      return v;
    };
    // The keys of an instruction's FPU operands, or the register-file refusal where it names an odd
    // half or the target has no float homes.
    const fpOperands = (ins: Instr, at: readonly number[]): string[] | null => {
      const keys = at.map((i) => mipsEvenFpKey(ins.ops[i] ?? ''));
      if (fpu === undefined || keys.some((k) => k === null)) {
        emitOpaqueDest(ins);
        return null;
      }
      return keys as string[];
    };
    // `mfc1 rt, fs` / `mtc1 rt, fs`: an integer word between the files, unchanged. Which words came
    // IN is kept for `settleReturnHome`: the IR holds both homes as one value. A CONSTANT word moved
    // in is the single literal it spells (frontend/fpu.ts `singleLiteral`), and a word read of the
    // register still finds the word (`literalWords`).
    const emitFpMove = (ins: Instr) => {
      const keys = fpOperands(ins, [1]);
      if (keys === null) {
        return;
      }
      if (ins.mnemonic === 'mfc1') {
        write(ins.ops[0], readWord(ins, keys[0]));
      } else {
        const v = read(ins.ops[0]);
        const literal = singleLiteral(mixed ? T.f32() : fpType, constantWord(v), target.compilerBehaviors);
        if ('op' in literal) {
          ops.push(literal.op);
          literalWords.set(literal.op.results[0], v);
          literalMoves.add(ins);
          write(keys[0], literal.op.results[0]);
          return;
        }
        movedIn.add(v);
        write(keys[0], v);
      }
    };
    const emitFpConvert = (ins: Instr) => {
      const keys = fpOperands(ins, [0, 1]);
      if (keys === null) {
        return;
      }
      const { op, width } = FP_CONVERT[ins.mnemonic];
      const toInt = op === 'fptosi';
      const v = mkValue(toInt ? T.unk(32) : mixed ? widthType(width) : fpType!);
      const x = toInt ? ofWidth(ins, readFloat(ins, keys[1]), width) : readWord(ins, keys[1]);
      ops.push(mkOp(op, { operands: [x], results: [v] }));
      write(keys[0], v);
    };
    const emitFpCompare = (ins: Instr) => {
      const keys = fpOperands(ins, [0, 1]);
      if (keys === null) {
        return;
      }
      const { op: opcode, width } = FP_COMPARE[ins.mnemonic];
      const [lhs, rhs] = keys.map((k) => ofWidth(ins, readFloat(ins, k), width));
      const value = mkValue(T.unk(32));
      ops.push(mkOp(opcode, { operands: [lhs, rhs], results: [value] }));
      fcc = { opcode, lhs, rhs, value };
    };
    // A FLOAT LOAD OR STORE (`FP_MEMORY`), built by the one helper every FPU frontend shares
    // (frontend/fpu.ts `fpMemoryOp`), which refuses a precision the function does not compute in and
    // a store of anything but that float. The address is the integer access's: a `%lo` global
    // (`globalBase`), an access in the local area or through a frame sum (`frameAccess`), or a
    // register. An odd half, or a target with no float homes, keeps the register-file refusal.
    //
    // A FRAME SLOT IS NOT MEMORY HERE: a word there is a slot value (`emitStore`), and a float
    // through `sp` outside the local area refuses rather than be read through the stack pointer.
    // IDO and gcc keep float locals in such slots with no address taken (`swc1 $f4,0(sp)`), IDO
    // stores an unused float argument into its home (`swc1 $f12,0(sp)`), and IDO -O2 passes a float
    // after an integer through its home word (`sw a2,8(sp); lwc1 $f6,8(sp)`). The prologue's save of
    // a callee-saved FPR (`sdc1 $f20,8(sp)`, IDO and gcc, before the body names `$f20`) refuses under
    // its own reason, so a census of floats in frame slots does not count the FPR save model (both in
    // frontend/fpu.ts `refuseFloatFrameSlot`, the one copy every FPU frontend calls).
    //
    // A CALL BESIDE ONE reads a float argument in `$f12`/`$f14` and defines `$f0` only as its callee's
    // declaration says (frontend/call-plan.ts `lower`), and destroys every caller-saved FPR; a `jal`
    // whose callee states no FPRs refuses where a float may be its argument, a `jalr` through a pointer
    // nothing types lifts only where a call destroyed every FPU argument register on every path
    // (`CallLowering.provesIndirectArity`), and a tail `j` refuses function-wide, so a float loaded into
    // `$f12` as an argument, or stored from `$f0` as a result, never lifts as a dropped or a minted value.
    //
    // A FLOAT LOAD MAY READ A COMPILER'S LITERAL, which is no C object: one whose `%lo` proves the
    // entry is read as the literal (`rodataLiteral`), and every other load's address is asked
    // of the gate once every block is filled (frontend/fpu.ts `refuseFloatLiteralReads`, which says
    // why), so an address a loop carries is read with its back edge in place.
    /** `readAnonymousConstant`'s answer, refused where the entry is an object the object writes or
     *  takes the address of (`readOnlyEntryEscapes`). */
    const anonymousLiteral = (ad: AsmData, ins: Instr, sym: string, off: number, bytes: 4 | 8) => {
      const read = readAnonymousConstant(ad, sym, off, bytes);
      const escapes = read === undefined ? undefined : readOnlyEntryEscapes(ad, sym, ins, instrs);
      return escapes === undefined ? read : { refused: `${escapes}, so it is an object and not a literal` };
    };
    /** Whether every use of `sym` in this function but its `%hi` is a float load inside its first
     *  `bytes` bytes, so no instruction here reads past them, or forms an address that could: what
     *  lets a Splat entry longer than the access be read where the rest is zero padding
     *  (frontend/splat.ts `readSplatFloat`). The entry is this file's own, and this function its one
     *  reader (`splatReadOnlyFloats`). */
    const readsOnlyWithin = (sym: string, bytes: number) =>
      instrs.every(
        (o) =>
          o.reloc?.sym !== sym ||
          o.reloc.type === 'R_MIPS_HI16' ||
          (FP_MEMORY[o.mnemonic]?.kind === 'load' &&
            parseMem(o.ops[1] ?? '').off >= 0 &&
            parseMem(o.ops[1] ?? '').off + FP_MEMORY[o.mnemonic].bytes <= bytes),
      );
    /** The first instruction here that names `sym`, or any other read-only entry of the file, by
     *  other than its `%hi` and is no load: a store through the name, or an address formed from it
     *  (`addiu a0,v0,%lo(D)`) that a store or a callee may write through. A neighbour's address
     *  reaches the entry at an offset (`addiu v0,%lo(E)`; `swc1 $f12,4(v0)`), as the object's
     *  `readOnlyEntryEscapes` refuses any address in the section. The lines outside this function
     *  are read by frontend/splat.ts `readOnlyUsesOutside` (the entry's `escapes`). */
    const splatEntryEscapes = (sym: string) => {
      const { readOnly } = splatFloats!.get(sym)!;
      const o = instrs.find(
        (i) =>
          i.reloc !== undefined &&
          readOnly.has(i.reloc.sym) &&
          i.reloc.type !== 'R_MIPS_HI16' &&
          !MIPS_FRAME_LOAD.test(i.mnemonic),
      );
      if (o === undefined) {
        return undefined;
      }
      const at = `'${o.mnemonic}' at 0x${o.addr.toString(16)}`;
      const by = o.reloc!.sym === sym ? '' : ` by the neighbouring entry '${o.reloc!.sym}'`;
      return MIPS_STORE.test(o.mnemonic) && by === ''
        ? `is written by the ${at}`
        : `may be reached through the address the ${at} forms${by}`;
    };
    /** A Splat entry's bits for a load at byte `off` of `bytes`, or the reason it is no literal. */
    const splatLiteral = (sym: string, off: number, bytes: 4 | 8): ConstantBits => {
      const escapes = splatFloats!.get(sym)!.escapes ?? splatEntryEscapes(sym);
      return escapes !== undefined
        ? { refused: `${escapes}, so it is an object and not a literal` }
        : off !== 0
          ? { refused: `is read at byte ${off}, not whole — a literal is read whole` }
          : readSplatFloat(splatFloats!.get(sym)!, bytes, readsOnlyWithin(sym, bytes));
    };
    /** A FLOAT LOAD OF A COMPILER'S LITERAL, as the `fconst` its bytes spell (frontend/fpu.ts
     *  `constantLiteral`, which PowerPC's pool entry shares), or undefined where the address names no
     *  literal and the load stays memory under `refuseFloatLiteralReads`. IDO 7.1 loads `0.1f` (a
     *  single whose low half is nonzero) and every double literal from an anonymous `.rodata` entry
     *  by the section symbol, one entry per use (`lui at,%hi(.rodata); lwc1 $f4,%lo(.rodata)(at)`),
     *  and gcc 2.7.2 and KMC every double literal and the few singles they do not build with `mtc1`
     *  (-0.0f, the least denormals, `FLT_MAX`: 8 of 300 patterns; COMPILED at canonical flags), so
     *  the entry's bytes ARE the constant the source wrote. It is one where all of these hold:
     *   - the `%lo` completes a CONSTANT address under one symbol (`g` is that symbol's `gaddr`, no
     *     index added between the halves), the section's own symbol, at an offset no named symbol
     *     covers (frontend/asmdata.ts `readAnonymousConstant`: gcc reads a global `const float gk`
     *     through a `.rodata` relocation the symbol `gk` covers);
     *   - nothing in this function stores through a relocation against that symbol, and, in an
     *     object, nothing anywhere in it writes the entry or forms an address that may reach it
     *     (`readOnlyEntryEscapes`: IDO lists no symbol for a file-scope `static const` table, so its
     *     entries are told from literals only by their other uses);
     *   - a single's destination is no half of a register pair whose odd register the function
     *     names anywhere (`mtc1 zero,$f5`, a word moved into the other half): that pair may hold a
     *     double, and its even word is no single. A double moved as two words from one entry
     *     (`lwc1 $f5,%lo(D)`; `lwc1 $f4,%lo(D+4)`, gcc 2.7.2) is read here as the double, once
     *     (`doubleWordPairs`, `emitDoubleWords`).
     *  Past those, the entry IS a literal, and what refuses it is named: bytes the object does not
     *  hand over whole and unrelocated (`readConstant`), a precision or a value no literal spells
     *  (`constantLiteral`). A Splat tree's read-only entry is read the same way where it is the file's
     *  own (`splatFloats`, frontend/splat.ts `splatReadOnlyFloats`), by its name, whole or up to
     *  zero padding nothing here reads (`readsOnlyWithin`), where every use here of the name, or of
     *  any read-only neighbour, but its `%hi` is a load (`splatEntryEscapes`: an address formed with
     *  `addiu` may be stored through or handed to a callee), and nothing outside this function names
     *  it, or writes or forms an address in the file's read-only data (frontend/splat.ts
     *  `readOnlyUsesOutside`). */
    const rodataLiteral = (
      ins: Instr,
      g: { base: Value; off: number },
      bytes: 4 | 8,
      accessType: IrType,
    ): Value | undefined => {
      const def = ops.find((o) => o.results[0] === g.base);
      if (def?.opcode !== 'gaddr') {
        return undefined;
      }
      const sym = def.attrs.sym as string;
      const read: ConstantBits | undefined = splatFloats?.has(sym)
        ? splatLiteral(sym, g.off, bytes)
        : asmData === undefined || splat
          ? undefined
          : anonymousLiteral(asmData, ins, sym, g.off, bytes);
      const pair = fpPairKey(ins.ops[0] ?? '');
      if (
        read === undefined ||
        instrs.some((o) => o.reloc?.sym === sym && MIPS_STORE.test(o.mnemonic)) ||
        (bytes === 4 && instrs.some((o) => o.ops.some((t) => isOddFpr(t) && fpPairKey(t) === pair)))
      ) {
        return undefined;
      }
      const entry = splatFloats?.has(sym) ? `'${sym}' of this file` : `at ${sym}+0x${g.off.toString(16)}`;
      const literal = constantLiteral(accessType, bytes, read, target.compilerBehaviors);
      if ('refused' in literal) {
        throw new FrontendUnsupportedError(`${site(ins)} loads the read-only entry ${entry}, ${literal.refused}`);
      }
      ops.push(literal.op);
      return literal.op.results[0];
    };
    /** The second of a double's two word loads (`doubleWordPairs`; the first emitted nothing): the
     *  double literal the entry holds, read from the odd register's word, written to the pair. A pair
     *  the literal reader does not read refuses, as a word into an odd register always has. */
    const emitDoubleWords = (ins: Instr) => {
      const g = globalBase(ins, ins.ops[1] ?? '');
      const highOff = (g?.off ?? 0) - (isOddFpr(ins.ops[0] ?? '') ? 0 : 4);
      const literal =
        g === null ? undefined : rodataLiteral(ins, { base: g.base, off: highOff }, 8, mixed ? widthType(64) : fpType!);
      if (literal === undefined) {
        throw new FrontendUnsupportedError(
          `${site(ins)} and the 'lwc1' beside it load the two words of a double at '${ins.reloc?.sym}', which is no literal this reads — a double moved as two words is not modelled`,
        );
      }
      write(fpPairKey(ins.ops[0] ?? '')!, literal);
    };
    const fpAddress = (
      ins: Instr,
      bytes: 4 | 8,
      key: string,
      accessType: IrType,
    ): { base: Value; off: number } | { literal: Value } => {
      const mem = ins.ops[1] ?? '';
      const load = FP_MEMORY[ins.mnemonic].kind === 'load';
      const g = globalBase(ins, mem);
      if (g) {
        if (load) {
          const literal = rodataLiteral(ins, g, bytes, accessType);
          if (literal !== undefined) {
            return { literal };
          }
          literalReads.push({ site: site(ins), address: g.base });
        }
        return g;
      }
      const { off, base } = parseMem(mem);
      if (isStackPtr(base) && !inLocalArea(ins, off, bytes)) {
        refuseFloatFrameSlot(fpu!, site(ins), mem, {
          kind: FP_MEMORY[ins.mnemonic].kind,
          reg: key,
          namedBefore: instrs.some((o) => o.addr < ins.addr && o.ops.some((t) => fpPairKey(t) === key)),
        });
      }
      const at = frameAccess(ins, base, off, bytes);
      if (at !== undefined) {
        return { base: at, off: 0 };
      }
      const held = read(base);
      if (load) {
        literalReads.push({ site: site(ins), address: held });
      }
      return { base: held, off };
    };
    const emitFpMemory = (ins: Instr) => {
      const half = fpu === undefined ? undefined : wordPairs.get(ins);
      if (half !== undefined) {
        if (half === 'second') {
          emitDoubleWords(ins);
        } else {
          // the first word's `%lo` pairs with its `%hi` as any does; the second reads the entry
          globalBase(ins, ins.ops[1] ?? '');
        }
        return;
      }
      const m = FP_MEMORY[ins.mnemonic];
      const key = mipsEvenFpKey(ins.ops[0] ?? '');
      if (fpu === undefined || key === null) {
        emitOpaqueDest(ins);
        return;
      }
      // A CALLEE-SAVED FPR'S SAVE AND RESTORE, through the one save model (`saveInto`/`restoreFrom`):
      // an `sdc1` of one through `sp`, outside the local area, while it still holds the caller's
      // value is the prologue saving it (gcc 2.7.2 `float fckeep(float a){ return a * gf(3); }` keeps
      // `a` in `$f20` across the call: `sdc1 $f20,24(sp); mov.s $f20,$f12; jal gf; … ldc1 $f20,24(sp)`).
      // It emits nothing, and a call preserves the register (`clobberedByCall` does not list it). A
      // reload of a save slot into an FPR is its restore, under `restoreFrom`'s rules. A store of a
      // register this function already wrote is no save, as for a word (`emitStore`), and any other
      // access through such an offset keeps the frame-slot refusal.
      const mem = parseMem(ins.ops[1] ?? '');
      if (
        /^[sl]dc1$/.test(ins.mnemonic) &&
        isStackPtr(mem.base) &&
        ins.reloc === undefined &&
        !inLocalArea(ins, mem.off, 8)
      ) {
        if (ins.mnemonic === 'sdc1' && fpu.calleeSaved.includes(key) && ssa.holdsEntryValue(key, bi)) {
          saveInto(ins, key, mem.off, ins.ops[1] ?? '', 8);
          return;
        }
        if (ins.mnemonic === 'ldc1' && saveSlots.has(mem.off)) {
          restoreFrom(ins, key, mem.off, ins.ops[1] ?? '', 8, write);
          return;
        }
      }
      // AN INTEGER WORD MOVED THROUGH THE FPU (`wordMoves`, the one list of them, which the precision
      // reads too) is the integer access an `lw`/`sw` would have been, lowered by the integer path
      // itself (`emitLoad`/`emitStore`), frame slot and incoming stack argument alike: a store of
      // what a `trunc.w` left, and a load a `cvt.s.w`/`cvt.d.w` reads (KMC `return (float)e;` over a
      // fifth `int e` is `lwc1 $f0,16(sp); cvt.s.w`). Any other store is a float's, and `fpMemoryOp`
      // refuses a word there (`mtc1 a1,$f4; swc1 $f4,0(a0)`, a float argument o32 passes in a GPR,
      // which is not modelled).
      if (fpWords.has(ins) && (m.kind === 'load' || read(key).type.kind !== 'float')) {
        if (m.kind === 'load') {
          emitLoad(ins, key, ins.ops[1] ?? '', 4, true);
        } else {
          emitStore(ins, key, ins.ops[1] ?? '', 4);
        }
        return;
      }
      // typed value by value, an access is of its own precision, and a store of the other refuses
      const accessType = mixed ? widthType(m.width) : fpType!;
      const at = fpAddress(ins, m.bytes, key, accessType);
      if ('literal' in at) {
        write(key, at.literal);
        return;
      }
      const { base, off } = at;
      const access = { kind: m.kind, mnemonic: ins.mnemonic, bytes: m.bytes, base, off };
      if (m.kind === 'store') {
        ops.push(fpMemoryOp(name, accessType, { ...access, value: read(key) }));
        return;
      }
      const op = fpMemoryOp(name, accessType, access);
      ops.push(op);
      write(key, op.results[0]);
    };
    // `%lo` completes the address a `lui %hi` began. The pairing asks SSA — through `readVar`, not
    // `read`, which refuses a half — what `rHi` holds HERE, so a pair separated by unrelated
    // instructions folds while a register reused between the halves does not, and a half that
    // arrives only through a merge or a loop header comes back as the block parameter standing for
    // the join, which is not a half and refuses.
    const foldLoHalf = (ins: Instr, rHi: string, loImm: number): { base: Value; off: number } =>
      addressAt(ins, pairLoHalf(ins, rHi, loImm));
    /** `&SYM + off` (`+ index` for an indexed half), for the `%lo` at `ins` that completed it. `off`
     *  may be negative: `S[i - k]` puts the constant element in the `%lo`, whether the index is added
     *  between the halves (`lw v0,-4(v0)`, ido, KMC and GCC 2.7.2) or after a base completed first
     *  (`addiu v0,v0,%lo(S)-4; addu v0,a0,v0`, KMC and GCC 2.7.2), and the address is exactly
     *  `S + off` either way. */
    const addressAt = (ins: Instr, { off, index }: { off: number; index?: Value }): { base: Value; off: number } => {
      const g = emitGaddr(ins.reloc!.sym);
      if (index === undefined) {
        return { base: g, off };
      }
      const v = mkValue(T.unk(32));
      ops.push(mkOp('add', { operands: [g, index], results: [v] }));
      return { base: v, off };
    };
    /** The byte offset into its symbol of the address the `%lo` at `ins` completes, the pair proven,
     *  and the runtime byte index an indexed half added between the halves. */
    const pairLoHalf = (ins: Instr, rHi: string, loImm: number): { off: number; index?: Value } => {
      relocTaken = true;
      // `addressAt` adds the index back, so this consumer takes an indexed half.
      const hi = highHalves.pair(site(ins), rHi, readVar(rHi, bi), ins.reloc!.sym, undefined, true);
      // The addend is split across the two instruction immediates because MIPS is REL.
      return { off: hi.addend + loImm, index: hi.index };
    };
    // A displacement memory operand whose base is a `%hi` half: the global's address plus the
    // access offset. A non-`%lo` instruction returns null (the caller falls through to the ordinary
    // `off(base)` path).
    const globalBase = (ins: Instr, mem: string): { base: Value; off: number } | null => {
      if (ins.reloc?.type !== 'R_MIPS_LO16') {
        return null;
      }
      const { off, base } = parseMem(mem);
      return foldLoHalf(ins, base, off);
    };
    // The address an access in the local area, or through a frame sum, is made at — undefined for
    // every other access. A register the prologue SAVES may not be stored there: the save area is
    // outside it by construction, so a save inside it is a frame this does not describe.
    const frameAccess = (ins: Instr, base: string, off: number, width: number, stored?: string) => {
      if (isStackPtr(base)) {
        if (!inLocalArea(ins, off, width)) {
          return undefined;
        }
        if (stored !== undefined && savedByCallee(stored) && ssa.holdsEntryValue(stored, bi)) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': address-taken stack local — '${ins.mnemonic}' at 0x${ins.addr.toString(16)} saves the caller's ${stored} inside the local area, a frame this does not describe`,
          );
        }
        const at = emitLaddr(off);
        directAccesses.add(at);
        return at;
      }
      const raw = rawFrame(base);
      const sum = raw === undefined ? undefined : frameSums.get(raw);
      return sum === undefined ? undefined : materialize(sum, off);
    };
    // IDO reads a `volatile` doubleword nothing uses into the register PAIR its discard register
    // heads: `lw zero,0(a0)` then `lw at,4(a0)` (O32 pairs a register with the next one, and `at`
    // follows `zero`), measured at -O1 and -O0 for `volatile long long` and `volatile double`
    // through a pointer, an index and a global (`lui at` re-formed between the words), the `at`
    // word in the `jr`'s delay slot at -O1. So a word load into `at` is discarded too where it reads
    // the word above one the discard register took, at the same address, with no write to that
    // address's base register and no call between (`firstWords`); anywhere else `at` is the
    // assembler's own temporary.
    const loaded = (d: string, res: Value, discard: boolean) => {
      if (discard) {
        discarded.add(res);
      }
      write(d, res);
    };
    const emitLoad = (ins: Instr, d: string, mem: string, width: number, signed: boolean) => {
      const sym = ins.reloc?.type === 'R_MIPS_LO16' ? ins.reloc.sym : undefined;
      const { off: wordOff, base: wordBase } = parseMem(mem);
      const word = { reg: sym === undefined ? wordBase : undefined, sym, off: wordOff };
      const first =
        d === 'at' && width === 4
          ? firstWords.find((f) => word.reg === f.reg && word.sym === f.sym && word.off === f.off + 4)
          : undefined;
      const discard = discards(d) || first !== undefined;
      firstWords = firstWords.filter((f) => f !== first && (f.reg === undefined || f.reg !== d));
      if (discards(d) && width === 4) {
        firstWords.push(word);
      }
      const g = globalBase(ins, mem);
      if (g) {
        const res = mkValue(T.unk(32));
        ops.push(mkOp('load', { operands: [g.base], results: [res], attrs: { off: g.off, width, signed } }));
        loaded(d, res, discard);
        return;
      }
      const { off, base } = parseMem(mem);
      // An access inside the local area, or through a frame sum, is MEMORY (`inLocalArea`).
      const at = frameAccess(ins, base, off, width);
      if (at !== undefined) {
        const res = mkValue(T.unk(32));
        ops.push(mkOp('load', { operands: [at], results: [res], attrs: { off: 0, width, signed } }));
        loaded(d, res, discard);
        return;
      }
      // A word reload from a stack slot is transparent to dataflow — the SAME value spilled — so
      // route it through the slot SSA variable, not a `load` through `sp` (which would make `sp` a
      // spurious pointer parameter). Compiler spills/reloads are always word-width; sub-word `sp`
      // access is not spill output, so it stays on the memory path.
      if (spSlotSafe && isStackPtr(base) && width === 4) {
        if (saveSlots.has(off)) {
          restoreFrom(ins, d, off, mem, 4, write);
          return;
        }
        // SOUNDNESS GUARD (mirrors PPC frameLoad): only route through the slot SSA var if that slot was
        // actually STORED (has a reaching def). A word `lw` from an sp offset that was NEVER spilled is an
        // incoming STACK-PASSED argument (5th+ param, O32) or an uninitialised local. Without this,
        // readVar would FABRICATE a phantom entry parameter for the slot, silently emitting a function
        // of wrong arity that returns the wrong argument.
        //
        // The two are told apart by where the word is (`incomingStackKey`): a word at or past entry +
        // 16 is that argument, `@sarg<k>`, a parameter through the ordinary live-in path, as on
        // Thumb, merged with whatever this function stored there. Everything else keeps the
        // decline: a word of this frame, of the home area, or at an unproven depth. A sub-word or
        // floating-point incoming argument never reaches here (the `spSlotSafe` guard and the FP
        // arm).
        const incoming = incomingStackKey(ins, off);
        if (incoming !== undefined) {
          write(d, readVar(incoming, bi));
          return;
        }
        // A word of the frame this function OWNS (`ownedFrame`) that no store reaches is an
        // uninitialised local, which `readVar` answers with `undef` through the live-in model.
        const owned = ownedFrame();
        const ownsWord =
          owned !== undefined && depthAt?.get(ins) === frameSize && off >= owned.from && off + 4 <= owned.to;
        if (!ownsWord && !ssa.hasReachingDef(stackSlot(off), bi)) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': load from stack slot sp@${off} that was never stored ` +
              `(stack-passed argument beyond the 4 register args, or an address-taken/uninitialised local) — not modelled`,
          );
        }
        write(d, readVar(stackSlot(off), bi));
        return;
      }
      const res = mkValue(T.unk(32));
      ops.push(mkOp('load', { operands: [read(base)], results: [res], attrs: { off, width, signed } }));
      loaded(d, res, discard);
    };
    const emitStore = (ins: Instr, srcReg: string, mem: string, width: number) => {
      const g = globalBase(ins, mem);
      if (g) {
        ops.push(mkOp('store', { operands: [g.base, read(srcReg)], attrs: { off: g.off, width } }));
        return;
      }
      const { off, base } = parseMem(mem);
      const at = frameAccess(ins, base, off, width, srcReg);
      if (at !== undefined) {
        ops.push(mkOp('store', { operands: [at, read(srcReg)], attrs: { off: 0, width } }));
        return;
      }
      // A word spill to a stack slot (an argument home slot `sw a0,0(sp)`, or a local): record the
      // slot's value in SSA, do NOT emit a `store` through `sp`. A never-reloaded spill (the ABI
      // home-slot store) then has no uses and simply drops. See isStackPtr / spSlotSafe.
      if (spSlotSafe && isStackPtr(base) && width === 4) {
        // A global register variable's register is never saved — compiled code stores it only as a
        // value, the outgoing stack argument `k(1, 2, 3, 4, g)` is (`sw s0,16(sp)`) — and the builder
        // records no definition for one (its writes are stores to the global), so "still holds the
        // entry value" is no evidence of a save there.
        if (savedByCallee(srcReg) && !liveIns.globalRegs?.has(srcReg) && ssa.holdsEntryValue(srcReg, bi)) {
          saveInto(ins, srcReg, off, mem, 4);
          return;
        }
        refuseMixedSlot(ins, mem, off, 'value');
        valueSlots.add(off);
        // an assignment to an incoming stack parameter is that parameter's SSA variable
        const incoming = incomingStackKey(ins, off);
        writeVar(incoming ?? stackSlot(off), bi, read(srcReg));
        if (incoming === undefined) {
          outgoingWordState[bi].set(off, 'stored');
        }
        return;
      }
      ops.push(mkOp('store', { operands: [read(base), read(srcReg)], attrs: { off, width } }));
    };

    // A CALL, WITH ITS DELAY SLOT RUN FIRST: the word at `jal + 4` executes before the callee is
    // entered, so it can set an argument up (KMC stores argument 5 there). The plan answers what
    // the callee's declaration says (`frontend/call-plan.ts`); what is O32's alone is here: where
    // argument k ≥ 4 lives, and the guess that cannot see past a3.
    //
    // A `jalr` is the same call through the address `through` holds — read before its delay slot runs,
    // as the jump reads it — planned through the pointer's declared type where one is proven
    // (frontend/indirect-callee.ts), and otherwise at a proven arity (`CallLowering.provesIndirectArity`).
    const lowerJal = (ins: Instr, through?: { address: Value; reg: string }) => {
      const at = `0x${ins.addr.toString(16)}`;
      // this block's outgoing words as the call is reached, before it takes any
      const wordsHere = new Map(outgoingWordState[bi]);
      if (through !== undefined) {
        const own = ownDeclarationOf(name, prototypes, options.contextOwnProto);
        const declared = declaredPointerOf(ssa.irBlocks, through.address, context, target, {
          paramReg: ssa.paramReg,
          name,
          own: own?.proves === true ? own.proto : undefined,
        });
        lowerCall(ins, at, wordsHere, { ...through, ...(declared === undefined ? {} : { declared }) });
        return;
      }
      const callee = jalCallee(ins, splat);
      if (callee?.startsWith('.')) {
        throw new FrontendUnsupportedError(
          `${site(ins)} is relocated against the section '${callee}' — a callee known only by its offset ` +
            'in a section has no name to call it by',
        );
      }
      if (callee === undefined || !/^[A-Za-z_]\w*$/.test(callee)) {
        throw new FrontendUnsupportedError(
          `${site(ins)} has no callee symbol — no R_MIPS_26 relocation names it, and its operand ` +
            `'${ins.ops[0] ?? ''}' is not a name`,
        );
      }
      lowerCall(ins, at, wordsHere, callee);
    };
    const lowerCall = (
      ins: Instr,
      at: string,
      wordsHere: Map<number, 'stored' | 'taken'>,
      callee: string | IndirectCallee,
    ) => {
      // how a refusal names the callee: its name, or the register a call through one goes through
      const named = typeof callee === 'string' ? callee : `(*${callee.reg})`;
      if (frameSize === undefined) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': the call at ${at} is made in a frame that is not one 'addiu sp,sp,-N', so ` +
            'where its outgoing stack arguments end is not known',
        );
      }
      // A CALL NOTHING DECLARES TAKES THE WORDS ITS CALLEE'S BODY LOADS, where exactly those reach
      // it staged (frontend/stackargs.ts, "THE CALLEE'S BODY": the same rule, `bodyBlockAgrees`,
      // asked here of SSA's reaching definitions, which O32 has when its calls are lowered):
      // the body loads incoming word n-1, so the call takes at least n stack words, and a word past
      // them that nothing staged is no argument. Licensed only where the words `[16, 16+4n)` are
      // written on every path to the call beneath the loaded-word bound and inside the frame, and
      // no other word of the area there reaches it; asked only once a word does. KNOWN GAP: a
      // frame with a local area (`frame`) is not licensed, since that area is partitioned off the
      // DECLARED widest call before any call is lowered (`stackWordsOf` above), so such a call keeps
      // the refusals below.
      // A word an earlier call took as its stack argument is pending for no later one until it is
      // stored again (`outgoingWordState`), as frontend/stackargs.ts's dataflow ends it at the call
      // whose block held it. A block not filled yet holds no state, so each licence is judged again
      // once every block is (`bodyLicences`).
      // ON IDO, A CALLEE WHOSE BODY PROVES EVERY STACK WORD IT READS (`calleeBody.stackWordsExact`: a
      // body that lifts naming no sp but its own frame adjustment, `mipsLiftsIncomingStackAsParams`)
      // is handed every word staged for it, read or not (frontend/stackargs.ts, "AN EXACT BODY",
      // `exactBodyBlock`): `g(x, gB, gC, 3, 1)` to a `g` that ignores its fifth passes the 1. Not on
      // gcc 2.7.2 or kmc, whose first local may sit where that word does (below), so a call there is
      // passed only the words its callee's body loads. What Thumb needs beside that licence it has
      // here already, or does not need:
      //   - no other reader takes such a word. This function loads none (`loadedWordBound`), and
      //     licenses nothing in a frame with a local area (`frame`), the only frame a register formed
      //     from sp lifts in, so no escaped address, index or capture reaches one;
      //   - a later call never meets a word an earlier one was passed unread, whatever order the
      //     words were staged in: the call ends every word it takes (`outgoingWordState`), so a later
      //     call is licensed no block holding it, its guess sees the store reaching it and refuses
      //     unless its callee's body reads no stack word at all, and a declared one refuses the taken
      //     word (`refuseTakenWord`); stackargs.ts needs `stagedStackWordReachesOnlyItsCall` there,
      //     which no O32 compiler states.
      // The callee owns the home words `[0, 16)` of its incoming area, and IDO stores a0..a3 there,
      // but no staged argument lives there, so they bear on no licence.
      const licensedStackWords = (): number | undefined => {
        if (
          typeof callee !== 'string' ||
          frame !== null ||
          !asksCalleeBody(Object.hasOwn(prototypes, callee) ? prototypes[callee] : undefined)
        ) {
          return undefined;
        }
        const reaching = [...valueSlots].filter(
          (off) =>
            off >= STACK_ARGS_AT &&
            off < frameSize &&
            off < loadedWordBound &&
            ssa.hasReachingDef(stackSlot(off), bi) &&
            outgoingWordReaches(off, bi, 'stored', wordsHere),
        );
        if (reaching.length === 0) {
          return undefined;
        }
        // O32 can skip an argument register for an 8-aligned argument, so the plan's count — every
        // register, then the block — holds only where each register is one this call sets up: a
        // register still at its entry value on some path may be the skipped word, and taken as an
        // argument it is a parameter this function does not have. (The callee's half of the same
        // proof is frontend/callee-body.ts `readsEveryArgReg`.) Save one that holds its entry value
        // on every path where this function's own declaration surely puts one of its integer word
        // parameters (`ownLeadingWordParamsOn`, the rule frontend/call-plan.ts `decideGap` reads a
        // gap by): that is a parameter it has, passed on (`g(x, gB, gC, 3, 1)` leaves x in a0).
        // Asked `orRead`, since IDO's home store `sw a0,32(sp)` reads a0, and a read of the entry
        // value is still the entry value; `decideGap` and the save-slot test ask without it.
        const own = ownDeclarationOf(name, prototypes, options.contextOwnProto);
        const surelyOwn = own?.proves === true ? ownLeadingWordParamsOn(name, own.proto, target) : 0;
        if (
          ARG_REGS.some(
            (r, k) =>
              !ssa.writtenOnEveryPath(r, bi, () => false) && !(k < surelyOwn && ssa.holdsEntryValue(r, bi, true)),
          )
        ) {
          return undefined;
        }
        const may = reaching.map((off) => off - STACK_ARGS_AT);
        const must = (o: number) =>
          ssa.writtenOnEveryPath(stackSlot(STACK_ARGS_AT + o), bi, () => false) &&
          !outgoingWordReaches(STACK_ARGS_AT + o, bi, 'taken', wordsHere);
        // a body is passed staged words only where it reads every argument register
        // (frontend/callee-body.ts `CalleeReadsEveryArgRegister`): one that reads fewer may take a
        // `long long` that skips a3, and what sits in a3 and from 16(sp) up may be this function's
        // temporaries and a dead spill (gcc 2.7.2 spills a DImode `isqrt64` argument to 16/20(sp)
        // and never loads it)
        if (options.calleeBody?.readsEveryArgRegister?.(callee) !== true) {
          return undefined;
        }
        // A body that proves every word it reads takes every word staged for it, read or not, on IDO
        // only: there a dead local never sits in the outgoing area. Where the locals start at the end
        // of the outgoing area (`compilerBehaviors.o32LocalArea` 'above-outgoing-area', gcc 2.7.2 and
        // kmc), a frame whose widest call takes no stack word keeps its first local at 16(sp), and a
        // local stored but never loaded leaves no local area (`measureO32Frame`): `volatile u32 v;
        // v = x * 5; g(x, gB, gC, 3);` and `g(x, gB, gC, 3, x * 5)` compile to the same bytes on gcc
        // 2.7.2, as do `u32 t[2]; t[0] = x; t[1] = gB; g(x, gB, gC, 3);` and `g(x, gB, gC, 3, x, gB)`
        // on both. A word the body never reads is then as much the local as an argument, so the
        // argument count is not decidable, and the call there is passed exactly the words its body
        // loads (`bodyBlockAgrees` below). IDO keeps its locals above the saved registers, where no
        // call's stack word lies.
        const exact =
          target.compilerBehaviors.o32LocalArea === 'above-outgoing-area'
            ? undefined
            : options.calleeBody?.stackWordsExact?.(callee);
        if (exact !== undefined) {
          const block = exactBodyBlock(exact, may, must);
          if (block === undefined) {
            return undefined;
          }
          bodyLicences.set(ins, { bi, here: wordsHere, n: block.length, reads: exact, callee });
          return block.length;
        }
        const n = options.calleeBody?.stackWords?.(callee) ?? 0;
        return bodyBlockAgrees(n, may, must)
          ? (bodyLicences.set(ins, { bi, here: wordsHere, n, reads: n, callee }), n)
          : undefined;
      };
      const took: number[] = [];
      calls.lower({
        callee,
        ssa,
        bi,
        read,
        write,
        pairs: {
          fuse: (lo, hi) => pairs.fuseHalves(irBlocks[bi], lo, hi),
          project: (whole, half) => pairs.projectHalf(irBlocks[bi], whole, half, ins),
          halfOf: pairs.halfOf,
        },
        ...(fpu === undefined
          ? {}
          : {
              fpu: {
                read: (r: string) => readVar(r, bi),
                write: (r: string, v: Value) => writeVar(r, bi, v),
                type: fpType,
                inUse: fpuInstr !== undefined,
              },
            }),
        get stackWords() {
          return licensedStackWords();
        },
        // ARGUMENT WORD k ≥ 4 travels in `16+4(k-4)(sp)`, inside the one frame this function pushed
        stackWord: (k) => {
          const off = STACK_ARGS_AT + 4 * (k - ARG_REGS.length);
          if (off >= frameSize) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': outgoing stack argument ${k + 1} of '${named}' at ${at} travels in ` +
                `${off}(sp), past the ${frameSize}-byte frame this function pushed`,
            );
          }
          if (!valueSlots.has(off) || !ssa.hasReachingDef(stackSlot(off), bi)) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': outgoing stack argument ${k + 1} of '${named}' at ${at} travels in ` +
                `${off}(sp), and no value stored there reaches the call`,
            );
          }
          // a word an earlier call took is the earlier callee's, not the value stored there, on the
          // blocks filled so far; the rest are judged once every block is (`declaredTakes`)
          if (outgoingWordReaches(off, bi, 'taken', wordsHere)) {
            refuseTakenWord(named, ins.addr, off);
          }
          took.push(off);
          outgoingWordState[bi].set(off, 'taken');
          return readVar(stackSlot(off), bi);
        },
        // a pending `%hi` half and a table base are no argument
        placeholders,
        parked,
        marker,
        scaledIndex,
        guess: {
          // a gap in the argument registers refuses, naming this address (`fallbackArgc`)
          at: ins.addr,
          // A GUESS THAT FILLS a0..a3 CANNOT SAY WHERE THE LIST ENDS: a word of the outgoing area that
          // reaches the call is argument 5 onward, or a local the compiler put there.
          refuse: (argc) => {
            // …and with a local area a guess says less still. A word staged for the call above the
            // home area may be MEMORY there, which the slot test below cannot see; and a word
            // staged below it reaches the call whether or not a3 is set, since an 8-aligned
            // argument (`long long`, a struct holding one) skips a3 for the stack. Where the
            // loaded-word bound reaches the local area, no word of it is a stack argument, and the
            // slot test below sees every word that can be one.
            if (frame !== null) {
              if (argc >= ARG_REGS.length && loadedWordBound > frame.area.from) {
                throw new FrontendUnsupportedError(
                  `cannot lift '${name}': outgoing stack arguments not modelled — the undeclared call to '${named}' ` +
                    `at ${at} fills a0..a3 in a frame whose local area holds a captured address, so where its ` +
                    'stack words end is not known',
                );
              }
              const staged = [...valueSlots]
                .filter(
                  (off) =>
                    off >= STACK_ARGS_AT &&
                    off < frame.area.from &&
                    off < loadedWordBound &&
                    ssa.hasReachingDef(stackSlot(off), bi),
                )
                .sort((x, y) => x - y)[0];
              if (staged !== undefined) {
                throw new FrontendUnsupportedError(
                  `cannot lift '${name}': outgoing stack arguments not modelled — the word stored to ${staged}(sp), ` +
                    `below the local area, reaches the undeclared call to '${named}' at ${at}, where a stack ` +
                    'argument travels',
                );
              }
            }
            // WHATEVER argc IS: a guess that leaves a3 (or more) unset says nothing of the stack
            // either, since an argument it cannot see (one passed through a register this function
            // never writes, `F(b, a, c, d, 7)`, or an 8-aligned one that skips a3) puts the words
            // after it there. So every staged word that reaches the call refuses, save one at or
            // above the loaded-word bound, which is a local's
            const reaching = [...valueSlots]
              .filter(
                (off) =>
                  off >= STACK_ARGS_AT &&
                  off < frameSize &&
                  off < loadedWordBound &&
                  ssa.hasReachingDef(stackSlot(off), bi),
              )
              .sort((x, y) => x - y);
            // …save words an earlier call took and nothing stored again, at a callee whose body
            // proves it reads no stack word: no word there is its argument, and it reads none of
            // them. Judged again once every block is filled, as a licence of no words
            // (`bodyLicences`), so a path not filled yet that brings one in stored refuses.
            if (
              typeof callee === 'string' &&
              frame === null &&
              reaching.length > 0 &&
              reaching.every((off) => !outgoingWordReaches(off, bi, 'stored', wordsHere)) &&
              asksCalleeBody(Object.hasOwn(prototypes, callee) ? prototypes[callee] : undefined) &&
              options.calleeBody?.stackWordsExact?.(callee) === 0
            ) {
              bodyLicences.set(ins, { bi, here: wordsHere, n: 0, reads: 0, callee });
              return;
            }
            const passed = reaching[0];
            if (passed !== undefined) {
              const filled =
                argc === 0
                  ? 'no argument register'
                  : argc === 1
                    ? 'a0'
                    : `a0..${ARG_REGS[Math.min(argc, ARG_REGS.length) - 1]}`;
              throw new FrontendUnsupportedError(
                `cannot lift '${name}': outgoing stack arguments not modelled — the undeclared call to '${named}' ` +
                  `at ${at} fills ${filled}, ` +
                  `and the word stored to ${passed}(sp) reaches it where an argument past the registers travels`,
              );
            }
          },
        },
      });
      if (took.length > 0 && !bodyLicences.has(ins)) {
        declaredTakes.set(ins, { bi, here: wordsHere, offs: took, callee: named });
      }
      // hi and lo are the callee's to overwrite
      divState = null;
      mulState = null;
    };
    for (let i = 0; i < b.body.length; i++) {
      const ins = b.body[i];
      if (ins.mnemonic !== 'jal' && ins.mnemonic !== 'jalr') {
        decode(ins);
        continue;
      }
      const reg = ins.ops[ins.ops.length - 1];
      const through = ins.mnemonic === 'jalr' ? { address: read(reg), reg } : undefined;
      const slot = b.body[i + 1];
      if (slot?.addr !== ins.addr + 4) {
        throw new FrontendUnsupportedError(
          `${site(ins)} — its delay slot at 0x${(ins.addr + 4).toString(16)} is not the next instruction of ` +
            'its block (a branch target, a control transfer, or missing), so it does not run before this call alone',
        );
      }
      decode(slot);
      i++;
      lowerJal(ins, through);
    }

    // Terminator. For a conditional branch, capture the comparison operands from the register
    // state BEFORE the delay slot runs, then run the delay slot, then emit the cond_br.
    const br = b.branch;
    // A branch target must land on a block boundary. If it does not (an out-of-range / mid-instruction
    // target — a tail branch out of the function, or flow this frontend hasn't recovered), fail LOUD
    // and catchably here rather than building a successor to `undefined` and surfacing as the opaque
    // internal `verify` error "successor of 'cond_br' is not a block of this fn".
    const succ = (addr: number): Successor => {
      const j = idxOf.get(addr);
      if (j === undefined) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': branch to 0x${addr.toString(16)} is not a block boundary ` +
            `(out-of-range / mid-instruction target — tail branch or unrecovered control flow)`,
        );
      }
      return { block: irBlocks[j], args: [] };
    };

    // `bc1t` is taken on the code a compare in this block set, `bc1f` on its logical NOT, which is
    // the UNORDERED compare (`NEGATED_FCMP`): `!(a < b)` is true on a NaN, and `a >= b` is not. A
    // compare in the delay slot would set the code after the branch read it.
    const fpCondValue = (ins: Instr): Value => {
      if (fcc === null) {
        throw new FrontendUnsupportedError(`${site(ins)} tests a condition code no compare in its block set`);
      }
      if (b.delay && b.delay.mnemonic in FP_COMPARE) {
        throw new FrontendUnsupportedError(`${site(ins)} has a compare in its delay slot`);
      }
      if (FP_COND_BRANCH[ins.mnemonic]) {
        return fcc.value;
      }
      const v = mkValue(T.unk(32));
      ops.push(mkOp(NEGATED_FCMP[fcc.opcode], { operands: [fcc.lhs, fcc.rhs], results: [v] }));
      return v;
    };

    // Recovered dense switch: dispatch a `switch_br` over the scrutinee (N case blocks, dense
    // 0..N-1, + default). The scrutinee is the value the `sltiu` bounded, so it is read BEFORE the
    // `beqz` delay slot runs, as a conditional branch reads its operands: IDO can scale the index
    // IN PLACE there (`sll t6,t6,2`), and reading after the slot would switch on `k << 2` over the
    // unscaled labels 0..N-1. The slot still runs, because it can also compute the DEFAULT value
    // (IDO's `li v0,-1`, read by the default block).
    const jt = br ? jts.get(br.addr) : undefined;
    if (jt) {
      const scrut = readVar(jt.scrutReg, bi);
      if (b.delay) {
        decode(b.delay);
      }
      if (jt.hoisted) {
        tableBases.demand(jt.hoisted, bi, jt.jrAddr);
      }
      pushSwitchBr(ops, scrut, [...jt.caseAddrs, jt.defaultAddr].map(succ));
      return;
    }

    if (br && isCond(br)) {
      const cond = br.mnemonic in FP_COND_BRANCH ? fpCondValue(br) : condValue(br, ops, read, constVal, cmpDef);
      // A NULLIFIED slot is not decoded here: it is its own block on the taken edge, and the
      // not-taken edge skips past it (toBlocks). Every pass after this one sees ordinary
      // conditional execution.
      if (b.delayAnnulled) {
        ops.push(mkOp('cond_br', { operands: [cond], successors: [succ(br.addr + 4), succ(br.addr + 8)] }));
        return;
      }
      if (b.delay) {
        decode(b.delay);
      }
      ops.push(mkOp('cond_br', { operands: [cond], successors: [succ(br.target!), succ(br.addr + 8)] }));
      return;
    }
    if (b.delay) {
      decode(b.delay);
    } // unconditional / return: delay slot just executes first

    if (!br || isReturn(br)) {
      // A HIGH HALF IN v0 IS NOT A RETURN VALUE. `v0` is both MIPS's return register and an
      // ordinary caller-saved scratch, so a void function can end with a half still live in it
      // (`lui v0,%hi(g); lw v1,%lo(g)(v0); … ; sw v1,%lo(g)(v0)`). Counting that def hands the
      // placeholder to the `ret` op, and the whole function then declines at `assertNoneEscaped` —
      // loud, but for a merge that never happened. Rejecting it gives the honest void return.
      // PowerPC reads its return register through the guard, so the refusal it would get is already
      // the right one; it passes this same predicate to its call-arity count.
      //
      // NOR IS WHAT A VOID CALLEE LEFT IN v0. The call writes no v0 and destroys it, and `holdsValue`
      // ends a path there, so a function that ends on that call returns nothing.
      if (!br) {
        // A nullified slot's block leaves by its branch's TARGET, which need not be the next
        // address, so `fallthrough` is claimed only where control really does fall through.
        const to = succAddrs.get(b)![0];
        const next = (b.body[b.body.length - 1]?.addr ?? b.startAddr) + 4;
        ops.push(mkOp('br', { attrs: to === next ? { fallthrough: true } : {}, successors: [succ(to)] }));
        return;
      }
      // A FLOAT RETURN its own declaration states (frontend/fpu.ts `returnHomeRule`) makes `v0`
      // scratch like any other integer register. An undecided one returns `v0` here, and
      // `settleReturnHome` may hand the return the float home instead.
      //
      // NOR ANYTHING AT ALL WHERE THE FUNCTION'S OWN DECLARATION IS VOID. Then `v0` is scratch on every
      // path: a loop can leave a value in it on one path while a void callee destroyed it on another
      // (`for (..) if (t[i] == 7) { Ping(i); return; }`), and reading it would join the callee's
      // leftover into a return the declaration says carries nothing — refused as a stale read
      // (ssa.ts `refuseStaleCallerSavedReads`), and dropped unread after the lift anyway (pipeline.ts
      // `dropVoidReturnOperands`). The same declaration `ownReturnFitsAWord` reads.
      const returnsWord =
        !floatReturn &&
        !declaresVoidReturn(own) &&
        ssa.holdsValue(RET, bi, (v) => !placeholders.has(v) && !parked(v, RET));
      // A 64-BIT INTEGER RETURN COMES BACK IN v0:v1, the high word in v0, and this lowering returns
      // one word: returning v0 alone hands back the high word with the low one dropped, a function
      // that compiles and returns the wrong value (`long long f(int a, int b, int c, int d,
      // long long e) { return e; }` read as `return a4;`). Where v1 was last written for the caller
      // (`v1MayHoldLowWord`) this refuses, unless the function's own declaration says the return
      // fits a word. Modelling the pair is the capability this stands in for.
      //
      // An UNDECIDED home may yet be the float one alone (frontend/fpu.ts `carryFloatHome`), and then
      // v0 and v1 are both scratch: IDO's `float lpv(float a, int n, int *p)` leaves a dead `move
      // v1,a1` at its return. So that refusal waits until the return is known to read v0.
      //
      // …UNLESS v0 HOLDS THE HIGH HALF OF A 64-BIT VALUE THIS LIFT BUILT, and v1 its low half on every
      // path (`pairReturns`, judged once every block is filled): then the return is that value.
      const mayPair = returnsWord && !ownReturnFitsAWord && v1MayHoldLowWord(blocks, preds, bi);
      const retOps = floatReturn ? [read(fpu!.returnReg)] : returnsWord ? [readVar(RET, bi)] : [];
      const high = returnsWord && !ownReturnKeepsAWord ? pairs.halfOf.get(retOps[0]) : undefined;
      const ret = mkOp('ret', { operands: retOps });
      if (high?.half === 'hi') {
        pairReturns.push({ ret, bi, whole: high.whole, addr: br.addr, mayPair });
      } else if (mayPair) {
        pairReturnAt ??= br.addr;
        if (homeRule.home !== 'undecided') {
          refusePairReturn(br.addr);
        }
      } else if (returnsWord && !ownReturnFitsAWord) {
        wordReturns.push({ ret, bi, addr: br.addr });
      }
      ops.push(ret);
      returns.push({ op: ret, bi });
      return;
    }
    // unconditional branch
    ops.push(mkOp('br', { successors: [succ(br.target!)] }));
  };

  blocks.forEach((b, bi) => {
    fillBlock(b, bi);
    ssa.markFilled(bi);
  });
  // A 64-BIT RETURN IN v0:v1. v0 holds the high half of `whole` (the read the return made), and the
  // pair's second register must hold the same value's low half on EVERY path into the return, with
  // no call destroying it since — a path that brings anything else, or nothing, keeps the word
  // return and its refusal. The halves are SSA values, so the proof is about the value the machine
  // computed, wherever the scheduler put its instructions.
  for (const { ret, bi, whole, addr, mayPair } of pairReturns) {
    if (lowHalfHeldAtReturn(target, pairs, ssa.everyReachingDef, bi, whole)) {
      ret.operands[0] = whole;
    } else if (mayPair) {
      pairReturnAt ??= addr;
      if (homeRule.home !== 'undecided') {
        refusePairReturn(addr);
      }
    } else if (!ownReturnFitsAWord) {
      wordReturns.push({ ret, bi, addr });
    }
  }
  // A WORD RETURN WITH THE LOW WORD OF A 64-BIT RESULT IN v1 on some path into it: the asm rule
  // (`v1MayHoldLowWord`) found a reader of v1 there and called it scratch, but where the return is
  // a high word in its own right (a `hi32` reached other than through v1, or a borrow or carry out
  // of v1), v1 is that result's low word all the same (`dropsLowHalf`): a negate's borrow
  // `sltu a0,zero,v1` for `return -((long long)a * b);` or `-(s64)(int)(a * b)`, or
  // IDO's `sltu at,v1,v1` after doubling a call result. Read as a word, that return drops the low
  // word, so it is refused as the asm rule's own case is. A stated word return clears it, as it
  // clears that. A return built from v1 alone keeps its word: kmc's fixed point `(int)(((long
  // long)a * b) >> 16) + c` returns `v1 + c`.
  if (wordReturns.length > 0 && pairs.halfOf.size > 0) {
    const drops = dropsLowHalf(pairs, irBlocks);
    // The low word a call left in v1 is the callee's write, not this function's: `return (int)(g(a
    // + 1) >> 32) + 1;` reads v0 alone, and nothing of its own reaches v1. It is dropped all the same
    // where the return is the word that widens it, its sign word or 0 (`dropsLowHalf`).
    const leftByCall = (v: Value) => {
      const at = pairs.halfOf.get(v)?.at;
      return at !== undefined && isCallInstr(at);
    };
    // Nor is a low word the return hands back itself: kmc's `(int)(a * b)` over two pairs ends `jr ra;
    // move v0,v1`, and v1 holds the very value the word return reads, so no word of it is dropped.
    for (const { ret, bi, addr } of wordReturns) {
      const r = ret.operands[0];
      if (r !== undefined && ssa.holdsValue('v1', bi, (v) => v !== r && drops(r, v, leftByCall(v)))) {
        pairReturnAt ??= addr;
        if (homeRule.home !== 'undecided') {
          refusePairReturn(addr);
        }
      }
    }
  }
  refuseFloatLiteralReads(irBlocks, literalReads, (sym) => asmData?.symbols.get(sym)?.section);
  for (const [ins, { bi, here, n, reads, callee }] of bodyLicences) {
    for (const off of valueSlots) {
      if (off < STACK_ARGS_AT || off >= (frameSize ?? 0) || off >= loadedWordBound) {
        continue;
      }
      const taken = off < STACK_ARGS_AT + 4 * n;
      if (outgoingWordReaches(off, bi, taken ? 'taken' : 'stored', here)) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': outgoing stack arguments not modelled — the call to '${callee}' at ` +
            `0x${ins.addr.toString(16)} takes the ${n} stack ` +
            `word(s) ${n === reads ? "its callee's body loads" : `staged for it (its callee's body reads ${reads} and none past them)`}, but ${
              taken
                ? `the word at ${off}(sp) reaches it on some path already taken by a call and not stored again`
                : `the word at ${off}(sp), past them, reaches it stored on some path`
            } — the block staged for it is not the same on every path, so its arguments are not known`,
        );
      }
    }
  }
  for (const [ins, { bi, here, offs, callee }] of declaredTakes) {
    for (const off of offs) {
      if (outgoingWordReaches(off, bi, 'taken', here)) {
        refuseTakenWord(callee, ins.addr, off);
      }
    }
  }
  refuseSavedRegisterLeaks(
    name,
    blocks.map((b) => ({
      instrs: [...b.body, ...(b.delay ? [b.delay] : [])],
      returns: b.branch !== null && isReturn(b.branch) && b.branch.ops[0] === 'ra',
    })),
    preds,
    new Set([...saveSlots.values()].map((x) => x.reg).filter((r) => r !== 'ra')),
    // a GPR by the instruction's written register; an FPR by the FPU instruction that writes it, a call
    // preserving it
    (ins, r) =>
      fpu?.calleeSaved.includes(r) === true
        ? !isCallInstr(ins) &&
          !/^(s[wd]c1|mfc1|cfc1|ctc1|c\..*|bc1\w*)$/.test(ins.mnemonic) &&
          fpPairKey(ins.ops[ins.mnemonic === 'mtc1' ? 1 : 0] ?? '') === r
        : writtenReg(ins) === r,
    restoredBy,
  );
  // What the float home holds at each return, and, where `readFloatHome` says the home is read at
  // each return, that float — read now, before the SSA is finished.
  const homes = fpu ? returns.map(({ bi }) => floatHomeAt(ssa, fpu.returnReg, bi)) : [];
  // Every touch of the float home, for `readFloatHome` to prove the float result from the writes
  // only a return reads (frontend/fpu.ts `homeWritesOnlyReturned`), where the compiler leaves no
  // such write unread (it asks `compilerBehaviors` itself).
  const homeWrites =
    fpu !== undefined
      ? {
          touches: blocks.map((b) =>
            homeTouchesOf(
              fpu.returnReg,
              [...b.body, ...(b.branch ? [b.branch] : []), ...(b.delay ? [b.delay] : [])],
              literalMoves,
            ),
          ),
          preds,
          returns: returns.map(({ bi }) => bi),
        }
      : undefined;
  const reading = fpu ? readFloatHome(homeRule, homes, irBlocks, homeWrites, target.compilerBehaviors) : undefined;
  carryFloatHome(reading, returns, (bi) => readVar(fpu!.returnReg, bi));
  if (pairReturnAt !== undefined && returns.some(({ op }) => op.operands.some((v) => v.type.kind !== 'float'))) {
    refusePairReturn(pairReturnAt);
  }
  highHalves.assertAllConsumed(name);
  tableBases.prove(name, ssa);
  refuseStaleIdiomReads(
    name,
    irBlocks,
    staleIdiom,
    ssa,
    prototypes[name] ?? options.contextOwnProto?.proto,
    fail,
    calls,
  );
  // Typed value by value, each float argument takes the integer slots of the precision it arrives
  // in; one nothing reads or declares, those of a double where another argument is one.
  const unread = [...argPrecisions.values()].includes(64) ? T.f64() : T.f32();
  const slotType = (k: string) => {
    const w = argPrecisions.get(k);
    return !mixed ? fpType : w === undefined ? unread : w === 64 ? T.f64() : T.f32();
  };
  const argSlots = o32ArgSlots(name, fpuArgSlots(name, fpu, ARG_REGS, isFpKey, slotType), ARG_REGS);
  mintArgSlotHoles(ssa, preds[0].length > 0, argSlots);
  ssa.finish();
  refuseFpWordCrossings(name, ssa.fn, mixed);
  if (fpu) {
    refuseFloatArgumentOutsideFpu(
      name,
      fpu,
      ownDeclarationOf(name, prototypes, options.contextOwnProto),
      fpuInstr !== undefined,
    );
  }
  // Asked once the lift is done, so a refusal the stream meets first keeps its own reason.
  if (fpu) {
    settleReturnHome(name, ssa.fn, homeRule, returns, homes, reading!, fpu, RET, { movedIn });
  }
  if (mixed) {
    settleReturnPrecision(name, ssa.fn, declaredReturnPrecision(ownFp), false);
  }
  highHalves.assertNoneEscaped(name, irBlocks);
  tableBases.assertNoneEscaped(name, irBlocks);
  for (const blk of irBlocks) {
    const used = [
      ...blk.params,
      ...blk.ops.flatMap((op) => [...op.operands, ...op.results, ...op.successors.flatMap((s) => s.args)]),
    ];
    const restore = used.map((v) => restores.get(v)).find((r) => r !== undefined);
    if (restore) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': the caller's ${restore.reg}, which the 'lw' at 0x${restore.addr.toString(16)} ` +
          `restores, reaches a value this function computes with — no C value names it`,
      );
    }
  }

  buildHandedFrameSums(irBlocks, frameSums);
  const fn = finishLift({
    name,
    target,
    ssa,
    own: prototypes[name],
    calls,
    symbols,
    context,
    oneObject,
    entryHasPreds: preds[0].length > 0,
    argSlots,
    // O32 hands a struct over in argument words, and returns one through a hidden pointer in a0
    // (the lowering `callDeclarations` is handed above states `memoryReturn: true`).
    foldsByValueArgs: true,
    memoryReturn: true,
    // A function with no local area (`measureO32Frame`) has nothing to audit.
    frame:
      frame === null
        ? undefined
        : () => ({
            ownedLocals: frame.area,
            declaredLocals: frame.area,
            declaredWordsFrom: frame.declaredWordsFrom,
            usedSlotOffsets: new Set([...valueSlots].filter((o) => o < frame.size)),
            loadedWords: loadedFrom === undefined ? undefined : { from: loadedFrom, bound: loadedWordBound },
            capturedObjectIsTheWholeFrame: false,
            movedCaptures,
            directAccesses,
          }),
    // A frame sum is a value no op defines, so one that reached anything the fill did not
    // materialize refuses before the audit reads the frame.
    refuseBeforeAudit: () => refuseEscapedFrameSums(name, irBlocks, frameSums),
    auditReadsSymbols: true,
    // the facts this fill gathers: no word-return pair set (the v1 refusal is the asm rule
    // `v1MayHoldLowWord`, not a value one) and no compare record
    deadReads: () => ({ discarded }),
    // Asked once everything else lifted, so a function that declines for another reason keeps that message.
    refuseLast: () =>
      refuseReturnsNotThroughCallersRa(
        name,
        blocks,
        blocks.map((b) => succAddrs.get(b)!.flatMap((a) => (idxOf.has(a) ? [idxOf.get(a)!] : []))),
        target.callerSaved,
        target.kernelRegs ?? [],
      ),
    // MIPS records no function-scope static.
    statics: undefined,
  });
  // each callee whose body's exact words decided a call of the finished lift: one passed a staged
  // word that body never reads
  for (const { n, reads, callee } of bodyLicences.values()) {
    if (n > reads) {
      options.exactBodyRead?.(callee, reads);
    }
  }
  return fn;
}

/** `sp + index`, deferred to its use (`materialize`): the frame offset it starts from and the index. */
interface FrameSum {
  readonly base: number;
  readonly index: Value;
}

/** A FRAME SUM HANDED TO A PHI IS BUILT where it is handed over: at the frame offset it starts
 *  from, at the end of the block that hands it. No access there picks an object by its
 *  displacement, so the phi carries the sum itself, the start of a pointer stepped from it (`u16
 *  *p = buf + n; *p-- = v`), which the shared audit judges (frame-objects.ts `steppedPointers`).
 *  Every other use of a sum was built by the fill (`materialize`). Run on the finished SSA, which is
 *  where a phi's incoming values are known. */
function buildHandedFrameSums(irBlocks: Block[], sums: ReadonlyMap<Value, FrameSum>): void {
  for (const blk of irBlocks) {
    const last = blk.ops[blk.ops.length - 1];
    for (const succ of last?.successors ?? []) {
      succ.args = succ.args.map((v) => {
        const sum = sums.get(v);
        if (sum === undefined) {
          return v;
        }
        const base = mkValue(T.unk(32));
        const at = mkValue(T.unk(32));
        blk.ops.splice(
          blk.ops.length - 1,
          0,
          mkOp('laddr', { results: [base], attrs: { off: sum.base } }),
          mkOp('add', { operands: [base, sum.index], results: [at] }),
        );
        return at;
      });
    }
  }
}

/** A frame sum is a VALUE no op defines — every use builds its own `laddr` and `add` — so a use of
 *  one that neither the fill nor `buildHandedFrameSums` built refuses. */
function refuseEscapedFrameSums(name: string, irBlocks: readonly Block[], sums: ReadonlyMap<Value, FrameSum>): void {
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      if ([...op.operands, ...op.successors.flatMap((x) => x.args)].some((v) => sums.has(v))) {
        throw new FrontendUnsupportedError(
          `cannot lift '${name}': address-taken stack local — a frame address plus a runtime index reaches \`${op.opcode}\` across a join, ` +
            'which object it indexes is not known there',
        );
      }
    }
  }
}

/** An instruction that takes a frame address as data: `addiu rD,sp,k`, `move rD,sp`, or `addu
 *  rD,sp,rX` in either operand order. */
function takesFrameAddress(ins: Instr): boolean {
  const [d, s, t] = ins.ops;
  if (d === undefined || isStackPtr(d)) {
    return false;
  }
  if (ins.mnemonic === 'addiu' || ins.mnemonic === 'addi' || ins.mnemonic === 'move') {
    return isStackPtr(s ?? '');
  }
  if (ins.mnemonic === 'or') {
    return isStackPtr(copiedReg(ins) ?? '');
  }
  return (
    (ins.mnemonic === 'addu' || ins.mnemonic === 'add') && t !== undefined && isStackPtr(s ?? '') !== isStackPtr(t)
  );
}

/** THE REGISTERS THE PROLOGUE SAVES: a word store to `sp` of a register O32 makes a callee
 *  preserve, in the entry block (its delay slot included — the slot of a branch-likely is its own
 *  block, so never this one) before any instruction NAMES that register, read or written. What it
 *  stores is then what the caller left there, which is the half of `LiveInModel.uninitRegs` the
 *  frontend owes: a compiler homes a local in a callee-saved register only after saving it, so a
 *  def-less read of a saved one is that local, uninitialised, and of an unsaved one is a global
 *  register variable's or refuses (`registerLiveIns`). "Nothing named it first" is PPC's condition
 *  (`prologueSavedRegs` there): a read before the store would be a use of the caller's value. A
 *  re-entered entry gets an empty preheader as `blocks[0]`, so it measures no save at all.
 *
 *  A SAVE IS RELOADED. In a function that returns, a store no `lw` of the same register from `sp`
 *  ever answers saves nothing: the caller gets the register back as the body left it, so the word
 *  is a value. gcc 2.7.2 and KMC put exactly such a store in the entry block for a file-scope
 *  global register variable passed on the stack — `register int g __asm__("$16"); return k(1, 2,
 *  3, 4, g) + g;` is `sw s0,16(sp); jal k` and no reload of s0 — and counting it as a save would
 *  turn the read of `g` after the call into `uninit_s0` and drop the fifth argument. Any `lw` of the
 *  register from `sp` will do, whatever its word: which word a restore reads is judged where it is
 *  lowered. A function with no return keeps the entry-block reading: nothing reaches a caller.
 *
 *  A callee-saved FPR (`fpu.calleeSaved`) an `sdc1` through `sp` stores under the same first-naming
 *  rule is saved too: the FPU's half of the unsaved partition (`registerLiveIns`), which refuses a
 *  write to one nothing saved. A store this counts that the save model does not take reads the
 *  register first, and refuses there. */
function prologueSavedRegs(
  entry: readonly Instr[],
  target: TargetDescription,
  code: readonly Instr[],
): ReadonlySet<string> {
  const saved = new Set<string>();
  const named = new Set<string>();
  const calleeSaved = (r: string) => isMipsReg(r) && !r.startsWith('$') && !target.callerSaved.includes(r);
  const returns = code.some((ins) => ins.mnemonic === 'jr' && ins.ops[0] === 'ra');
  const reloaded = (r: string) =>
    code.some((ins) => ins.mnemonic === 'lw' && ins.ops[0] === r && isStackPtr(parseMem(ins.ops[1] ?? '').base));
  for (const ins of entry) {
    const [src, mem] = ins.ops;
    if (ins.mnemonic === 'sw' && src !== undefined && mem !== undefined && isStackPtr(parseMem(mem).base)) {
      if (calleeSaved(src) && !named.has(src) && (!returns || reloaded(src))) {
        saved.add(src);
      }
    }
    // a callee-saved FPR's double save (`sdc1 $f20,K(sp)`), as the save model takes it
    const fpr =
      ins.mnemonic === 'sdc1' && mem !== undefined && isStackPtr(parseMem(mem).base) ? mipsEvenFpKey(src ?? '') : null;
    if (fpr !== null && target.fpu?.calleeSaved.includes(fpr) === true && !named.has(fpr)) {
      saved.add(fpr);
    }
    for (const op of ins.ops) {
      const reg = op.includes('(') ? parseMem(op).base : op;
      if (isMipsReg(reg)) {
        named.add(reg);
      }
      const key = mipsEvenFpKey(reg);
      if (key !== null) {
        named.add(key);
      }
    }
    const w = writtenReg(ins);
    if (w !== null) {
      named.add(w);
    }
  }
  return saved;
}

/** The local area of a function that takes a frame address (`o32LocalArea`), and the depth every
 *  access it routes runs at — or null, which leaves every capture its sp-as-data refusal. Null
 *  where nothing takes a frame address; where the depth walk is unproven or the frame is not one
 *  push; where a capture runs at another depth; where the target states no layout or leaves no
 *  area; and where an `sp` access at another depth lands on the area's bytes, which the routing by
 *  raw offset would then misname.
 *
 *  The outgoing area ends past the widest call's stack words, read off each callee's declaration
 *  (`stackWordsOf`). A CALL NO DECLARATION SIZES refuses here, where the number is computed, rather
 *  than relying on its own lowering to refuse it: gcc stages `fp(1, 2, 3, 4, x)`'s fifth word at
 *  sp+16 and puts the local at sp+24, so an extent read without that call would draw the area over
 *  the staged word. A call through a register (`jalr`) or a linking branch always refuses. A `jal`
 *  to an undeclared callee refuses where the area depends on its extent — where drawing the
 *  outgoing area as far as it can reach would move it: up to the lowest save, or to the
 *  loaded-word bound (`o32OutgoingArea`'s `widest`) where that is lower. That is gcc's layout,
 *  whose locals start where the outgoing area ends: `tl(1, 2, 3, (long long)x)` to an
 *  unprototyped `tl` skips a3 and stages x at sp+16..24, which no guess of a0..a3 sees. IDO's area
 *  starts above the saves, which the outgoing area lies below whatever its extent, so there the
 *  undeclared call costs nothing.
 *  The saves are the prologue's: a store of `ra` or a callee-saved register in the entry block
 *  before anything writes it. */
/** THE OUTGOING ARGUMENT AREA OF AN O32 FRAME, the part of it a callee may write: the a0..a3 home
 *  words `[0,16)` and the widest call's stack words past them, by each callee's declaration. `end`
 *  is where it stops, 0 in a leaf. `unsized` is the first call no declaration sizes (a `jal` nothing
 *  declares, or a call through a register), counted in `end` as taking no stack words. `widest`
 *  is the most the area can reach: `end` where every call is sized, else no further than the
 *  loaded-word bound (`compilerBehaviors.outgoingAreaNeverLoadedFrom`: the compiler loads no word
 *  of its outgoing area from that offset up, so the lowest word there this function loads is a
 *  local's, and so is every word above it), and `Infinity` where no load bounds it. Each caller
 *  reads the one number: `measureO32Frame` refuses where it could move the local area, and
 *  `ownedFrame` claims the frame only from it up. */
function o32OutgoingArea(
  code: readonly Instr[],
  stackWordsOf: (callee: string | undefined) => number | null,
  splat: boolean,
  loadedWordBound: number,
): { end: number; unsized: Instr | undefined; widest: number } {
  const calls = code.filter(isCallInstr);
  const words = calls.map((ins) => (ins.mnemonic === 'jal' ? stackWordsOf(jalCallee(ins, splat)) : null));
  const end = calls.length === 0 ? 0 : STACK_ARGS_AT + 4 * Math.max(0, ...words.map((w) => w ?? 0));
  const unsized = calls.find((_, k) => words[k] === null);
  return { end, unsized, widest: unsized === undefined ? end : Math.max(end, loadedWordBound) };
}

export function measureO32Frame({
  name,
  code,
  entry,
  depthAt,
  frameSize,
  rule,
  stackWordsOf,
  savedByCallee,
  splat,
  loadedWordBound = Infinity,
}: {
  name: string;
  code: readonly Instr[];
  entry: readonly Instr[];
  depthAt: ReadonlyMap<Instr, number> | null;
  frameSize: number | undefined;
  rule: TargetDescription['compilerBehaviors']['o32LocalArea'];
  /** The stack words a `jal`'s callee takes, by its declaration; null where nothing declares it. */
  stackWordsOf: (callee: string | undefined) => number | null;
  savedByCallee: (r: string) => boolean;
  splat: boolean;
  /** The lowest frame word from 16 up this function loads (`lift`'s loaded-word bound), which caps
   *  how far an unsized call's stack words can reach; `Infinity` where nothing bounds it. */
  loadedWordBound?: number;
}): { area: FrameRange; size: number; declaredWordsFrom?: number } | null {
  const captures = code.filter(takesFrameAddress);
  if (captures.length === 0 || depthAt === null || frameSize === undefined) {
    return null;
  }
  if (captures.some((ins) => depthAt.get(ins) !== frameSize)) {
    return null;
  }
  const unsized = code.find((ins) => isCallInstr(ins) && ins.mnemonic !== 'jal');
  if (unsized !== undefined) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': outgoing stack arguments not modelled — the call '${unsized.mnemonic}' at ` +
        `0x${unsized.addr.toString(16)} has no declaration to size its stack words by, in a frame whose local ` +
        'area holds a captured address',
    );
  }
  const written = new Set<string>();
  const saves: number[] = [];
  for (const ins of entry) {
    const mem = ins.mnemonic === 'sw' ? parseMem(ins.ops[1] ?? '') : undefined;
    if (mem !== undefined && isStackPtr(mem.base) && savedByCallee(ins.ops[0]) && !written.has(ins.ops[0])) {
      saves.push(mem.off);
    } else if (writtenReg(ins) !== null) {
      written.add(writtenReg(ins)!);
    }
  }
  const {
    end: outgoingEnd,
    unsized: undeclared,
    widest: widestEnd,
  } = o32OutgoingArea(code, stackWordsOf, splat, loadedWordBound);
  const area = o32LocalArea(rule, { frameSize, outgoingEnd, saves });
  if (area === null) {
    return null;
  }
  if (undeclared !== undefined) {
    const widest = o32LocalArea(rule, {
      frameSize,
      outgoingEnd: Math.max(outgoingEnd, Math.min(frameSize, widestEnd, ...saves)),
      saves,
    });
    if (widest?.from !== area.from || widest.to !== area.to) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': outgoing stack arguments not modelled — nothing declares the callee of the \`jal\` at ` +
          `0x${undeclared.addr.toString(16)}, so how many stack words it takes is unknown, and this compiler's local ` +
          'area starts past them',
      );
    }
  }
  for (const ins of code) {
    const last = ins.ops[ins.ops.length - 1] ?? '';
    const depth = depthAt.get(ins);
    if (!/\(/.test(last) || !isStackPtr(parseMem(last).base) || depth === frameSize) {
      continue;
    }
    if (landsOnArea(area, parseMem(last).off - depth! + frameSize, 4)) {
      return null;
    }
  }
  // gcc's area starts past the stack words its calls are DECLARED with, from 16 up: where a
  // declaration overstates them, a local lies in those words (`FrameObjectAudit.declaredWordsFrom`)
  return rule === 'above-outgoing-area'
    ? { area, size: frameSize, declaredWordsFrom: STACK_ARGS_AT }
    : { area, size: frameSize };
}

/** A `jal`'s callee: the Splat operand, or the R_MIPS_26 record's symbol. */
function jalCallee(ins: Instr, splat: boolean): string | undefined {
  return splat ? ins.ops[0] : ins.reloc?.type === 'R_MIPS_26' ? ins.reloc.sym : undefined;
}

/** THE LOCAL AREA OF AN O32 FRAME, `[from, to)` in post-push `sp` offsets: where this compiler
 *  keeps the locals and spill temps (`compilerBehaviors.o32LocalArea`), so where a captured frame
 *  address may name a local and nothing else does. Below it is the outgoing area, which ends at
 *  `outgoingEnd` — 0 in a function that makes no call, else the 16-byte home of a0..a3 and then
 *  every stack word a call takes; above it, or below it on IDO, the registers the prologue saved at
 *  `saves`. Null where the target states no layout, or the area is empty. */
function o32LocalArea(
  rule: TargetDescription['compilerBehaviors']['o32LocalArea'],
  { frameSize, outgoingEnd, saves }: { frameSize: number; outgoingEnd: number; saves: readonly number[] },
): FrameRange | null {
  if (rule === 'above-outgoing-area') {
    return areaAboveOutgoing({ frameSize, outgoingEnd, saves, align: 8 });
  }
  if (rule === 'above-saved-registers') {
    const area = { from: Math.max(outgoingEnd, ...saves.map((o) => o + 4)), to: frameSize };
    return area.from < area.to ? area : null;
  }
  return null;
}

/** O32's slots: the shared register-then-stack-word rule (`stackArgSlots`), with a floating-point
 *  register read beside a stack word refused — where a float shadows the integer slots ahead of
 *  the stack words is not modelled here. */
function o32ArgSlots(name: string, regs: ArgSlots, argRegs: readonly string[]): ArgSlots {
  return stackArgSlots(regs, argRegs, (readKeys, top) => {
    const float = readKeys.find(isFpKey);
    if (float !== undefined) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': ${float} carries a floating-point argument beside the incoming stack argument ` +
          `${top + 1} — which integer slots the float takes ahead of the stack words is not modelled`,
      );
    }
  });
}

// Build the "branch taken" condition value for a conditional branch (emitting the icmp op).
function condValue(
  br: Instr,
  ops: Op[],
  read: (r: string) => Value,
  constVal: (n: number) => Value,
  cmpDef: Map<Value, { opcode: string; lhs: Value; rhs: Value }>,
): Value {
  const mk = (opc: Opcode, l: Value, r: Value): Value => {
    const v = mkValue(T.unk(32));
    ops.push(mkOp(opc, { operands: [l, r], results: [v] }));
    return v;
  };
  if (br.mnemonic in COND_RR) {
    return mk(COND_RR[br.mnemonic], read(br.ops[0]), read(br.ops[1]));
  }
  // *z forms compare a register against zero — except beqz/bnez may fold a preceding `slt`.
  // Resolve the register to its reaching VALUE first: that is the fold's key (so a redefinition
  // between the compare and the branch misses instead of folding stale), and it is also what
  // routes the operand through `read`'s loud guards (sp / `%hi` / `gp` used as data) on every
  // path — the fold used to bypass them by never reading the register at all.
  const rsv = read(br.ops[0]);
  const folded = cmpDef.get(rsv);
  if (folded && br.mnemonic === 'bnez') {
    return rsv;
  } // branch when slt is true
  if (folded && br.mnemonic === 'beqz') {
    return mk(NEGATED_ICMP[folded.opcode], folded.lhs, folded.rhs);
  } // …when false
  return mk(COND_Z[br.mnemonic], rsv, constVal(0));
}

/** WHETHER AN O32 LIFT READ ITS INCOMING STACK AREA ONLY THROUGH THE PARAMETERS IT MINTED
 *  (`Frontend.liftsIncomingStackAsParams`). A word load at a measured depth at or past entry + 16 is
 *  the parameter `@sarg<k>` (`incomingStackKey`), and every other access there by `sp` refuses or is
 *  absent: a narrow one turns the slot model off and then reads `sp` as data (`spSlotSafe`), a word
 *  load at an unproven depth that nothing stored refuses, and a `jal` or a `jalr` in a function that
 *  pushed no single frame, a tail `j`, a `jr` that is no return and sp rising above its entry value
 *  each refuse. A store there is the parameter's own assignment, which IDO makes in place, and reads
 *  nothing. The home words `[0, 16)` beneath them are the callee's to write too, and hold no staged
 *  argument (a0..a3 travel in registers), so they say nothing either way.
 *  What is NOT refused is a register formed from sp, where `measureO32Frame` drew a local area: an
 *  index added to a capture reaches past its object (`u32 v[4]; … v[gI & 7]` lifts, through an
 *  `addu …,sp`), into the incoming words. So a lift that formed one says nothing: the only `sp` a
 *  body that says yes names, outside a memory operand's base, is its own `addiu sp,sp,±N`. */
const mipsLiftsIncomingStackAsParams = (fn: Fn): boolean =>
  someLayoutInstr(fn, ({ mnemonic, ops }) => {
    const adjustsSp =
      (mnemonic === 'addiu' || mnemonic === 'addi') &&
      ops.length === 3 &&
      isStackPtr(ops[0]) &&
      isStackPtr(ops[1]) &&
      gasIntLiteral(ops[2]) !== null;
    return !adjustsSp && ops.some(isStackPtr);
  }) === false;

/** The MIPS-II / IDO frontend, registered for the `mips` target. */
export const mipsFrontend: Frontend = {
  id: 'mips',
  inputFormat: 'objdump',
  lift,
  liftsIncomingStackAsParams: mipsLiftsIncomingStackAsParams,
};

/** Internal surface for this module's own tests, and for nothing else (`frontend/frame-objects.ts`
 *  says why it is not a plain export). */
export const __testing = { o32LocalArea, refuseReturnsNotThroughCallersRa };
