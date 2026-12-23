// asmlift — a 64-bit value carried in two registers, as every frontend that builds one reads it.
//
// No ISA this repo targets has 64-bit integer registers, so a `long long` lives in a PAIR: two
// words the machine moves, adds and passes separately. The frontend reads it back as ONE value
// wherever the machine proves the two words are one value's halves — an ABI pair into or out of a
// declared call, a carry-chained add, a widening multiply — and as two `lo32`/`hi32` projections of
// it wherever a single word is read. This module is the part of that which does not depend on the
// ISA: the record of which word each projection is, and the fuse that turns two projections of one
// value back into the value instead of a `concat` nothing above would recognise.
//
// WHICH REGISTER HOLDS WHICH HALF IS THE TARGET'S (`TargetDescription.pairWords`), and the two
// orders are both in use: agbcc's little-endian AAPCS puts the low word first (`r0:r1`), O32 MIPS
// and the PowerPC EABI the high word first (`v0:v1`, `a0:a1`, `r3:r4`). `inPairOrder` is the one
// place a register order becomes a half order, so a frontend never spells it twice.
import { type Block, type Fn, type Op, type Value, mkOp, mkValue } from '../ir/core';
import { deadOps } from '../ir/discipline';
import { opSig } from '../ir/opcodes';
import { T } from '../ir/types';
import { type FnProto, type Prototypes, declaresVoidReturn, ownReturnWidth } from '../proto';
import type { TargetDescription } from '../target';
import { type OwnDeclaration, ownDeclarationOf } from './frontend';
import { stackArgIndex } from './ssa';

/** One half of a 64-bit value this lift projected into a register. `at` is the instruction that
 *  put it there, where the frontend asks the machine about the register afterwards. */
export interface PairHalf<I = unknown> {
  readonly whole: Value;
  readonly half: 'lo' | 'hi';
  readonly at: I | undefined;
}

/** The 64-bit values one lift built and the halves it projected out of them. */
export interface RegisterPairs<I = unknown> {
  readonly halfOf: ReadonlyMap<Value, PairHalf<I>>;
  /** `lo32`/`hi32` of `whole`, recorded as that half */
  projectHalf(irb: Block, whole: Value, half: 'lo' | 'hi', at?: I): Value;
  /** the 64-bit value whose halves are `lo` and `hi`: the value itself where both are its own
   *  projections, otherwise a `concat` — ONE per pair of incoming words (`registerPairs`) */
  fuseHalves(irb: Block, lo: Value, hi: Value): Value;
  /** the value both halves were projected from, where `lo` is its low half and `hi` its high one */
  sameWhole(lo: Value, hi: Value): Value | undefined;
}

/** `entry` is the lift's entry block, where given: a pair of its parameters (two incoming words) is
 *  fused ONCE, there, and every fold that reads the pair again reuses that `concat`. A parameter is
 *  one value however often the body reads it, and `raise/pairparams.ts` `fuseParamPairs` takes a
 *  pair only where each word has one reader — two `concat`s of the same words, one per fold, would
 *  give each word two, so `long long f(long long a, long long b) { return (a + b) + a; }` would be no
 *  parameter pair and decline. The entry block dominates every use, wherever the first fold was. */
export function registerPairs<I>(entry?: () => Block): RegisterPairs<I> {
  const halfOf = new Map<Value, PairHalf<I>>();
  const projectHalf = (irb: Block, whole: Value, half: 'lo' | 'hi', at?: I): Value => {
    const v = mkValue(T.unk(32));
    irb.ops.push(mkOp(half === 'lo' ? 'lo32' : 'hi32', { operands: [whole], results: [v] }));
    halfOf.set(v, { whole, half, at });
    return v;
  };
  const sameWhole = (lo: Value, hi: Value): Value | undefined => {
    const a = halfOf.get(lo);
    const b = halfOf.get(hi);
    return a?.half === 'lo' && b?.half === 'hi' && a.whole === b.whole ? a.whole : undefined;
  };
  const fuseHalves = (irb: Block, lo: Value, hi: Value): Value => {
    const whole = sameWhole(lo, hi);
    if (whole !== undefined) {
      return whole; // `concat(lo32(v), hi32(v))` IS v
    }
    const e = entry?.();
    if (e === undefined || !e.params.includes(lo) || !e.params.includes(hi)) {
      const v = mkValue(T.unk(64));
      irb.ops.push(mkOp('concat', { operands: [lo, hi], results: [v] }));
      return v;
    }
    const known = incoming.get(lo)?.get(hi);
    if (known !== undefined) {
      return known;
    }
    const v = mkValue(T.unk(64));
    const op = mkOp('concat', { operands: [lo, hi], results: [v] });
    // in the block being filled, at its end; in a filled entry block, ahead of its terminator
    const last = e.ops[e.ops.length - 1];
    if (e !== irb && last !== undefined && opSig(last.opcode)?.terminator) {
      e.ops.splice(e.ops.length - 1, 0, op);
    } else {
      e.ops.push(op);
    }
    incoming.set(lo, new Map([...(incoming.get(lo) ?? []), [hi, v]]));
    return v;
  };
  // the one `concat` of each pair of entry parameters, by its low word and then its high one
  const incoming = new Map<Value, Map<Value, Value>>();
  return { halfOf, projectHalf, fuseHalves, sameWhole };
}

/** The pair ABI of `target`, or a target bug where a frontend asks for one it does not state. */
export function pairWordsOf(
  target: Pick<TargetDescription, 'id' | 'pairWords'>,
): NonNullable<TargetDescription['pairWords']> {
  if (target.pairWords === undefined) {
    throw new Error(`target '${target.id}': a lowering that builds pairs needs the target's pair ABI (pairWords)`);
  }
  return target.pairWords;
}

/** Two words in REGISTER order — the first register of the pair, then the second — as the
 *  `{ lo, hi }` they are on `target`. */
export function inPairOrder<V>(
  target: Pick<TargetDescription, 'id' | 'pairWords'>,
  first: V,
  second: V,
): { lo: V; hi: V } {
  return pairWordsOf(target).order === 'low-first' ? { lo: first, hi: second } : { lo: second, hi: first };
}

/** Which half the first and the second register of a pair hold on `target`. */
export function halvesInRegisterOrder(
  target: Pick<TargetDescription, 'id' | 'pairWords'>,
): readonly ['lo' | 'hi', 'lo' | 'hi'] {
  return pairWordsOf(target).order === 'low-first' ? ['lo', 'hi'] : ['hi', 'lo'];
}

/** What a frontend knows about two words when it asks whether they are a 64-bit value its lift can
 *  NAME (`nameablePair`). */
export interface PairNaming<I = unknown> {
  readonly pairs: RegisterPairs<I>;
  /** the op this lift emitted to define `v`, where it emitted one */
  defOf(v: Value): Op | undefined;
  /** the argument slot (`argumentSlotOf`) an incoming parameter `v` arrived in; undefined for every
   *  other value, a loop header's phi included, and for every value in a lift that admits no
   *  argument pair (`ArgumentPairing`) */
  argumentSlot(v: Value): number | undefined;
  /** the slots the function's own declaration types as single words (proto.ts `declaredWordSlots`) */
  readonly wordSlots: ReadonlySet<number>;
  /** told each time two argument words are answered as one value (`liftReadingArgumentPairs`) */
  onArgumentPair?(): void;
}

/** The ABI argument slot of the live-in register or incoming stack word `key` on `target`:
 *  registers first, then the stack words (frontend/ssa.ts `stackArgSlots`). */
export function argumentSlotOf(
  target: Pick<TargetDescription, 'argRegs'>,
  key: string | undefined,
): number | undefined {
  if (key === undefined) {
    return undefined;
  }
  const k = stackArgIndex(key) ?? target.argRegs.indexOf(key);
  return k >= 0 ? k : undefined;
}

/** WHETHER TWO WORDS ARE A 64-BIT VALUE THE LIFT CAN NAME, and so whether a carry chain over them
 *  may fold into one 64-bit add or subtract. The halves of one value the lift already built; a word
 *  and its sign or zero extension (a widen, which the structurer spells `(s64)x`); or the two
 *  incoming argument words of ONE parameter, in the ABI's order (`pairWords`: big-endian O32 and
 *  PowerPC pass the high word first) at a slot the ABI starts a pair at (`evenWordAlignedArgs`), and
 *  that the function's own declaration does not type as two words — `raise/pairparams.ts`
 *  `fuseParamPairs` turns that pair into the parameter.
 *
 *  ANY OTHER TWO WORDS — loop-carried phis, two loads, arguments in the wrong order — would fold to a
 *  `concat` nothing spells, and a decline. The word ops a chain leaves when it is not folded are
 *  exact (the carry of `A + B` is `(A + B) <u B`), so leaving them lifts the function as words. */
export function nameablePair<I>(
  target: Pick<TargetDescription, 'id' | 'pairWords' | 'evenWordAlignedArgs'>,
  naming: PairNaming<I>,
  lo: Value,
  hi: Value,
): boolean {
  if (naming.pairs.sameWhole(lo, hi) !== undefined) {
    return true;
  }
  const def = naming.defOf(hi);
  if (def?.opcode === 'const' && def.attrs.value === 0) {
    return true;
  }
  if (def?.opcode === 'shr_s' && def.operands[0] === lo && def.attrs.imm === 31) {
    return true;
  }
  const [first, second] = pairWordsOf(target).order === 'low-first' ? [lo, hi] : [hi, lo];
  const k = naming.argumentSlot(first);
  const pair =
    k !== undefined &&
    (target.evenWordAlignedArgs !== true || k % 2 === 0) &&
    naming.argumentSlot(second) === k + 1 &&
    !naming.wordSlots.has(k) &&
    !naming.wordSlots.has(k + 1);
  if (pair) {
    naming.onArgumentPair?.();
  }
  return pair;
}

/** Whether a live `concat` of two incoming argument words is left with either word ALSO read as a
 *  word by a live op: a pair `raise/pairparams.ts` `fuseParamPairs` will not fuse (each half must be
 *  read by nothing else), so the `concat` stays, and nothing spells it. */
export function strandsArgumentWords(fn: Fn): boolean {
  const entry = fn.blocks[0].params;
  const dead = deadOps(fn.blocks);
  const uses = new Map<Value, number>();
  const bump = (v: Value) => uses.set(v, (uses.get(v) ?? 0) + 1);
  const concats: Op[] = [];
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (dead.has(op)) {
        continue;
      }
      op.operands.forEach(bump);
      op.successors.forEach((s) => s.args.forEach(bump));
      if (op.opcode === 'concat' && op.operands.every((v) => entry.includes(v))) {
        concats.push(op);
      }
    }
  }
  return concats.some((op) => op.operands.some((v) => (uses.get(v) ?? 0) > 1));
}

/** Whether one lift may read two incoming argument words as one value, and what it tells when it
 *  does (`liftReadingArgumentPairs`). */
export interface ArgumentPairing {
  readonly argumentPairs: boolean;
  readonly onArgumentPair: () => void;
}

/** A LIFT THAT READS TWO ARGUMENT WORDS AS ONE 64-BIT VALUE ONLY WHERE THE PARAMETER IT MAKES IS ONE.
 *  Whether two incoming words are only the halves of one parameter is known once every block is
 *  read: snowboardkids2-style `glo = al - bl; return ah - bh - (al < bl);` folds the carry chain over
 *  `a0:a1` and `a2:a3` and then stores the low difference it computed before the fold, so `a1` and
 *  `a3` are words as well, and their `concat` is no parameter (`strandsArgumentWords`). Such a lift is
 *  lifted once more with no argument pair admitted (`argumentPairs` false), and its chain stays the
 *  exact word ops it is. Only a lift that admitted a pair (`onArgumentPair`) is asked. */
export function liftReadingArgumentPairs(liftOnce: (argumentPairs: boolean, onArgumentPair: () => void) => Fn): Fn {
  let admitted = false;
  const fn = liftOnce(true, () => {
    admitted = true;
  });
  return admitted && strandsArgumentWords(fn) ? liftOnce(false, () => undefined) : fn;
}

/** WHAT THE FUNCTION'S OWN DECLARATION SAYS OF A RETURN WHOSE REGISTERS HOLD A 64-BIT PAIR, as every
 *  frontend that builds one reads it (mips.ts, ppc.ts, thumb.ts). */
export interface OwnReturnWords {
  /** The declaration, stated or the context's entry (`ownDeclarationOf`), returns void or a scalar
   *  no wider than a word: the return is not widened to the pair. A context's entry only keeps the
   *  word reading and never widens one, as the argument words read it (proto.ts
   *  `declaredWordSlots`): `long long g(void); int k1(void) { return g() >> 32; }` read as
   *  `s64 k1(void) { return g(); }` contradicts the header it compiles against. */
  readonly keepsWord: boolean;
  /** A STATED entry says so: the refusal of a word return that would drop the pair's other word
   *  (MIPS `v1MayHoldLowWord`, Thumb's pair built in another block) is cleared. A context's entry
   *  does not clear it: the return still refuses rather than drop that word. */
  readonly clearsDropRule: boolean;
}

export function ownReturnWords(
  name: string,
  prototypes: Prototypes,
  context: OwnDeclaration | undefined,
): OwnReturnWords {
  const fits = (p: FnProto | undefined) => declaresVoidReturn(p) || (ownReturnWidth(p) ?? 64) <= 32;
  const stated = Object.hasOwn(prototypes, name) && fits(prototypes[name]);
  return { keepsWord: stated || fits(ownDeclarationOf(name, prototypes, context)?.proto), clearsDropRule: stated };
}

/** A 64-BIT RETURN IN THE PAIR'S TWO REGISTERS: where the first return register holds the high
 *  half of `whole` (the read the return made), whether the second (`pairWords.returnRegs[1]`) holds
 *  the same value's low half on EVERY path into block `bi`, with no call destroying it since. The
 *  halves are SSA values, so this is about the value the machine computed, wherever the scheduler
 *  put its instructions. Asked once every block is filled (frontend/ssa.ts `everyReachingDef`). */
export function lowHalfHeldAtReturn<I>(
  target: Pick<TargetDescription, 'id' | 'pairWords'>,
  pairs: RegisterPairs<I>,
  everyReachingDef: (reg: string, b: number, accept: (v: Value) => boolean) => boolean,
  bi: number,
  whole: Value,
): boolean {
  return everyReachingDef(pairWordsOf(target).returnRegs[1], bi, (v) => {
    const half = pairs.halfOf.get(v);
    return half?.half === 'lo' && half.whole === whole;
  });
}

/** WHETHER A WORD RETURN DROPS THE LOW HALF OF A 64-BIT RESULT the pair's second return register
 *  holds: asked of the value `ret` the return reads and the value `low` that register holds on some
 *  path into it (`blocks`, every block filled). It does where both hold:
 *  - `low` is computed from the low half of a 64-bit value this lift built: a `lo32` projection
 *    itself, or an op or block argument whose operands reach one;
 *  - `ret` is computed from a high half (a `hi32` projection reached through its operands) OTHER
 *    THAN THROUGH `low`, or from a carry or borrow out of `low` (an unsigned compare reading it,
 *    other than against a nonzero constant): it is a high word in its own right, whatever else it
 *    reads of `low` on the way. A negate of a zero- or sign-extended low word,
 *    `-(u64)(u32)(a / b)` or `-(s64)(s32)(a * b)`, has no `hi32` in its high word, only the borrow.
 *
 *  That is a 64-bit op this lift did not fold over the whole value: a negate (`negu v1,a3;
 *  negu v0,a2; sltu a0,zero,v1; subu v0,v0,a0` for `return -((long long)a * b);`), IDO's doubling
 *  (`addu v1,v1,v1; sltu at,v1,v1`), `t + (t << 32)` whose high word adds the low one, or a per-word
 *  op whose low word the function also stores. The return hands back the high word, and v1 is the
 *  low word of the result, whatever reads it on the way. A `ret` no high half reaches but through
 *  `low` is a word built from that low word alone or from nothing of the value: kmc's `(int)(((long
 *  long)a * b) >> 16) + c` leaves the 64-bit shift's low word in v1 and returns `v1 + c`;
 *  `*p = (int)(t >> 16); return 0;` and `(unsigned)(t >> 16) < 7u` hand back no high word.
 *
 *  A `ret` that is the sign word of `low` (`sra v0,v1,31`) widens it and drops it too, wherever
 *  `low` came from: IDO's `(s64)(short)__ll_mul(..)`, or `(s64)(int)t` over `t` reloaded at a join.
 *
 *  A `low` a call left there (`leftByCall`: the callee's low word, nothing of this function's) is
 *  dropped where `ret` is the high word that widens it: IDO's `(s64)(int)__ll_mul(..)` returns
 *  `sra v0,v1,31` over the helper's low word in v1, and `(u64)(unsigned)` of it returns 0 over it.
 *  Any other word beside it is the function's own: `return (int)(g(a + 1) >> 32) + 1;` reads the
 *  callee's high word alone, and IDO's fixed point `(int)(__ll_rshift(..)) + c` returns `v1 + c`. */
export function dropsLowHalf<I>(
  pairs: RegisterPairs<I>,
  blocks: readonly Block[],
): (ret: Value, low: Value, leftByCall: boolean) => boolean {
  const defOf = new Map<Value, Op>();
  // a block argument's incoming value on each edge into its block
  const incoming = new Map<Value, Value[]>();
  for (const b of blocks) {
    for (const op of b.ops) {
      op.results.forEach((r) => defOf.set(r, op));
      for (const s of op.successors) {
        s.args.forEach((a, k) => {
          const p = s.block.params[k];
          if (p !== undefined) {
            incoming.set(p, [...(incoming.get(p) ?? []), a]);
          }
        });
      }
    }
  }
  const operandsOf = (v: Value): readonly Value[] => defOf.get(v)?.operands ?? incoming.get(v) ?? [];
  // reachability over the operand graph, so a loop's block argument is walked once
  const reaches = (v: Value, half: 'lo' | 'hi', seen = new Set<Value>()): boolean => {
    if (seen.has(v)) {
      return false;
    }
    seen.add(v);
    const h = pairs.halfOf.get(v);
    if (h !== undefined) {
      return h.half === half;
    }
    return operandsOf(v).some((o) => reaches(o, half, seen));
  };
  const reachesValue = (v: Value, target: Value, seen = new Set<Value>()): boolean => {
    if (v === target) {
      return true;
    }
    if (seen.has(v)) {
      return false;
    }
    seen.add(v);
    return operandsOf(v).some((o) => reachesValue(o, target, seen));
  };
  const constantOf = (v: Value): number | undefined => {
    const op = defOf.get(v);
    return op?.opcode === 'const' && typeof op.attrs['value'] === 'number' ? op.attrs['value'] : undefined;
  };
  // A carry or borrow out of `low`: `x <u y` reading it where the compare is not of `low` against a
  // nonzero constant. `0 <u low` is a negate's borrow and `low <u y` an add's carry, either of which
  // makes the word that subtracts or adds it the high word, a constant 0 or a sign word as often as
  // a `hi32`; `low <u 7` is a word test of `low` alone.
  const carriesOut = (op: Op | undefined, low: Value): boolean => {
    if (op?.opcode !== 'icmp_ult' || !op.operands.some((o) => reachesValue(o, low))) {
      return false;
    }
    const [x, y] = op.operands.map(constantOf);
    return x === 0 || (x === undefined && y === undefined);
  };
  // the high word, walked as `reaches` walks it, cut at `low` except where a carry reads it
  const highWord = (v: Value, low: Value, seen: Set<Value>): boolean => {
    if (seen.has(v)) {
      return false;
    }
    seen.add(v);
    const h = pairs.halfOf.get(v);
    if (h !== undefined) {
      return h.half === 'hi';
    }
    return carriesOut(defOf.get(v), low) || operandsOf(v).some((o) => highWord(o, low, seen));
  };
  // the sign word of `low`, the high word a signed widening of it puts beside it
  const signWord = (ret: Value, low: Value): boolean => {
    const op = defOf.get(ret);
    return op?.opcode === 'shr_s' && op.operands[0] === low && op.attrs['imm'] === 31;
  };
  return (ret, low, leftByCall) =>
    leftByCall
      ? constantOf(ret) === 0 || signWord(ret, low)
      : reaches(low, 'lo') && (signWord(ret, low) || highWord(ret, low, new Set([low])));
}
