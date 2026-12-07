// asmlift — THE CALLEE HALF OF A STRUCT RETURNED THROUGH MEMORY.
//
// A function declared to return a struct by value, on a target whose rule (aggregate.ts
// `returnsInMemory`) returns it through memory, is handed its caller's storage in the first
// argument register. Where its compiler hands the same address back in the return register (O32
// `move v0,a0`; agbcc leaves r0 holding it, or restores it), the machine code is the function
// `S *f(S *a0, ...)`; where it does not (mwcc leaves in r3 whatever was last there, `target.ts`
// `structReturnHandsBackPointer`), it is `void f(S *a0, ...)`. Its result is the stores through that
// pointer either way, which is also what `void f(S *)` and `S *f(S *)` compile to, and why only the
// declaration can say which one the source wrote.
//
// Where the declaration says `struct S f(...)` and the lift PROVES the pointer is that storage and
// nothing else, the pointer becomes a local of the struct, its stores become that local's members,
// every return hands the local back, and the parameters are the declared ones: `struct S f(s32 a0)
// { struct S ret; ret.a = a0; return ret; }`. Compiled, the compiler builds that local in a frame
// temp or straight in the caller's storage, and copies it out as its own lowering of `return ret;`.
//
// THE PROOF, over the whole lifted function — each condition its own refusal:
//   - the function takes argument register 0 at all (the entry block's first parameter);
//   - where the compiler hands the pointer back (`structReturnHandsBackPointer`), every `ret`
//     returns that incoming pointer and nothing else; where it does not, what a `ret` hands back
//     is read as nothing — save a value COMPUTED FOR THE RETURN ALONE (`returnedAlone`): one that
//     nothing but a `ret` reads, through joins of nothing else. mwcc's struct-returning callee
//     leaves in r3 what was last there, which is a value the body needed for something else (a
//     reloaded word it stores, the pointer itself); a value nothing else reads is a scalar the
//     function computed to return, which the declaration would silently drop — `int f(struct S12
//     *p, int x) { ...; return x * 2; }` under a header that says `struct S12 f(int x)`. It does
//     not catch a returned value the body also stores (`return x;` past `p->a = x`), which the
//     machine code cannot tell from a struct return;
//   - outside the ops `dce` deletes (agbcc's `stmia r2!` writes back an address nothing reads),
//     the pointer is read only as the base of an unqualified store, at a byte offset that keeps the
//     store inside the struct, and is never the stored value — so it is not read through, does
//     not escape into a call, a global or another object, and joins no phi;
//   - at least one store goes through it: a function that writes nothing there returns the
//     address only, which a struct return cannot be told from.
// A refusal leaves the function as lifted. What the caller does with it is the caller's rule
// (pipeline.ts `liftStamped`): a stated declaration refuses, a context one keeps the pointer lift
// with a note.
//
// THE FRAME COPY. Where the compiler built the struct in a frame object and copied it out word by
// word (IDO's `addiu t7,sp,4; lw t9,0(t7); sw t9,0(a0)`, agbcc's `ldmia`/`stmia` pair), that frame
// object IS the returned local and the copy is `return ret;`'s lowering, so lifting the copy as
// member stores would compile to a second copy. `foldFrameCopy` folds it: the object's stores
// become the return object's, and the copy goes. It folds only a copy it can prove is that one —
// see its own note — and otherwise leaves the stores of the copied words, which is the same
// function spelled with one copy too many.
//
// THE WORD BUILT IN A REGISTER. Where the struct is small enough for a register, the compiler keeps
// the local there, writes each member as a bit insert on it and stores the word out whole (agbcc's
// `and r4, r4, ~mask; orr r4, r4, x; str r4, [r0]` over an r4 it never set). `storeInsertedMembers`
// spells each insert as the member store it is — see its own note.
//
// A STRUCT RETURNED IN THE RETURN REGISTER is the other half of the target's rule, and only two
// cases are spelled as the struct (`liftOwnRegisterStruct`): one word that is all one integer
// member, and a call's struct of the same type handed back with its one sub-word member written
// (`liftModifiedCallImage`).
import {
  constMask,
  constWord,
  demandedBits,
  demandedBitsIndex,
  incomingArgs,
  possibleBits,
  provableBits,
} from '../ir/bits';
import {
  type Block,
  CALL_RETURN_OBJECT,
  type Fn,
  OWN_RETURN_OBJECT,
  type Op,
  RETURNS_OBJECT,
  type Value,
  defOpMap,
  dominance,
  fallThroughOf,
  mergeClasses,
  mkOp,
  mkValue,
  predecessors,
  successorsOf,
} from '../ir/core';
import { deadOps, effectful, orderSensitive, qualified } from '../ir/discipline';
import { MATERIALIZING_OPS, type Opcode } from '../ir/opcodes';
import { type IrType, type StructField, T, intFieldAt, typeEquals } from '../ir/types';
import type { TargetDescription } from '../target';
import { ABSORBED_KEYS } from './ssa';

type StructType = Extract<IrType, { kind: 'struct' }>;

/** Rewrites `fn` so the hidden struct-return pointer in argument register 0 is a local of `type`,
 *  where the proof above holds; otherwise leaves `fn` as it is and answers why. */
export function liftOwnStructReturn(fn: Fn, type: StructType, target: TargetDescription): string | undefined {
  const entry = fn.blocks[0];
  const hidden = entry?.params[0];
  const reg = target.argRegs[0];
  if (hidden === undefined) {
    return `it never reads ${reg}, where its caller hands it the address to return the struct at`;
  }
  const size = type.size ?? 0;
  const dead = deadOps(fn.blocks);
  const addresses = storageAddresses(fn, hidden, dead);
  const handsBack = target.compilerBehaviors.structReturnHandsBackPointer !== false;
  const why =
    provedReturnStorage(fn, addresses, size, reg, dead, handsBack) ??
    (handsBack ? undefined : returnedAlone(fn, addresses, dead, target.returnReg));
  if (why !== undefined) {
    return why;
  }
  const object = mkOp('laddr', {
    results: [mkValue(T.ptr(type))],
    attrs: { off: 0, width: 1, signed: false, count: size, aggregate: true, [OWN_RETURN_OBJECT]: true },
  });
  const local = object.results[0];
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const k = addresses.get(op.operands[0]);
      if (!dead.has(op) && op.opcode === 'store' && k !== undefined) {
        op.operands = [local, ...op.operands.slice(1)];
        op.attrs = { ...op.attrs, off: (op.attrs.off as number) + k };
      } else if (op.opcode === 'ret') {
        op.operands = [local];
        op.attrs = { ...op.attrs, [RETURNS_OBJECT]: true };
      }
      // what is left reading the pointer is an op `dce` deletes: an address derived from it
      op.operands = op.operands.map((v) => (v === hidden ? local : v));
    }
  }
  entry.params = entry.params.slice(1);
  entry.ops.unshift(object);
  foldFrameCopy(fn, local, size, dead);
  storeInsertedMembers(fn, local, type, target, dead);
  return undefined;
}

/** THE ONE-WORD STRUCT A TARGET RETURNS IN ITS RETURN REGISTER (agbcc's and mwcc's `struct W {
 *  u32 x; }` in r0/r3): the register holds the struct's one member, so each `ret`'s word is stored
 *  to that member of a local of `type` and the local is returned by value, `ret.x = a0 + 5; return
 *  ret;`. Only a struct of exactly one word whose member at byte 0 is an integer of that word fills
 *  the register with nothing else; any other struct, or a `ret` that hands back no word, leaves `fn`
 *  as it is (its word the lift's return), and answers why. */
export function liftOwnRegisterStruct(fn: Fn, type: StructType, target: TargetDescription): string | undefined {
  const member = type.fields.find((f) => f.off === 0 && f.type.kind === 'int' && f.type.width === 32);
  if (type.size !== 4 || type.fields.length !== 1 || member === undefined) {
    return liftModifiedCallImage(fn, type, target)
      ? undefined
      : "it is not one word that is all one integer member, or a call's struct of its type with a member at byte 0 written";
  }
  const rets = fn.blocks.map((b) => b.ops[b.ops.length - 1]).filter((op) => op?.opcode === 'ret');
  if (rets.some((op) => op.operands.length !== 1)) {
    return 'a return hands back no word';
  }
  const object = mkOp('laddr', {
    results: [mkValue(T.ptr(type))],
    attrs: { off: 0, width: 1, signed: false, count: 4, aggregate: true, [OWN_RETURN_OBJECT]: true },
  });
  const local = object.results[0];
  for (const b of fn.blocks) {
    const ret = b.ops[b.ops.length - 1];
    if (ret?.opcode === 'ret') {
      b.ops.splice(
        b.ops.length - 1,
        0,
        mkOp('store', { operands: [local, ret.operands[0]], attrs: { off: 0, width: 4 } }),
      );
      ret.operands = [local];
      ret.attrs = { ...ret.attrs, [RETURNS_OBJECT]: true };
    }
  }
  fn.blocks[0].ops.unshift(object);
  return undefined;
}

/** A CALL'S STRUCT, ITS MEMBER WRITTEN, RETURNED: `struct S s = mk(x); s.h += 1; return s;` over
 *  agbcc's `struct S { u16 h; }`, which it rounds to a word whose pad bits are the object's, or over
 *  a union of integers (aggregate.ts `integerUnionType`, every member at byte 0), whose bits past
 *  the written member are its wider members' and stay the image's. Each
 *  `ret` hands back `(A & 0xffff) | (I & 0xffff0000)`-shaped bits — `or` of a value `A` of no more
 *  bits than the member (`provableBits`) and the call's image `I` masked to exactly the bits past
 *  the member — so the word is the image with the member replaced by `A`: the call's local
 *  (frontend/register-struct-call.ts) has its member stored and is returned whole, `mk_ret.h = A;
 *  return mk_ret;`. Only where the target is little-endian (the member is the word's low bits), the
 *  struct is one word whose every member is at byte 0 — one member and pad, or a union — the member
 *  written a 1- or 2-byte integer the mask's width picks (`intFieldAt`), the image is a whole
 *  unqualified word load of a local of this very type, and that local is read only by such loads
 *  and its call, so it still holds the image at the `ret`. Every `ret` must have this shape, or
 *  nothing changes (false). */
function liftModifiedCallImage(fn: Fn, type: StructType, target: TargetDescription): boolean {
  if (target.capabilities.endianness === 'big' || type.size !== 4 || type.fields.some((f) => f.off !== 0)) {
    return false;
  }
  return [8, 16].some((width) => intFieldAt(type, 0, width / 8) !== undefined && liftWrittenMember(fn, type, width));
}

/** `liftModifiedCallImage` for the `width`-bit integer member at byte 0. */
function liftWrittenMember(fn: Fn, type: StructType, width: number): boolean {
  const rets = fn.blocks.map((b) => b.ops[b.ops.length - 1]).filter((op) => op?.opcode === 'ret');
  if (rets.length === 0 || rets.some((op) => op.operands.length !== 1)) {
    return false;
  }
  const defs = defOpMap(fn);
  const ctx = { defs };
  const memberMask = (1 << width) - 1;
  const ops = fn.blocks.flatMap((b) => b.ops);
  // the call's local, read only by its call and whole-word image loads
  const imageLocal = (i: Value): Value | undefined => {
    const load = defs.get(i);
    const local = load?.opcode === 'load' ? load.operands[0] : undefined;
    const l = local === undefined ? undefined : defs.get(local);
    const t = l?.results[0].type;
    if (
      load === undefined ||
      l?.opcode !== 'laddr' ||
      l.attrs[CALL_RETURN_OBJECT] === undefined ||
      t?.kind !== 'ptr' ||
      !typeEquals(t.to, type) ||
      load.attrs.off !== 0 ||
      load.attrs.width !== 4 ||
      qualified(load)
    ) {
      return undefined;
    }
    const readers = ops.filter((op) => op.operands.includes(local!));
    const onlyImage = readers.every(
      (op) =>
        (op.opcode === 'call' && op.operands[0] === local && op.operands.indexOf(local!, 1) < 0) ||
        (op.opcode === 'load' && op.attrs.off === 0 && op.attrs.width === 4 && !qualified(op)),
    );
    const branched = fn.blocks.some((b) => b.ops.some((op) => op.successors.some((e) => e.args.includes(local!))));
    return onlyImage && !branched ? local : undefined;
  };
  const plans: { ret: Op; local: Value; value: Value }[] = [];
  for (const ret of rets) {
    const or = defs.get(ret.operands[0]);
    if (or?.opcode !== 'or' || or.operands.length !== 2) {
      return false;
    }
    const plan = [0, 1]
      .map((k) => {
        const [a, b] = [or.operands[k], or.operands[1 - k]];
        const masked = defs.get(b);
        if (masked?.opcode !== 'and' || masked.operands.length !== 2) {
          return undefined;
        }
        const j = masked.operands.findIndex((o) => constMask(ctx, o) === ~memberMask);
        const local = j < 0 ? undefined : imageLocal(masked.operands[1 - j]);
        return local !== undefined && provableBits(ctx, a) <= width ? { ret, local, value: a } : undefined;
      })
      .find((p) => p !== undefined);
    if (plan === undefined) {
      return false;
    }
    plans.push(plan);
  }
  for (const { ret, local, value } of plans) {
    const b = fn.blocks.find((x) => x.ops.includes(ret))!;
    b.ops.splice(b.ops.length - 1, 0, mkOp('store', { operands: [local, value], attrs: { off: 0, width: width / 8 } }));
    ret.operands = [local];
    ret.attrs = { ...ret.attrs, [RETURNS_OBJECT]: true };
  }
  return true;
}

/** A value a member store writes, with the ops that compute it where the function has none: placed
 *  right after the op `after`, or ahead of the store where there is none. */
interface Stored {
  value: Value;
  ops: Op[];
  after?: Op;
}

/** One member insert of a word built in a register: the declared member, what is stored to it, and
 *  the op that put it in the word (`at`), which sits where the source statement was. */
interface MemberInsert extends Stored {
  field: StructField;
  at: Op;
}

/** The constant `value`, as an op to place. */
function literal(value: number): Stored {
  const op = mkOp('const', { results: [mkValue(T.unk())], attrs: { value } });
  return { value: op.results[0], ops: [op] };
}

/** SPELLS A WORD OF THE RETURN OBJECT BUILT BY MEMBER INSERTS AS THE MEMBER STORES. agbcc keeps a
 *  struct local of one word in a register and lowers `ret.a = x;` to a bit insert on it
 *  (expmed.c:460 `store_fixed_bit_field`): `and` with the complement of the member's mask, then
 *  `or` of `x` shifted to the member's bits — the `and` alone where `x` is 0 (`all_zero`, :606),
 *  the `or` alone where `x` is the member's all-ones (`all_one`, :594). The register is never set
 *  first, so the lifted word is a chain of inserts over an `undef`, stored whole: `*(s32 *)&ret =
 *  (uninit_r4 & -65536 | x) & -16711681 | y << 16`, which compiled is one word expression and no
 *  member store. Each whole-word store of such a chain becomes one narrow store per insert, in the
 *  chain's order, the bytes no insert writes — the `undef`'s — stay unwritten in the local, and the
 *  chain is deleted. `dead` are the ops that were dead before, which stay.
 *
 *  WHERE EACH STORE GOES. An insert is a register op, so it sits where its source statement was,
 *  among the function's other statements, while the word is stored once at the end: `gX = x; r.a =
 *  y; gB[z] = y; return r;` has the insert between the two global stores. Each member store takes
 *  its insert's place, which nothing can tell from the store at the end while the local is read
 *  by nothing (the proof above) and the chain's values by nothing else, where one of two holds:
 *   - every insert of the chain is in the block that stores the word (at a join, in the arm), and
 *     that block stores one such word: each insert runs exactly when the store does, and no second
 *     chain's inserts sit among them to end up ahead of an earlier word's;
 *   - the function stores one word, not at a join, in a block every return is dominated by: an
 *     insert in an earlier block (`r.a = x; if (z) use(1); r.b = y;`) then runs on no path that
 *     returns without the store, and an insert a loop runs again is followed by every later one
 *     of the chain before the store is reached, since each dominates it.
 *  Any other chain has all its member stores where the word was stored, in the chain's order.
 *
 *  A READ THE COMPILER SANK holds the stores ahead of it back. `s32 x = gX; r.b = 0x7f; r.a = x;` forms gX's
 *  address where the source read it and loads the halfword where the insert uses it (combine
 *  folds the load into its one use), while `r.b = 0x7f; r.a = gX;` forms the address beside the
 *  load — and so for any address the read computes: `gA[i]`'s `lsl; add`, `p[i]`'s, `gE[i].w`'s.
 *  So a member whose value is a load through an address the block computed ahead of the chain's
 *  first insert, for nothing that runs ahead of it, was read ahead of the members: the stores of
 *  the members written up to that one go behind the load, at its insert, in the chain's order,
 *  and the load lifts as the temp the source had. Those written after it keep their own place,
 *  and so does what the source did after the last (`r.b = 0x7f; r.a = x; gY = 2;`). An address
 *  that is itself a read (`gP->w`) or a parameter says nothing of where the source read.
 *
 *  THE STORE AT A JOIN. Where two arms each build the word and return, agbcc's cross-jumping
 *  (jump.c:2687 `find_cross_jump`) merges the instructions the arms end in, as many as are the
 *  same in both: the `str` alone where their last inserts differ, and the `orr` ahead of it, or
 *  `and; orr`, or a whole last insert, where they do not (`if (x) { r.a = y; r.b = gB[z]; return
 *  r; } r.a = 0xffff; return r;` meets at `orr r4, r4, r0; str r4, [r5]`). The block the arms meet
 *  in then computes the stored word from its parameters, and each arm passes its own unfinished
 *  chain and the value its last insert takes. Such a store is each arm's member stores: the ops
 *  of the join that compute the word (`joinTail`) are read once per arm, each parameter as what
 *  that arm's edge passes for it, and placed at the end of the arm, where its member stores go by
 *  the rule above; the store and those ops leave the join with the parameters nothing else reads.
 *  It needs every edge in to be an arm's unconditional branch, so the arm's end runs exactly when
 *  the edge is taken; each of those ops to be read by nothing but the next and the store (a
 *  constant something else reads stays as well); none of them to be an effect, the never-set
 *  register itself, or a read behind an effect of the join, which moving it to the arm would put
 *  it ahead of. What else the join does ahead of the store stays there, behind the member stores,
 *  which nothing can tell while the local is read by nothing.
 *
 *  Nothing changes unless EVERY store to `ret` is such a chain, which needs every one of:
 *   - the target is little-endian, so a member's bits in the word are at 8 × its byte offset;
 *   - the store is 4 bytes wide (it is unqualified: the proof above and the frame fold refuse
 *     any other);
 *   - its value — at a join, each arm's — is rooted at an `undef` through inserts only, at least
 *     one;
 *   - that `undef` is of no argument register, and absorbed none where a join of undefined values
 *     collapsed to it (frontend/ssa.ts `ABSORBED_KEYS`: `if (x) t = r;` copies r3 on one path only):
 *     under a stated declaration that fills fewer registers than the function reads, one is the
 *     argument the declaration left out (a struct passed by value in r3, whose other members the
 *     word keeps), which the machine code does not tell from a local agbcc put there — and
 *     `uninit_r3` in the word store says so. Where no bit of it reaches anything (ir/bits.ts
 *     `demandedBits`: the inserts of four `u8` members replace every bit of the word), nothing
 *     reads it, so there it may be either;
 *   - each insert's bits are exactly one member the struct declares as an integer narrower than
 *     the word (no padding, array, float or nested aggregate — aggregate.ts `aggregateType` gives
 *     those no integer field);
 *   - the inserted value is proved to set no bit outside the member (`memberValue`);
 *   - no chain value past the `undef` is read by anything but the next insert, the store, or the
 *     branch that passes it to the join, whose parameter the join's own inserts read once. */
function storeInsertedMembers(
  fn: Fn,
  ret: Value,
  type: StructType,
  target: TargetDescription,
  dead: ReadonlySet<Op>,
): void {
  if (target.capabilities.endianness === 'big') {
    return;
  }
  const defs = defOpMap(fn);
  const readers = new Map<Value, Op[]>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const v of [...op.operands, ...op.successors.flatMap((s) => s.args)]) {
        (readers.get(v) ?? readers.set(v, []).get(v)!).push(op);
      }
    }
  }
  const uses = new Map([...readers].map(([v, ops]) => [v, ops.length]));
  const bitsIndex = demandedBitsIndex(fn);
  const incoming = incomingArgs(fn.blocks);
  /** the integer member whose bits in the word stored at byte `at` are exactly `mask` */
  const memberOfMask = (at: number, mask: number): StructField | undefined =>
    type.fields.find(
      (f) =>
        f.type.kind === 'int' &&
        f.type.width < 32 &&
        f.off >= at &&
        f.off * 8 + f.type.width <= (at + 4) * 8 &&
        (((2 ** f.type.width - 1) << ((f.off - at) * 8)) | 0) === mask,
    );
  const chain = (at: number, v: Value): MemberInsert[] | undefined => {
    const d = defs.get(v);
    if (d?.opcode === 'undef') {
      // a join of undefined values collapsed to this one carries the registers it absorbed
      const keys = [String(d.attrs.key), ...String(d.attrs[ABSORBED_KEYS] ?? '').split(',')];
      const argument = keys.some((k) => target.argRegs.includes(k));
      return argument && demandedBits(fn, v, false, bitsIndex) !== 0 ? undefined : [];
    }
    if (d === undefined || d.operands.length !== 2 || uses.get(v) !== 1) {
      return undefined;
    }
    for (const k of [0, 1]) {
      const [x, rest] = [d.operands[k], d.operands[1 - k]];
      const c = constWord({ defs }, x);
      if (d.opcode === 'and') {
        // `ret.a = 0`: the member's bits cleared, and nothing set
        const field = c === null ? undefined : memberOfMask(at, ~c);
        const inner = field === undefined ? undefined : chain(at, rest);
        if (inner !== undefined) {
          return [...inner, { field: field!, at: d, ...literal(0) }];
        }
      } else if (d.opcode === 'or') {
        const cleared = defs.get(rest);
        if (cleared?.opcode === 'and' && cleared.operands.length === 2 && uses.get(rest) === 1) {
          for (const j of [0, 1]) {
            const m = constWord({ defs }, cleared.operands[j]);
            const field = m === null ? undefined : memberOfMask(at, ~m);
            const value =
              field === undefined ? undefined : memberValue({ defs, incoming }, x, (field.off - at) * 8, field);
            const inner = value === undefined ? undefined : chain(at, cleared.operands[1 - j]);
            if (inner !== undefined) {
              return [...inner, { field: field!, at: d, ...value! }];
            }
          }
        }
        // `ret.a = 0xffff`: every bit of the member set, and nothing cleared
        const field = c === null ? undefined : memberOfMask(at, c);
        const inner = field === undefined ? undefined : chain(at, rest);
        if (inner !== undefined) {
          const ones = literal(2 ** (field!.type as { width: number }).width - 1);
          return [...inner, { field: field!, at: d, ...ones }];
        }
      }
    }
    return undefined;
  };
  // the member stores to place in `block` ahead of its op `before`
  const plans: { block: Block; before: Op; inserts: MemberInsert[] }[] = [];
  // a join's store with the ops and parameters that go with it, and each arm's copy of its tail
  const joined: { block: Block; gone: ReadonlySet<Op>; params: ReadonlySet<Value> }[] = [];
  const copies: { block: Block; before: Op; ops: Op[] }[] = [];
  const preds = predecessors(fn);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode !== 'store' || op.operands[0] !== ret) {
        continue;
      }
      if (op.attrs.width !== 4) {
        return;
      }
      const at = op.attrs.off as number;
      // one chain, stored where it ends
      const whole = chain(at, op.operands[1]);
      if (whole !== undefined && whole.length > 0) {
        plans.push({ block: b, before: op, inserts: whole });
        continue;
      }
      // or one per arm, stored once where the arms meet: the ops of this block that compute the
      // word from its parameters leave it with the store, save a constant something else reads too
      const tail = joinTail(b, op, defs);
      if (tail === undefined) {
        return;
      }
      const inTail = (r: Op): boolean => r === op || tail.includes(r);
      const gone = new Set<Op>([op]);
      for (const t of tail) {
        if ((readers.get(t.results[0]) ?? []).every(inTail)) {
          gone.add(t);
        } else if (!MATERIALIZING_OPS.has(t.opcode)) {
          return;
        }
      }
      const ahead = b.ops.slice(0, b.ops.indexOf(op));
      const movable = (t: Op): boolean =>
        t.opcode !== 'undef' &&
        t.results.length === 1 &&
        !effectful(t) &&
        !(orderSensitive(t) && ahead.slice(0, ahead.indexOf(t)).some(effectful));
      const arms = preds.get(b) ?? [];
      if (arms.length === 0 || !tail.every(movable)) {
        return;
      }
      const readIn = (q: Value): number => (readers.get(q) ?? []).filter((r) => gone.has(r)).length;
      const dropped = new Set(b.params.filter((q) => readIn(q) > 0 && readIn(q) === readers.get(q)!.length));
      for (const arm of arms) {
        const br = arm.ops[arm.ops.length - 1];
        if (br?.opcode !== 'br' || br.successors.length !== 1) {
          return;
        }
        // the tail as this arm runs it: each parameter is what the arm's edge passes for it
        const own = new Map<Value, Value>(b.params.map((q, k) => [q, br.successors[0].args[k]]));
        for (const [q, x] of own) {
          uses.set(x, (uses.get(x) ?? 0) + readIn(q) - (dropped.has(q) ? 1 : 0));
        }
        const ops = tail.map((t) => {
          const copy = mkOp(t.opcode as Opcode, {
            operands: t.operands.map((v) => own.get(v) ?? v),
            results: [mkValue(t.results[0].type)],
            attrs: { ...t.attrs },
          });
          own.set(t.results[0], copy.results[0]);
          defs.set(copy.results[0], copy);
          uses.set(copy.results[0], (readers.get(t.results[0]) ?? []).filter(inTail).length);
          return copy;
        });
        const inserts = chain(at, own.get(op.operands[1])!);
        if (inserts === undefined || inserts.length === 0) {
          return;
        }
        plans.push({ block: arm, before: br, inserts });
        copies.push({ block: arm, before: br, ops });
      }
      joined.push({ block: b, gone, params: dropped });
    }
  }
  for (const { block, before, ops } of copies) {
    block.ops.splice(block.ops.indexOf(before), 0, ...ops);
  }
  const dominates = dominance(fn);
  const returning = fn.blocks.filter((b) => b.ops[b.ops.length - 1]?.opcode === 'ret');
  // a member read through an address the block computed ahead of the chain's first insert, for
  // nothing that runs ahead of it: the read the compiler sank to its use (see the note above)
  // — the index of the last such member, -1 where there is none
  const readAhead = (inserts: readonly MemberInsert[]): number => {
    const home = fn.blocks.find((x) => x.ops.includes(inserts[0].at))!;
    const ahead = home.ops.slice(0, home.ops.indexOf(inserts[0].at));
    const sunk = inserts.map(({ value }) => {
      const load = defs.get(value);
      const address = load?.opcode === 'load' ? defs.get(load.operands[0]) : undefined;
      return (
        address !== undefined &&
        !orderSensitive(address) &&
        ahead.includes(address) &&
        !ahead.some((op) => op.operands.includes(address.results[0]))
      );
    });
    return sunk.lastIndexOf(true);
  };
  for (const { block: b, before, inserts } of plans) {
    for (const { ops, after } of inserts) {
      const at = after === undefined ? undefined : fn.blocks.find((x) => x.ops.includes(after));
      at?.ops.splice(at.ops.indexOf(after!) + 1, 0, ...ops);
    }
    const stores = inserts.map(({ field, value, ops, after }) => [
      ...(after === undefined ? ops : []),
      mkOp('store', {
        operands: [ret, value],
        attrs: { off: field.off, width: (field.type as { width: number }).width / 8 },
      }),
    ]);
    const inPlace =
      (plans.filter((p) => p.block === b).length === 1 && inserts.every(({ at }) => b.ops.includes(at))) ||
      (plans.length === 1 && before.opcode === 'store' && returning.every((r) => dominates(b, r)));
    if (inPlace) {
      // the stores up to a sunk read's go at its insert together: each later insert of a chain
      // runs behind the earlier ones and ahead of the word store, so the local ends the same
      const sunk = readAhead(inserts);
      inserts.forEach(({ at }, k) => {
        if (k >= sunk) {
          const home = fn.blocks.find((x) => x.ops.includes(at))!;
          home.ops.splice(home.ops.indexOf(at) + 1, 0, ...(k === sunk ? stores.slice(0, k + 1).flat() : stores[k]));
        }
      });
    }
    b.ops.splice(b.ops.indexOf(before), before.opcode === 'store' ? 1 : 0, ...(inPlace ? [] : stores.flat()));
  }
  for (const { block: b, gone, params } of joined) {
    b.ops = b.ops.filter((op) => !gone.has(op));
    const keep = b.params.map((q) => !params.has(q));
    b.params = b.params.filter((_, k) => keep[k]);
    for (const p of preds.get(b) ?? []) {
      const edge = p.ops[p.ops.length - 1].successors[0];
      edge.args = edge.args.filter((_, k) => keep[k]);
    }
  }
  // the chains go here, not at `dce`: a parameter's truncation is read as its declared width only
  // while nothing else reads the parameter (raise/paramwidth.ts), and a dead insert's shift does
  const unread = deadOps(fn.blocks);
  readBehind(fn, (op) => unread.has(op) && !dead.has(op));
  for (const b of fn.blocks) {
    b.ops = b.ops.filter((op) => !unread.has(op) || dead.has(op));
  }
}

/** The ops of `b` ahead of its op `store` that compute the stored word from a parameter of `b`, in
 *  the block's order — undefined where the word comes through no parameter (`b` is where its chain
 *  ends), empty where it is the parameter. */
function joinTail(b: Block, store: Op, defs: ReadonlyMap<Value, Op>): Op[] | undefined {
  const ahead = new Set(b.ops.slice(0, b.ops.indexOf(store)));
  const tail = new Set<Op>();
  let joins = false;
  const walk = (v: Value): void => {
    const d = defs.get(v);
    joins ||= b.params.includes(v);
    if (d !== undefined && ahead.has(d) && !tail.has(d)) {
      tail.add(d);
      d.operands.forEach(walk);
    }
  };
  walk(store.operands[1]);
  return joins ? b.ops.filter((op) => tail.has(op)) : undefined;
}

/** RECORDS THE PARAMETERS THE MACHINE READ BEHIND CODE ABOUT TO BE DELETED (`deleted`), as
 *  `ParamObservation.behindDeleted`. agbcc extends a parameter declared narrow at the head of the
 *  function and a wide one's cast where the body reads it (raise/paramwidth.ts), so `struct RQ
 *  q(u32 x, u32 y, u32 z) { r.a = x; r.b = y; r.c = z; … }` has z's `lsl r3, #0x18` behind the
 *  inserts of `a` and `b` and `u8 z` has it ahead of them. With the inserts gone the two are one
 *  entry block, so the first op deleted there that is body code — neither a materialization nor a
 *  shift of a parameter, which the prologue is made of — is where the body began, and a parameter
 *  read from there on was not read in the prologue. */
function readBehind(fn: Fn, deleted: (op: Op) => boolean): void {
  const entry = fn.blocks[0];
  const params = new Set(entry.params);
  const widening = new Set<Value>(params);
  let body = false;
  const behind = new Set<Value>();
  for (const op of entry.ops) {
    const widens = WIDENING_OPS.has(op.opcode) && op.operands.length === 1 && widening.has(op.operands[0]);
    if (widens) {
      widening.add(op.results[0]);
    }
    body ||= deleted(op) && !widens && !MATERIALIZING_OPS.has(op.opcode);
    for (const v of body ? op.operands : []) {
      if (params.has(v)) {
        behind.add(v);
      }
    }
  }
  if (behind.size > 0 && fn.paramEvidence !== undefined) {
    fn.paramEvidence = new Map(
      [...fn.paramEvidence].map(([p, seen]) => [p, behind.has(p) ? { ...seen, behindDeleted: true } : seen]),
    );
  }
}

/** The shifts and extensions a prologue widens a parameter with. */
const WIDENING_OPS: ReadonlySet<string> = new Set(['shl', 'shr_u', 'shr_s', 'zext', 'sext']);

/** The value a store to `field` writes where the word insert `or`s in `x`, whose member bits start
 *  at bit `shift` — undefined unless `x` provably sets no bit outside the member:
 *    · a constant with no bit outside it is the constant shifted down;
 *    · `(y << (32 - width)) >> (32 - width - shift)`, zero-filled, is `y` truncated to the member:
 *      agbcc's `lsl`/`lsr` truncation with the second shift landing it on the member's bits. It
 *      is stored as that truncation, shifted all the way down beside the `lsl`: where the pair
 *      heads the function it is a parameter's declared width (raise/paramwidth.ts);
 *    · any other value that may set no bit outside the member (ir/bits.ts `possibleBits`, block
 *      parameters read through `incoming`) is that value shifted down: itself at bit 0, `y` for `y
 *      << shift`, and `y >> shift` for `y & mask` (agbcc's `r.b = x >> 8` is `x & 0xff00`), which
 *      the store truncates to the same bits the `and` kept. */
function memberValue(
  ctx: { defs: ReadonlyMap<Value, Op>; incoming: ReadonlyMap<Value, readonly (Value | undefined)[]> },
  x: Value,
  shift: number,
  field: StructField,
): Stored | undefined {
  const { defs } = ctx;
  const width = (field.type as { width: number }).width;
  const mask = ((2 ** width - 1) << shift) | 0;
  const word = constWord({ defs }, x);
  if (word !== null) {
    return (word & ~mask) === 0 ? literal((word >>> shift) & (2 ** width - 1)) : undefined;
  }
  const imm = (op: Op | undefined, opcode: string): number | undefined =>
    op?.opcode === opcode && op.operands.length === 1 && typeof op.attrs.imm === 'number' ? op.attrs.imm : undefined;
  const down = (y: Value): Stored => {
    const low = mkOp('shr_u', { operands: [y], results: [mkValue(T.unk())], attrs: { imm: shift } });
    return { value: low.results[0], ops: [low] };
  };
  const d = defs.get(x);
  const up = imm(d, 'shr_u') === undefined ? undefined : defs.get(d!.operands[0]);
  if (shift > 0 && imm(up, 'shl') === 32 - width && imm(up, 'shl')! - imm(d, 'shr_u')! === shift) {
    const low = mkOp('shr_u', { operands: [up!.results[0]], results: [mkValue(T.unk())], attrs: { imm: 32 - width } });
    return { value: low.results[0], ops: [low], after: up };
  }
  if ((possibleBits(ctx, x) & ~mask) !== 0) {
    return undefined;
  }
  if (shift === 0) {
    return { value: x, ops: [] };
  }
  if (imm(d, 'shl') === shift) {
    return { value: d!.operands[0], ops: [] };
  }
  // `y & c`, where `c` keeps every bit of the member: the store's truncation is the `and`
  const kept = d?.opcode === 'and' && d.operands.length === 2 ? d.operands.map((o) => constWord({ defs }, o)) : [];
  const k = kept.findIndex((c) => c !== null && (c & mask) === mask);
  return down(k < 0 ? x : d!.operands[1 - k]);
}

/** The incoming pointer `hidden` and every address derived from it by adding a constant (O32's
 *  `addu a3,a0,zero` copy; agbcc's `add r2, r0, #0`), each with the bytes it lies past `hidden`.
 *  Ops in `dead` derive nothing. */
function storageAddresses(fn: Fn, hidden: Value, dead: ReadonlySet<Op>): Map<Value, number> {
  const consts = new Map<Value, number>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode === 'const' && typeof op.attrs.value === 'number') {
        consts.set(op.results[0], op.attrs.value);
      }
    }
  }
  const addresses = new Map<Value, number>([[hidden, 0]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const b of fn.blocks) {
      for (const op of b.ops) {
        if (op.opcode !== 'add' || dead.has(op) || addresses.has(op.results[0]) || op.operands.length !== 2) {
          continue;
        }
        const [x, y] = op.operands;
        const k =
          addresses.has(x) && consts.has(y)
            ? addresses.get(x)! + consts.get(y)!
            : addresses.has(y) && consts.has(x)
              ? addresses.get(y)! + consts.get(x)!
              : undefined;
        if (k !== undefined) {
          addresses.set(op.results[0], k);
          grew = true;
        }
      }
    }
  }
  return addresses;
}

/** Why the incoming pointer is not provably the storage a struct of `size` bytes is returned in —
 *  undefined where it is. `addresses` are it and what is derived from it (`storageAddresses`);
 *  uses in `dead` ops are no reads, and so is a `ret`'s where the compiler does not hand the
 *  pointer back (`handsBack` false), since what the return register then holds is no part of the
 *  struct return (`returnedAlone` asks the rest of it). */
function provedReturnStorage(
  fn: Fn,
  addresses: ReadonlyMap<Value, number>,
  size: number,
  reg: string,
  dead: ReadonlySet<Op>,
  handsBack: boolean,
): string | undefined {
  let stores = 0;
  for (const [i, b] of fn.blocks.entries()) {
    if (b.params.slice(i === 0 ? 1 : 0).some((v) => addresses.has(v))) {
      return `${reg} reaches a join`;
    }
    for (const op of b.ops) {
      if (op.successors.some((s) => s.args.some((v) => addresses.has(v)))) {
        return `${reg} reaches a join`;
      }
      if (op.opcode === 'ret') {
        if (handsBack && (op.operands.length !== 1 || addresses.get(op.operands[0]) !== 0)) {
          return `a return hands back something other than the address it was handed in ${reg}`;
        }
        continue;
      }
      const at = op.operands.flatMap((v, k) => (addresses.has(v) ? [k] : []));
      if (at.length === 0 || dead.has(op) || (op.opcode === 'add' && addresses.has(op.results[0]))) {
        continue;
      }
      const why = storeThrough(op, at, addresses.get(op.operands[at[0]])!, size);
      if (why !== undefined) {
        return `${reg} ${why}`;
      }
      stores++;
    }
  }
  return stores === 0 ? `nothing is stored through ${reg}` : undefined;
}

/** Where the compiler does not hand the pointer back: why a `ret` hands back a value the function
 *  computed for that return alone — undefined where none does. A ret's value and every value joined
 *  with it (`mergeClasses`) form its web; the web is the return's alone where nothing but a `ret` or
 *  a jump into the web reads any of it (ops in `dead` read nothing), and it is a computed value
 *  where some member is an op's result other than an `undef` (a register the machine left unset),
 *  or an incoming register other than the pointer. */
function returnedAlone(
  fn: Fn,
  addresses: ReadonlyMap<Value, number>,
  dead: ReadonlySet<Op>,
  reg: string,
): string | undefined {
  const readers = new Map<Value, Op[]>();
  const defs = defOpMap(fn);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (!dead.has(op)) {
        for (const v of [...op.operands, ...op.successors.flatMap((s) => s.args)]) {
          (readers.get(v) ?? readers.set(v, []).get(v)!).push(op);
        }
      }
    }
  }
  const webs = mergeClasses(fn);
  const entry = new Set(fn.blocks[0]?.params ?? []);
  for (const b of fn.blocks) {
    const ret = b.ops[b.ops.length - 1];
    if (ret?.opcode !== 'ret' || ret.operands.length !== 1 || addresses.has(ret.operands[0])) {
      continue;
    }
    const web = webs.get(ret.operands[0]) ?? [ret.operands[0]];
    const alone = web.every((v) =>
      (readers.get(v) ?? []).every(
        (op) => op.opcode === 'ret' || (op.successors.length > 0 && !op.operands.includes(v)),
      ),
    );
    const computed = web.some((v) =>
      defs.has(v) ? defs.get(v)!.opcode !== 'undef' : entry.has(v) && !addresses.has(v),
    );
    if (alone && computed) {
      return `a return hands back in ${reg} a value nothing else reads, which a function returning the struct through memory has no reason to compute`;
    }
  }
  return undefined;
}

/** Why `op`, which reads an address `k` bytes into the struct at operand indexes `at`, is not a
 *  store of a value into the struct through it. */
function storeThrough(op: Op, at: readonly number[], k: number, size: number): string | undefined {
  if (op.opcode !== 'store') {
    return `is read by a ${op.opcode}, not only as the base of a store`;
  }
  if (at.length !== 1 || at[0] !== 0) {
    return 'is stored as a value';
  }
  if (qualified(op)) {
    return 'is the base of a qualified store';
  }
  const off = k + (op.attrs.off as number);
  const width = op.attrs.width as number;
  if (!(off >= 0 && off + width <= size)) {
    return `is stored through at bytes ${off}..${off + width}, outside the ${size} the struct takes`;
  }
  return undefined;
}

/** One access through a frame object: the op, and the byte it reaches from the object's start. */
interface FrameAccess {
  op: Op;
  at: number;
}

/** FOLDS A FRAME OBJECT COPIED WHOLE INTO THE RETURN OBJECT, where every store to the return object
 *  (`ret`, the hidden pointer's local) is a COPY: an unqualified store of a load of the same width,
 *  read through one frame object (`laddr`) at one fixed shift from the stored byte. Then the frame
 *  object's stores are the return object's, the copy is deleted, and the frame object goes with it.
 *
 *  It folds only where that is the same function, which needs every one of:
 *   - the copies in each block tile the struct, `[0, size)`, each byte once: the compiler copies the
 *     whole of it, once per block (IDO repeats the copy at each `return r;`);
 *   - each copied load is read by its copy alone, and is a load of the frame object at
 *     `shift + off` for the copy at `off`;
 *   - the frame object is reached only through `laddr`s of its offset, as the base of unqualified
 *     loads and stores — never passed, stored or added to — and every access lies in the copied
 *     range `[shift, shift + size)`, so the struct is all the object holds;
 *   - at least one store reaches the frame object: one nothing stores to is a struct returned
 *     wholly unset, whose copy is all that writes `ret`;
 *   - no store to the frame object follows a copied load: not later in a copy's block, and not in
 *     any block reachable from one — so each copy reads what was stored — every store to the object
 *     is on a path into a copy block, and no return is reached through no copy, so each store is
 *     one the returned struct holds and not a write to storage a path that skips the copy leaves
 *     alone (`storeFollowsCopy`).
 *  Anything else leaves `fn` as it is. Where the copy is in several blocks, each returns the struct
 *  itself (`returnAtEachCopy`). */
function foldFrameCopy(fn: Fn, ret: Value, size: number, dead: ReadonlySet<Op>): void {
  const defs = new Map<Value, Op>();
  const blockOf = new Map<Op, Block>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.results.forEach((r) => defs.set(r, op));
      blockOf.set(op, b);
    }
  }
  const uses = new Map<Value, Op[]>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (dead.has(op)) {
        continue;
      }
      for (const v of [...op.operands, ...op.successors.flatMap((s) => s.args)]) {
        (uses.get(v) ?? uses.set(v, []).get(v)!).push(op);
      }
    }
  }
  const copies = (uses.get(ret) ?? []).filter((op) => op.opcode === 'store');
  if (copies.length === 0) {
    return;
  }
  // each copy: the load it stores, its frame object's offset, and the shift from the stored byte
  let frame: number | undefined;
  let shift: number | undefined;
  const copiedLoads = new Set<Op>();
  // the copies by the block they are in: one whole copy per block, as IDO repeats it at each return
  const tiles = new Map<Block, [number, number][]>();
  for (const c of copies) {
    const load = defs.get(c.operands[1]);
    const base = load?.opcode === 'load' ? defs.get(load.operands[0]) : undefined;
    if (
      load === undefined ||
      base?.opcode !== 'laddr' ||
      base.attrs[OWN_RETURN_OBJECT] === true ||
      qualified(c) ||
      qualified(load) ||
      load.attrs.width !== c.attrs.width ||
      (uses.get(load.results[0]) ?? []).length !== 1
    ) {
      return;
    }
    const s = (load.attrs.off as number) - (c.attrs.off as number);
    if ((frame ?? base.attrs.off) !== base.attrs.off || (shift ?? s) !== s) {
      return;
    }
    frame = base.attrs.off as number;
    shift = s;
    copiedLoads.add(load);
    const at = blockOf.get(c)!;
    (tiles.get(at) ?? tiles.set(at, []).get(at)!).push([c.attrs.off as number, c.attrs.width as number]);
  }
  for (const t of tiles.values()) {
    t.sort((a, b) => a[0] - b[0]);
    if (t.reduce((end, [off, w]) => (end === off ? off + w : -1), 0) !== size) {
      return;
    }
  }
  // every access to the frame object, and nothing else that reaches it
  const accesses: FrameAccess[] = [];
  const laddrs = fn.blocks
    .flatMap((b) => b.ops)
    .filter((op) => op.opcode === 'laddr' && op.attrs.off === frame && op.attrs[OWN_RETURN_OBJECT] !== true);
  for (const l of laddrs) {
    for (const u of uses.get(l.results[0]) ?? []) {
      const access = (u.opcode === 'load' || u.opcode === 'store') && u.operands[0] === l.results[0];
      const stored = u.opcode === 'store' && u.operands[1] === l.results[0];
      if (!access || stored || qualified(u) || u.operands.filter((v) => v === l.results[0]).length !== 1) {
        return;
      }
      const at = u.attrs.off as number;
      if (at < shift! || at + (u.attrs.width as number) > shift! + size) {
        return;
      }
      if (u.opcode === 'load' && !copiedLoads.has(u)) {
        return;
      }
      accesses.push({ op: u, at });
    }
  }
  const stores = accesses.filter((a) => a.op.opcode === 'store');
  // a frame object nothing stores to is a struct returned wholly unset (`struct S12 r; return r;`):
  // folding it would leave `ret` read and never written, so the copy of its unset words stays
  if (stores.length === 0 || storeFollowsCopy(fn, [...tiles.keys()], copiedLoads, stores, blockOf)) {
    return;
  }
  for (const { op, at } of stores) {
    op.operands = [ret, ...op.operands.slice(1)];
    op.attrs = { ...op.attrs, off: at - shift! };
  }
  const gone = new Set<Op>([...copies, ...copiedLoads]);
  for (const b of fn.blocks) {
    b.ops = b.ops.filter((op) => !gone.has(op));
  }
  // …and the frame object's addresses, where nothing still reads them (an op `dce` deletes may)
  const read = new Set(fn.blocks.flatMap((b) => b.ops.flatMap((op) => op.operands)));
  for (const b of fn.blocks) {
    b.ops = b.ops.filter((op) => !laddrs.includes(op) || read.has(op.results[0]));
  }
  if (tiles.size > 1) {
    returnAtEachCopy(fn, [...tiles.keys()]);
  }
}

/** A COPY REPEATED IN SEVERAL BLOCKS IS A `return` IN EACH: IDO lowers every `return r;` to its own
 *  copy and branches on to the one epilogue, where the lift has a block that only returns. So each
 *  copy block that branches straight to such a block returns there itself, and the block goes where
 *  nothing else reaches it — `if (x) { …; return ret; } …; return ret;`, the function IDO compiled,
 *  where one `return ret;` past the join compiles to one copy. */
function returnAtEachCopy(fn: Fn, at: readonly Block[]): void {
  for (const b of at) {
    const br = b.ops[b.ops.length - 1];
    const m = br?.opcode === 'br' && br.successors.length === 1 ? br.successors[0].block : undefined;
    const ret = m?.ops.length === 1 ? m.ops[0] : undefined;
    if (ret?.opcode !== 'ret' || ret.operands.some((v) => m!.params.includes(v))) {
      continue;
    }
    const { fallthrough: _, ...attrs } = ret.attrs;
    b.ops[b.ops.length - 1] = mkOp('ret', { operands: [...ret.operands], attrs: { ...attrs, ...fallThroughOf(br) } });
  }
  const preds = predecessors(fn);
  fn.blocks = fn.blocks.filter((b, k) => k === 0 || (preds.get(b) ?? []).length > 0);
}

/** Whether a store in `stores` is not one a copy reads, or a copy is not one every return reads. The
 *  copies are one whole copy per block in `at`. A store is not read by one where it can run after a
 *  copied load — later in its copy's block, or in any block reachable from a copy's (which includes
 *  that block itself, where it heads a loop) — or where it runs on a path that reaches no copy at
 *  all, where the caller's storage was left unwritten and folding would write it. And a return
 *  reached on a path through no copy hands back storage the machine leaves alone, which a folded
 *  `ret` would hold the frame object's stores in. */
function storeFollowsCopy(
  fn: Fn,
  at: readonly Block[],
  loads: ReadonlySet<Op>,
  stores: readonly FrameAccess[],
  blockOf: ReadonlyMap<Op, Block>,
): boolean {
  const copying = new Set(at);
  const first = new Map(at.map((b) => [b, b.ops.findIndex((op) => loads.has(op))]));
  if ([...first.values()].some((i) => i < 0) || [...loads].some((l) => !copying.has(blockOf.get(l)!))) {
    return true;
  }
  const walk = (from: Block[], next: (b: Block) => Block[]): Set<Block> => {
    const seen = new Set<Block>();
    const work = [...from];
    while (work.length > 0) {
      const b = work.pop()!;
      if (!seen.has(b)) {
        seen.add(b);
        work.push(...next(b));
      }
    }
    return seen;
  };
  const after = walk(at.flatMap(successorsOf), successorsOf);
  const preds = predecessors(fn);
  const before = walk(
    at.flatMap((b) => preds.get(b) ?? []),
    (b) => preds.get(b) ?? [],
  );
  // the blocks the entry reaches through no copy, none of which may return
  const copyless =
    fn.blocks.length === 0 || copying.has(fn.blocks[0])
      ? new Set<Block>()
      : walk([fn.blocks[0]], (b) => successorsOf(b).filter((s) => !copying.has(s)));
  if ([...copyless].some((b) => b.ops.some((op) => op.opcode === 'ret'))) {
    return true;
  }
  return stores.some(({ op }) => {
    const b = blockOf.get(op)!;
    return after.has(b) || (copying.has(b) ? b.ops.indexOf(op) > first.get(b)! : !before.has(b));
  });
}
