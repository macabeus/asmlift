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
 *  store of its own block overwrites is pinned (`pinOverwrittenDeviceStores`), since plain, agbcc
 *  deletes one of the two whatever the frame holds.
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
import { type RangeCtx, type StridedRange, edgeFacts, stridedRange } from '../ir/bits';
import type { Block, Op, Value } from '../ir/core';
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
  /** those a later store in their own block overwrites (`overwritten`) */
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

/** The stores pinned as `overwritten` are those a later store in their own block overwrites, with
 *  no call between to clear flow.c's list of pending stores (flow.c:1962). A plain read of its
 *  bytes between does not always keep it: one agbcc forwards the stored value to (cse.c) leaves the
 *  store dead, and one of another type does not alias. A read it does not forward — a `char` read,
 *  or one it extends — keeps it, and pinning a store agbcc keeps costs a spelling. Two fills through
 *  one channel back to back is the shape, and plain, the first transfer is gone. */
function overwritten(op: Op, blk: Block, at: number, { literalAddrOf }: LiteralAddresses): boolean {
  if (op.opcode !== 'store') {
    return false;
  }
  const addressOf = (x: Op): number | undefined => {
    const lit = literalAddrOf(x.operands[0]);
    return lit === undefined ? undefined : lit + (x.attrs.off as number);
  };
  // Where `x` starts relative to `op`, when both name their bytes the same way.
  const startOf = (x: Op): { from: number; by: number } | undefined => {
    const sameBase = x.operands[0] === op.operands[0];
    const from = sameBase ? (op.attrs.off as number) : addressOf(op);
    const by = sameBase ? (x.attrs.off as number) : addressOf(x);
    return from === undefined || by === undefined ? undefined : { from, by };
  };
  const width = op.attrs.width as number;
  for (const later of blk.ops.slice(at + 1)) {
    if (later.opcode === 'call') {
      return false;
    }
    const s = later.opcode === 'store' ? startOf(later) : undefined;
    if (s !== undefined && s.by <= s.from && s.by + (later.attrs.width as number) >= s.from + width) {
      return true;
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
  stampDeviceAccesses(irBlocks, symbols, isDevice, (op, blk, at, addresses) =>
    op.opcode === 'load'
      ? readCouldBeVolatile(target.compilerBehaviors, op)
      : stores === 'every' || overwritten(op, blk, at, addresses),
  );
}

/** THE OVERWRITTEN-STORE PIN, in every function, frame address or none: a device store a later
 *  store of its own block overwrites, with no call between (`overwritten`), is stamped `volatile`.
 *  Plain, agbcc deletes one of the two: the earlier as dead (flow.c), or the later as storing what
 *  the cell already holds — cse.c records a plain store's value for its MEM and drops a later store
 *  of that value to it as a no-op, a `volatile` read of the cell between notwithstanding. The
 *  machine made both, so the source qualified them. Stamping the earlier is enough: cse.c records
 *  no value for a `volatile` MEM, so the later store, plain, is no longer one it can prove
 *  redundant, and nothing after it in the block overwrites it — the per-object policy's rule, the
 *  frame-address one asked of every function. So of three transfers armed back to back through
 *  one channel with one source and one control word (kl2dct `sub_0800BF80`), plain, the second
 *  and third would write only their destination and never start. Only inside the device-register
 *  window the target declares (`deviceRegisters`): there a cell is no object a source declares,
 *  and the device sees every write. Over-reach costs a spelling and never an access. */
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
    (op, blk, at, addresses) => overwritten(op, blk, at, addresses),
  );
}

/** Stamp `volatile` on each load and store whose address `isDevice` places and `pins` admits. */
function stampDeviceAccesses(
  irBlocks: Block[],
  symbols: SymbolMap | undefined,
  isDevice: (a: number, w: number) => boolean,
  pins: (op: Op, blk: Block, at: number, addresses: LiteralAddresses) => boolean,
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
    if (each.some((a) => a === undefined || (typeof a === 'number' && !isDevice(a, 1)))) {
      return undefined;
    }
    return each.find((a) => typeof a === 'number') ?? 'cycle';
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
        pins(op, blk, at, addresses)
      ) {
        op.attrs = { ...op.attrs, volatile: true };
      }
    });
  }
}
