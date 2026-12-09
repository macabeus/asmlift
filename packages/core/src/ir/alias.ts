// asmlift — memory DISJOINTNESS: the one place that answers "could this write change what that
// read sees". A pure query over L2 (typed SSA); no structuring or emission state.
//
// It exists because the answer was being given at three different strengths in three places, the
// weakest one governing the most common case (the materialization model's multi-render load rule,
// which barred on ANY write). A read that is barred by a store to an unrelated global is spelled
// as a named local the source never had — the "value home" defect the round-5 dogfood measured as
// its single highest cost. One predicate, one strength, one place to sharpen.
//
// The rule is deliberately NAME-based and deliberately narrow:
//
//   • two DIFFERENT named globals are different objects, so a store through one can never change
//     what a read of the other sees. That is a C guarantee about distinct declared objects, not a
//     heuristic about what the compiler happened to do.
//   • name comparison suffices where a cell has ONE spelling per function and a name ONE cell, and
//     that is enforced for every access whose address a symbol map places, through defs and
//     joins alike and with constant arithmetic folded as the C compiler will fold it (an index or
//     displacement built in several steps): raise/offsetnames.ts `cellSpelledTwice` declines a
//     lift that reaches one byte under two names, or under a name and a numeric address, with a
//     store among them, and one that reads a name the map places at several addresses at two of
//     them. The pool promotion's one canonical name per address does not give it alone: an
//     interior attribution into an object sized over its neighbour, a walk the offset-name gates
//     leave as `base + K` past the base's end, a raw constant beside an unsized name, and any of
//     them carried across a join each reach a named cell a second way. On a compiler that reloads
//     across two spellings (`reloadsAcrossSpellings`, IDO 7.1) a pair in one block outside any
//     loop with the store first is exempt, whoever chose them, because the C reads the cell back
//     after the store as the asm did; IDO sinks a read placed before the store past it, so that
//     order declines there too. agbcc and gcc 2.7.2 forward.
//     KNOWN GAP: with no map (or a name the map does not hold) nothing is placed, so a relocation
//     and a literal for one cell lift unchecked — faithful on IDO, wrong C on agbcc and gcc 2.7.2
//     where the asm reloaded.
//   • anything that does not resolve to a name — a materialized base, a variable index, a pointer
//     parameter — is unknown, and unknown BARS. A call or an `opaque` bars unconditionally: it may
//     write anything.
//
// Being conservative here costs at most a match (an extra local the compiler would have folded);
// being wrong here is a silently wrong read. Every relaxation must keep that asymmetry.
//
// A SECOND PREMISE LIVES HERE, on different evidence and for a different clientele:
// `disjointConstSlots` — the same base VALUE, both accesses at a constant offset and width, and
// byte ranges that do not overlap. Where the name rule above is about two declared OBJECTS, this
// one is about two byte ranges of whatever single object one base denotes, so it needs no name and
// asserts nothing about which object that is: `p->field_0` and `p->field_4` are different cells
// whether `p` points at a global, a local or a parameter. Narrow in the same direction — a
// different base value or a runtime index BARS — and it COMPOSES with the name rule rather than
// widening it: a caller asks whichever question its evidence can answer, and a bar from either
// stands.
//
// ONE OTHER PLACE ANSWERS THE SAME QUESTION, on a different premise, and it is not reachable from
// here: `l3/unreduce.ts`'s `moved-read-aliasable` gate, which asks whether moving a read down to
// the point that re-reads it lets the writes it crosses change what it sees. It runs on L3, where there are no `Value`s
// and no `defs` map to resolve, and the addresses it is about are RAW CONSTANTS — precisely the
// case in which `globalCellOf` returns null and everything here bars. What it uses instead is the
// TARGET's declared device-register range (`capabilities.deviceRegisters`): a write to a hardware
// register is not a write to any object a C program declares, so no STORE THE C PERFORMS over that
// span can change an ordinary read. That is a fact about the board rather than about C, which is
// why it is a target capability and not a rule in this file. The asymmetry above is kept in both:
// everything the range does not place BARS.
//
// AND IT IS NOT THE WHOLE ANSWER, which this comment used to claim it was. The sentence above
// covers the CPU's stores and stops there — a DMA controller reads a control word and then WRITES
// ORDINARY MEMORY on the program's behalf, so a span whose every write is a "device register"
// write can still rewrite the cell a moved read reads. Executed with the transfer modelled, the
// admitted candidate turned a clean destination walk into wild writes. The second half of the
// claim is therefore a second datum, `capabilities.deviceMemoryWriters`, and what it does not
// settle is settled by the DIFFER instead (`Candidate.matchOnly`) rather than by a wider licence.
// The lesson generalises past this file: a premise about the board is still a premise, and one
// stated as an aside in a comment gets copied rather than checked — this one reached four files
// before anything executed it.
import { type Op, type Value } from './core';

/** A byte cell of a named global: the symbol plus the byte offset within it. */
export interface GlobalCell {
  name: string;
  byte: number;
}

/**
 * The named global cell an address value denotes, resolved through defs alone — `gaddr`, or
 * `gaddr + const` in either operand order — plus the access's own `off`. Null when the address
 * does not reduce to a name (a materialized base, a runtime index, a pointer): the caller must
 * then treat it as unknown memory.
 */
export function globalCellOf(defs: Map<Value, Op>, addr: Value, off: number): GlobalCell | null {
  const d = defs.get(addr);
  if (d?.opcode === 'gaddr') {
    return { name: d.attrs.sym as string, byte: off };
  }
  if (d?.opcode === 'add' && d.operands.length === 2) {
    for (const [x, y] of [
      [d.operands[0], d.operands[1]],
      [d.operands[1], d.operands[0]],
    ] as const) {
      const g = defs.get(x);
      const c = defs.get(y);
      if (g?.opcode === 'gaddr' && c?.opcode === 'const') {
        return { name: g.attrs.sym as string, byte: (c.attrs.value as number) + off };
      }
    }
  }
  return null;
}

/**
 * The named global an address value is DERIVED FROM, through defs alone — `gaddr`, an `add` where
 * exactly one side reaches a name, and the LEFT side of a `sub`, whose right side is a distance and
 * never a second object. Where {@link globalCellOf} asks which CELL an
 * address denotes and answers null the moment a runtime term enters, this asks only which OBJECT
 * it reaches, which a runtime index does not change: `gVolArr[i]` names no cell and one object.
 *
 * So it answers a DECLARATION question — volatile, const, the qualifiers that hold for every byte
 * of the object — and never an aliasing one: two accesses this gives the same name are not thereby
 * the same cell. Null when nothing reaches a name, and when two sides do (a sum of two `gaddr`s is
 * a base the defs cannot tell apart); null is UNKNOWN rather than "no global", so a caller that
 * refuses on a declared property must read it as "the map cannot say".
 */
export function globalBaseOf(defs: Map<Value, Op>, addr: Value): string | null {
  const d = defs.get(addr);
  if (d?.opcode === 'gaddr') {
    return d.attrs.sym as string;
  }
  if (d?.opcode === 'add' && d.operands.length === 2) {
    const a = globalBaseOf(defs, d.operands[0]);
    const b = globalBaseOf(defs, d.operands[1]);
    return a !== null && b !== null ? null : (a ?? b);
  }
  if (d?.opcode === 'sub' && d.operands.length === 2) {
    return globalBaseOf(defs, d.operands[0]);
  }
  return null;
}

/**
 * The NUMERIC address an access denotes, resolved through defs alone — a literal base, or the sum
 * of two literals — plus the access's own `off`. Null when the address
 * does not reduce to a literal: a `gaddr` (ask {@link globalCellOf} instead), a parameter, a
 * materialized base, anything carrying a runtime term.
 *
 * The caller that has one asks a question about the BOARD — "is this cell a hardware register" —
 * so a null here must be read as "unknown", never as "ordinary memory".
 */
export function constAddressOf(defs: Map<Value, Op>, addr: Value, off: number): number | null {
  const d = defs.get(addr);
  if (d?.opcode === 'const') {
    return (d.attrs.value as number) + off;
  }
  if (d?.opcode === 'add' && d.operands.length === 2) {
    const a = defs.get(d.operands[0]);
    const b = defs.get(d.operands[1]);
    if (a?.opcode === 'const' && b?.opcode === 'const') {
      return (a.attrs.value as number) + (b.attrs.value as number) + off;
    }
  }
  return null;
}

/**
 * A constant DISPLACEMENT off a root, read through defs alone: `add(p, K)`, `add(K, p)`, `sub(p, K)`,
 * or a chain of them, as the root `p`, the summed `K`, and the chain's values from `addr` toward
 * `p`. Null when `addr` is not such a link. `sub` is not commutative, so `K - p` stops the walk; a
 * link whose two operands are both constants stops it too (that is a literal address,
 * {@link constAddressOf}'s question). The one reading of address arithmetic that raise/structs.ts
 * (which accesses share a base), raise/offsetnames.ts (which named global an address stands on) and
 * raise/shortcircuit.ts (which root a shared address the fold hoists stands on) all ask, so they
 * cannot disagree about where a chain ends.
 *
 * `constOf` is what counts as a constant operand: a `const` def by default, which is where those
 * two readers want a chain to end. raise/offsetnames.ts `cellSpelledTwice`, which must place an
 * address the way the C compiler will once it folds the emitted arithmetic, passes a reader that
 * folds constant subtrees too.
 */
export function constDisplacementOf(
  defs: ReadonlyMap<Value, Op>,
  addr: Value,
  constOf: (x: Value) => number | null = (x) => {
    const d = defs.get(x);
    return d?.opcode === 'const' && typeof d.attrs.value === 'number' ? d.attrs.value : null;
  },
): { root: Value; k: number; chain: Value[] } | null {
  let k = 0;
  const chain: Value[] = [];
  let cur = addr;
  for (;;) {
    const d = defs.get(cur);
    const link = d === undefined ? null : constLinkOf(d, constOf);
    if (d === undefined || link === null) {
      break;
    }
    k += link.k;
    cur = link.from;
    chain.push(d.results[0]);
  }
  return chain.length === 0 ? null : { root: cur, k, chain };
}

/**
 * ONE link of {@link constDisplacementOf}'s chain: `d` as its non-constant operand `from` moved by
 * the signed constant `k` — `add(p, K)` and `add(K, p)` are `p` moved by K, `sub(p, K)` is `p`
 * moved by -K. Null for anything else, `K - p` and a link of two constants included. The per-link
 * rule both that walk and a reader that rewrites one link at a time (frontend/frame-objects.ts
 * `foldMovedCaptures`) apply, so the two cannot disagree about which operand moves.
 */
export function constLinkOf(d: Op, constOf: (x: Value) => number | null): { from: Value; k: number } | null {
  if ((d.opcode !== 'add' && d.opcode !== 'sub') || d.operands.length !== 2) {
    return null;
  }
  const [x, y] = d.operands;
  const ky = constOf(y);
  const kx = d.opcode === 'add' ? constOf(x) : null;
  if (ky !== null && kx === null) {
    return { from: x, k: d.opcode === 'add' ? ky : -ky };
  }
  if (kx !== null && ky === null) {
    return { from: y, k: kx };
  }
  return null;
}

/**
 * Are these two accesses through ONE base provably different byte cells — same base value, both at
 * a constant offset and width, ranges non-overlapping? The everyday struct interleave
 * `… = p->field_0; p->field_4 = …`, where the store cannot change what the load sees even though
 * neither side resolves to a named global.
 *
 * False on anything less certain, which is what the callers need: a different base value, or an
 * access with no constant slot to compare. `off`/`width` are contract-required on `load`/`store`
 * (ir/opcodes.ts), so the casts are defensive; the comparisons are the ones the fused call site in
 * structure/analysis.ts made, NaN behaviour included.
 */
export function disjointConstSlots(load: Op, store: Op): boolean {
  if (store.operands[0] !== load.operands[0]) {
    return false;
  }
  const lo = load.attrs.off as number,
    lw = load.attrs.width as number;
  const so = store.attrs.off as number,
    sw = store.attrs.width as number;
  return so + sw <= lo || lo + lw <= so;
}

/**
 * "May op `x` write the global named `sym`?" — the predicate a read of `sym` must clear on every
 * path between its def and each of its render positions (analysis.ts `memWriteBetween`).
 *
 * Calls and opaques always may. A store/astore may unless its base resolves to a DIFFERENT named
 * global. Everything else (pure arithmetic, loads) never writes.
 */
export function mayWriteGlobal(defs: Map<Value, Op>, sym: string): (x: Op) => boolean {
  return (x: Op): boolean => {
    if (x.opcode === 'call' || x.opcode === 'opaque') {
      return true;
    }
    if (x.opcode !== 'store' && x.opcode !== 'astore') {
      return false;
    }
    const t = globalCellOf(defs, x.operands[0], 0);
    return !(t && t.name !== sym);
  };
}
