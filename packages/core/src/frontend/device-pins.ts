/** THE DEVICE PIN: which memory accesses of a lifted function are a device register's, and of those,
 *  which the recompile must make exactly where the machine did. Such an access is stamped
 *  `volatile` (the `device` placement, ir/discipline.ts), and the structurer spells it through a
 *  qualified pointer or declines.
 *
 *  The frame-object audit (frontend/frame-objects.ts) decides WHETHER a function is pinned and
 *  under which policy: it is the pass that sees a frame address handed to a device that reads
 *  through it, and that chooses the one-object or the per-object model. This module decides WHICH
 *  accesses, from the policy row the audit names. Nothing here decodes, and that pin runs only
 *  behind a sink the audit hands it — a `readOnlyAddressSinks` register a frame address was
 *  stored to. thumb.ts is the one frontend that runs that audit. TWO RULES hold in every function,
 *  sink or none (`pinOverwrittenStores`). Wherever the target declares a `deviceRegisters` window, a
 *  device store a later store overwrites with no call between is pinned, since plain, agbcc deletes
 *  one of the two whatever the frame holds. And wherever the compiler deletes a store that changes
 *  nothing it can see (`deletesRedundantStores`), a store the machine kept anyway is pinned at any
 *  address — not a device placement by its address but by what the compiler would have done to it
 *  plain: one its own block overwrites with nothing between that may alias it
 *  (`pinKeptDeadStores`), one of what its cell was just read to hold (`pinKeptCellCopies`), and
 *  outside the window, one a later store of its value overwrites in its extended block.
 *
 *  EVERY DEVICE ACCESS OF A FUNCTION KEPT AS ONE OBJECT IS PINNED, as the source's `REG_*` and
 *  `vu32 *dmaRegs` spell them — store and load alike, because agbcc drops or moves either when it
 *  is plain:
 *   • a plain store to an address a later store overwrites, with nothing between that may alias
 *     it, is deleted (flow.c:2041-2052), and at -O2 a store of another type does not alias (strict
 *     aliasing, toplev.c:3616) — so of two transfers armed back to back through one channel, with
 *     only a `u16` member store between, the first one's source, destination and control stores go
 *     and that transfer never runs; `REG_IME = 0; … REG_IME = saved;` loses its first store the
 *     same way;
 *   • a plain load in a loop that stores nothing it may alias is invariant, so
 *     `while (REG_VCOUNT != 160);` is hoisted into a loop that never reads the register again.
 *  The address may be a literal, a literal plus a runtime index — `(vu32 *)(0x40000B0 + ch*12)`, a
 *  channel chosen at run time — or a phi each of whose incoming values is one of those: every way
 *  the lift names a device register and not a pointer loaded, passed or computed from nothing it
 *  can place. Over-reach costs a spelling and never an access: `volatile` keeps the accesses the
 *  machine made, and a pinned read is placed once, as a call is (structure/analysis.ts), so the
 *  qualifier adds none. The window is the target's `deviceRegisters`, which has to cover every
 *  register a source reaches — an address outside it stays plain; without one, it is the channels
 *  handed a frame address.
 *
 *  A FUNCTION ACCEPTED OBJECT BY OBJECT pins every device read, and of its device stores only those
 *  of the first kind (`overwritten`). A read is pinned because a plain one is lost either way:
 *  nothing uses the `dmaRegs[2];` that ends a DMA macro, so the lift would drop it outright (the
 *  dead-read pin, frontend/dead-reads.ts, keeps such a read in every function), and a poll is
 *  hoisted as above, which this pin prevents wherever its loop's address is a device register's,
 *  and the poll-read pin (frontend/poll-reads.ts) in a call-free loop at any address. Its other
 *  device stores stay plain, their qualified spelling left to `/vol-store`'s candidate
 *  (l3/volstore.ts): pinned in the structured tree they are pinned in every variation, and the
 *  ones that home the base or un-reduce a loop refuse a qualified base, which costs
 *  `synthetic:dmastride` and `synthetic:dmaptrsrc` their matches. That is also why the two
 *  policies stay two rows: the one-object row's every-store pin is what keeps `threeFills`' nine
 *  qualified stores (thumb-frame-objects.test.ts), and on the per-object row it costs those two matches.
 *  The one store of them the structured tree does pin is the one the effect contract names as
 *  moved out of a loop that polls or drives the device (contracts.ts `sunkPollStore`), which
 *  l3/pollpin.ts spells `volatile` there, store by store, and nowhere else.
 *
 *  One store left plain this way is a GAP: a device store a pinned read of the same cell re-reads
 *  in a loop where nothing else may alias the cell. agbcc's loop pass takes the first access of a
 *  cell it meets as the cell's and compares no qualifier (loop.c:8767, rtx_equal_p at
 *  rtlanal.c:1066), so plain, the store moves the cell into a register and the read is served the
 *  stored value. The variations that home the channel's base name the store and the read through
 *  different addresses, which are two cells to that pass, and those are the ones a pin here would
 *  refuse. The structured tree closes it where the loop is straight and call-free: the loop renders
 *  the pinned read, so the effect contract judges it and names the store, and l3/pollpin.ts pins
 *  that store alone (`synthetic:dmaback`, `synthetic:dmakloop`).
 *
 *  Under either policy, a read the compiler could not have made of a `volatile` stays plain
 *  (target.ts `readCouldBeVolatile`): on a compiler that sign-extends a qualified narrow read in a
 *  register, a sign-extending load is a plain read in the source, and qualified it recompiles to
 *  another instruction sequence. */
import { type EdgeTest, type RangeCtx, type StridedRange, constWord, edgeFacts, stridedRange } from '../ir/bits';
import { type Block, type Op, type Value, attrsKey, dominators, successorsOf } from '../ir/core';
import { OPCODES, type OpSig } from '../ir/opcodes';
import type { SymbolMap } from '../symbols';
import { type TargetDescription, readCouldBeVolatile } from '../target';

/** The literal addresses a function's values denote, over its IR as it stands when asked. */
export interface LiteralAddresses {
  readonly defOf: ReadonlyMap<Value, Op>;
  /** the value of a `const`, else undefined */
  constOf(v: Value): number | undefined;
  /** the literal address `v` denotes, or undefined when this cannot say */
  literalAddrOf(v: Value): number | undefined;
  /** every value the word `v` may hold, as a strided unsigned interval, or undefined when this
   *  cannot bound it: not only the addresses an address may denote — a runtime index into a frame
   *  object is bounded here too (frame-objects.ts `indexedAccess`); asked `at` the block that reads
   *  `v`, also under what the branches above that block prove there. In the `narrowest` window,
   *  for an index added to a base: the signed integers those words are where that interval is
   *  narrower (`lo` then below 0: IDO folds `+ 32` into the frame base, and its `i % 32` index is
   *  [-32, 31] from there, where the words are every word) */
  addressRangeOf(v: Value, at?: Block, window?: 'word' | 'narrowest'): StridedRange | undefined;
  /** the compares the branches above `b` prove whenever control is in it (ir/bits.ts `edgeFacts`) */
  holdsAt(b: Block): readonly EdgeTest[];
}

/** `v` as a root plus the constants added to or subtracted from it, on either side of an `add`,
 *  `constOf` naming what is a constant: the one base+displacement walk `literalAddrOf` names an
 *  address through (the root a literal or a placed name) and `cseKey` a value (the root a symbol,
 *  or for a load's address any value). Undefined past eight steps. */
function rootAndAddend(
  defOf: ReadonlyMap<Value, Op>,
  constOf: (v: Value) => number | undefined,
  v: Value,
  depth = 0,
): { root: Value; addend: number } | undefined {
  if (depth > 8) {
    return undefined;
  }
  const d = defOf.get(v);
  if ((d?.opcode === 'add' || d?.opcode === 'sub') && d.operands.length === 2) {
    const [x, y] = d.operands;
    const cy = constOf(y);
    const cx = d.opcode === 'add' ? constOf(x) : undefined;
    const [base, k] =
      cy !== undefined ? [x, d.opcode === 'add' ? cy : -cy] : cx !== undefined ? [y, cx] : [undefined, 0];
    if (base !== undefined) {
      const inner = rootAndAddend(defOf, constOf, base, depth + 1);
      return inner === undefined ? undefined : { root: inner.root, addend: inner.addend + k };
    }
  }
  return { root: v, addend: 0 };
}

/** `literalAddrOf`: `const` is the bare pool word, `gaddr` is the same word after the symbol map
 *  named it, a constant shifted by a constant is the word agbcc builds without a pool (`mov r0,
 *  #0x80; lsl r0, #0x13` is 0x04000000), and `add` or `sub` of a constant, on either side, is the
 *  base+displacement form an interior attribution or a member access produces — spellings of one
 *  address, which is the point: the answer must not turn on which one the assembly happened to use.
 *  A runtime index is not a constant, and neither is a pointer loaded from memory, a parameter or a
 *  phi.
 *
 *  A NAME IS NOT AN ADDRESS. The same symbol name can sit at two addresses — a symbol map is free to
 *  carry one — and a `gaddr`'s `sym` can also come straight from the assembly text (`.word
 *  REG_DMA3SAD`), where nothing looked it up at all. So names resolve to an address here or they
 *  resolve to nothing: a name at more than one address vouches for neither. */
export function literalAddresses(irBlocks: readonly Block[], symbols: SymbolMap | undefined): LiteralAddresses {
  const defOf = new Map<Value, Op>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      for (const res of op.results) {
        defOf.set(res, op);
      }
    }
  }
  const addrOfName = new Map<string, number | null>();
  for (const [addr, infos] of symbols ?? []) {
    for (const si of infos) {
      addrOfName.set(si.name, addrOfName.has(si.name) ? null : addr);
    }
  }
  const constOf = (v: Value): number | undefined => {
    const d = defOf.get(v);
    return d?.opcode === 'const' ? (d.attrs.value as number) : undefined;
  };
  const shiftedConst = (d: Op): number | undefined => {
    const shifted = constOf(d.operands[0]);
    const by = d.operands.length === 1 ? (d.attrs.imm as number | undefined) : constOf(d.operands[1]);
    return shifted === undefined || by === undefined || by < 0 || by > 31 ? undefined : (shifted << by) >>> 0;
  };
  const literalAddrOf = (v: Value): number | undefined => {
    const at = rootAndAddend(defOf, constOf, v);
    const d = at === undefined ? undefined : defOf.get(at.root);
    const root =
      d === undefined
        ? undefined
        : d.opcode === 'const'
          ? (d.attrs.value as number)
          : d.opcode === 'gaddr'
            ? (addrOfName.get(d.attrs.sym as string) ?? undefined)
            : d.opcode === 'shl'
              ? shiftedConst(d)
              : undefined;
    return root === undefined ? undefined : root + at!.addend;
  };
  // `addressRangeOf`: where `literalAddrOf` names one address, this names every value a word may
  // hold (ir/bits.ts `stridedRange`), an address or not, a placed name being the one leaf only this
  // module reads.
  // A block param is read through what each in-edge's branch proves: a loop counter's latch test
  // bounds the counter its back edge passes; a value asked at a block, through what holds there.
  const edges = edgeFacts(irBlocks);
  const rangeCtx: RangeCtx = {
    defs: defOf,
    constOf,
    incoming: edges.incoming,
    holdsAt: edges.holdsAt,
    entry: new Set(irBlocks[0]?.params ?? []),
    pointOf: (v) => (defOf.get(v)?.opcode === 'gaddr' ? literalAddrOf(v) : undefined),
  };
  return {
    defOf,
    constOf,
    literalAddrOf,
    addressRangeOf: (v, at, window) => stridedRange(rangeCtx, v, at, window),
    holdsAt: edges.holdsAt,
  };
}

/** Which device stores a policy pins, beside every device read. */
type StorePin =
  /** every one */
  | 'every'
  /** those a later store overwrites, with no call between (`overwritten`) */
  | 'overwritten';

/** The model the frame-object audit accepted a function under. */
export type DevicePinPolicy = 'one-object' | 'per-object';

export const DEVICE_PIN_POLICIES: Readonly<Record<DevicePinPolicy, { readonly stores: StorePin }>> = {
  'one-object': { stores: 'every' },
  'per-object': { stores: 'overwritten' },
};

/** What the frame-object audit hands this pass: the policy it accepted the function under, and the
 *  `readOnlyAddressSinks` registers it saw a frame address stored to. No sink, no pin. */
export interface DevicePins {
  readonly policy: DevicePinPolicy;
  readonly sinks: readonly number[];
}

/** What `overwritten` reads of a function: the literal address a store's base names — a phi too,
 *  when every value it is passed is that one address — and the successors of a block a path past
 *  the store may go on to: no loop header (a back edge's target, a block dominating the edge's
 *  source), and out of a loop only on a path that entered no join. */
interface StoreFlow {
  addressOf(base: Value): number | undefined;
  /** the successors of `b` a path may go on to, `joined` when it entered a join on the way */
  forward(b: Block, joined: boolean): readonly Block[];
  /** does `b` have more than one predecessor? */
  joins(b: Block): boolean;
  /** the values a store of `width` bytes in `at` writes, as agbcc's cse tells values apart
   *  (`cseKey`): its own, and the constant a branch above `at` proves it equal to */
  valueKeys(v: Value, width: number, at: Block): readonly string[];
  /** the cell a store writes, keyed as a load of it (`cellKey`) */
  cellOf(store: Op): string | undefined;
  /** the cell an access names, by root, offset and width (`cellParts`) */
  partsOf(access: Op): Cell | undefined;
}

/** A register's width: a load this wide is unextended, the one load cse serves from a store it
 *  recorded (a narrow load is an extension of its MEM, which it reloads). */
const WORD = 4;

/** Each value's defining op. */
function defsOf(irBlocks: readonly Block[]): Map<Value, Op> {
  const defOf = new Map<Value, Op>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      for (const res of op.results) {
        defOf.set(res, op);
      }
    }
  }
  return defOf;
}

/** A frame address: a `laddr`, or a sum with one, a runtime index included. */
function framed(defOf: ReadonlyMap<Value, Op>, x: Value, depth = 0): boolean {
  const d = defOf.get(x);
  return (
    d?.opcode === 'laddr' ||
    (depth < 8 && (d?.opcode === 'add' || d?.opcode === 'sub') && d.operands.some((o) => framed(defOf, o, depth + 1)))
  );
}

/** THE VALUE A STORE OF `width` BYTES WRITES, AS AGBCC'S CSE TELLS VALUES APART: one compile-time
 *  constant is one value however the machine built it — a pool word, `mov`+`lsl` (0x80000000),
 *  `mov`+`neg` (-1) — and so is one symbol plus one constant, however many pool loads named it
 *  (`.word gA` reloaded in an arm, `.word gA+4`, or `gA` plus an `add`). cse hashes either as the
 *  constant rtx it is (`const_int`, `symbol_ref` in a `const (plus …)`), so a later store of the same
 *  one to a cell it recorded is the no-op it deletes (cse.c:6677, 6690-6714). A narrow store's
 *  constant is the stored mode's: its low `width` bytes, sign-extended, as cse folds the subreg
 *  (0x18000 and 0x8000 are one `strh` value, -32768). A symbol is no number here: a `gaddr` and the
 *  literal its map names are two rtxes to cse.
 *
 *  A LOAD is the MEM it reads: two loads of one address, in one width and extension, are one value
 *  to cse, which merges the second into the first when nothing between may alias the cell. The
 *  machine reloading such a cell in one extended block is a source read the C reads plain (a
 *  `volatile` RAM read, a device read this pin leaves unqualified), so plain, cse merges them and
 *  drops the later store as a no-op. Where a store between did change the cell, the two are two
 *  values and agbcc keeps both stores: the key over-reaches there, which costs a qualifier, never a
 *  store.
 *
 *  AN EXPRESSION is its operation over its operands' keys (`gA[0] + 1`, `~gA[0]`, `gA[0] + gA[1]`):
 *  cse hashes an rtx by its code and operands, a commutative one in either order (cse.c
 *  `canon_hash`, `exp_equiv_p`), so two computations of one expression over one reloaded cell are
 *  one value, and a constant added on either side is one displacement. Anything else — a block
 *  parameter, a call's result — is its SSA value: a register copy already is one.
 *
 *  A key naming a compile-time constant — `#` a number, `@` a symbol plus a constant — is one cse
 *  can also learn from an `==` branch (`StoreFlow.valueKeys`). */
function cseKey(defOf: ReadonlyMap<Value, Op>, v: Value, width: number, idOf: (x: Value) => number, depth = 0): string {
  const words = { defs: defOf };
  const word = constWord(words, v);
  if (word !== null) {
    const s = 32 - 8 * Math.min(width, 4);
    return `#${(word << s) >> s}`;
  }
  const constOf = (x: Value): number | undefined => constWord(words, x) ?? undefined;
  const at = rootAndAddend(defOf, constOf, v);
  const d = at === undefined ? undefined : defOf.get(at.root);
  if (d?.opcode === 'gaddr') {
    return `@${d.attrs.sym as string}+${at!.addend | 0}`;
  }
  if (depth > 8) {
    return `%${idOf(v)}`;
  }
  if (at !== undefined && at.addend !== 0) {
    return `(${cseKey(defOf, at.root, 4, idOf, depth + 1)})+${at.addend | 0}`;
  }
  const op = defOf.get(v);
  const cell = op?.opcode === 'load' ? cellKey(defOf, op, idOf) : undefined;
  if (cell !== undefined) {
    return cell;
  }
  const sig: OpSig | undefined =
    op === undefined ? undefined : (OPCODES[op.opcode as keyof typeof OPCODES] as OpSig | undefined);
  if (op !== undefined && sig !== undefined && sig.results === 1 && !sig.effects && !sig.reads && !sig.traps) {
    const args = op.operands.map((o) => cseKey(defOf, o, 4, idOf, depth + 1));
    if (sig.commutative === true) {
      args.sort();
    }
    return `${op.opcode}${attrsKey(op)}(${args.join(',')})`;
  }
  return `%${idOf(v)}`;
}

/** A MEM: its root — `#` for a literal, a symbol, or `%` and an SSA id for any other value — the
 *  byte offset from that root, and a width. */
interface Cell {
  readonly root: string;
  readonly at: number;
  readonly width: number;
}

/** May cse take a store to `a` for one that changes `b` (cse.c `invalidate`)? Through one root, where
 *  their bytes overlap. Through two, never where both name an object — two symbols, or a symbol and a
 *  literal — and otherwise unless alias sets tell them apart: two widths, neither a `char`. */
function mayAlias(a: Cell, b: Cell, aliasSets: boolean): boolean {
  if (a.root === b.root) {
    return a.at < b.at + b.width && b.at < a.at + a.width;
  }
  if (!a.root.startsWith('%') && !b.root.startsWith('%')) {
    return false;
  }
  return oneAliasSet(a.width, b.width, aliasSets);
}

/** May two accesses of these widths share an alias set? A `char` one is in alias set 0, which meets
 *  every set; without alias sets every access is in it; and otherwise an integer type is a set of
 *  its own, one per width (c-common.c `c_get_alias_set`). */
function oneAliasSet(a: number, b: number, aliasSets: boolean): boolean {
  return a === 1 || b === 1 || !aliasSets || a === b;
}

/** Are `a` and `b` two MEMs at addresses known at compile time — a literal, a symbol plus a constant
 *  — whose bytes do not overlap? agbcc's cse and flow canonicalize an address register set once to
 *  the constant its note names (alias.c `canon_rtx`), and `memrefs_conflict_p` decides two constant
 *  addresses by the addresses alone (alias.c:1042-1070), before any alias-set or `char` rule: a
 *  literal and a symbol never conflict, nor two symbols (alias.c:808, `base_alias_check`), and two
 *  literals or one symbol only where their bytes overlap.
 *  This is `mayAlias`'s rule for two known roots. A register set twice is no constant to alias.c, and
 *  reading it as one costs a qualifier where the asking pass only adds pins. */
function knownApart(a: Cell, b: Cell): boolean {
  return !a.root.startsWith('%') && !b.root.startsWith('%') && !mayAlias(a, b, true);
}

/** The MEM a load or store `op` names (`Cell`). Undefined without an address. */
function cellParts(defOf: ReadonlyMap<Value, Op>, op: Op, idOf: (x: Value) => number): Cell | undefined {
  const base = op.operands[0];
  if (base === undefined) {
    return undefined;
  }
  const words = { defs: defOf };
  const constOf = (x: Value): number | undefined => constWord(words, x) ?? undefined;
  const off = (op.attrs.off as number | undefined) ?? 0;
  const lit = constWord(words, base);
  const cell = lit !== null ? { root: undefined, addend: lit } : rootAndAddend(defOf, constOf, base);
  if (cell === undefined) {
    return undefined;
  }
  const r = cell.root === undefined ? undefined : defOf.get(cell.root);
  const root = cell.root === undefined ? '#' : r?.opcode === 'gaddr' ? (r.attrs.sym as string) : `%${idOf(cell.root)}`;
  return { root, at: (cell.addend + off) | 0, width: op.attrs.width as number };
}

/** The MEM a load or store `op` names, as `cseKey` keys a load of it (`cellParts`) with, narrower
 *  than a word, its extension. A store names the cell a load of its width reads back. */
function cellKey(defOf: ReadonlyMap<Value, Op>, op: Op, idOf: (x: Value) => number): string | undefined {
  const cell = cellParts(defOf, op, idOf);
  if (cell === undefined) {
    return undefined;
  }
  const extension = cell.width >= WORD ? '' : op.attrs.signed === true ? 's' : 'u';
  return `[${cell.root}+${cell.at}]:${cell.width}${extension}`;
}

/** Every cell a `cseKey` reads, parsed back from its `[root+at]:width` spellings. */
function cellsIn(key: string): Cell[] {
  return [...key.matchAll(/\[([^\]+]+)\+(-?\d+)\]:(\d+)/g)].map((m) => ({
    root: m[1]!,
    at: Number(m[2]),
    width: Number(m[3]),
  }));
}

/** The block control falls into from `b`, without a jump: a `cond_br`'s last successor, as the
 *  frontends build it, or a `br` that only marks a fall-through. */
function fallsInto(b: Block): Block | undefined {
  const term = b.ops[b.ops.length - 1];
  return term?.opcode === 'cond_br'
    ? term.successors?.[1]?.block
    : term?.opcode === 'br' && term.attrs.fallthrough === true
      ? term.successors?.[0]?.block
      : undefined;
}

/** The stores pinned as `overwritten` are those a later store overwrites with no call between to
 *  clear what agbcc knows of memory. Plain, agbcc deletes one of the two: the earlier as dead when
 *  both are in one basic block (flow.c:1962), or the later as storing what the cell already holds
 *  when both are in one extended block (cse.c records a plain store's value for its MEM and drops a
 *  later store of that value to it as a no-op, a `volatile` read of the cell between
 *  notwithstanding). So the later store is looked for in the store's own block, and past it:
 *   • while every block the path leaves has one successor, any overwriting store: the structurer
 *     copies a tail several paths share into each of them (structure.ts's `copies` rungs,
 *     switch-recover.ts's closed siblings), and the copy continues the earlier store's C block;
 *   • past a branch, one storing the same value (`cseKey`: one constant however it was built, in
 *     the stored width; one symbol plus one constant however often it was reloaded; one load of one
 *     cell however often it was made): there the two are one extended block at most — an arm cse
 *     follows from its one predecessor, a latch's fall-through out of its loop;
 *   • into no loop header, whose label the back edge also uses, so neither pass carries a store past
 *     it, and out of a loop only on a path that entered no join: a store in an arm the latch joins
 *     does not reach past the latch's label (`synthetic:dmascope` keeps its arms plain).
 *  A plain read of its bytes between does not always keep it: one agbcc forwards the stored value to
 *  (cse.c) leaves the store dead, and one of another type does not alias. A read it does not forward
 *  — a `char` read, or one it extends — keeps it, and pinning a store agbcc keeps costs a spelling,
 *  as does pinning one whose later store stays past a join in C. Two fills through one channel back
 *  to back is the shape, and plain, the first transfer is gone. Pinning the earlier store is enough:
 *  cse.c records no value for a `volatile` MEM, so the later one, plain, is no store it can prove
 *  redundant.
 *
 *  In the store's own block this is the device window's coarse reading of flow.c:2041-2052: any
 *  covering store, wider or through another spelling of the address, loads between ignored, since
 *  inside the window over-reach costs a qualifier. `pinKeptDeadStores` is the precise one, which
 *  stops at a read or a store that may alias the cell, for every address.
 *
 *  `cseOnly` asks cse's rule alone, for a store outside the device window: a later store of the
 *  same value in the store's extended block — its own block and the ones past it each with one
 *  predecessor — and no other. The structurer's copied tails and the past-a-join reach are no
 *  reason there: of a RAM pointer's store an arm's tail overwrites, both passes keep both plain. Nor
 *  is a block control reaches by a jump: cse's path follows a taken branch only where the label's
 *  layout lets it, which the lift cannot see, and kl2dct's matched `sub_0804E558` keeps
 *  `gSoundVolume = gSoundVolume;` plain in a case its compare tree jumps to. So the walk follows
 *  fall-throughs alone, the arm an `if` without `else` puts after its branch. Nor
 *  is a store between that may alias the cell, which clears cse's record of it (cse.c `invalidate`,
 *  `mayAlias`), and a value read from a cell the store may alias is reloaded past it. */
function overwritten(
  op: Op,
  blk: Block,
  at: number,
  flow: StoreFlow,
  cseOnly?: { readonly aliasSets: boolean },
): boolean {
  const extendedOnly = cseOnly !== undefined;
  if (op.opcode !== 'store') {
    return false;
  }
  const addressOf = (x: Op): number | undefined => {
    const lit = flow.addressOf(x.operands[0]);
    return lit === undefined ? undefined : lit + (x.attrs.off as number);
  };
  const width = op.attrs.width as number;
  // Does `later` write every byte `op` does, both naming their bytes the same way?
  const covers = (later: Op): boolean => {
    const sameBase = later.operands[0] === op.operands[0];
    const from = sameBase ? (op.attrs.off as number) : addressOf(op);
    const by = sameBase ? (later.attrs.off as number) : addressOf(later);
    return from !== undefined && by !== undefined && by <= from && by + (later.attrs.width as number) >= from + width;
  };
  // The value a store writes, as cse compares it (`cseKey`): one key the two share. `op`'s cell
  // holds `op`'s value, so a word load of it after `op` is that value too: cse records the store's
  // value for its MEM and serves such a load from it (not a narrow one, which it extends), so
  // `d[0] = d[0];` in an arm past `d[0] = x;` stores what the cell holds. Under `cseOnly` that load
  // has to be one the walk met after `op`, and a key over a load `op` may alias (`[…]`) is not
  // `op`'s value past `op`: cse reloads it there.
  const mine = cseOnly === undefined ? undefined : flow.partsOf(op);
  const keeps = (k: string): boolean =>
    mine !== undefined && cellsIn(k).every((c) => !mayAlias(c, mine, cseOnly!.aliasSets));
  const loadsAfter = new Set<Value>();
  const sameValue = (later: Op, at: Block): boolean => {
    const [a, b] = [op.operands[1], later.operands[1]];
    if (a === b) {
      return true;
    }
    if (a === undefined || b === undefined) {
      return false;
    }
    const cell = width === WORD && (!extendedOnly || loadsAfter.has(b)) ? flow.cellOf(op) : undefined;
    const own = flow.valueKeys(a, width, blk).filter((k) => !extendedOnly || !k.includes('[') || keeps(k));
    const keys = [...own, ...(cell === undefined ? [] : [cell])];
    return flow.valueKeys(b, width, at).some((k) => keys.includes(k));
  };
  // Under `cseOnly`, may `later` (a store that does not cover `op`) change the cell `op` wrote?
  const clobbers = (later: Op): boolean => {
    const theirs = later.opcode === 'store' ? flow.partsOf(later) : undefined;
    return mine === undefined || theirs === undefined || mayAlias(theirs, mine, cseOnly!.aliasSets);
  };
  // Along `ops`: 'hit' at a store that overwrites `op` — in one C block with it (`straight`), any; in
  // one extended block, one storing the same value — 'stop' at a call, at any other store that
  // overwrites it, and under `cseOnly` at a store that may alias its cell; else 'open': the path
  // goes on past the block.
  const scan = (ops: readonly Op[], straight: boolean, at: Block): 'hit' | 'stop' | 'open' => {
    for (const later of ops) {
      if (later.opcode === 'call') {
        return 'stop';
      }
      if (later.opcode === 'load' && later.results[0] !== undefined) {
        loadsAfter.add(later.results[0]);
      }
      if (later.opcode === 'store' && covers(later)) {
        return straight || (sameValue(later, at) && later.attrs.width === width) ? 'hit' : 'stop';
      }
      if (cseOnly !== undefined && (later.opcode === 'store' || later.opcode === 'astore') && clobbers(later)) {
        return 'stop';
      }
    }
    return 'open';
  };
  const first = scan(blk.ops.slice(at + 1), !extendedOnly, blk);
  if (first !== 'open') {
    return first === 'hit';
  }
  // A path stays `straight` while every block it leaves has one successor: a copy of the block it
  // goes on to then continues the C block. Past a branch the blocks are one extended block at most.
  // Each block is walked once per (joined, straight) state.
  const seen = new Set<string>();
  const ids = new Map<Block, number>();
  const step = (b: Block, joined: boolean, straight: boolean) => {
    return flow
      .forward(b, joined)
      .filter((n) => !extendedOnly || (fallsInto(b) === n && !flow.joins(n)))
      .map((n) => ({ b: n, joined: joined || flow.joins(n), straight: straight && successorsOf(b).length === 1 }));
  };
  const work = step(blk, false, !extendedOnly);
  while (work.length > 0) {
    const { b, joined, straight } = work.pop()!;
    const key = `${ids.get(b) ?? ids.set(b, ids.size).get(b)}:${joined}:${straight}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const r = scan(b.ops, straight, b);
    if (r === 'hit') {
      return true;
    }
    if (r === 'open') {
      work.push(...step(b, joined, straight));
    }
  }
  return false;
}

/** Stamp `volatile` on the device accesses `pins.policy` pins — none when `pins.sinks` is empty. */
export function pinDeviceAccesses(
  irBlocks: Block[],
  { policy, sinks }: DevicePins,
  target: TargetDescription,
  symbols: SymbolMap | undefined,
): void {
  if (sinks.length === 0) {
    return;
  }
  const { stores } = DEVICE_PIN_POLICIES[policy];
  const reach = (target.capabilities.readSourceControl?.offset ?? 2) + 2;
  const window = target.capabilities.deviceRegisters;
  const isDevice = (a: number, w: number): boolean =>
    window !== undefined ? a >= window[0] && a + w <= window[1] : sinks.some((s) => a < s + reach && a + w > s);
  // A read the compiler could not have made of a `volatile` was plain in the source.
  stampDeviceAccesses(irBlocks, symbols, isDevice, (op, blk, at, flow) =>
    op.opcode === 'load'
      ? readCouldBeVolatile(target.compilerBehaviors, op)
      : stores === 'every' || overwritten(op, blk, at, flow),
  );
}

/** THE OVERWRITTEN-STORE PIN, in every function, frame address or none: a device store a later
 *  store overwrites with no call between, in its block or on a path past it (`overwritten`), is
 *  stamped `volatile` — the per-object policy's rule, the frame-address one, asked of every
 *  function. The machine made both stores, and plain, agbcc deletes one of them, so
 *  the source qualified them: of three transfers armed back to back through one channel with one
 *  source and one control word (kl2dct `sub_0800BF80`), the second and third would write only their
 *  destination and never start. Only inside the device-register window the target declares
 *  (`deviceRegisters`): there a cell is no object a source declares, and the device sees every
 *  write. Over-reach costs a spelling and never an access — so here a phi base is placed when ANY
 *  value it is passed is a device register (`phis: 'any'`), whatever the others are: a RAM
 *  address, a pointer nothing places. A channel a switch picks among two registers and a RAM
 *  buffer is a device channel on the paths that pick a register, and plain, agbcc deletes the
 *  overwritten store on those paths too. The device-access pin above keeps the every-value rule
 *  for what it pins beyond this — loads, and under the one-object policy every store — where
 *  over-reach costs matches; its per-object store rule is this one, asked of fewer bases.
 *
 *  WHERE THE COMPILER DELETES A REDUNDANT STORE (`deletesRedundantStores`), window or none, any other
 *  store but the frame's is pinned by what the machine kept: a later store of its value in its
 *  extended block (`overwritten` under `cseOnly`), a later store its own block makes with nothing
 *  between that may alias it (`pinKeptDeadStores`), and a store of what its own cell was just read to
 *  hold (`pinKeptCellCopies`). A channel built by `orr`, loaded from a table or passed in names no
 *  address the window can judge, and a RAM object written through a `volatile` cast is outside it;
 *  plain, the compiler deletes either store there as anywhere. */
export function pinOverwrittenStores(
  irBlocks: Block[],
  target: TargetDescription,
  symbols: SymbolMap | undefined,
): void {
  const window = target.capabilities.deviceRegisters;
  const redundant = target.compilerBehaviors.deletesRedundantStores === true;
  const aliasSets = target.compilerBehaviors.strictAliasing === true;
  if (window === undefined && !redundant) {
    return;
  }
  const defOf = redundant ? defsOf(irBlocks) : new Map<Value, Op>();
  stampDeviceAccesses(
    irBlocks,
    symbols,
    (a, w) => window !== undefined && a >= window[0] && a + w <= window[1],
    (op, blk, at, flow) => overwritten(op, blk, at, flow),
    'any',
    redundant
      ? (op, blk, at, flow) =>
          op.opcode === 'store' &&
          op.operands[0] !== undefined &&
          !framed(defOf, op.operands[0]) &&
          overwritten(op, blk, at, flow, { aliasSets })
      : undefined,
  );
  if (redundant) {
    pinKeptDeadStores(irBlocks, aliasSets);
    pinKeptCellCopies(irBlocks);
  }
}

/** A STORE THE MACHINE KEPT THAT FLOW DELETES, OR WHOSE RELOAD CSE FORWARDS, whatever its address.
 *  The second is no deleted store: a word reload the machine kept past a store of the cell's bytes
 *  in another alias set, through the cell's own base or another, in its block or past it on a
 *  path cse's extended block follows, was written through a `union` (alias set 0); printed as a
 *  cast, cse serves the reload the stored value (`punned`).
 *  Of two stores to one MEM in one basic block — one base, offset and width — with no call between
 *  and no access between that may alias it, agbcc's flow deletes the earlier as dead (flow.c:2041-2052
 *  finds the later one on `mem_set_list`), wherever its dead-code pass runs
 *  (`deletesRedundantStores`: from -O1). So the machine keeping both proves the earlier one
 *  `volatile`, through a base nothing places too: a channel pointer built by `orr`, loaded from a
 *  table or read from a global, which the window above never reaches. A word load of the cell
 *  between, with no store before it that clears cse's record of the cell, keeps nothing: cse serves
 *  it the stored value (`WORD`), and no read is left (`p[0] = x; y = p[0]; p[0] = y + 1;` loses its
 *  first store). Not through the frame: flow records no store through `sp` (flow.c:2362-2368), and a
 *  frame address is a `laddr` plus anything. Two bases are one where cse makes them one register
 *  (`cseKey`). An access between may alias the cell (flow.c:2335-2350, 2760-2771): through that
 *  base when its bytes overlap in one alias set (`oneAliasSet`); through another, unless the two are
 *  two known addresses (a literal, a symbol plus a constant: alias.c tells them apart by the
 *  addresses, `knownApart`), a `char` one always (alias set 0) and any one without alias sets
 *  (`strictAliasing`). Of another type under alias sets it may not, and plain, the store is gone;
 *  one of the same type that did alias kept both stores plain, and pinning there costs a qualifier,
 *  never a store. */
function pinKeptDeadStores(irBlocks: readonly Block[], aliasSets: boolean): void {
  const defOf = defsOf(irBlocks);
  const ids = new Map<Value, number>();
  const idOf = (x: Value): number => ids.get(x) ?? ids.set(x, ids.size).get(x)!;
  const keys = new Map<Value, string>();
  const keyOf = (x: Value): string => keys.get(x) ?? keys.set(x, cseKey(defOf, x, 4, idOf)).get(x)!;
  const constOf = (x: Value): number | undefined => constWord({ defs: defOf }, x) ?? undefined;
  // The cell an access names: its root — `#` a literal, `@` a symbol, or `%` and any value as cse
  // keys it, so a known root is one `Cell` reads as known — and the constant offset from that root.
  const cellOf = (x: Value, off: number): [string, number] => {
    const lit = constOf(x);
    const r = lit !== undefined ? undefined : rootAndAddend(defOf, constOf, x);
    const d = r === undefined ? undefined : defOf.get(r.root);
    return lit !== undefined
      ? ['#', lit + off]
      : d?.opcode === 'gaddr'
        ? [`@${d.attrs.sym as string}`, r!.addend + off]
        : [`%${r === undefined ? keyOf(x) : keyOf(r.root)}`, (r?.addend ?? 0) + off];
  };
  // The cells a plain word load names: only a store to one of them has a reload past a block's end
  // for cse to forward.
  const reloaded = new Set<string>();
  const order = new Map<Block, number>(irBlocks.map((b, i) => [b, i]));
  const preds = new Map<Block, Block[]>(irBlocks.map((b) => [b, []]));
  for (const blk of irBlocks) {
    for (const n of successorsOf(blk)) {
      preds.get(n)?.push(blk);
    }
  }
  // Does cse's extended block run on from `b` into `n`? Where nothing else reaches `n` — the arm `b`
  // falls into, or one a taken branch reaches at a label nothing else jumps to — or where `n` is the
  // join past an arm only `b` reaches, which `-fcse-skip-blocks` jumps around. Not into a loop's
  // head, nor a join other paths reach: their label ends the block.
  const continues = (b: Block, n: Block): boolean =>
    (preds.get(n) ?? []).every((p) => p === b || (preds.get(p)?.length === 1 && preds.get(p)![0] === b));
  for (const blk of irBlocks) {
    for (const o of blk.ops) {
      if (o.opcode === 'load' && o.attrs.volatile !== true && o.attrs.width === WORD && o.operands[0] !== undefined) {
        reloaded.add(cellOf(o.operands[0], o.attrs.off as number).join(':'));
      }
    }
  }
  for (const blk of irBlocks) {
    blk.ops.forEach((op, at) => {
      const base = op.operands[0];
      if (op.opcode !== 'store' || op.attrs.volatile === true || base === undefined || framed(defOf, base)) {
        return;
      }
      const width = op.attrs.width as number;
      const [root, from] = cellOf(base, op.attrs.off as number);
      // Has a store gone by since `op` that clears cse's record of its cell (cse.c `invalidate`)? Then
      // cse reloads the cell and forwards nothing. One that may alias it does: a store not to the
      // cell's own base register at a displacement — so through another root, or through a
      // separately computed address the offsets show disjoint (compiled: sa3 `Player_HitWithoutRings`
      // reloads after `strb` through `r6 + 0x2b`) — in alias set 0 (`char`), in the cell's own
      // alias set (its width), or in any without alias sets, unless the two are two known addresses
      // (`knownApart`). One cse can tell apart forwards across it: a `u16` store to another object,
      // or `p[4] = 7` and `((u16 *)p)[4] = 7` through the cell's own base (compiled, each loses the
      // first store).
      // Read as forwarding where it did not, a store the machine kept is pinned, at a qualifier's
      // cost. A join is no exception: the arms' stores cross-jumped into one after cse ran (sa3
      // `sub_80322D8`: `if (c) p->x |= 1; else p->x &= ~1; p->x &= ~0x20;` is `.L147: str r0,
      // [r7, #4]; ldr r0, [r7, #4]`) are the machine of a store in the join the C wrote
      // `volatile`, and printed plain there, cse forwards and the store is gone.
      const clears = (later: Op, theirs: string, w: number | undefined): boolean => {
        const char = later.attrs.width === 1 || later.attrs.elemSize === 1;
        const twoSymbols = root.startsWith('@') && theirs.startsWith('@');
        return (
          (later.opcode === 'store' || later.opcode === 'astore') &&
          !twoSymbols &&
          (theirs !== root || later.operands[0] !== base) &&
          (char || !aliasSets || w === undefined || w === width)
        );
      };
      // Scans `ops` on from the state `path` (`stored`: cse's record of the cell is cleared;
      // `punned`: a store changed its bytes in another alias set). True once it pinned `op` or the
      // path ends there. Flow deletes a store only in its own block (`own`); past it a later store
      // of the cell only ends the path.
      const scan = (ops: readonly Op[], path: { stored: boolean; punned: boolean }, own: boolean): boolean => {
        for (const later of ops) {
          const through = later.operands[0];
          const sized = later.opcode === 'store' || later.opcode === 'load';
          if (!sized && later.opcode !== 'aload' && later.opcode !== 'astore') {
            if ((OPCODES[later.opcode as keyof typeof OPCODES] as OpSig | undefined)?.effects === true) {
              return true;
            }
            continue;
          }
          const [theirs, by] = cellOf(through!, sized ? (later.attrs.off as number) : 0);
          // Two known addresses whose bytes do not overlap neither alias nor clear (`knownApart`): a
          // store or a `char` read of `gB` between `*(u32 *)0x2000600 = gN;` and its forwarded reload
          // leaves that store dead, as does a store to the word at 0x2000604 (compiled, each loses the
          // first store plain). Not through an `aload` or `astore`, whose index leaves no constant. A
          // literal and a symbol, or two symbols, are told apart all the same, though the link may
          // place the one on the other: a reload the machine kept past a store to the one is then
          // served the other's value (`*(vu32 *)0x2000600 = gN; gV[0] = 5; gB[1] = *(u32 *)0x2000600;`
          // with `gV` linked at 0x2000600, or `*(vu32 *)&gA[1] = gN; gW = 5; g1(gA[1]);` with `gW` at
          // `gA + 4`, passes `gN`, compiled): a pun at known addresses (`punned`). Only two literals,
          // or one root at two offsets, are apart wherever the link puts them.
          if (
            sized &&
            knownApart({ root, at: from, width }, { root: theirs, at: by, width: later.attrs.width as number })
          ) {
            path.punned ||= later.opcode === 'store' && theirs !== root;
            continue;
          }
          if (theirs !== root) {
            // Another root may alias the cell — a `char` access always, any one without alias sets —
            // unless the two are two symbols (an indexed access through one, here).
            const char = later.attrs.width === 1 || later.attrs.elemSize === 1;
            const twoSymbols = root.startsWith('@') && theirs.startsWith('@');
            if ((char || !aliasSets) && !twoSymbols) {
              return true;
            }
            const w = (later.attrs.width ?? later.attrs.elemSize) as number | undefined;
            // A store through it in another alias set may change the cell's bytes as the source wrote
            // it, through a `union` (alias set 0), and the machine then reloads; printed as a cast, cse
            // forwards past it, as through the cell's own root below: `gA.w = gN; gQ->h[1] = 5;
            // g1(gA.w);` with `gQ == &gA` passes `gN` to `g1` (compiled).
            path.punned ||=
              (later.opcode === 'store' || later.opcode === 'astore') &&
              !twoSymbols &&
              w !== undefined &&
              !oneAliasSet(w, width, aliasSets);
            path.stored ||= clears(later, theirs, w);
            continue;
          }
          const w = later.attrs.width as number | undefined;
          if (later.opcode === 'store' && by === from && w === width) {
            if (own) {
              op.attrs = { ...op.attrs, volatile: true };
            }
            return true;
          }
          if (
            later.opcode === 'load' &&
            !path.stored &&
            later.attrs.volatile !== true &&
            by === from &&
            w === width &&
            width === WORD
          ) {
            // A reload past a store that changed its bytes in another alias set is served the stored
            // value all the same, a later store or none: `gV.w = gN; gV.h[1] = 5; g1(gV.w);` through a
            // `union`, which is alias set 0 and reloads, printed as two casts passes `gN` to `g1`
            // (compiled). Pinned, cse records no store and the reload stays.
            if (path.punned) {
              op.attrs = { ...op.attrs, volatile: true };
              return true;
            }
            continue;
          }
          // An access in another alias set neither keeps the store nor clears cse's record, its bytes
          // notwithstanding: flow and cse ask alias sets before addresses (alias.c
          // `write_dependence_p`, `true_dependence`: `DIFFERENT_ALIAS_SETS_P`). Compiled, `gV[0] = gN;
          // x = ((u16 *)gV)[1]; gV[0] = x + 7;` loses its first store, as does the same with a `u16`
          // store between, or a volatile `u16` read nothing uses.
          if (sized && w !== undefined && !oneAliasSet(w, width, aliasSets)) {
            path.punned ||= later.opcode === 'store' && by < from + width && by + w > from;
            continue;
          }
          if (!sized || w === undefined || (by < from + width && by + w > from)) {
            return true;
          }
          path.stored ||= clears(later, theirs, w);
        }
        return false;
      };
      const path = { stored: false, punned: false };
      if (
        scan(blk.ops.slice(at + 1), path, true) ||
        path.stored ||
        width !== WORD ||
        !reloaded.has(`${root}:${from}`)
      ) {
        return;
      }
      // cse's extended block runs on past this one (cse.c `cse_end_of_basic_block`): into the arm a
      // branch falls into, along a taken branch to a label nothing else jumps to, and around an arm
      // into the join (`-fcse-follow-jumps`, `-fcse-skip-blocks`, both at -O2). So a reload there is
      // forwarded past a pun all the same: `gV.w = gN; gV.h[1] = 5; if (c) g1(gV.w);` passes `gN`
      // (compiled). Every such path is walked, each to its end.
      const seen = new Set<number>();
      const next = (b: Block, state: { stored: boolean; punned: boolean }) =>
        successorsOf(b)
          .filter((n) => continues(b, n))
          .map((n): [Block, { stored: boolean; punned: boolean }] => [n, { ...state }]);
      const work = next(blk, path);
      while (work.length > 0) {
        const [b, state] = work.pop()!;
        const key = order.get(b)! * 2 + (state.punned ? 1 : 0);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        if (scan(b.ops, state, false)) {
          // Ended there, or pinned `op` (which `scan` stamps through `op.attrs`).
          if ((op.attrs as { volatile?: unknown }).volatile === true) {
            return;
          }
          continue;
        }
        if (!state.stored) {
          work.push(...next(b, state));
        }
      }
    });
  }
}

/** A STORE OF WHAT ITS OWN CELL HOLDS THE MACHINE KEPT, whatever its address: `y = p[0]; p[0] =
 *  y;`, or `d[0] = d[0];`. cse records a plain load's MEM as the register it loaded (cse.c), and a
 *  later store of that register to that MEM, in one extended block with nothing between to clear
 *  the record, is the no-op it deletes (cse.c:6690-6714). So the machine keeping it proves it
 *  `volatile`. A narrow one too, though only as the C spells it: through an `int` temporary the
 *  load is an extension and its store a truncation, which cse keeps, but `h[0] = h[0];` in its own
 *  mode is the no-op (compiled, both `ldrh` and `strh` go), and the lift may print either. Only a
 *  plain load, as cse records no `volatile` MEM (cse.c:7138-7149). Between the two, a call clears
 *  every record and a store through the cell's root that overlaps it changes the cell, so either
 *  keeps the store plain; a store through another root that may alias the cell clears it as well,
 *  and pinning there costs a qualifier, never a store. Not through the frame, as `pinKeptDeadStores`. */
function pinKeptCellCopies(irBlocks: readonly Block[]): void {
  const defOf = defsOf(irBlocks);
  const blockOf = new Map<Op, Block>();
  const preds = new Map<Block, Block[]>(irBlocks.map((b) => [b, []]));
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      blockOf.set(op, blk);
    }
    for (const n of successorsOf(blk)) {
      preds.get(n)?.push(blk);
    }
  }
  const ids = new Map<Value, number>();
  const idOf = (x: Value): number => ids.get(x) ?? ids.set(x, ids.size).get(x)!;
  // Does `between` leave cse's record of `cell` standing: no call, no store of its bytes through
  // its root?
  const clear = (between: readonly Op[], cell: { root: string; at: number; width: number }): boolean =>
    between.every((o) => {
      if (o.opcode === 'store') {
        const c = cellParts(defOf, o, idOf);
        return c !== undefined && (c.root !== cell.root || c.at >= cell.at + cell.width || c.at + c.width <= cell.at);
      }
      return o.opcode === 'load' || !(OPCODES[o.opcode as keyof typeof OPCODES] as OpSig | undefined)?.effects;
    });
  for (const blk of irBlocks) {
    blk.ops.forEach((op, at) => {
      const [base, value] = op.operands;
      const load = value === undefined ? undefined : defOf.get(value);
      if (
        op.opcode !== 'store' ||
        op.attrs.volatile === true ||
        base === undefined ||
        framed(defOf, base) ||
        load?.opcode !== 'load' ||
        load.attrs.width !== op.attrs.width ||
        load.attrs.volatile === true
      ) {
        return;
      }
      const cell = cellParts(defOf, op, idOf);
      const from = cellParts(defOf, load, idOf);
      if (cell === undefined || from === undefined || from.root !== cell.root || from.at !== cell.at) {
        return;
      }
      // Back from the store to the load, through blocks of one predecessor that falls into them: the
      // extended block as `overwritten` walks it under `cseOnly`, not an arm behind a taken branch.
      let b: Block | undefined = blk;
      let upTo = at;
      while (b !== undefined && b !== blockOf.get(load)) {
        const one: Block[] = preds.get(b) ?? [];
        if (!clear(b.ops.slice(0, upTo), cell) || one.length !== 1 || fallsInto(one[0]!) !== b) {
          return;
        }
        b = one[0];
        upTo = b.ops.length;
      }
      if (b !== undefined && clear(b.ops.slice(b.ops.indexOf(load) + 1, upTo), cell)) {
        op.attrs = { ...op.attrs, volatile: true };
      }
    });
  }
}

/** Stamp `volatile` on each load and store whose address `isDevice` places and `pins` admits, and
 *  on each other one `elsewhere` admits. A phi base is placed when every
 *  value it is passed is a device register or the phi itself (`phis: 'every'`), or when any one is
 *  (`'any'`), and then by that register. */
function stampDeviceAccesses(
  irBlocks: Block[],
  symbols: SymbolMap | undefined,
  isDevice: (a: number, w: number) => boolean,
  pins: (op: Op, blk: Block, at: number, flow: StoreFlow) => boolean,
  phis: 'every' | 'any' = 'every',
  elsewhere?: (op: Op, blk: Block, at: number, flow: StoreFlow) => boolean,
): void {
  const addresses = literalAddresses(irBlocks, symbols);
  const { defOf, constOf, literalAddrOf, holdsAt } = addresses;
  const incoming = new Map<Value, Value[]>();
  for (const blk of irBlocks) {
    for (const op of blk.ops) {
      for (const sx of op.successors ?? []) {
        sx.args.forEach((arg, i) => {
          const param = sx.block.params[i];
          if (param !== undefined) {
            (incoming.get(param) ?? incoming.set(param, []).get(param)!).push(arg);
          }
        });
      }
    }
  }
  // The literal a pointer is a device register plus a runtime index from. `'cycle'` is a phi
  // already on the walk — a pointer stepped around a loop — which contradicts nothing, so a phi
  // is placed by the incoming values that are not its own back edge.
  //
  // Of an `add`, a constant beside a pointer this places — a register, or that phi — is the
  // pointer's displacement, and the pointer places the sum: `d += 3` on a `vu32 *` is the phi plus
  // 12, and 12 is no register. Beside anything else the constant is the register and the other
  // operand its runtime index, `(vu32 *)(0x40000B0 + ch * 12)`.
  const placed = (v: Value, onWalk: Set<Value>, depth = 0): number | 'cycle' | undefined => {
    const lit = literalAddrOf(v);
    if (lit !== undefined || depth > 8) {
      return lit;
    }
    const d = defOf.get(v);
    if (d?.opcode === 'add' && d.operands.length === 2) {
      const [x, y] = d.operands.map((o) => placed(o, onWalk, depth + 1));
      const [cx, cy] = d.operands.map(constOf);
      if (cy !== undefined && x !== undefined) {
        return x;
      }
      if (cx !== undefined && y !== undefined) {
        return y;
      }
      return typeof x === 'number' ? x : typeof y === 'number' ? y : (x ?? y);
    }
    const ins = d === undefined ? incoming.get(v) : undefined;
    if (ins === undefined || onWalk.has(v)) {
      return ins === undefined ? undefined : 'cycle';
    }
    onWalk.add(v);
    const each = ins.map((a) => placed(a, onWalk, depth + 1));
    onWalk.delete(v);
    if (phis === 'any') {
      const device = each.find((a) => typeof a === 'number' && isDevice(a, 1));
      if (device !== undefined) {
        return device;
      }
    }
    if (each.some((a) => a === undefined || (typeof a === 'number' && !isDevice(a, 1)))) {
      return undefined;
    }
    return each.find((a) => typeof a === 'number') ?? 'cycle';
  };
  // One address a phi names when each value it is passed names that address.
  const exact = (v: Value, onWalk: Set<Value>): number | undefined => {
    const lit = literalAddrOf(v);
    const ins = lit === undefined && !onWalk.has(v) ? incoming.get(v) : undefined;
    if (ins === undefined) {
      return lit;
    }
    onWalk.add(v);
    const each = ins.map((a) => exact(a, onWalk));
    onWalk.delete(v);
    return each.every((a) => a !== undefined && a === each[0]) ? each[0] : undefined;
  };
  // The loops each block lies in, by header: a back edge's target, and every block that reaches
  // the edge's source without passing it.
  let loopsOf: Map<Block, Set<Block>> | undefined;
  let predCount: Map<Block, number> | undefined;
  const countPreds = (): Map<Block, number> => {
    const n = new Map(irBlocks.map((x) => [x, 0]));
    for (const x of irBlocks) {
      for (const y of successorsOf(x)) {
        n.set(y, (n.get(y) ?? 0) + 1);
      }
    }
    return n;
  };
  const loops = (): Map<Block, Set<Block>> => {
    if (loopsOf !== undefined) {
      return loopsOf;
    }
    const d = dominators({ blocks: irBlocks });
    const preds = new Map<Block, Block[]>();
    for (const x of irBlocks) {
      for (const n of successorsOf(x)) {
        (preds.get(n) ?? preds.set(n, []).get(n)!).push(x);
      }
    }
    loopsOf = new Map(irBlocks.map((x) => [x, new Set<Block>()]));
    for (const x of irBlocks) {
      for (const h of successorsOf(x).filter((n) => d.get(x)?.has(n) === true)) {
        const work = [x];
        loopsOf.get(h)?.add(h);
        while (work.length > 0) {
          const y = work.pop()!;
          const of = loopsOf.get(y);
          if (of === undefined || of.has(h)) {
            continue;
          }
          of.add(h);
          work.push(...(preds.get(y) ?? []));
        }
      }
    }
    return loopsOf;
  };
  const keys = new Map<number, Map<Value, string>>();
  const ids = new Map<Value, number>();
  const idOf = (x: Value): number => ids.get(x) ?? ids.set(x, ids.size).get(x)!;
  const flow: StoreFlow = {
    addressOf: (v) => exact(v, new Set()),
    // Into no loop header, and out of a loop only on a path that entered no join.
    forward: (b, joined) => {
      const of = loops();
      const mine = of.get(b) ?? new Set<Block>();
      return successorsOf(b).filter((n) => {
        const theirs = of.get(n);
        return theirs !== undefined && !theirs.has(n) && (!joined || [...mine].every((h) => theirs.has(h)));
      });
    },
    joins: (b) => (predCount ??= countPreds()).get(b)! > 1,
    // A value an `==` branch above `at` compares to a constant is also that constant there: cse
    // records the jump's equivalence for the arm it follows (cse.c record_jump_equiv), so `if (x ==
    // 1) b[0] = x;` stores the 1 the cell holds — and the reload `x` still is, beside it. A symbol's
    // address is such a constant too (`symbol_ref`, `const (plus symbol_ref k)`): `if (x == (u32)gA)
    // d[0] = x;` past `d[0] = (u32)gA;`.
    valueKeys: (v, width, at) => {
      const of = keys.get(width) ?? keys.set(width, new Map()).get(width)!;
      const key = of.get(v) ?? of.set(v, cseKey(defOf, v, width, idOf)).get(v)!;
      const proven = holdsAt(at).flatMap((t) => {
        const other = t.opcode !== 'icmp_eq' ? undefined : t.lhs === v ? t.rhs : t.rhs === v ? t.lhs : undefined;
        const k = other === undefined ? undefined : cseKey(defOf, other, width, idOf);
        return k !== undefined && (k.startsWith('#') || k.startsWith('@')) ? [k] : [];
      });
      return [key, ...proven];
    },
    cellOf: (store) => cellKey(defOf, store, idOf),
    partsOf: (access) => cellParts(defOf, access, idOf),
  };
  for (const blk of irBlocks) {
    blk.ops.forEach((op, at) => {
      if (op.opcode !== 'store' && op.opcode !== 'load') {
        return;
      }
      const base = placed(op.operands[0], new Set());
      if (
        typeof base === 'number' && isDevice(base + (op.attrs.off as number), op.attrs.width as number)
          ? pins(op, blk, at, flow)
          : elsewhere?.(op, blk, at, flow) === true
      ) {
        op.attrs = { ...op.attrs, volatile: true };
      }
    });
  }
}
