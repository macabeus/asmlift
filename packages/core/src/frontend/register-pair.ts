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
import { type Block, type Value, mkOp, mkValue } from '../ir/core';
import { T } from '../ir/types';
import type { TargetDescription } from '../target';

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
   *  projections, otherwise a `concat` */
  fuseHalves(irb: Block, lo: Value, hi: Value): Value;
  /** the value both halves were projected from, where `lo` is its low half and `hi` its high one */
  sameWhole(lo: Value, hi: Value): Value | undefined;
}

export function registerPairs<I>(): RegisterPairs<I> {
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
    const v = mkValue(T.unk(64));
    irb.ops.push(mkOp('concat', { operands: [lo, hi], results: [v] }));
    return v;
  };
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
