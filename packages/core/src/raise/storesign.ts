// asmlift — the signedness of a NARROW store, read off the constant it stores.
//
// A store does not say whether its lvalue is signed: `sh` writes the low half of a register either
// way, so a 1- or 2-byte `store` gets the unsigned view by convention (`storeSigned` below). But a
// compiler that converts the constant to the lvalue's type before it materializes it
// (`compilerBehaviors.narrowStoreConstantTakesLvalueType`) leaves that type in the register's UPPER
// bits, which the store throws away:
//
//     u16 *p; p[6] = -1;       li v0,0xffff   →  const 65535   →  unsigned
//     s16 *p; p[6] = 0xFFFF;   li v0,-1       →  const -1      →  signed
//
// This pass records that as the store's `signed` attr, the slot an `astore` already carries for a
// member's recorded signedness; raise/arrays.ts and raise/struct-arrays.ts carry it into the
// `astore` they make. That stamp changes no op and no value: what it moves is which view of the
// cell the C spells, and both views store the same bytes. The read-modify-write reading below also
// re-reads its LOAD sign-extended, which does change the value that load defines; it says why no
// stored byte moves.
//
// It refuses (leaves the attr unset, so the convention stands) for:
//   - a target that does not declare the behavior;
//   - a store that already carries `signed`, or a word-wide one;
//   - a stored value that is not a `const` — a `neg`/`shl` the materialization left unfolded, a
//     block param, anything computed;
//   - a constant whose narrow sign bit is clear: both lvalue types materialize it the same way;
//   - a constant whose upper bits are neither the zero- nor the sign-extension of its low bits:
//     no conversion to a narrow type produces one;
//   - a constant some OTHER use reads too, or whose 32-bit value another store writes at another
//     width. The conversion is a fact about a LITERAL on the right of the store. A variable or a
//     chained assignment whose value is a known constant is stored unconverted, in the register
//     a wider use reads: `s32 v = -1; *q = v; p[1] = v;` with `u16 *p` is `li v0,-1; sw v0;
//     sh v0` on gcc2.7.2 and gcc2.7.2kmc, and `li t6,-1; sw t6; li t7,-1; sh t7` on ido7.1, which
//     rematerializes it. When that wide use is there, the register says the wider type's sign,
//     not the lvalue's (the NONLITERAL bodies of
//     packages/cli/test/matching/narrow-store-constant.test.ts).
//
// What it does NOT refuse is such a variable with no wide use: `s32 v = -1; p[6] = v;` (`u16 *p`),
// or one only returned. Its register is the variable's, not the lvalue's, so the stamp can name a
// type the source did not declare (`s16 *` there). It is not refused because nothing tells it
// apart from a literal, and the spelling it gives recompiles to the register the target holds.
import { constWord } from '../ir/bits';
import { Fn, Op, Value, defOpMap } from '../ir/core';
import { opSig } from '../ir/opcodes';
import { type FnProto, declaredSigned, declaresVoidReturn } from '../proto';
import { RMW_CELL_SIGN, type TargetDescription } from '../target';

/** THE view a store's lvalue is seeded at, `width` bytes wide (`width` for a `store`, `elemSize`
 *  for an `astore`): the `signed` a recovery recorded on it — this pass's stamp, or a member
 *  array's own declaration (raise/memberarrays.ts) — else the convention, word ⇒ signed and
 *  narrow ⇒ unsigned. raise/recover.ts, raise/structs.ts, raise/memberarrays.ts, rank-declare.ts
 *  and the structurer seed from it; raise/struct-arrays.ts keeps the stamp beside its loads'
 *  sign instead. What each does when a LOAD disagrees is its own: raise/structs.ts,
 *  raise/struct-arrays.ts and rank-declare.ts prefer the load, and the structurer spells a member
 *  that disagrees with the stamp as a cast cell (structure/memory-access.ts `stampedStoreLval`). */
export function storeSigned(op: Op, width: number): boolean {
  return (op.attrs.signed as boolean | undefined) ?? width === 4;
}

/** The lvalue signedness a constant stored at `width` bytes witnesses, read off the 32-bit register
 *  it was materialized into: `true` sign-extended, `false` zero-extended, `null` when it says
 *  neither (see the refusals at the top of this file). */
export function storedConstantSign(value: number, width: number): boolean | null {
  if (!Number.isInteger(value) || value < -(2 ** 31) || value >= 2 ** 32 || (width !== 1 && width !== 2)) {
    return null;
  }
  const bits = width * 8;
  const reg = value | 0;
  const low = reg & ((1 << bits) - 1);
  if ((low & (1 << (bits - 1))) === 0) {
    return null;
  }
  if (reg === low) {
    return false;
  }
  return reg === (low << (32 - bits)) >> (32 - bits) ? true : null;
}

/** Stamp `signed` on every narrow `store` whose stored constant witnesses its lvalue's signedness,
 *  then on every read-modify-write whose constant does ({@link seedRmwCellSigns}). `self` is the
 *  function's own STATED entry, if any. Returns how many stores it stamped. */
export function seedNarrowStoreSigns(fn: Fn, target: TargetDescription, self?: FnProto): number {
  return seedStoredConstantSigns(fn, target) + seedRmwCellSigns(fn, target, self);
}

function seedStoredConstantSigns(fn: Fn, target: TargetDescription): number {
  if (target.compilerBehaviors.narrowStoreConstantTakesLvalueType !== true) {
    return 0;
  }
  const defs = defOpMap(fn);
  const stores: Op[] = fn.blocks.flatMap((b) => b.ops.filter((op) => op.opcode === 'store'));
  // the values read other than as the value a store stores. Not a `ret`'s: before the return
  // type is known it reads the return register whether the function returns it or not, and gcc
  // stores a constant from that register in its delay slot (`li v0,-1; jr ra; sh v0,12(a0)`).
  // Nor an edge's into a block param only a `ret` reads, directly or through more such params:
  // that is the same register live out of a branch, `beqz a1,L; ...; li v0,0x8000; sh v0,4(a0);
  // L: jr ra`.
  const retOnly = retOnlyParams(fn);
  const otherUses = new Set<Value>();
  const bump = (v: Value) => otherUses.add(v);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.operands.forEach((v, i) => ((op.opcode === 'store' && i === 1) || op.opcode === 'ret' ? undefined : bump(v)));
      op.successors.forEach((s) => s.args.forEach((v, i) => (retOnly.has(s.block.params[i]) ? undefined : bump(v))));
    }
  }
  // a stored constant's 32-bit register → the widths it is stored at, across every const op
  const widthsOf = new Map<number, Set<number>>();
  for (const op of stores) {
    const d = defs.get(op.operands[1]);
    if (d?.opcode === 'const') {
      const reg = (d.attrs.value as number) | 0;
      (widthsOf.get(reg) ?? widthsOf.set(reg, new Set()).get(reg)!).add(op.attrs.width as number);
    }
  }
  let n = 0;
  for (const op of stores) {
    const d = defs.get(op.operands[1]);
    if (
      op.attrs.signed !== undefined ||
      d?.opcode !== 'const' ||
      otherUses.has(op.operands[1]) ||
      widthsOf.get((d.attrs.value as number) | 0)!.size > 1
    ) {
      continue;
    }
    const signed = storedConstantSign(d.attrs.value as number, op.attrs.width as number);
    if (signed !== null) {
      op.attrs.signed = signed;
      n++;
    }
  }
  return n;
}

// A NARROW READ-MODIFY-WRITE OF ONE CELL carries the cell's signedness in its constant on a compiler
// that declares `compilerBehaviors.rmwConstantTakesCellSign` (target.ts says what was measured):
//
//     s8 b;  p->b &= -16;      ldrb / mov #16; neg / and / strb   →  and(load, -16)   →  signed
//     u8 b;  p->b &= -16;      ldrb / mov #0xf0    / and / strb   →  and(load, 240)   →  unsigned
//
// The store is stamped as the seed above stamps one, and so is the LOAD: the frontend lifts the
// `ldrb` as an unsigned load whatever the cell is, and raise/structs.ts lets a load's signedness
// beat a store's stamp. Re-reading the load sign-extended changes no stored byte — its only reader
// is the op, whose only reader is the store, which keeps the low `width` bytes, and those do not
// depend on the extension (`and`/`or`/`xor` are bitwise). The load carries `RMW_CELL_SIGN` beside
// that `signed`: the machine extended nothing, so the read of a cell declared volatile stays one
// the source could have made through a `volatile` lvalue (target.ts `readCouldBeVolatile`), as
// its store does. Hence the refusals:
//   - the target does not declare the behavior;
//   - the store already carries `signed`, or it is a word store;
//   - the stored value is not `and`/`or`/`xor` of a `load` and a constant — any word `constWord`
//     computes: agbcc builds -16 as `mov #16; neg`, or as `sub r1, #17` off a register holding 1 —
//     with the load read by nothing else and the op read by nothing but the store: a nested op, a
//     load or an op something else reads;
//   - the constant's register is read by anything but RMWs this stamps: agbcc materializes one
//     constant for several RMWs of neighbouring cells, and where one of them is refused (kl2dct
//     `sub_0804DEF4`: `-4 &` a byte, then `-4 &` and `| 1` the next one, two bitfields) a stamp on
//     the other alone spells the pair at two signednesses, which recompiles to neither;
//   - the load is not of the SAME cell — the same base value, offset and width — or it is in
//     another block, or an op with an effect runs between it and the store: only the read and the
//     write of one cell, back to back, is the RMW the behavior was measured on. `p->b = p->c & 0xf0`
//     (s8 b, u8 c) is `mov #0xf0` on agbcc;
//   - the load sign-extends and the constant says unsigned: the load's own extension is a reading
//     too, and the constant does not overrule it;
//   - the constant's narrow sign bit is clear, or it is neither extension of its low bits
//     (`storedConstantSign`);
//   - the cell's address may be derived (through `add`, `sub` and block params) from a parameter
//     that the function's own STATED entry types as a pointer to an integer of the other signedness: `void e(u8 *p) {
//     ((s8 *)p)[1] &= -16; }` is `mov #16; neg` on agbcc, but the lift spells the parameter's type
//     from its cells, so the stamp would print `s8 *a0` against the declaration's `u8 *` — a
//     conflicting-types noncompile where the unstamped `u8 *a0` compiles. The declaration is the
//     source's word on that pointee; a `s8 *` one agrees and is stamped.
//
// THE READING IS PER CELL, not per store: a cell is stamped only when every access through its base
// that overlaps its bytes says the same thing about it — another RMW of the same cell this stamps
// at the same sign (`p->b &= -16; g(); p->b &= -32;`, both `mov #k; neg`), or, for a signed cell, a
// load of the same cell that already sign-extends. Anything else overlapping refuses every RMW of
// the cell: the stamp would retype a cell that access reads or writes too, or split it from a wider
// or narrower view of the same bytes (kl2dct `sub_0804CBFC`: a `u16` bitfield cleared with
// `0xfffff807`, then the low byte of the same half RMW'd, where an `s16` half beside a `u8` byte
// spells worse than the two unsigned). A refusal can take a shared constant's other RMWs with it,
// so the two refusals are read to a fixed point.
/** Stamp `signed` on the store and the load of every narrow same-cell read-modify-write whose
 *  constant witnesses the cell's signedness. Returns how many stores it stamped. */
export function seedRmwCellSigns(fn: Fn, target: TargetDescription, self?: FnProto): number {
  if (target.compilerBehaviors.rmwConstantTakesCellSign !== true) {
    return 0;
  }
  const returnsVoid = declaresVoidReturn(self);
  const defs = defOpMap(fn);
  const pointeeSign = statedPointeeSigns(fn, self, defs);
  const uses = new Map<Value, number>();
  const bump = (v: Value) => uses.set(v, (uses.get(v) ?? 0) + 1);
  // A `ret`'s operand is no reader where the function is DECLARED void: the frontend returns the
  // return register at every `ret`, and pipeline.ts drops it only after this pass, so `gB &= -16`
  // whose `and` agbcc leaves in r0 would read as two readers. Nor is an edge's argument into a
  // param only such a `ret` reads. Only the declaration says so: a function the lift must type
  // returns that register, and the re-read would change the value it returns. And only a STATED
  // one: a context's own `void` alone is soft, the lift's `ret` still hands r0 back under it
  // (pipeline.ts `raiseRecovered` drops a `ret` operand only for a stated entry; l3/names.ts reads
  // the context's void for names alone), so there the stamp would change what the lift returns.
  const retOnly = returnsVoid ? retOnlyParams(fn) : new Set<Value>();
  // base → every constant-offset load and store through it
  const accessesOf = new Map<Value, Op[]>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (!(returnsVoid && op.opcode === 'ret')) {
        op.operands.forEach(bump);
      }
      op.successors.forEach((s) => s.args.forEach((v, i) => (retOnly.has(s.block.params[i]) ? undefined : bump(v))));
      if (op.opcode === 'load' || op.opcode === 'store') {
        (accessesOf.get(op.operands[0]) ?? accessesOf.set(op.operands[0], []).get(op.operands[0])!).push(op);
      }
    }
  }
  const overlaps = (a: Op, b: Op) => {
    const [ao, aw, bo, bw] = [a.attrs.off, a.attrs.width, b.attrs.off, b.attrs.width] as number[];
    return ao < bo + bw && bo < ao + aw;
  };
  const sameCell = (a: Op, b: Op) => a.attrs.off === b.attrs.off && a.attrs.width === b.attrs.width;
  const constOf = (v: Value): number | null => constWord({ defs }, v);
  // Every RMW the per-store refusals admit, keyed by its load and by its store.
  const rmws = new Map<Op, { store: Op; load: Op; konst: Value; signed: boolean }>();
  for (const b of fn.blocks) {
    b.ops.forEach((store, at) => {
      const width = store.attrs.width as number;
      if (store.opcode !== 'store' || store.attrs.signed !== undefined || (width !== 1 && width !== 2)) {
        return;
      }
      const op = defs.get(store.operands[1]);
      if (!op || !RMW_OPS.has(op.opcode) || uses.get(op.results[0]) !== 1) {
        return;
      }
      const sides = op.operands.map((v) => ({ v, load: defs.get(v), k: constOf(v) }));
      const load = sides.find((x) => x.load?.opcode === 'load')?.load;
      const konst = sides.find((x) => x.k !== null);
      const k = konst?.k;
      if (
        load === undefined ||
        konst === undefined ||
        k === undefined ||
        k === null ||
        uses.get(load.results[0]) !== 1 ||
        load.operands[0] !== store.operands[0] ||
        load.attrs.off !== store.attrs.off ||
        load.attrs.width !== width
      ) {
        return;
      }
      const from = b.ops.indexOf(load);
      if (from < 0 || b.ops.slice(from + 1, at).some((o) => opSig(o.opcode)?.effects === true)) {
        return;
      }
      const signed = storedConstantSign(k, width);
      if (signed === null || (load.attrs.signed === true && !signed)) {
        return;
      }
      if (pointeeSign(store.operands[0]).has(!signed)) {
        return;
      }
      const rmw = { store, load, konst: konst.v, signed };
      rmws.set(load, rmw).set(store, rmw);
    });
  }
  // The per-cell and shared-constant refusals, to a fixed point (THE READING IS PER CELL).
  const agrees = (o: Op, cell: { load: Op; signed: boolean }): boolean => {
    if (!sameCell(o, cell.load)) {
      return false;
    }
    const other = rmws.get(o);
    if (other !== undefined) {
      return other.signed === cell.signed;
    }
    return cell.signed && o.opcode === 'load' && o.attrs.signed === true;
  };
  for (let changed = true; changed;) {
    changed = false;
    const readers = new Map<Value, number>();
    for (const [key, r] of rmws) {
      if (key === r.store) {
        readers.set(r.konst, (readers.get(r.konst) ?? 0) + 1);
      }
    }
    for (const [key, r] of rmws) {
      if (key !== r.store) {
        continue;
      }
      const conflict = accessesOf
        .get(r.load.operands[0])!
        .some((o) => o !== r.load && o !== r.store && overlaps(o, r.load) && !agrees(o, r));
      if (conflict || uses.get(r.konst) !== readers.get(r.konst)) {
        rmws.delete(r.store);
        rmws.delete(r.load);
        changed = true;
      }
    }
  }
  let n = 0;
  for (const [key, r] of rmws) {
    if (key === r.store) {
      r.store.attrs.signed = r.signed;
      r.load.attrs.signed = r.signed;
      r.load.attrs[RMW_CELL_SIGN] = true;
      n++;
    }
  }
  return n;
}

const RMW_OPS: ReadonlySet<string> = new Set(['and', 'or', 'xor']);

/** The signednesses the own STATED entry declares for the integer pointees of the parameters an
 *  address is derived from (`u8 *` ⇒ false, `s8 *` ⇒ true): followed back through `add`, `sub` and
 *  block params (a loop's pointer, a pointer picked by a branch), so a parameter an address may be
 *  is never missed. A parameter with no stated list, or whose pointee is no integer (`void *`, a
 *  struct), adds nothing. */
function statedPointeeSigns(fn: Fn, self: FnProto | undefined, defs: ReturnType<typeof defOpMap>) {
  const declared = Array.isArray(self?.params) ? self.params : [];
  const entry = fn.blocks[0]?.params ?? [];
  const incoming = new Map<Value, Value[]>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.successors.forEach((s) =>
        s.args.forEach((v, i) => {
          const p = s.block.params[i];
          (incoming.get(p) ?? incoming.set(p, []).get(p)!).push(v);
        }),
      );
    }
  }
  const signOf = (t: string | undefined): boolean | undefined => {
    const u = t?.replace(/(?:\s*\b(?:const|volatile)\b)+\s*$/, '').trim();
    return u?.endsWith('*') && !u.includes('(') ? declaredSigned(u.slice(0, -1)) : undefined;
  };
  return (address: Value): Set<boolean> => {
    const signs = new Set<boolean>();
    const seen = new Set<Value>();
    const work = [address];
    for (let v = work.pop(); v !== undefined; v = work.pop()) {
      if (seen.has(v)) {
        continue;
      }
      seen.add(v);
      const at = entry.indexOf(v);
      if (at >= 0) {
        const sign = signOf(declared[at]);
        if (sign !== undefined) {
          signs.add(sign);
        }
        continue;
      }
      const d = defs.get(v);
      if (d?.opcode === 'add') {
        work.push(...d.operands);
      } else if (d?.opcode === 'sub') {
        work.push(d.operands[0]);
      } else if (d === undefined) {
        work.push(...(incoming.get(v) ?? []));
      }
    }
    return signs;
  };
}

/** The block params (not the entry's: those are the function's parameters) that nothing reads but
 *  a `ret` and the edges into other such params. */
function retOnlyParams(fn: Fn): Set<Value> {
  const read = new Set<Value>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode !== 'ret') {
        op.operands.forEach((v) => read.add(v));
      }
    }
  }
  const out = new Set(fn.blocks.slice(1).flatMap((b) => b.params.filter((p) => !read.has(p))));
  // an edge into a param that is not ret-only reads its argument: drop arguments until none moves
  for (let moved = true; moved;) {
    moved = false;
    for (const b of fn.blocks) {
      for (const op of b.ops) {
        for (const s of op.successors) {
          s.args.forEach((v, i) => {
            if (out.has(v) && !out.has(s.block.params[i])) {
              out.delete(v);
              moved = true;
            }
          });
        }
      }
    }
  }
  return out;
}
