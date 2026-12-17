// asmlift — WHICH DECLARED POINTER A CALL THROUGH A REGISTER CALLS, read off the address's SSA
// provenance: the one place a frontend asks it (frontend/call-plan.ts `IndirectCallee.declared`).
//
// A call through a register names no callee, so no name's declaration states its arguments. The
// address it calls was loaded from somewhere, though, and where that somewhere is an object the
// context declares as a function pointer, or an array of them (proto-context.ts
// `ContextGlobals.functionPointers`), the word loaded is a pointer of that type, and the call is one
// to a function of that type: its arguments and return are what the type says, exactly as a named
// callee's declaration says them.
//
// THE ADDRESS MUST BE EXACTLY A WORD THE DECLARATION TYPES. The shapes read:
//   - `load [&g + K]`, where `g` is a declared function pointer and K is 0: `g(…)`;
//   - `load [&tbl + K]` and `load [&tbl + i*4 + K]`, where `tbl` is a declared array of function
//     pointers and the byte offset is a whole element inside it (`tbl[2](…)`, `tbl[i](…)`): the
//     index must be a multiple of the element size, since a source subscript always is one;
//   - the same at a function-pointer member's offset of a declared struct or union object, or of a
//     whole element of an array of them (`gS.fn(…)`, `gP[i].fn(…)`; proto-context.ts
//     `ContextGlobals.functionPointerMembers`), laid out on the target (aggregate.ts
//     `memberPathOffset`): the object's own declaration types the word, so no pointer needs proving;
//   - the value an argument register holds on entry, where the function's own declaration types that
//     parameter as a function pointer (`ContextGlobals.functionPointerTypes`) and every parameter up
//     to it is one word, and surely no struct-return pointer or `this` comes ahead of them, so that
//     the k-th one is in the k-th argument register: `cb(x)` in `void f(CB cb, int x)`.
// Anything else answers nothing, and the call stays one nothing declares: a value merged at a join
// (one path may bring a pointer of another type), a load at a byte offset inside an element, an
// address computed by anything but adding a constant or a scaled index to the object's address, a
// word two members of different types share (a union). A member of a struct a pointer reaches
// (`p->fn(…)`) is not read: the pointer's own type would have to be proven first.
import { aggregateSize, memberPathOffset } from '../aggregate';
import type { Op, Value } from '../ir/core';
import { type AggregateLayout, type FnProto, ownParamsComeFirst, paramClassOf } from '../proto';
import type { ContextGlobals } from '../proto-context';
import type { TargetDescription } from '../target';
import type { DeclaredPointer } from './call-plan';

/** The bytes of one element of an array of function pointers: a pointer is a word on every target
 *  this reads. */
const POINTER_BYTES = 4;

/** What of the context the reading asks. */
export type PointerContext = Pick<
  ContextGlobals,
  'functionPointers' | 'functionPointerMembers' | 'functionPointerTypes'
>;

/** The incoming argument registers, and the own declaration that types them: `own` only where it
 *  binds the body and may prove a reading (frontend/frontend.ts `OwnDeclaration.proves`), `name` the
 *  function's symbol, which says whether a `this` may come ahead of them. */
export interface EntryParams {
  readonly paramReg: ReadonlyMap<Value, string>;
  readonly own: FnProto | undefined;
  readonly name: string;
}

/** The declared pointer the call through `address` calls, where the address is a word loaded from
 *  where `context` declares one, or an incoming parameter the own declaration types as one;
 *  undefined otherwise. */
export function declaredPointerOf(
  blocks: readonly { readonly ops: readonly Op[] }[],
  address: Value,
  context: PointerContext | undefined,
  target: TargetDescription,
  entry?: EntryParams,
): DeclaredPointer | undefined {
  const param = entry?.paramReg.get(address);
  if (param !== undefined) {
    return entryPointer(param, entry!.name, entry!.own, context, target);
  }
  if ((context?.functionPointers?.size ?? 0) === 0 && (context?.functionPointerMembers?.size ?? 0) === 0) {
    return undefined;
  }
  const defs = new Map<Value, Op>();
  for (const b of blocks) {
    for (const op of b.ops) {
      for (const r of op.results) {
        defs.set(r, op);
      }
    }
  }
  const constant = (v: Value): number | undefined => {
    const d = defs.get(v);
    return d?.opcode === 'const' && typeof d.attrs.value === 'number' ? d.attrs.value : undefined;
  };
  const load = defs.get(address);
  if (load?.opcode !== 'load' || load.attrs.width !== POINTER_BYTES || typeof load.attrs.off !== 'number') {
    return undefined;
  }
  let off = load.attrs.off;
  let index: Value | undefined;
  let base = load.operands[0];
  for (let hops = 0; hops < 8; hops++) {
    const d = defs.get(base);
    if (d?.opcode === 'gaddr' && typeof d.attrs.sym === 'string') {
      const scaled = index;
      return declaredPointerAt(
        context,
        target,
        d.attrs.sym,
        off,
        scaled === undefined ? undefined : (stride) => wholeElements(scaled, stride, defs, constant),
      );
    }
    if (d?.opcode !== 'add') {
      return undefined;
    }
    const [a, b] = d.operands;
    const ka = constant(a);
    const kb = constant(b);
    if (kb !== undefined || ka !== undefined) {
      off += (kb ?? ka)!;
      base = kb !== undefined ? a : b;
      continue;
    }
    // one scaled index, added to the object's address: every element holding a pointer is a whole
    // number of words, so the index is told from the base by that, and judged by the stride below
    if (index !== undefined) {
      return undefined;
    }
    const scaledA = wholeElements(a, POINTER_BYTES, defs, constant);
    const scaledB = wholeElements(b, POINTER_BYTES, defs, constant);
    if (scaledA === scaledB) {
      return undefined;
    }
    index = scaledB ? b : a;
    base = scaledB ? a : b;
  }
  return undefined;
}

/** The declared pointer the word at byte `off` of the object `sym` is, where `context` declares one
 *  there: a whole function pointer, an element of an array of them, or a function-pointer member of
 *  a struct or union object or of an element of an array of them. `index`, where the offset also
 *  adds a register, says whether that register is a whole number of `stride`-byte elements. Undefined
 *  where none is, and where two that are differ (a union's members). The frontends' one lookup: the
 *  address's SSA provenance (`declaredPointerOf`) and a PowerPC load's relocation (frontend/ppc.ts
 *  `pointerAt`) read the same answer. */
export function declaredPointerAt(
  context: PointerContext | undefined,
  target: TargetDescription,
  sym: string,
  off: number,
  index?: (stride: number) => boolean,
): DeclaredPointer | undefined {
  const slots: { offset: number; stride: number; elements?: number | null; pointer: DeclaredPointer }[] = [];
  const whole = context?.functionPointers?.get(sym);
  if (whole !== undefined) {
    slots.push({ offset: 0, stride: POINTER_BYTES, elements: whole.elements, pointer: whole });
  }
  const held = context?.functionPointerMembers?.get(sym);
  if (held !== undefined) {
    const stride = held.elements === undefined ? 0 : aggregateStride(held.layout, target);
    for (const m of stride === undefined ? [] : held.members) {
      const offset = memberPathOffset(held.layout, m.path, target);
      if (offset !== undefined) {
        slots.push({ offset, stride: stride!, elements: held.elements, pointer: m });
      }
    }
  }
  const hits = slots.filter(({ offset, stride, elements }) => {
    const rel = off - offset;
    if (elements === undefined) {
      return rel === 0 && index === undefined;
    }
    return (
      rel >= 0 &&
      rel % stride === 0 &&
      (index !== undefined ? index(stride) : elements === null || rel / stride < elements)
    );
  });
  const [first] = hits;
  const agree = hits.every(
    (h) =>
      h.pointer.spelling === first.pointer.spelling &&
      JSON.stringify(h.pointer.proto) === JSON.stringify(first.pointer.proto),
  );
  return first === undefined || !agree ? undefined : { proto: first.pointer.proto, spelling: first.pointer.spelling };
}

/** The bytes one element of an array of `layout` takes on `target`, or undefined where it lays out
 *  no size. */
function aggregateStride(layout: AggregateLayout, target: TargetDescription): number | undefined {
  return aggregateSize(layout, target)?.size;
}

/** The pointer an incoming argument register `reg` holds, where `own` types the parameter it
 *  carries as a function pointer: the k-th argument register carries the k-th parameter where every
 *  parameter up to it is one word, and surely nothing takes a register ahead of them (`proto.ts`
 *  `ownParamsComeFirst`): neither a struct return's hidden pointer, a typedef'd return's included,
 *  nor the `this` a symbol `name` that may name a member is handed. */
function entryPointer(
  reg: string,
  name: string,
  own: FnProto | undefined,
  context: PointerContext | undefined,
  target: TargetDescription,
): DeclaredPointer | undefined {
  const params = own?.params;
  const k = target.argRegs.indexOf(reg);
  if (
    own === undefined ||
    !Array.isArray(params) ||
    own.variadicParams !== undefined ||
    !ownParamsComeFirst(name, own) ||
    k < 0 ||
    k >= params.length ||
    params.slice(0, k + 1).some((_, i) => paramClassOf(own, params, i) !== 'word')
  ) {
    return undefined;
  }
  const typed = context?.functionPointerTypes?.get(params[k]);
  return typed === undefined ? undefined : { proto: typed.proto, spelling: typed.spelling };
}

/** Whether `v` is surely a multiple of `stride`: a constant one, a shift left by enough bits, a
 *  product with a constant multiple of it, or, for a power of two, a mask keeping none of its low
 *  bits. */
function wholeElements(
  v: Value,
  stride: number,
  defs: ReadonlyMap<Value, Op>,
  constant: (v: Value) => number | undefined,
): boolean {
  const d = defs.get(v);
  const k = constant(v);
  if (k !== undefined) {
    return k % stride === 0;
  }
  if (d === undefined) {
    return false;
  }
  const [x, y] = d.operands;
  const ky = y === undefined ? undefined : constant(y);
  const kx = x === undefined ? undefined : constant(x);
  switch (d.opcode) {
    case 'shl': {
      // by an immediate (`imm`) or by a constant operand
      const by = d.operands.length === 1 ? d.attrs.imm : ky;
      return typeof by === 'number' && by >= 0 && by < 32 && 2 ** by % stride === 0;
    }
    case 'mul':
      return (ky ?? kx) !== undefined && (ky ?? kx)! % stride === 0;
    case 'and':
      return (stride & (stride - 1)) === 0 && (ky ?? kx) !== undefined && ((ky ?? kx)! & (stride - 1)) === 0;
    default:
      return false;
  }
}
