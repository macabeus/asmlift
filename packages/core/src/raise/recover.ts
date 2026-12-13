// asmlift — L1→L2 type recovery (a constraint pass). Seeds signedness from op semantics
// (signed comparisons/divisions ⇒ signed operands), types memory-access bases as pointers,
// propagates pointer-ness across the SSA, then defaults the rest to s32. Emits recovered
// types onto the SSA values in place.
import { Fn, RETURNS_OBJECT, Value, defOpMap, movedValue } from '../ir/core';
import { IrType, T, scalarTypeForAccess, typeEquals } from '../ir/types';
import { storeSigned } from './storesign';

const SIGNED_CMP = new Set(['icmp_slt', 'icmp_sle', 'icmp_sgt', 'icmp_sge']);
const UNSIGNED_CMP = new Set(['icmp_ult', 'icmp_ule', 'icmp_ugt', 'icmp_uge']);
// Division/remainder carry signedness in the OPCODE (a hardware `div` vs `divu`), so they seed it
// onto their operands AND result — the reason the backend can pick signed `/` over unsigned operands.
const SIGNED_DIV = new Set(['sdiv', 'smod']);
const UNSIGNED_DIV = new Set(['udiv', 'umod']);

/** Type an as-yet-untyped value as an integer of its own width. Only `unknown`s: a value some
 *  earlier rule already typed keeps that answer, so the phases below compose without an order
 *  between the rules INSIDE one of them. */
function setInt(v: Value, signed: boolean): void {
  if (v.type.kind === 'unknown') {
    v.type = T.int(v.type.width, signed);
  }
}

/** The four phases, in the one order they are sound in: seed signedness from the opcodes that carry
 *  it, type the bases of memory accesses as pointers, propagate that pointer-ness across the SSA,
 *  then default whatever is left. Each is in place over `fn`, and each depends on the previous one
 *  having already refused to overwrite a type — the pointer phases must run BEFORE the s32 default
 *  or a loop-carried pointer is flattened to an integer. */
export function recoverTypes(fn: Fn): void {
  seedSignednessFromOpcodes(fn);
  typeDerefBases(fn);
  propagatePointers(fn);
  defaultUnknowns(fn);
}

/** PHASE 1 — signedness from op semantics: the operands of a signed comparison are signed integers,
 *  a comparison's result is a bool, and a division carries its signedness in the OPCODE. */
function seedSignednessFromOpcodes(fn: Fn): void {
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (SIGNED_CMP.has(op.opcode)) {
        op.operands.forEach((o) => setInt(o, true));
      }
      if (UNSIGNED_CMP.has(op.opcode)) {
        op.operands.forEach((o) => setInt(o, false));
      } // sltu ⇒ u32 operands
      if (op.opcode.startsWith('icmp')) {
        op.results.forEach((r) => (r.type = T.u(32)));
      } // bool
      // The register (2-operand) division form seeds operand+result signedness; the immediate form
      // (`sdiv X {imm=…}`, 1 operand) is always the signed strength-reduced divisor.
      if (SIGNED_DIV.has(op.opcode)) {
        op.operands.forEach((o) => setInt(o, true));
        op.results.forEach((r) => setInt(r, true));
      }
      if (UNSIGNED_DIV.has(op.opcode)) {
        op.operands.forEach((o) => setInt(o, false));
        op.results.forEach((r) => setInt(r, false));
      }
      // A rotate is a bitwise permutation, so its value operand and result are unsigned. This is
      // now a TYPE fact only: the C idiom's logical shift is stated on the node (structure.ts
      // spells the idiom with `>>>`, and the C backend supplies whatever cast that needs), so the
      // spelling no longer depends on this seeding to round-trip. Kept because it is true, and
      // because it keeps the rotated value from rendering as a signed operand elsewhere. The
      // rotate AMOUNT (operand 1, register form) keeps its own signedness.
      if (op.opcode === 'rotr' || op.opcode === 'rotl') {
        setInt(op.operands[0], false);
        op.results.forEach((r) => setInt(r, false));
      }
    }
  }
}

/** PHASE 2 — a value used as the base of a memory access is a pointer; its pointee type comes from
 *  the access width (and, for loads, signedness). This must run before the s32 default so the base
 *  is typed `T *` rather than being flattened to a plain integer. Both the constant-offset forms
 *  (load/store, width) and the variable-index forms (aload/astore, elemSize) type their base
 *  operand[0]; only the scale attribute differs. */
function typeDerefBases(fn: Fn): void {
  const moved = floatPointees(fn);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      let width: number, signed: boolean;
      switch (op.opcode) {
        case 'load':
          width = op.attrs.width as number;
          signed = op.attrs.signed as boolean;
          break;
        case 'store':
          width = op.attrs.width as number;
          signed = storeSigned(op, width);
          break;
        case 'aload':
          width = op.attrs.elemSize as number;
          signed = op.attrs.signed as boolean;
          break;
        case 'astore':
          width = op.attrs.elemSize as number;
          signed = storeSigned(op, width);
          break;
        default:
          continue;
      }
      const base = op.operands[0];
      if (base.type.kind === 'unknown') {
        base.type = T.ptr(moved.get(base) ?? scalarTypeForAccess(width, signed));
      }
    }
  }
}

/** The FLOAT a base points at, for each base every access of which moves that one float: the
 *  result of a float `load`/`aload`, the value of a float `store`/`astore` (frontend/fpu.ts
 *  `fpMemoryOp` mints them `f32`/`f64`). Such a base is typed `float *`, so the access reads the
 *  float it moves rather than an integer of its width (`*(s32 *)p` converts it). A base that moves
 *  an integer at one offset and a float at another is two members, which raise/structs.ts types
 *  before this runs (an integer beside a float is no array there). One still untyped here that also
 *  moves an integer, or floats of both precisions — a cell moved both ways — has no one pointee: it
 *  keeps the width's integer, and ir/verify.ts `verifyFloatAccess` refuses its float access through
 *  it. The array forms count as any other access: a base a runtime index reaches whose every
 *  element moves one float (`aload`/`astore`) is that float's pointer, and verify admits the element
 *  (`verifyFloatElement`). */
function floatPointees(fn: Fn): Map<Value, IrType> {
  const seen = new Map<Value, IrType | null>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const value = movedValue(op);
      if (value === undefined) {
        continue;
      }
      const base = op.operands[0];
      const prior = seen.get(base);
      const t = value.type.kind === 'float' && value.type.width !== null ? value.type : null;
      seen.set(base, prior === undefined ? t : prior !== null && t !== null && typeEquals(prior, t) ? t : null);
    }
  }
  const out = new Map<Value, IrType>();
  for (const [base, t] of seen) {
    if (t !== null) {
      out.set(base, t);
    }
  }
  return out;
}

// PHASE 3 is `propagatePointers` (below, with its own note). Phase 2 types only the DIRECT base of
// a dereference; a loop-carried pointer reaches its dereference through a block-arg phi (its
// incoming `a0`) and a `p = p + stride` walk, so those values stay `unknown` and phase 4 would
// spell them `int` — an `int→int*` assignment mwcc/agbcc REJECT (gcc warns).

/** PHASE 4 — default every still-unknown value to SIGNED, at its own width. Signedness is a
 *  COMPILER default (agbcc/IDO/GCC all take plain `int` as the integer default), not a hardware
 *  fact, and it is applied uniformly. The WIDTH is not a default at all: it is what the value was
 *  built at, and a 64-bit value retyped `s32` here would be silently truncated by the first pass
 *  that believed the type. `setInt` above already defaults this way. */
function defaultUnknowns(fn: Fn): void {
  const settle = (v: { type: IrType }) => {
    if (v.type.kind === 'unknown') {
      v.type = T.int(v.type.width, true);
    }
  };
  for (const b of fn.blocks) {
    for (const p of b.params) {
      settle(p);
    }
    for (const op of b.ops) {
      for (const r of op.results) {
        settle(r);
      }
    }
  }
}

// Union-find pointer propagation (see the call site). Unions (1) each successor arg with the block param
// it binds (the phi/copy identity) and (2) an `add`/`sub` result with its non-constant operand when the
// other operand is a constant (a pointer ± an integer offset stays the same pointer type). Then, for each
// class with EXACTLY ONE distinct pointee and NO conflicting int-typed member, every `unknown` member of
// the class is typed with that pointee. Conservative on conflict: a genuinely ambiguous value (used as
// both pointer and integer, or with two pointee widths) is left for the s32 default — sound, never a
// mistype. Types only; changes no op, so it cannot alter compiled bytes except to fix the `int→ptr` form.
//
// Domain assumption (edge type 1): in WELL-TYPED compiler output a block-arg phi merges values of ONE
// type, so a pointer's phi has only pointer incoming args — propagating the pointee across it is exact.
// Genuinely type-punned asm (one register aliasing a pointer and an integer across a merge) has no
// byte-exact C anyway; the `hasInt` conflict guard blocks the common form, and the residual is ill-typed
// input, not a miscompile of well-typed code.
function propagatePointers(fn: Fn): void {
  const parent = new Map<Value, Value>();
  const find = (v: Value): Value => {
    if (!parent.has(v)) {
      parent.set(v, v);
      return v;
    }
    let r = v;
    while (parent.get(r)! !== r) {
      r = parent.get(r)!;
    }
    for (let c = v; parent.get(c)! !== r;) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const union = (a: Value, b: Value) => {
    parent.set(find(a), find(b));
  };

  const defs = defOpMap(fn);
  const isConst = (v: Value) => defs.get(v)?.opcode === 'const';
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const s of op.successors) {
        const n = Math.min(s.args.length, s.block.params.length);
        for (let i = 0; i < n; i++) {
          union(s.args[i], s.block.params[i]);
        }
      }
      if ((op.opcode === 'add' || op.opcode === 'sub') && op.results.length === 1 && op.operands.length === 2) {
        const [x, y] = op.operands;
        const xc = isConst(x),
          yc = isConst(y);
        if (xc !== yc) {
          union(op.results[0], xc ? y : x);
        } // exactly one const ⇒ pointer ± offset
        // A `base + index` add (two non-constant operands) is NOT unioned: base and index are not
        // reliably distinguishable here. Attempting it mis-typed the INDEX as the pointer whenever
        // the true base was itself int-seeded by a pointer comparison (`if (p < lim)` → `sltu`/`cmplw`
        // seeds the base `int`, the index stays `unknown`) — silent-wrong pointer-scaled C. Recovering
        // `add(base,index)` bases needs a stronger base/index discriminator; deferred rather than
        // risk a miscompile.
      }
    }
  }

  // Per class: the distinct pointees seen, and whether any member is a definite integer (a conflict).
  const info = new Map<Value, { pointees: IrType[]; hasInt: boolean }>();
  for (const v of parent.keys()) {
    const root = find(v);
    let e = info.get(root);
    if (!e) {
      e = { pointees: [], hasInt: false };
      info.set(root, e);
    }
    if (v.type.kind === 'ptr' && !e.pointees.some((t) => typeEquals(t, v.type))) {
      e.pointees.push(v.type);
    }
    if (v.type.kind === 'int') {
      e.hasInt = true;
    }
  }
  for (const v of parent.keys()) {
    if (v.type.kind !== 'unknown') {
      continue;
    }
    const e = info.get(find(v))!;
    if (e.pointees.length === 1 && !e.hasInt) {
      v.type = e.pointees[0];
    }
  }
}

/** The recovered return type: `void` when EVERY `ret` is operand-less, otherwise the type of the
 *  first value any `ret` carries. */
export function returnType(fn: Fn): IrType {
  // VOID needs EVERY exit to agree. A function can have several `ret`s, and a frontend decides
  // per block whether the return register holds anything — so an operand-less FIRST `ret` beside a
  // valued second one is a real shape (MIPS/PPC compute it per block). Answering `void` off the
  // first would declare void over a body the structurer still emits `return expr;` in, which is
  // ill-formed C and a signature that contradicts its own body.
  const rets = fn.blocks.map((b) => b.ops[b.ops.length - 1]).filter((t) => t?.opcode === 'ret');
  if (rets.length > 0 && rets.every((t) => t!.operands.length === 0)) {
    // NO operand is not "unknown type", it is NO VALUE. Every frontend already says it the same
    // way: MIPS/PPC emit an operand-less `ret` when the return register has no reaching
    // definition, and Thumb when the epilogue branches THROUGH that register (`bx r0`, where r0
    // is the return address and so cannot also be a value). Defaulting to `s32` produced a
    // non-void signature over a body with no `return` value — C's implicit-int function that
    // falls off its end — contradicting the project's own prototype and keeping otherwise-dead
    // computation alive to feed a return that never happens.
    return T.void();
  }
  for (const b of fn.blocks) {
    const term = b.ops[b.ops.length - 1];
    if (term?.opcode === 'ret' && term.operands.length > 0) {
      const v = term.operands[0];
      // the function's own struct return object, handed back whole (ir/core.ts `RETURNS_OBJECT`)
      if (term.attrs[RETURNS_OBJECT] === true && v.type.kind === 'ptr') {
        return v.type.to;
      }
      // a struct a call returned by value, handed back whole (frontend/register-struct-call.ts)
      if (v.type.kind === 'struct') {
        return v.type;
      }
      // A NARROW value in the return register does not make the DECLARED return type narrow: the
      // register is a word, and the value's width says how it was COMPUTED, not what the header
      // spelled. The two readings compile alike through agbcc and do NOT through mwcc —
      // `s8 f(s8 x) { return x; }` drops the `extsb` that `s32 f(s8 x) { return x; }` keeps and the
      // target has (synthetic `sextb`/`tos8`).
      //
      // The widening lands on `s32`, the same fallback an untyped return takes, rather than on the
      // value's own signedness: a `zext` states what the ARGUMENT was declared as, which is no
      // evidence about the header's return type — and `u32 f(u8 x){return x;}` and its `s32` twin
      // are one `lsl/lsr/bx lr` through agbcc either way. A narrowed PARAMETER
      // (raise/paramwidth.ts) is the only value that reaches here narrow: no frontend types a
      // load's result below a word.
      return v.type.kind === 'unknown' || (v.type.kind === 'int' && v.type.width < 32) ? T.s(32) : v.type;
    }
  }
  return T.s(32);
}
