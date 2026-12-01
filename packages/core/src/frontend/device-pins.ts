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
 *  stored to. thumb.ts is the one frontend that runs that audit. ONE RULE holds in every function,
 *  sink or none, wherever the target declares a `deviceRegisters` window: a device store a later
 *  store overwrites with no call between is pinned (`pinOverwrittenDeviceStores`), since plain,
 *  agbcc deletes one of the two whatever the frame holds.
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
 *
 *  One store left plain this way is a GAP: a device store a pinned read of the same cell re-reads
 *  in a loop where nothing else may alias the cell. agbcc's loop pass takes the first access of a
 *  cell it meets as the cell's and compares no qualifier (loop.c:8767, rtx_equal_p at
 *  rtlanal.c:1066), so plain, the store moves the cell into a register and the read is served the
 *  stored value. The variations that home the channel's base name the store and the read through
 *  different addresses, which are two cells to that pass, and those are the ones a pin here would
 *  refuse.
 *
 *  Under either policy, a read the compiler could not have made of a `volatile` stays plain
 *  (target.ts `readCouldBeVolatile`): on a compiler that sign-extends a qualified narrow read in a
 *  register, a sign-extending load is a plain read in the source, and qualified it recompiles to
 *  another instruction sequence. */
import { type RangeCtx, type StridedRange, constWord, edgeFacts, stridedRange } from '../ir/bits';
import { type Block, type Op, type Value, dominators, successorsOf } from '../ir/core';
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
  const literalAddrOf = (v: Value, depth = 0): number | undefined => {
    const d = defOf.get(v);
    if (d === undefined || depth > 8) {
      return undefined;
    }
    if (d.opcode === 'const') {
      return d.attrs.value as number;
    }
    if (d.opcode === 'gaddr') {
      return addrOfName.get(d.attrs.sym as string) ?? undefined;
    }
    if (d.opcode === 'shl') {
      const shifted = constOf(d.operands[0]);
      const by = d.operands.length === 1 ? (d.attrs.imm as number | undefined) : constOf(d.operands[1]);
      return shifted === undefined || by === undefined || by < 0 || by > 31 ? undefined : (shifted << by) >>> 0;
    }
    if ((d.opcode === 'add' || d.opcode === 'sub') && d.operands.length === 2) {
      const [x, y] = d.operands;
      const cy = constOf(y);
      if (cy !== undefined) {
        const base = literalAddrOf(x, depth + 1);
        return base === undefined ? undefined : d.opcode === 'add' ? base + cy : base - cy;
      }
      const cx = d.opcode === 'add' ? constOf(x) : undefined;
      if (cx !== undefined) {
        const base = literalAddrOf(y, depth + 1);
        return base === undefined ? undefined : base + cx;
      }
    }
    return undefined;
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
    literalAddrOf: (v) => literalAddrOf(v),
    addressRangeOf: (v, at, window) => stridedRange(rangeCtx, v, at, window),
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
  /** the value a store writes, as agbcc's cse tells values apart (`cseKey`) */
  valueKey(v: Value): Value | string;
}

/** THE VALUE A STORE WRITES, AS AGBCC'S CSE TELLS VALUES APART: one compile-time constant is one
 *  value however the machine built it — a pool word, `mov`+`lsl` (0x80000000), `mov`+`neg` (-1) —
 *  and so is one symbol plus one constant, however many pool loads named it (`.word gA` reloaded in
 *  an arm, `.word gA+4`, or `gA` plus an `add`). cse hashes either as the constant rtx it is
 *  (`const_int`, `symbol_ref` in a `const (plus …)`), so a later store of the same one to a cell it
 *  recorded is the no-op it deletes (cse.c:6677, 6690-6714). Anything else is one SSA value or none:
 *  a register copy is already one value, and a reload of memory is a value cse does not merge here
 *  (compiled probes keep both stores). A symbol is no number here: a `gaddr` and the literal its map
 *  names are two rtxes to cse. */
function cseKey(defOf: ReadonlyMap<Value, Op>, v: Value): Value | string {
  const words = { defs: defOf };
  const word = constWord(words, v);
  if (word !== null) {
    return `#${word | 0}`;
  }
  const symbolic = (x: Value, depth: number): { sym: string; addend: number } | undefined => {
    const d = defOf.get(x);
    if (d === undefined || depth > 8) {
      return undefined;
    }
    if (d.opcode === 'gaddr') {
      return { sym: d.attrs.sym as string, addend: 0 };
    }
    if ((d.opcode === 'add' || d.opcode === 'sub') && d.operands.length === 2) {
      const [a, b] = d.operands;
      const cb = constWord(words, b);
      const ca = d.opcode === 'add' ? constWord(words, a) : null;
      const [base, k] = cb !== null ? [a, d.opcode === 'add' ? cb : -cb] : ca !== null ? [b, ca] : [undefined, 0];
      const inner = base === undefined ? undefined : symbolic(base, depth + 1);
      return inner === undefined ? undefined : { sym: inner.sym, addend: (inner.addend + k) | 0 };
    }
    return undefined;
  };
  const s = symbolic(v, 0);
  return s === undefined ? v : `${s.sym}+${s.addend}`;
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
 *   • past a branch, one storing the same value (`cseKey`: one constant however it was built, one
 *     symbol plus one constant however often it was reloaded): there the two are one extended
 *     block at most — an arm cse follows from its one predecessor, a latch's fall-through out of
 *     its loop;
 *   • into no loop header, whose label the back edge also uses, so neither pass carries a store past
 *     it, and out of a loop only on a path that entered no join: a store in an arm the latch joins
 *     does not reach past the latch's label (`synthetic:dmascope` keeps its arms plain).
 *  A plain read of its bytes between does not always keep it: one agbcc forwards the stored value to
 *  (cse.c) leaves the store dead, and one of another type does not alias. A read it does not forward
 *  — a `char` read, or one it extends — keeps it, and pinning a store agbcc keeps costs a spelling,
 *  as does pinning one whose later store stays past a join in C. Two fills through one channel back
 *  to back is the shape, and plain, the first transfer is gone. Pinning the earlier store is enough:
 *  cse.c records no value for a `volatile` MEM, so the later one, plain, is no store it can prove
 *  redundant. */
function overwritten(op: Op, blk: Block, at: number, flow: StoreFlow): boolean {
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
  // The value a store writes, as cse compares it (`cseKey`).
  const sameValue = (later: Op): boolean => {
    const [a, b] = [op.operands[1], later.operands[1]];
    return a === b || (a !== undefined && b !== undefined && flow.valueKey(a) === flow.valueKey(b));
  };
  // Along `ops`: 'hit' at a store that overwrites `op` — in one C block with it (`straight`), any; in
  // one extended block, one storing the same value — 'stop' at a call or at a store that writes the
  // cell another value past its block, else 'open': the path goes on past the block.
  const scan = (ops: readonly Op[], straight: boolean): 'hit' | 'stop' | 'open' => {
    for (const later of ops) {
      if (later.opcode === 'call') {
        return 'stop';
      }
      if (later.opcode === 'store' && covers(later)) {
        return straight || (sameValue(later) && later.attrs.width === width) ? 'hit' : 'stop';
      }
    }
    return 'open';
  };
  const first = scan(blk.ops.slice(at + 1), true);
  if (first !== 'open') {
    return first === 'hit';
  }
  // A path stays `straight` while every block it leaves has one successor: a copy of the block it
  // goes on to then continues the C block. Past a branch the blocks are one extended block at most.
  // Each block is walked once per (joined, straight) state.
  const seen = new Set<string>();
  const ids = new Map<Block, number>();
  const step = (b: Block, joined: boolean, straight: boolean) => {
    const next = flow.forward(b, joined);
    const one = successorsOf(b).length === 1;
    return next.map((n) => ({ b: n, joined: joined || flow.joins(n), straight: straight && one }));
  };
  const work = step(blk, false, true);
  while (work.length > 0) {
    const { b, joined, straight } = work.pop()!;
    const key = `${ids.get(b) ?? ids.set(b, ids.size).get(b)}:${joined}:${straight}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const r = scan(b.ops, straight);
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
 *  store overwrites with no call between, in its block or on a path past it (`overwritten`), is stamped `volatile` — the per-object policy's rule, the frame-address one,
 *  asked of every function. The machine made both stores, and plain, agbcc deletes one of them, so
 *  the source qualified them: of three transfers armed back to back through one channel with one
 *  source and one control word (kl2dct `sub_0800BF80`), the second and third would write only their
 *  destination and never start. Only inside the device-register window the target declares
 *  (`deviceRegisters`): there a cell is no object a source declares, and the device sees every
 *  write. Over-reach costs a spelling and never an access — so here a phi base is placed when ANY
 *  value it is passed is a device register (`phis: 'any'`), whatever the others are: a RAM
 *  address, a pointer nothing places. A channel a switch picks among two registers and a RAM
 *  buffer is a device channel on the paths that pick a register, and plain, agbcc deletes the
 *  overwritten store on those paths too. The device-access pin above keeps the every-value rule:
 *  it pins loads and every store, where over-reach costs matches. */
export function pinOverwrittenDeviceStores(
  irBlocks: Block[],
  target: TargetDescription,
  symbols: SymbolMap | undefined,
): void {
  const window = target.capabilities.deviceRegisters;
  if (window === undefined) {
    return;
  }
  stampDeviceAccesses(
    irBlocks,
    symbols,
    (a, w) => a >= window[0] && a + w <= window[1],
    (op, blk, at, flow) => overwritten(op, blk, at, flow),
    'any',
  );
}

/** Stamp `volatile` on each load and store whose address `isDevice` places and `pins` admits. A
 *  phi base is placed when every value it is passed is a device register or the phi itself
 *  (`phis: 'every'`), or when any one is (`'any'`), and then by that register. */
function stampDeviceAccesses(
  irBlocks: Block[],
  symbols: SymbolMap | undefined,
  isDevice: (a: number, w: number) => boolean,
  pins: (op: Op, blk: Block, at: number, flow: StoreFlow) => boolean,
  phis: 'every' | 'any' = 'every',
): void {
  const addresses = literalAddresses(irBlocks, symbols);
  const { defOf, constOf, literalAddrOf } = addresses;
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
  const keys = new Map<Value, Value | string>();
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
    valueKey: (v) => keys.get(v) ?? keys.set(v, cseKey(defOf, v)).get(v)!,
  };
  for (const blk of irBlocks) {
    blk.ops.forEach((op, at) => {
      if (op.opcode !== 'store' && op.opcode !== 'load') {
        return;
      }
      const base = placed(op.operands[0], new Set());
      if (
        typeof base === 'number' &&
        isDevice(base + (op.attrs.off as number), op.attrs.width as number) &&
        pins(op, blk, at, flow)
      ) {
        op.attrs = { ...op.attrs, volatile: true };
      }
    });
  }
}
