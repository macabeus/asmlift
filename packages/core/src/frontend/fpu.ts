// asmlift — the argument ABI at a function's boundary, both register files, read once for the two
// frontends that lift hardware floating point (frontend/mips.ts, frontend/ppc.ts). The homes are
// target data (`TargetDescription.fpu`); this is where a lift is held to them.
//
// WHY A FRONTEND NEEDS THIS AT ALL, and why decoding the arithmetic alone is not a smaller version
// of it: a register of the FPU's file read before any write mints an entry parameter like any other
// key (frontend/ssa.ts), and a value left in the float return register is not the integer one. With
// the decode and neither of these, `float fadd(float a, float b){ return a + b; }` lifts on every
// FPU target as `void fadd(s32 a0, s32 a1) { return; }` — two phantom integer parameters and a dead
// add. `docs/floating-point.md` §2 measures that.
import { constWord, incomingArgs } from '../ir/bits';
import { type Block, type Fn, type Op, type Value, mkOp, mkValue } from '../ir/core';
import { roundTripsDouble, singleBits, spellsAsFloatLiteral } from '../ir/float-bits';
import { FLOAT_OPS, FLOAT_RESIZE, FLOAT_TO_INT, INT_TO_FLOAT, NEGATED_FCMP } from '../ir/opcodes';
import { pruneDeadParams } from '../ir/simplify';
import { type IrType, T, typeEquals, typeToString } from '../ir/types';
import {
  type DeclaredArgRegister,
  type ParamType,
  declaresAggregateReturn,
  declaresVoidReturn,
  floatingSpelling,
  isFloatingSpelling,
} from '../proto';
import type { CompilerBehaviors, TargetDescription } from '../target';
import { type ConstantBits, dataSectionKind } from './asmdata';
import type { FpuCallPrecisions } from './call-plan';
import { computedOnlyToReturn } from './dead-reads';
import { FrontendUnsupportedError } from './errors';
import type { OwnDeclaration } from './frontend';
import type { ArgSlots, SsaBuilder } from './ssa';

export type Fpu = NonNullable<TargetDescription['fpu']>;

const isFloat = (v: Value) => v.type.kind === 'float';

/** The one float type a function's FPU registers hold: double where it decodes a double op, single
 *  where it decodes a single one, of no stated precision (`T.fUnstated`) where every op it decodes
 *  carries none, and null where it decodes both — or a conversion between the two (`'both'`:
 *  PowerPC `frsp`, MIPS `cvt.s.d`/`cvt.d.s`). `widthOf` is the frontend's reading of a mnemonic
 *  (null for one that carries no precision, undefined for one it does not decode). A declared call
 *  states the precisions its callee's declaration reads its float arguments and returns its float in
 *  (`calls`, frontend/call-plan.ts `fpuPrecisions`), as an instruction does: `void s(float *p){ g(*p);
 *  }` under `void g(double)` is `lfs; bl g`, single and double. A null function is typed value by
 *  value (`precisionsAtEntry`). */
export function fpPrecision(
  instrs: readonly { mnemonic: string }[],
  widthOf: (mnemonic: string) => 32 | 64 | 'both' | null | undefined,
  calls: readonly (32 | 64)[] = [],
): IrType | null {
  const widths = new Set([
    ...instrs.map((ins) => widthOf(ins.mnemonic)).filter((w) => w !== null && w !== undefined),
    ...calls,
  ]);
  return widths.size > 1 || widths.has('both')
    ? null
    : widths.has(64)
      ? T.f64()
      : widths.has(32)
        ? T.f32()
        : T.fUnstated();
}

/** The precision a function's OWN DECLARATION, where it may prove (`OwnDeclaration.proves`), gives
 *  the floats of a function its instructions type `lifted` (`fpPrecision`).
 *
 *  Where none of its instructions states one (`T.fUnstated`): `double` where every floating parameter
 *  and a floating return are spelled `double`. PowerPC's `fcmpo`, `fctiwz`, `fmr` and `fneg` are one
 *  object over a float and a double, so `int d2i(double x){ return (int)x; }` is the bytes of the
 *  `float` function too, and only the declaration tells them apart. Any other leaves the precision
 *  unstated, which C spells `float`: a `float` parameter of an old-style definition arrives as a
 *  double.
 *
 *  Where the declaration spells a float of the other precision than its instructions state, or of
 *  both, the function is in both precisions, null, and a frontend types it value by value
 *  (`precisionsAtEntry`), each argument and the return by the declaration: `double h(double x, float
 *  *q){ *q = *q * *q; return __fabs(x); }` states only single precision (`lfs; fabs; fmuls; stfs`),
 *  and one function-wide single would type `x` and the return `float`, which contradicts the
 *  declaration it was compiled under. */
export function declaredPrecision(lifted: IrType | null, own: OwnDeclaration | undefined): IrType | null {
  if (lifted?.kind !== 'float' || !own?.proves) {
    return lifted;
  }
  const { params, returns } = own.proto;
  const spelled = [...(Array.isArray(params) ? params : []), ...(returns === undefined ? [] : [returns])]
    .map(floatingSpelling)
    .filter((f) => f !== undefined);
  if (spelled.length === 0 || spelled.some((f) => f === 'long double')) {
    return lifted;
  }
  if (lifted.width !== null) {
    return spelled.every((f) => f === (lifted.width === 64 ? 'double' : 'float')) ? lifted : null;
  }
  return spelled.every((f) => f === 'double') ? T.f64() : spelled.every((f) => f === 'float') ? lifted : null;
}

/** The precision an FPU register holds at a point: one, or `'both'` where paths bring each. */
export type HeldPrecision = 32 | 64 | 'both';

/** PER-VALUE PRECISION, for a function computing in both (`fpPrecision` null): the precision each FPU
 *  register holds at the ENTRY of each block, a forward dataflow over `bodies` from the arguments'
 *  precisions at the entry (`entry`). Each decoded value is typed by its own instruction, so this is
 *  asked only of what the SSA builder mints before any instruction defines it: a parameter, and the
 *  join (block parameter) of a register two paths bring. A register no path brings is absent.
 *
 *  A JOIN OF A SINGLE AND A DOUBLE is `'both'`, and the frontend refuses the join where it is read:
 *  no instruction converts on the edge, so the two values are one variable only in a C that
 *  converts one of them, which only PowerPC's untyped register allows (`double d = c ? f : g;` over
 *  a `float f` is no instruction there) and which is not modelled. */
export function precisionsAtEntry<I>(
  bodies: readonly (readonly I[])[],
  preds: readonly (readonly number[])[],
  entry: ReadonlyMap<string, 32 | 64>,
  accessOf: (ins: I) => FpAccessOf,
): ReadonlyMap<string, HeldPrecision>[] {
  const atEntry: Map<string, HeldPrecision>[] = bodies.map(() => new Map());
  const atExit: (Map<string, HeldPrecision> | undefined)[] = bodies.map(() => undefined);
  const join = (into: Map<string, HeldPrecision>, from: ReadonlyMap<string, HeldPrecision>) => {
    for (const [k, w] of from) {
      const had = into.get(k);
      into.set(k, had === undefined || had === w ? w : 'both');
    }
  };
  const work = bodies.map((_, b) => b);
  const queued = new Set(work);
  const succs: number[][] = bodies.map(() => []);
  preds.forEach((ps, b) => new Set(ps).forEach((p) => succs[p].push(b)));
  while (work.length > 0) {
    const b = work.shift()!;
    queued.delete(b);
    const into = new Map<string, HeldPrecision>(b === 0 ? entry : []);
    for (const p of preds[b]) {
      join(into, atExit[p] ?? new Map());
    }
    atEntry[b] = into;
    const out = new Map(into);
    for (const ins of bodies[b]) {
      const { writes, copies } = accessOf(ins);
      for (const { key, width } of writes) {
        const w = copies?.to === key ? out.get(copies.from) : (width ?? undefined);
        if (w === undefined) {
          out.delete(key);
        } else {
          out.set(key, w);
        }
      }
    }
    const prev = atExit[b];
    if (prev === undefined || prev.size !== out.size || [...out].some(([k, w]) => prev.get(k) !== w)) {
      atExit[b] = out;
      for (const s of succs[b]) {
        if (!queued.has(s)) {
          queued.add(s);
          work.push(s);
        }
      }
    }
  }
  return atEntry;
}

/** HOW ONE INSTRUCTION READS AND WRITES FPU REGISTERS, the one description of it `precisionsAtEntry`
 *  and `argumentDemands` both read, so the two cannot disagree: each register it reads with the
 *  precision its mnemonic reads it in, and each it writes with the precision it leaves there. A
 *  write's width is null where the instruction leaves nothing a join may type (an integer word,
 *  `fctiwz`, or an instruction no decode reads), and a precision-free op (PowerPC `fmr`, `fneg`,
 *  `fabs`, which compute alike on a single and a double an FPR holds) names the register it `copies`
 *  the read value from, whose precision its write keeps. A null read width is a read in no stated
 *  precision. */
export interface FpAccessOf {
  readonly reads: readonly { readonly key: string; readonly width: 32 | 64 | null }[];
  readonly writes: readonly { readonly key: string; readonly width: 32 | 64 | null }[];
  readonly copies?: { readonly from: string; readonly to: string };
}

/** What a CALL does to the FPU registers (`FpAccessOf`): it reads each float argument its callee's
 *  declaration lays out at the declared width (frontend/call-plan.ts `fpuPrecisions`), leaves its
 *  float return in `fpu.returnReg` at the declared width, and destroys every other caller-saved FPR,
 *  which then holds nothing a join may type. A call no declaration lays out reads none. */
export function callFpAccess(fpu: Fpu, declared: FpuCallPrecisions | undefined): FpAccessOf {
  return {
    reads: (declared?.args ?? []).map((a) => ({ key: a.reg, width: a.width })),
    writes: [...new Set([fpu.returnReg, ...fpu.callerSaved])].map((key) => ({
      key,
      width: key === fpu.returnReg ? (declared?.returns ?? null) : null,
    })),
  };
}

/** The precisions the instructions that read an ARGUMENT before anything overwrites it read it in,
 *  following it through the precision-free ops that copy it (`FpAccessOf.copies`): `fadds` reads a
 *  single, `frsp` and `fadd` a double, `fmr` neither. What a frontend reads off it is its own: a
 *  MIPS instruction reads the precision its mnemonic names and no other, and on PowerPC a single
 *  read wins, since a double op reads a single an FPR holds exactly and `frsp` leaves one as it is. */
export function argumentDemands<I>(
  bodies: readonly (readonly I[])[],
  preds: readonly (readonly number[])[],
  key: string,
  accessOf: (ins: I) => FpAccessOf,
): Set<32 | 64> {
  const demands = new Set<32 | 64>();
  const succs: number[][] = bodies.map(() => []);
  preds.forEach((ps, b) => new Set(ps).forEach((p) => succs[p].push(b)));
  const seen = new Set<string>();
  const work: { b: number; holds: ReadonlySet<string> }[] = [{ b: 0, holds: new Set([key]) }];
  while (work.length > 0) {
    const { b, holds: arriving } = work.pop()!;
    const memo = `${b}|${[...arriving].sort().join(',')}`;
    if (seen.has(memo) || seen.size > 4096) {
      continue;
    }
    seen.add(memo);
    const holds = new Set(arriving);
    for (const ins of bodies[b]) {
      const a = accessOf(ins);
      for (const r of a.reads) {
        if (holds.has(r.key) && r.width !== null) {
          demands.add(r.width);
        }
      }
      const copied = a.copies !== undefined && holds.has(a.copies.from);
      a.writes.forEach((w) => holds.delete(w.key));
      if (copied) {
        holds.add(a.copies!.to);
      }
      if (holds.size === 0) {
        break;
      }
    }
    if (holds.size > 0) {
      succs[b].forEach((s) => work.push({ b: s, holds }));
    }
  }
  return demands;
}

/** The precision the function's OWN DECLARATION gives each float argument register, where it may
 *  prove (`OwnDeclaration.proves`) and lists its parameters: under `'separate'` (PowerPC EABI) the
 *  k-th floating parameter is in `argRegs[k]`, under `'leading'` (MIPS o32) `argRegs[k]` holds
 *  parameter k while parameters 0..k are all floating. A `long double` states nothing here. */
export function declaredArgumentPrecisions(fpu: Fpu, own: OwnDeclaration | undefined): Map<string, 32 | 64> {
  const out = new Map<string, 32 | 64>();
  const params = own?.proves && Array.isArray(own.proto.params) ? own.proto.params : [];
  let k = 0;
  for (const p of params) {
    const f = floatingSpelling(p);
    if (f === undefined && fpu.slots === 'leading') {
      break;
    }
    if (f === undefined) {
      continue;
    }
    if (k >= fpu.argRegs.length) {
      break;
    }
    if (f !== 'long double') {
      out.set(fpu.argRegs[k], f === 'double' ? 64 : 32);
    }
    k++;
  }
  return out;
}

/** The precision the function's own declaration returns a float in, where it may prove: 32, 64, or
 *  undefined where it states no `float` or `double` return. */
export function declaredReturnPrecision(own: OwnDeclaration | undefined): 32 | 64 | undefined {
  const r = own?.proves && own.proto.returns !== undefined ? floatingSpelling(own.proto.returns) : undefined;
  return r === 'float' ? 32 : r === 'double' ? 64 : undefined;
}

/** THE PRECISION A FUNCTION TYPED VALUE BY VALUE RETURNS (`precisionsAtEntry`): its own
 *  declaration's, else the double where some return hands back a double, else the single. A single
 *  returned where that is a double converts to it (`fpext`) where the ISA converts with no
 *  instruction (`widensFree`, PowerPC: `double e(float x){ return x; }` is a bare `blr`), and
 *  refuses where it would have taken one (MIPS `cvt.d.s`); a double where that is a single refuses
 *  everywhere, since rounding is an instruction. Asked once the return home is settled. */
export function settleReturnPrecision(name: string, fn: Fn, declared: 32 | 64 | undefined, widensFree: boolean): void {
  const rets = fn.blocks.flatMap((b) => b.ops.filter((o) => o.opcode === 'ret').map((op) => ({ b, op })));
  const floats = rets.flatMap(({ op }) => op.operands.filter(isFloat));
  const want = declared ?? (floats.some((v) => typeEquals(v.type, T.f64())) ? 64 : 32);
  const wanted = want === 64 ? T.f64() : T.f32();
  for (const { b, op } of rets) {
    op.operands = op.operands.map((v) => {
      if (!isFloat(v) || typeEquals(v.type, wanted)) {
        return v;
      }
      if (want === 64 && widensFree && typeEquals(v.type, T.f32())) {
        const wide = mkValue(T.f64());
        b.ops.splice(b.ops.indexOf(op), 0, mkOp('fpext', { operands: [v], results: [wide] }));
        return wide;
      }
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': it returns a ${typeToString(v.type)} where it returns a ${typeToString(wanted)} ` +
          'elsewhere or by its declaration, with no instruction converting it — not modelled',
      );
    });
  }
}

/** Refuse a join of a single and a double a value-by-value frontend reads (`precisionsAtEntry`). */
export function refuseJoinedPrecisions(name: string, key: string): never {
  throw new FrontendUnsupportedError(
    `cannot lift '${name}': ${key} holds a single on one path into a join and a double on another, and a ` +
      'variable converted on only some of its paths is not modelled',
  );
}

/** A FLOAT'S ABSOLUTE VALUE, the `fabs` of `x` at its own precision (PowerPC `fabs`, MIPS `abs.s` and
 *  `abs.d`), spelled as the target's compiler spells it in that precision
 *  (`TargetDescription.absoluteValue`, stamped on the op as `fn` and `returns`). A value of no stated
 *  precision is C's `float`, so it takes the single spelling. Refused where the compiler has none,
 *  and where its spelling is a library function (`declared`) the function's context does not
 *  declare returning that precision (`declares`): an undeclared `fabsf` is C's implicit `int`
 *  function, and the C would convert the float's bits. Refused too where the spelling names the
 *  function being lifted (`self`): IDO's `float fabsf(float x){ return fabsf(x); }` is `abs.s` under
 *  math.h's pragma, and its own declaration declares `fabsf`, but the C calls itself wherever the
 *  pragma is missing. `at` is the frontend's `cannot lift 'f': 'mnemonic' at 0x…`. `negated` asks
 *  for `fnabs` by the target's own spelling of it (`absoluteValue.negated`), and refuses where there
 *  is none: the negation of the absolute value compiles to two instructions, not to `fnabs`. */
export function absoluteValueOp(
  target: Pick<TargetDescription, 'absoluteValue'>,
  at: string,
  x: Value,
  declares: (fn: string) => ParamType | undefined,
  self: string,
  negated = false,
): Op {
  const double = typeEquals(x.type, T.f64());
  const spelling = negated
    ? target.absoluteValue?.negated
    : double
      ? target.absoluteValue?.f64
      : target.absoluteValue?.f32;
  const what = negated ? 'a negated absolute value' : 'an absolute value';
  if (spelling === undefined) {
    throw new FrontendUnsupportedError(`${at} takes ${what}, which this compiler has no C spelling of`);
  }
  if (spelling.fn === self) {
    throw new FrontendUnsupportedError(
      `${at} takes ${what}, which this compiler spells '${self}', and that is the function being lifted: the C ` +
        'would call itself',
    );
  }
  if (spelling.declared === true && floatingSpelling(declares(spelling.fn) ?? '') !== (double ? 'double' : 'float')) {
    throw new FrontendUnsupportedError(
      `${at} takes an absolute value, which this compiler spells '${spelling.fn}', and the function's context ` +
        `does not declare '${spelling.fn}' to return a ${double ? 'double' : 'float'}`,
    );
  }
  return mkOp(negated ? 'fnabs' : 'fabs', {
    operands: [x],
    results: [mkValue(x.type)],
    attrs: { fn: spelling.fn, returns: spelling.returns },
  });
}

/** A FLOAT THROUGH A FRAME SLOT OUTSIDE THE LOCAL AREA, which each FPU frontend refuses before it
 *  builds the access (`fpMemoryOp`): a frame slot is not memory there (the integer word in one is a
 *  slot value), and a float read through the stack pointer would not be the slot's. `at` is the
 *  frontend's `cannot lift 'f': 'mnemonic' at 0x…`, `slot` the operand as written, `reg` the FPU
 *  register keyed as `fpu.calleeSaved` keys it, and `namedBefore` whether an instruction before
 *  this one names it.
 *
 *  A STORE OF A CALLEE-SAVED REGISTER NOTHING BEFORE IT NAMES IS A SAVE OF THE CALLER'S VALUE, not a
 *  float local. The frontend's save model (PowerPC and MIPS `saveInto`) takes every such save it can
 *  pair — `stfd`, `psq_st …,0,0`, `sdc1`, where the register still holds the caller's value — so one
 *  reaching here is a save in a form or at a point the model does not take (a 4-byte `swc1`/`stfs`
 *  of it, or a block the model cannot show the caller's value reaches). It refuses under its own
 *  reason, so a census of "a float in a frame slot" does not count it. */
export function refuseFloatFrameSlot(
  fpu: Fpu,
  at: string,
  slot: string,
  access: { kind: 'load' | 'store'; reg: string; namedBefore: boolean },
): never {
  if (access.kind === 'store' && fpu.calleeSaved.includes(access.reg) && !access.namedBefore) {
    throw new FrontendUnsupportedError(
      `${at} saves the callee-saved ${access.reg} to the frame slot '${slot}' before the body names it, in a ` +
        "form or at a point the save model does not take: it pairs an 8-byte save of the caller's value only",
    );
  }
  throw new FrontendUnsupportedError(
    `${at} moves a float through the frame slot '${slot}', and a float in a frame slot is not modelled`,
  );
}

/** One float LOAD or STORE, as an FPU frontend has decoded it: the access's own byte width (4 for
 *  `lwc1`/`lfs`/`swc1`/`stfs`, 8 for `ldc1`/`lfd`/`sdc1`/`stfd`), the address the frontend resolved
 *  (its base value and displacement, through whatever folding of `%lo` or `@sda21` is its own), and
 *  for a store the value the FPU register holds. A frame access is one too (`fpMemoryOp`). */
export interface FpAccess {
  readonly kind: 'load' | 'store';
  readonly mnemonic: string;
  readonly bytes: 4 | 8;
  readonly base: Value;
  readonly off: number;
  readonly value?: Value;
}

/** THE FLOAT LOAD AND STORE THE FPU FRONTENDS BUILD (frontend/mips.ts, frontend/ppc.ts), so
 *  the two build one op under one set of refusals (PowerPC `fpMemory`, MIPS `emitFpMemory`), save
 *  PowerPC's load of a read-only constant, which is the literal its bytes spell and no load
 *  (`constantLiteral`). The frontend decodes the mnemonic and resolves the address; this builds the
 *  `load` or `store` of a float at the access's width, which `ir/verify.ts` rule 4 admits, and
 *  refuses where the float is not the one the function computes on:
 *
 *   - the access's precision is not the function's (`fpType`, `fpPrecision`): a `lwc1` in a
 *     function computing in double is how a double moves as two words, and a word half of a double
 *     read as a float is a wrong program. A function in both precisions is typed value by value, and
 *     its frontend hands each access its own width here.
 *   - a store's value is no float: an FPU register holding an integer word (`mtc1`, `trunc.w`)
 *     stored by `swc1` is a word store, and typing it a float would print a conversion the source
 *     never wrote — `docs/floating-point.md` §3's carrier decode, the other direction.
 *
 *  `fpType` IS THE CALLER'S `fpPrecision` WITH ITS LOADS AND STORES COUNTED: the access states its
 *  own precision, as an arithmetic op does, so each frontend adds the loads and stores that state one
 *  to the width table `fpPrecision` reads — not PowerPC's `stfd`, which also stores `fctiwz`'s word,
 *  and not a MIPS access through `sp` (a frame slot, or a callee-saved FPR's save) or one moving an
 *  integer word (`wordMoves`). A function whose `fpType` is still of no stated precision
 *  (`f?`) has not, and refuses here: a float in memory has a stated precision (rule 4).
 *
 *  A FRAME ACCESS IS THIS OP TOO, NOT A FRAME SLOT'S SSA. The return rule's no-dead-work reading
 *  (`readFloatHome`) holds only while every float that reaches memory shows up as a `store` op
 *  `floatLeavesFile` sees, and IDO stores a float to the frame where the source has no use of it:
 *  `int dm(float a, float b){ float c = a * b; return 2; }` is `swc1 $f12,0(sp); swc1 $f14,4(sp);
 *  jr ra; li v0,2` at -O2 and stores the dead `c` with `swc1 $f4,4(sp)` at -O1. A frontend that
 *  folded an `sp` float store into slot SSA, as MIPS folds an `sp` word store, would hide it, and a
 *  float written to the return home beside it would be read as the result. GCC 2.7.2 -O0 does
 *  write one there: its `dm` is `mul.s $f0,$f0,$f2; swc1 $f0,0(s8); li v0,2`, a frame store
 *  through `s8`, so the frame base is `sp` or `s8`.
 *
 *  WHAT THAT COSTS, ON PURPOSE: a float returned THROUGH the frame declines. IDO -O1 compiles
 *  `float cx2(float a, float b){ float c = a * b; return c; }` to `mul.s $f4,$f12,$f14; swc1
 *  $f4,4(sp); lwc1 $f0,4(sp)`, and `$f0` then holds a load, which `settleReturnHome` never takes as
 *  computed only to be returned, with nothing in `v0`. Forwarding the reload to the stored value
 *  does not lift it: the store op still reads the product, so the product is not return-only either
 *  (`fpu-lift.test.ts` pins both). What would lift it and keep `dm` sound is the other reading: fold
 *  the frame access into slot SSA AND tell `readFloatHome` that a float reached the frame, so that
 *  `leaves` holds without a store op. That is a frontend decision, measured where a compiler keeps
 *  float locals in the frame (IDO -O1, and -O0 code such as the bench's mwcc `-O0,p` units).
 *
 *  A load's result is typed the function's float. The address stays as the frontend left it:
 *  recovery types a 4-byte access's base `s32 *`, or an integer where a compare reads it, and rule
 *  4 then refuses the access until a pass types the pointee a float. */
export function fpMemoryOp(name: string, fpType: IrType, access: FpAccess): Op {
  const { kind, mnemonic, bytes, base, off, value } = access;
  const type = bytes === 8 ? T.f64() : T.f32();
  if (!typeEquals(type, fpType)) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${mnemonic}' moves a ${bytes}-byte float in a function that computes in ` +
        `${typeToString(fpType)} — not modelled`,
    );
  }
  if (kind === 'load') {
    return mkOp('load', { operands: [base], results: [mkValue(type)], attrs: { off, width: bytes, signed: true } });
  }
  if (value === undefined || !typeEquals(value.type, type)) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': '${mnemonic}' stores an FPU register that holds ` +
        `${value === undefined ? 'nothing' : typeToString(value.type)}, not a ${typeToString(type)} — ` +
        "the word's bits as a float are not modelled",
    );
  }
  return mkOp('store', { operands: [base, value], attrs: { off, width: bytes } });
}

/** A FLOAT LOAD MAY READ A COMPILER'S LITERAL, and that is no C object: IDO 7.1 loads `a * 2.7f` as
 *  `lwc1 $f4,%lo(.rodata)(at)` (the section symbol), and a Splat tree names the same word
 *  `D_800A8980_A9580` or `RO_FLT_80116EE4_jp`, a plain name only its section tells from a global.
 *  Read as memory, it prints `*(float *)&.rodata` or a read of a global the source never declared.
 *  The literal a frontend proves is read as one first and never reaches this (PowerPC's pool entry,
 *  `constantLiteral`; MIPS's anonymous `.rodata` entry or a Splat file's own entry,
 *  frontend/mips.ts `rodataLiteral`).
 *  This refuses every other such load in `reads` (each a site, `cannot lift 'f': 'mnemonic' at 0x…`, and
 *  the address it loads from), asked once every block is filled, over the IR alone, so it is no
 *  ISA's.
 *
 *  WHAT TELLS ONE IS WHERE THE ADDRESS IS, read off the ops that built it, not how it is spelled: a
 *  `gaddr`, through `add`s of it and through the block parameters a join or a loop carries it in,
 *  whether the frontend put the offset on the access or added it first. A compiler reads a literal
 *  at a CONSTANT address, and never indexes one. So a load lifts at a constant address only into a
 *  symbol the object places where no compiler puts a literal (`sectionOf`, which answers a section
 *  symbol by itself): undefined here (`*UND*`, an `extern`), common, or a writable data section
 *  (frontend/asmdata.ts `dataSectionKind`); read-only data (`.rodata`, `.sdata2`, `.rdata`,
 *  `.lit4`/`.lit8`), a section that table does not place, or a symbol no table places, which is
 *  every Splat name without one, refuses until the literal is built as the constant it spells. At
 *  a runtime index — a term no constant (ir/bits.ts `constWord`) added, or an address a loop steps
 *  (`p = &t; … p = p + 4`) — it is a table (`static const float t[8]` read `t[i]`), and lifts, unless only a read-only
 *  section's own symbol names it (KMC's `addiu v0,v0,%lo(.rodata); addu v1,a1,v0`), which no C name
 *  spells. An address no `gaddr` is under, or with two under one sum, names no symbol here. A STORE
 *  is never a literal's: a word the function writes is writable.
 *
 *  A symbol the lift DEFINES (`definedHere`) is no literal wherever it lies: PowerPC writes a
 *  function-scope static (`t$4`, `static const float t[4]` in `.rodata`) from the object's own
 *  bytes (frontend/ppc.ts `spellableSym`), so its read is the source's own object.
 *
 *  Both FPU frontends ask it of every float load that is not PowerPC's constant pool entry, which
 *  is read as the literal (`constantLiteral`): a dtk tree names an `.sdata2` literal `lbl_N`, a
 *  global-binding name no table entry tells from a source's `const float gT[4]`. So a read-only
 *  global the source did declare (`gT[1]`, compiled), and every named float load of a listing
 *  given with no symbol table (the playground's text input), refuse too: decided losses
 *  (docs/floating-point.md §6). */
export function refuseFloatLiteralReads(
  blocks: readonly Block[],
  reads: readonly { site: string; address: Value }[],
  sectionOf: (sym: string) => string | undefined,
  definedHere: (sym: string) => boolean = () => false,
): void {
  if (reads.length === 0) {
    return;
  }
  const defs = new Map(blocks.flatMap((b) => b.ops.flatMap((o) => o.results.map((r) => [r, o] as const))));
  const incoming = incomingArgs(blocks);
  const constant = (t: Value) => constWord({ defs }, t) !== null;
  type Leaf = { sym: string; indexed: boolean } | { loop: Value; stepped: boolean };
  const walk = (x: Value, stepped: boolean, path: ReadonlySet<Value>): Leaf[] => {
    const d = defs.get(x);
    if (d?.opcode === 'gaddr') {
      return [{ sym: d.attrs.sym as string, indexed: false }];
    }
    if (d?.opcode === 'add' && d.operands.length === 2) {
      const terms = d.operands.filter((t) => !constant(t));
      if (terms.length === 1) {
        return walk(terms[0], true, path);
      }
      // A loop's own parameter under a sum is the loop stepping it, by a runtime stride.
      const under = terms.flatMap((t) => walk(t, true, path));
      const syms = under.flatMap((l) => ('sym' in l ? [l] : []));
      return [
        ...(terms.length === 2 && syms.length === 1 ? [{ sym: syms[0].sym, indexed: true }] : []),
        ...under.filter((l) => 'loop' in l),
      ];
    }
    const from = d === undefined ? incoming.get(x) : undefined;
    if (from === undefined) {
      return [];
    }
    if (path.has(x)) {
      return [{ loop: x, stepped }];
    }
    const into = new Set([...path, x]);
    const leaves = from.flatMap((a) => (a === undefined ? [] : walk(a, false, into)));
    const steps = leaves.some((l) => 'loop' in l && l.loop === x && l.stepped);
    return leaves
      .filter((l) => !('loop' in l && l.loop === x))
      .map((l) => ('sym' in l && steps ? { sym: l.sym, indexed: true } : l));
  };
  for (const { site, address } of reads) {
    for (const leaf of walk(address, false, new Set())) {
      if (!('sym' in leaf)) {
        continue;
      }
      const { sym, indexed } = leaf;
      if (definedHere(sym)) {
        continue;
      }
      const section = sectionOf(sym) ?? (sym.startsWith('.') ? sym : undefined);
      if (
        (section !== undefined &&
          (section === '*UND*' || section === '*COM*' || ['data', 'bss'].includes(dataSectionKind(section) ?? ''))) ||
        (indexed && section !== sym)
      ) {
        continue;
      }
      if (indexed) {
        throw new FrontendUnsupportedError(
          `${site} loads a float from the section '${sym}' at a runtime index: a read-only table only its ` +
            'section symbol names, which no C name spells',
        );
      }
      const where =
        section === sym
          ? `the section '${sym}'`
          : section === undefined
            ? `'${sym}', which no symbol table places in a section`
            : `'${sym}' in '${section}'`;
      throw new FrontendUnsupportedError(
        `${site} loads a float from ${where}: it may be a compiler's float literal, and a literal read ` +
          'from memory is not modelled',
      );
    }
  }
}

/** A float literal (`op`, the `fconst`), or why the constant is none (`refused`): a clause that
 *  follows, after a comma, a sentence naming it (`'lfs' at 0x8 reads the pool entry '@5', <refused>`). */
export type FloatLiteral = { op: Op } | { refused: string };

/** A CONSTANT WORD MOVED INTO AN FPU REGISTER, as the single literal it is, or why it stays a
 *  word. A compiler builds a float constant in the integer file and moves it over: IDO 7.1 spells
 *  `1.0f` as `lui at,0x3f80; mtc1 at,$fN` (a single whose low half is zero) and `0.0f` as `mtc1
 *  zero,$fN`, GCC 2.7.2 and KMC every single as `lui` (+`ori`) and `mtc1` (COMPILED at each
 *  toolchain's flags). The word's bits ARE the single, so the literal is the same program with no
 *  conversion in it, which the `fconst` of an `f32` carries as those bits (`ir/float-bits.ts`).
 *
 *  It is a literal only where all of these hold, and a word everywhere else, which a float read
 *  refuses as before (`docs/floating-point.md` §3, the carrier decode):
 *   - the word is a CONSTANT (`word`, which the frontend reads off the ops that built it). A word
 *     computed at run time (`mtc1 a1,$f12`, an argument arriving in a GPR, or a word loaded from
 *     memory) is a reinterpretation of whatever it holds, not a literal;
 *   - the function computes in single precision (`fpType` is `f32`). In a double function a word is
 *     half of a double (`mtc1 zero,$f1; mtc1 zero,$f0` is `0.0`). A MIPS function whose only FPU
 *     instructions move words states no precision by them, and is single where it moves one in
 *     (frontend/mips.ts `movedInPrecision`);
 *   - the compiler reads the literal's spelling back as the same single
 *     (`compilerBehaviors.roundTripsFloatLiterals`, measured by compiling);
 *   - the single is finite: NaN and the infinities have no C literal.
 *
 *  A frontend that reads the register back as a word (`mfc1`, `cvt.s.w`) is to read the word, not
 *  the literal: the literal is what a FLOAT read finds there. Where it is no literal, `refused` says
 *  which of these failed (`FloatLiteral`), so a caller that refuses names the one reason that holds
 *  and not a guess at it. */
export function singleLiteral(
  fpType: IrType | null,
  word: number | undefined,
  behaviors: TargetDescription['compilerBehaviors'],
): FloatLiteral {
  if (word === undefined) {
    return { refused: 'and the word is not a constant — a word computed at run time is no literal' };
  }
  if (fpType === null) {
    return { refused: 'in a function that computes in no one precision — not modelled' };
  }
  if (!typeEquals(fpType, T.f32())) {
    return { refused: `as a single in a function that computes in ${typeToString(fpType)} — not modelled` };
  }
  if (behaviors.roundTripsFloatLiterals !== true) {
    return {
      refused: "and this compiler is not measured to read a single literal's spelling back as the same single",
    };
  }
  const bits = singleBits(word);
  return spellsAsFloatLiteral(bits)
    ? { op: mkOp('fconst', { results: [mkValue(T.f32())], attrs: { bits } }) }
    : { refused: `whose bits 0x${bits} are a NaN or an infinity, which no C literal spells` };
}

/** A FLOAT LOAD OF A READ-ONLY CONSTANT, as the literal its bytes spell, or why it is none. The
 *  frontend locates the constant and reads it (frontend/asmdata.ts `readConstant`, or
 *  `readConstantSymbol` for a PowerPC pool entry, into `read`), and refuses what is its own to
 *  refuse (a read into the middle of the constant, a call beside it); this is the part every FPU
 *  frontend shares. A constant whose bytes the object does not hand over refuses with `read`'s
 *  reason. A 4-byte load is the single `singleLiteral` reads; an 8-byte one is the double its bytes
 *  are, where all of these hold:
 *   - the load computes in double precision (`fpType` is `f64`: the function's, or in one typed
 *     value by value the load's own width);
 *   - the compiler reads the literal's spelling back as the same double
 *     (`compilerBehaviors.roundTripsDoubleLiterals`, `roundTripsDouble`): a NaN or an infinity has
 *     no C literal, and mwcc reads no denormal back. */
export function constantLiteral(
  fpType: IrType | null,
  bytes: 4 | 8,
  read: ConstantBits,
  behaviors: TargetDescription['compilerBehaviors'],
): FloatLiteral {
  if ('refused' in read) {
    return { refused: `which ${read.refused}` };
  }
  if (bytes === 4) {
    return singleLiteral(fpType, Number.parseInt(read.bits, 16), behaviors);
  }
  if (fpType === null || !typeEquals(fpType, T.f64())) {
    return {
      refused: `as a double in a function that computes in ${fpType === null ? 'no one precision' : typeToString(fpType)} — not modelled`,
    };
  }
  if (behaviors.roundTripsDoubleLiterals === undefined) {
    return {
      refused: "and this compiler is not measured to read a double literal's spelling back as the same double",
    };
  }
  if (!roundTripsDouble(behaviors.roundTripsDoubleLiterals, read.bits)) {
    return { refused: `whose bits 0x${read.bits} are a double no C literal this compiler reads back spells` };
  }
  return { op: mkOp('fconst', { results: [mkValue(T.f64())], attrs: { bits: read.bits } }) };
}

/** THE ARGUMENT SLOTS OF BOTH REGISTER FILES, as the one `ArgSlots` the MIPS and PowerPC frontends
 *  hand to `mintArgSlotHoles` and `abiSortEntryParams` (frontend/ssa.ts). Naming is positional
 *  (`a0`, `a1`, … in sort order), so the ORDER `slotOf` gives and the HOLES `holes` fills are two
 *  uses of one reading — kept in one place because under `'leading'` the files share a slot
 *  sequence, and a hole filled from the wrong file is a signature that compiles and binds its
 *  caller's arguments one slot off.
 *
 *  `slotOf` is the slot, with one exception: under `'separate'` a float argument ranks after every
 *  integer one. THAT ORDER IS A SPELLING, NOT A READING. Under the PowerPC EABI the two files count
 *  independently, so `float g(int *p, float b)` and `float g(float b, int *p)` compile to one object
 *  and nothing in it says which the source wrote. Either spelling reproduces the bytes in a unit
 *  that does not declare the function, and int-first is fixed so the output is deterministic. A
 *  unit that does declare it decides the order: in C the int-first spelling of
 *  `float mix(float a, int n);` is a redeclaration mwcc refuses. So where the function's own
 *  declaration lays out every parameter (`declared`, proto.ts `separateFileParams`) and AGREES with
 *  the registers the entry takes (`spellingRank`), the parameters are spelled in its order: integer
 *  register k is the declaration's k-th integer parameter and float register k its k-th float, of the
 *  precision that register arrives in (`floatTypeOf`, either where no instruction states one). An entry
 *  register the declaration has no parameter for in that file, or a float of the other width, is a
 *  declaration the bytes contradict, and keeps int-first. Either way the order within each file is
 *  the slot order, so no argument moves. A key in neither file is no slot (null), and sorts after
 *  every argument. A call to the function itself must list its arguments in the order its definition
 *  prints, whichever that is, or C converts an integer into a float parameter and back without a
 *  word: call-arity.ts `refuseCallsToItselfOutOfOrder` refuses one that does not.
 *
 *  `holes` applies FOUR RULES to the keys the entry reads, each a refusal or a parameter the ABI
 *  proves:
 *   1. A register of the FPU file that arrives at the entry is a float ARGUMENT, or the lift is
 *      refused. Nothing else in that file carries a caller's value: a read of `$f4` before any write
 *      is uninitialised storage or code this frontend has not followed, and minting a parameter for
 *      it would fabricate an argument.
 *   2. Every slot below the highest one read is a parameter too, read or not. Arguments take their
 *      registers in order, so `r5` is the third argument whatever became of the first two, and a
 *      signature holding only the registers read would bind every later argument one slot low.
 *   3. …and it is minted from the file the ABI puts that slot in. Under `'separate'` each file fills
 *      its own holes. Under `'leading'` (MIPS o32) a float argument is in `argRegs[k]` only while
 *      arguments 0..k are all floating, so a hole below the highest float read is a float, and one
 *      above it an integer — `float f(float a, float b, int c, int d){ return d ? a : b; }` reads
 *      `$f12`, `$f14` and `a3`, and its third argument is `a2`. Which file a hole comes from thus
 *      depends on what the function reads, which is why `ArgSlots` asks for the holes of a read
 *      set rather than for the key of a slot: `int ib(int a, int b){ return b; }` reads only `a1`,
 *      and its first argument is `a0`, not `$f12`.
 *   4. Under `'leading'` a float argument still takes the INTEGER slots it shadows — one for a
 *      single, two for a double, aligned to an even slot (`floatTypeOf` of its register: `double
 *      g(double a, float b, int c)` puts `b` in slot 2 and `c` in `a3`) — so an integer argument
 *      register read in one of those slots is a contradiction the ABI does not produce, and is
 *      refused rather than ranked.
 *
 *  `floatTypeOf` is the float type of each FPU argument register: the function's one type, or in a
 *  function typed value by value (`precisionsAtEntry`) the precision that argument arrives in. */
export function fpuArgSlots(
  name: string,
  fpu: Fpu | undefined,
  argRegs: readonly string[],
  isFpKey: (key: string) => boolean,
  floatTypeOf: (key: string) => IrType | null = () => T.f32(),
  declared?: readonly DeclaredArgRegister[],
): ArgSlots {
  const fpRegs = fpu?.argRegs ?? [];
  // How many integer slots a float argument takes under `'leading'`, and the first it takes: IDO
  // reads the integer after a double two slots on (`double di(double a, int b)` reads b from a2), and
  // a double starts on an even slot (`float a, double b` puts b in a2:a3).
  const wordsAt = (i: number) => {
    const t = floatTypeOf(fpRegs[i]);
    return t?.kind === 'float' && t.width === 64 ? 2 : 1;
  };
  const leadingSlot = (i: number): number => {
    const after = i === 0 ? 0 : leadingSlot(i - 1) + wordsAt(i - 1);
    return wordsAt(i) === 2 ? after + (after % 2) : after;
  };
  const slotOf = (key: string): { slot: number; float: boolean; index: number } | null => {
    const gpr = argRegs.indexOf(key);
    if (gpr >= 0) {
      return { slot: gpr, float: false, index: gpr };
    }
    const fp = fpRegs.indexOf(key);
    return fp >= 0 ? { slot: fpu?.slots === 'leading' ? leadingSlot(fp) : fp, float: true, index: fp } : null;
  };
  // a register of no stated precision (`T.fUnstated`) is either; one in both (null) is neither
  const fits = (key: string, width: 32 | 64 | undefined) => {
    const t = floatTypeOf(key);
    return t?.kind === 'float' && (t.width === null || t.width === width);
  };
  return {
    slotOf: (key) => {
      const s = slotOf(key);
      return s === null ? null : s.float && fpu?.slots === 'separate' ? argRegs.length + s.slot : s.slot;
    },
    spellingRank: (keys) => {
      if (fpu?.slots !== 'separate' || declared === undefined) {
        return undefined;
      }
      const at = new Map<string, number>();
      for (const key of keys) {
        const s = slotOf(key);
        if (s === null) {
          continue;
        }
        const k = declared.findIndex((d) => d.file === (s.float ? 'float' : 'int') && d.index === s.slot);
        if (k < 0 || (s.float && !fits(key, declared[k].width))) {
          return undefined;
        }
        at.set(key, k);
      }
      return (key) => at.get(key) ?? Number.MAX_SAFE_INTEGER;
    },
    holes: (readKeys) => {
      for (const k of readKeys.filter(isFpKey)) {
        if (!fpu?.argRegs.includes(k)) {
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': ${k} is read before this function writes it, and no floating-point argument ` +
              `arrives there — not modelled`,
          );
        }
      }
      const read = readKeys.map(slotOf).filter((s) => s !== null);
      const top = (float: boolean) => Math.max(-1, ...read.filter((s) => s.float === float).map((s) => s.index));
      const floatTop = top(true);
      const intTop = top(false);
      if (fpu?.slots === 'leading') {
        // The last integer slot the floats read shadow; a double shadows two.
        const floatEnd = floatTop < 0 ? -1 : leadingSlot(floatTop) + wordsAt(floatTop) - 1;
        const shadowed = read.find((s) => !s.float && s.slot <= floatEnd);
        if (shadowed) {
          const k = shadowed.slot;
          const by = fpu.argRegs.findIndex((_, i) => i <= floatTop && k < leadingSlot(i) + wordsAt(i));
          throw new FrontendUnsupportedError(
            `cannot lift '${name}': ${argRegs[k]} and ${fpu.argRegs[by]} both carry argument ` +
              `slot ${k} — a floating-point argument takes the integer slots it shadows, so the ABI does not ` +
              'produce this — not modelled',
          );
        }
        return [
          ...fpu.argRegs.slice(0, Math.max(0, floatTop)),
          ...argRegs.slice(floatEnd + 1, Math.max(floatEnd + 1, intTop)),
        ];
      }
      return [...fpRegs.slice(0, Math.max(0, floatTop)), ...argRegs.slice(0, Math.max(0, intTop))];
    },
  };
}

/** A FLOAT ARGUMENT THE FUNCTION'S OWN DECLARATION PASSES OUTSIDE THE FPU'S FILE, refused in a
 *  function that names that file (`usesFpu`). Under `'leading'` (MIPS o32) a float argument is in
 *  `fpu.argRegs[k]` only while arguments 0..k are all floating, and any other one arrives in a
 *  general register or a stack word; under `'separate'` the floats past `fpu.argRegs` arrive in the
 *  stack. Such an argument is a float the integer file carries, which no FPU frontend models (the
 *  `mtc1 a1,$f4` that moves one in reads as a word, and `fpMemoryOp` refuses its `swc1`), and it
 *  has a spelling no FPU instruction sees: gcc 2.7.2 and KMC store `void r5(Obj *o, float v){ o->x
 *  = v; o->y = o->z; }`'s `v` with `sw a1,0(a0)` beside the `lwc1`/`swc1` of the copy, which would
 *  lift as an integer stored into the float member. A function naming no FPU register is left as
 *  it was: its float argument is a word it only moves, and the lift of it stays the integer access. */
export function refuseFloatArgumentOutsideFpu(
  name: string,
  fpu: Fpu,
  own: OwnDeclaration | undefined,
  usesFpu: boolean,
): void {
  const params = own?.proto.params;
  if (!usesFpu || !Array.isArray(params)) {
    return;
  }
  let floats = 0;
  params.forEach((t, i) => {
    if (!isFloatingSpelling(t)) {
      return;
    }
    const inFpu =
      fpu.slots === 'leading'
        ? i < fpu.argRegs.length && params.slice(0, i).every(isFloatingSpelling)
        : floats < fpu.argRegs.length;
    floats++;
    if (!inFpu) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': its declaration passes the floating-point argument ${i + 1} ('${t}') outside ` +
          "the FPU's argument registers, in the integer file, which is not modelled",
      );
    }
  });
}

/** Which home a function returns in, as far as can be said BEFORE its blocks are filled: the float
 *  home, the integer one (which covers a `void` function), or `undecided`, which `settleReturnHome`
 *  answers once the lift is done, from the value each home holds at each `ret`. The function's OWN
 *  DECLARATION decides first, where it may prove (`OwnDeclaration.proves`): a floating return type
 *  is the float home, any other return the integer one. Without it every function is undecided.
 *
 *  …and an UNPROTOTYPED declaration's floating return decides the float home even where it may not
 *  prove (`extern f32 f();`, ac-decomp's `mKK_windowlight_alpha_get`). It does not prove because it
 *  binds no argument register (`ownArgumentWordsOn` abstains on no parameter list), which is about
 *  its parameters; its return type is written as `f(void)`'s is, and nothing the body reads can
 *  contradict a parameter list it does not state. Only the float home: a `()` declaration's
 *  integer or `void` return keeps the bytes deciding.
 *
 *  NO SCAN OF THE BODY DECIDES IT. A write to the float return register says the function returns a
 *  float only while a float can reach nothing but another float op or the return: then a write that
 *  did not feed the return would be dead in the source, and an optimizing compiler emits no dead
 *  arithmetic. Every way a float leaves the FPU file breaks that — a compare or a conversion into
 *  the integer file, and a store to memory: `int st3(float a, float b, float *p, float *q){ *p =
 *  a * b; *q = a + b; return 2; }` multiplies into `$f0` on GCC 2.7.2 and KMC and stores it, and
 *  returns the `li` in `v0`. A whole-function scan would read that `$f0` as the result and return
 *  `a * b`, dropping the 2 (`fpu-lift.test.ts` pins it). The value at each `ret` is what decides, for every
 *  function. */
export interface ReturnHomeRule {
  readonly home: 'float' | 'integer' | 'undecided';
  /** whether the own declaration decided it */
  readonly declared: boolean;
}
export function returnHomeRule(own: OwnDeclaration | undefined): ReturnHomeRule {
  const unprototyped = own?.proto.params === undefined && own?.proto.returns !== undefined;
  if (unprototyped && isFloatingSpelling(own.proto.returns!)) {
    return { home: 'float', declared: true };
  }
  const p = own?.proves ? own.proto : undefined;
  if (p !== undefined && (declaresVoidReturn(p) || declaresAggregateReturn(p) || p.returns !== undefined)) {
    return { home: p.returns !== undefined && isFloatingSpelling(p.returns) ? 'float' : 'integer', declared: true };
  }
  return { home: 'undecided', declared: false };
}

/** What the float return home holds at a return, read WITHOUT a read: every definition that reaches
 *  it, whether one does on every path (a path that brings none brings the caller's register), and
 *  whether some path brings a float this function WROTE there, not the caller's argument still in
 *  it (PowerPC's `f1` is both). A read would leave a definition behind, and where the entry reaches it
 *  an entry parameter. Asked once every block is filled. */
export interface HomeAtReturn {
  readonly every: boolean;
  readonly defs: readonly Value[];
  readonly wrote: boolean;
}
export function floatHomeAt(
  ssa: Pick<SsaBuilder, 'everyReachingDef' | 'hasReachingDef' | 'paramReg'>,
  home: string,
  bi: number,
): HomeAtReturn {
  const defs: Value[] = [];
  const every = ssa.everyReachingDef(home, bi, (v) => {
    defs.push(v);
    return true;
  });
  const wrote = ssa.hasReachingDef(home, bi, (v) => isFloat(v) && ssa.paramReg.get(v) !== home);
  return { every, defs, wrote };
}

/** The ops whose float result is work an optimizing compiler deletes when nothing reads it: the
 *  arithmetic, a constant, and the conversions into a float and between the precisions. The one
 *  list both return proofs read: `floatLeavesFile` over the IR, and a frontend's touches of the home
 *  for `homeWritesOnlyReturned` through `deletableFloatWork`. */
const DELETABLE_FLOAT_WORK: ReadonlySet<string> = new Set([
  ...FLOAT_OPS,
  ...INT_TO_FLOAT,
  ...Object.keys(FLOAT_RESIZE),
]);

/** Whether the op a frontend decodes a write of a float register to is work an optimizing compiler
 *  deletes when nothing reads it (`DELETABLE_FLOAT_WORK`), or a `copy` between float registers,
 *  which the IR folds away and is as deletable as the value it moves. */
export const deletableFloatWork = (opcode: string): boolean => opcode === 'copy' || DELETABLE_FLOAT_WORK.has(opcode);

/** The ops whose float operand stays in the FPU file: the arithmetic, and the conversions between
 *  the precisions, whose result is again a float in an FPU register. */
const FLOAT_IN_FILE: ReadonlySet<string> = new Set([...FLOAT_OPS, ...Object.keys(FLOAT_RESIZE)]);

/** Whether a float this function holds can LEAVE THE FPU FILE, or enter it as no float op's result:
 *  some op other than float arithmetic, a conversion between the precisions or a `ret` reads one —
 *  a compare or a conversion into the integer file, a store to memory, the frame included
 *  (`fpMemoryOp`), or a call argument — or some op outside
 *  `DELETABLE_FLOAT_WORK` writes one: a `load`, a `call` to a callee declared to return a float, and
 *  whatever op comes to write a float next, which falls on this side unless it is added there. A
 *  join is no reader: an edge passes a float to a float parameter (`refuseFpWordCrossings`).
 *
 *  A WRITER OUTSIDE THE LIST COUNTS because its float may be no work the compiler would delete: a
 *  discarded volatile read, or a call made for its effect. `int vr9(volatile float *p){ *p; return
 *  3; }` is `lwc1 $f0,0(a0); jr ra; li v0,3` on GCC 2.7.2 and KMC, the read landing in the float
 *  home with nothing reading it, and the no-dead-work reading below would return it and drop the 3;
 *  `int c(void){ g(); return 3; }` with `float g(void)` leaves g's result there the same way.
 *  Asked once, over the filled blocks (`readFloatHome`), and carried to `settleReturnHome` with its
 *  answer. */
export function floatLeavesFile(blocks: readonly Block[]): boolean {
  return blocks.some((b) =>
    b.ops.some(
      (op) =>
        (op.opcode !== 'ret' && !FLOAT_IN_FILE.has(op.opcode) && op.operands.some(isFloat)) ||
        (!DELETABLE_FLOAT_WORK.has(op.opcode) && op.results.some(isFloat)),
    ),
  );
}

/** How an undecided function's float home is read: whether a float LEAVES THE FILE
 *  (`floatLeavesFile`), and whether the home is READ AT EACH RETURN (`carries`), so that
 *  `settleReturnHome` may weigh it. Both are decided here, once, before the SSA is finished, and
 *  `settleReturnHome` takes them as they are: where `carries`, `carryFloatHome` reads the home at
 *  each return and hands it on as the `ret`'s LAST operand (its only one, where `floatHomeAlone`),
 *  where the SSA's own clean-up keeps it current (a join it resolves away is replaced there, and one
 *  nothing read would be pruned).
 *
 *  WHERE NO FLOAT LEAVES THE FILE, the home is read wherever some return finds in it a float this
 *  function WROTE there (`HomeAtReturn.wrote`). Every float such a function computes reaches nothing
 *  but another float op or a return, and is work the compiler deletes when dead, so if it returned
 *  no float every float it computed would be dead, and an optimizing compiler leaves no dead write
 *  in the float return register. The home is then the result at EVERY return: a path that leaves it
 *  alone returns the float argument that arrived there, or refuses by `fpuArgSlots`' rule 1 where
 *  none does (`$f0`), and a word in it refuses (`settleReturnHome`).
 *
 *  WHERE ONE DOES, the home is read only where it holds a float on every path into every return, and
 *  the reading is weighed against the integer home's (`settleReturnHome`). */
export interface FloatHomeReading {
  readonly leaves: boolean;
  readonly carries: boolean;
  /** whether every write into the float home that reaches a return is float work nothing but the
   *  return reads (`homeWritesOnlyReturned` over the frontend's `HomeWrites`) */
  readonly onlyReturned: boolean;
}
/** A function's touches of the float home, block by block, for `homeWritesOnlyReturned`, a call's
 *  write included. `readFloatHome` asks the compiler whether the proof holds at all. */
export interface HomeWrites {
  readonly touches: readonly (readonly HomeTouch[])[];
  readonly preds: readonly (readonly number[])[];
  readonly returns: readonly number[];
}
/** `writes` are proven against only where `behaviors` say the compiler leaves no write into the float
 *  return register unread (`leavesNoUnreadFloatReturnWrite`); without them no write proves anything. */
export function readFloatHome(
  rule: ReturnHomeRule,
  homes: readonly HomeAtReturn[],
  blocks: readonly Block[],
  writes?: HomeWrites,
  behaviors: Pick<CompilerBehaviors, 'leavesNoUnreadFloatReturnWrite'> = {},
): FloatHomeReading {
  const leaves = floatLeavesFile(blocks);
  if (rule.home !== 'undecided') {
    return { leaves, carries: false, onlyReturned: false };
  }
  return {
    leaves,
    carries: leaves ? homes.every((h) => h.every && h.defs.every(isFloat)) : homes.some((h) => h.wrote),
    onlyReturned:
      writes !== undefined &&
      behaviors.leavesNoUnreadFloatReturnWrite === true &&
      homeWritesOnlyReturned(writes.touches, writes.preds, writes.returns),
  };
}

/** One instruction's touch of the float return register, in a block's order, as a frontend decodes
 *  it: a WRITE, `deletable` where it is float work an optimizing compiler deletes when nothing reads
 *  it (float arithmetic, a copy, a conversion into a float, a single literal), and not where it is
 *  anything else (a word moved in, a load, a call's result); or a READ by an instruction. */
export type HomeTouch = { readonly kind: 'write'; readonly deletable: boolean } | { readonly kind: 'read' };

/** A WRITE INTO THE FLOAT HOME THAT ONLY A RETURN READS is the float result, on a compiler that
 *  leaves no write into the float return register unread
 *  (`compilerBehaviors.leavesNoUnreadFloatReturnWrite`, which `readFloatHome` checks before asking
 *  this): were the function to return no float, that write would be dead, and the compiler would not
 *  have emitted it.
 *  This is the proof `computedOnlyToReturn` cannot give where a float leaves the file and the value
 *  is also compared: the SSA names one value for `mov.s $f0,$f2` and `$f2`, so the copy's own reader,
 *  the return, is lost in the value's others. IDO 7.1 compiles `float q(float a, float b){ float d
 *  = a; if (a < b) { d = b / a; if (d > b) d = b; } return d; }` to `… c.lt.s $f14,$f2 … jr ra;
 *  mov.s $f0,$f2`: the quotient is compared, and the copy into `$f0` is read by the return alone.
 *
 *  Asked of the WRITES, not of the values: `touches[b]` is block `b`'s touches of the home, `preds`
 *  each block's predecessors (block 0 is the entry), `returns` the blocks that end in a return. Every
 *  write that reaches the end of a return block must be `deletable` and read by no instruction on
 *  any path out of it, and a return the entry's value reaches (no write on some path) answers no.
 *  A write read on some path that does not reach the return answers no too: only a write the
 *  compiler made for the return alone is one it would have deleted.
 *
 *  KMC and GCC 2.7.2 compute in the home: `float mxf(float a, float b, int *p){ if (a < b) *p = 1;
 *  return a; }` is `mov.s $f0,$f12; c.lt.s $f0,$f14`, the copy read by the compare, so it proves
 *  nothing, and `int vr9(volatile float *p){ *p; return 3; }` leaves a load there, which is no
 *  deletable write. A call writes the home with no deletable work (its result, or what it destroys), so
 *  a frontend records it as a write that is not `deletable`, and a return it reaches answers no. */
export function homeWritesOnlyReturned(
  touches: readonly (readonly HomeTouch[])[],
  preds: readonly (readonly number[])[],
  returns: readonly number[],
): boolean {
  // a write is its block and index; the entry's value is -1
  const ENTRY = -1;
  const writes: { deletable: boolean; read: boolean }[] = [];
  const ids = touches.map((list) =>
    list.map((t) => {
      if (t.kind !== 'write') {
        return undefined;
      }
      writes.push({ deletable: t.deletable, read: false });
      return writes.length - 1;
    }),
  );
  const out: Set<number>[] = touches.map(() => new Set());
  const inOf = (b: number): Set<number> => {
    const into = new Set<number>(b === 0 ? [ENTRY] : []);
    for (const p of preds[b] ?? []) {
      out[p].forEach((w) => into.add(w));
    }
    return into;
  };
  let changed = true;
  while (changed) {
    changed = false;
    touches.forEach((list, b) => {
      let live = inOf(b);
      list.forEach((t, i) => {
        if (t.kind === 'read') {
          live.forEach((w) => {
            if (w !== ENTRY && !writes[w].read) {
              writes[w].read = true;
              changed = true;
            }
          });
        } else {
          live = new Set([ids[b][i]!]);
        }
      });
      if ([...live].some((w) => !out[b].has(w))) {
        live.forEach((w) => out[b].add(w));
        changed = true;
      }
    });
  }
  return (
    returns.length > 0 &&
    returns.every((b) => {
      const at = [...out[b]];
      return at.length > 0 && at.every((w) => w !== ENTRY && writes[w].deletable && !writes[w].read);
    })
  );
}

/** Whether the float home alone is the result at every return, decided by `readFloatHome` before
 *  the home is settled: no float leaves the file, and some return finds one this function wrote. */
export const floatHomeAlone = (reading: FloatHomeReading | undefined): boolean =>
  reading !== undefined && reading.carries && !reading.leaves;

/** Hand each return the float home where `reading.carries` (`readFloatHome`), `read` giving its value
 *  at the return's block. Where the float home alone is the result (`floatHomeAlone`) it REPLACES
 *  what the return read from the integer home, which is scratch there: a refusal asked before the
 *  home is settled must not see that read. GCC 2.7.2's `float swt(float a, float b, int k){ switch
 *  (k) { … } }` returns from each case with the jump table's target still in `v0`
 *  (`refuseStaleIdiomReads`), and IDO's `float lpv(float a, int n, int *p)` with a dead copy in `v1`
 *  (mips.ts's 64-bit pair refusal). Elsewhere the integer home's value stays, and the float home
 *  goes LAST, for `settleReturnHome` to weigh. */
export function carryFloatHome(
  reading: FloatHomeReading | undefined,
  sites: readonly { op: Op; bi: number }[],
  read: (bi: number) => Value,
): void {
  if (!reading?.carries) {
    return;
  }
  const alone = floatHomeAlone(reading);
  sites.forEach(({ op, bi }) => {
    const f = read(bi);
    op.operands = alone ? [f] : [...op.operands, f];
  });
}

/** SETTLE THE RETURN HOME of a lifted function, and refuse where the bytes do not decide it.
 *  `sites` are its returns, each reading what the INTEGER home rule gave it (the operand a `ret`
 *  reads where the function returns a word), plus, where `reading.carries`, the float home's value
 *  last (`carryFloatHome`: alone, where `floatHomeAlone`); `homes` is what the float home holds at
 *  each (`floatHomeAt`); `movedIn` the words a move from the integer file put in an FPU register.
 *  Run after the SSA is finished.
 *
 *  An INTEGER WORD in the float home at a return refuses, unless the integer home proves itself
 *  (below) or the own declaration says the return is no float: `mtc1 $zero,$f0` is how IDO, KMC and
 *  GCC 2.7.2 return `0.0f`, and `mtc1 a1,$f0` how they return a float that arrived in a GPR, and
 *  either is the word's bits as a float, which is not modelled. KMC's `trunc.w.s $f0,$f12; mfc1
 *  v0,$f0` leaves a word there too, and returns it in `v0`. A word an `mtc1` moved in refuses even
 *  where the integer home proves itself, since that proof reads the same value. A float return whose
 *  `ret` reads a word refuses as well.
 *
 *  An UNDECIDED function where NO FLOAT LEAVES THE FILE returns the float home wherever it was read
 *  at each return (`readFloatHome`: some return finds a float this function wrote there), and the
 *  integer one otherwise. One where a float does returns the home whose value at every return was
 *  computed only to be returned (frontend/dead-reads.ts `computedOnlyToReturn`): an optimizing
 *  compiler emits no write whose value nothing reads, so a value that survives with only a return to
 *  read it is the result. `int vi2(float a, float b){ float c = a + b; if (c < a) return 3; … }`
 *  adds into `$f0`, which the compares read, and returns the `li` in `v0`; `st3` (`returnHomeRule`)
 *  stores its product and returns the `li` the same way. Where the float home holds no float at some
 *  return, the function returns none — unless the home is an argument register (`f1`), whose
 *  float may be the caller's, and then the integer home must prove itself. Where neither home
 *  proves, or both do, the lift refuses: `void vb(float a, float b, int *p){ float c = a * b; if (c
 *  < a) *p = 1; }` and `float vb(…){ …; return c; }` are one object, and so are `float mx(float a,
 *  float b, int *p){ if (a < b) *p = 1; return a; }` and the same function returning `p` (on KMC and
 *  GCC 2.7.2). The own declaration decides those (`returnHomeRule`). The float home is ALSO proven
 *  where every write into it that reaches a return is float work only the return reads, on a
 *  compiler that leaves no such write unread (`reading.onlyReturned`, `homeWritesOnlyReturned`):
 *  IDO's `mx` ends `jr ra; mov.s $f0,$f12`, which its `p` twin does not write. A value in
 *  `readWithoutOp` is one that may be no source value: PowerPC's int->float bias words, which no op
 *  reads (frontend/ppc.ts `proveBiases`), and every literal with a bias's bits, which an op may read
 *  and the bytes cannot tell from a source's `4503599627370496.0`. It proves no home, and one left
 *  in the float home at a return refuses where no float leaves the file and nothing else decides. */
export function settleReturnHome(
  name: string,
  fn: Fn,
  rule: ReturnHomeRule,
  sites: readonly { op: Op }[],
  homes: readonly HomeAtReturn[],
  reading: FloatHomeReading,
  fpu: Fpu,
  intReg: string,
  {
    movedIn = new Set(),
    readWithoutOp = new Set(),
  }: { movedIn?: ReadonlySet<Value>; readWithoutOp?: ReadonlySet<Value> } = {},
): void {
  const { leaves, carries } = reading;
  const floatAt = carries ? sites.map(({ op }) => op.operands.pop()!) : undefined;
  const wordReturned = (): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': a return reads an integer word from ${fpu.returnReg}, the float return register`,
    );
  };
  if (rule.home === 'float') {
    if (sites.some(({ op }) => !op.operands.every(isFloat))) {
      wordReturned();
    }
    return;
  }
  // The float home alone is the result at every return (`floatHomeAlone`), and the integer one
  // scratch: `carryFloatHome` already dropped its read.
  if (floatAt !== undefined && !leaves) {
    if (!floatAt.every(isFloat)) {
      wordReturned();
    }
    // …but a value that may be no source value (`readWithoutOp`) is no proof of a result, and here
    // nothing else says what the function returns: mwcc leaves the int->float bias it hoisted above
    // a loop in f1 where the conversion it was for compiled to nothing (pikmin's
    // `GeneratorCache::dump`, a `void` function), and `double k(void){ return 4503599627370496.0; }`
    // is the same `lfd f1; blr`. Where a float leaves the file, the bias proves no home
    // (`computedOnlyToReturn`), and the integer home may prove itself.
    if (homes.some((h) => h.defs.some((v) => readWithoutOp.has(v)))) {
      throw new FrontendUnsupportedError(
        `cannot lift '${name}': ${fpu.returnReg}, the float return register, holds at a return a value that may be ` +
          'an int->float bias left loaded (a literal with its bits is one too), and whether the function returns a ' +
          'float, a word or nothing is not decided by the bytes, and no declaration of its own says',
      );
    }
    sites.forEach(({ op }, i) => {
      op.operands = [floatAt[i]];
    });
    // the integer home read at each return may have left a join nothing reads now
    pruneDeadParams(fn);
    return;
  }
  // A word MOVED IN from the integer file (`mtc1 v0,$f0`) is one value with its source in the IR, so
  // the integer home would seem to prove itself: `float u(float a, float b){ U u; u.i = a < b ? 1 :
  // 2; return u.f; }` computes into `v0` and returns it in `$f0`. KMC's `f2i` leaves the word by
  // `trunc.w` and moves it OUT, which is the other direction.
  if (!rule.declared && homes.some((h) => h.defs.some((v) => movedIn.has(v)))) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ${fpu.returnReg}, the float return register, holds an integer word at a return ` +
        "that an 'mtc1' moved in from the integer file — the word's bits as a float are not modelled",
    );
  }
  const computed = computedOnlyToReturn(fn.blocks, readWithoutOp);
  const intProven = sites.every(({ op }) => op.operands.length === 1 && computed(op.operands[0]));
  if (!rule.declared && !intProven && homes.some((h) => !h.defs.every(isFloat))) {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ${fpu.returnReg}, the float return register, holds an integer word at a return, ` +
        `and ${intReg} holds no value computed only to be returned — the word's bits as a float are not modelled`,
    );
  }
  if (rule.home === 'integer' || !leaves || (floatAt === undefined && !fpu.argRegs.includes(fpu.returnReg))) {
    if (floatAt !== undefined) {
      pruneDeadParams(fn);
    }
    return;
  }
  const floatProven = floatAt !== undefined && (reading.onlyReturned || floatAt.every(computed));
  if (floatProven !== intProven) {
    if (floatProven) {
      sites.forEach(({ op }, i) => {
        op.operands = [floatAt![i]];
      });
    }
    // the home not returned may have left a join nothing reads now
    pruneDeadParams(fn);
    return;
  }
  throw new FrontendUnsupportedError(
    `cannot lift '${name}': a float reaches the integer file or memory (a compare, a conversion or a store), or ` +
      `one enters it as no float op's result (a load, a call), and then whether it ` +
      `returns ${fpu.returnReg}, ${intReg} or nothing is not decided by the bytes — ` +
      (floatProven
        ? 'each holds a value computed only to be returned'
        : 'neither holds a value computed only to be returned') +
      ', and no declaration of its own says',
  );
}

/** Refuse a function where an FPU register's INTEGER WORD meets a float, or its float meets an
 *  integer, across a block boundary. Within a block each read is checked as it is decoded; a read
 *  that reaches an earlier block comes back as a block parameter, which the builder types as the
 *  file's float before it knows what flows in (`makeSsaBuilder`'s `keyType`). So the check runs
 *  again over the finished function: a float op, a compare or a conversion out of a float over
 *  anything but a float, a conversion into one over a float, and an edge passing a word to a float
 *  parameter or the reverse. `float g(float a, float b, float c)` on O32 hands `c` over in `a2`,
 *  which `mtc1` moves in as a word: computing on it as a float is a bit cast this does not model.
 *  In a function typed value by value (`valueByValue`, `precisionsAtEntry`), an edge passing a float
 *  to a float parameter of the other precision refuses too: the join's type and its operands' are
 *  then two readings of one register. */
export function refuseFpWordCrossings(name: string, fn: Fn, valueByValue = false): void {
  const fail = (what: string): never => {
    throw new FrontendUnsupportedError(
      `cannot lift '${name}': ${what} — an FPU register holds a float or an integer word, and this one meets the other`,
    );
  };
  const isFloat = (v: Value) => v.type.kind === 'float';
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const takesFloats =
        (FLOAT_OPS.has(op.opcode) && op.opcode !== 'fconst') ||
        FLOAT_TO_INT.has(op.opcode) ||
        NEGATED_FCMP[op.opcode] !== undefined;
      if (takesFloats && !op.operands.every(isFloat)) {
        fail(`'${op.opcode}' is handed an integer word`);
      }
      if (INT_TO_FLOAT.has(op.opcode) && op.operands.some(isFloat)) {
        fail(`'${op.opcode}' is handed a float`);
      }
      for (const s of op.successors) {
        s.args.forEach((a, i) => {
          if (isFloat(a) !== (s.block.params[i]?.type.kind === 'float')) {
            fail('a block boundary passes one where the other arrives');
          }
          if (valueByValue && isFloat(a) && !typeEquals(a.type, s.block.params[i].type)) {
            throw new FrontendUnsupportedError(
              `cannot lift '${name}': a block boundary passes a ${typeToString(a.type)} where a ` +
                `${typeToString(s.block.params[i].type)} arrives, and a variable converted on only some of its paths is not modelled`,
            );
          }
        });
      }
    }
  }
}
