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
// THE ADDRESS MUST BE EXACTLY A WORD LOADED FROM THE OBJECT. The shapes read:
//   - `load [&g + K]`, where `g` is a declared function pointer and K is 0: `g(…)`;
//   - `load [&tbl + K]` and `load [&tbl + i*4 + K]`, where `tbl` is a declared array of function
//     pointers and the byte offset is a whole element inside it (`tbl[2](…)`, `tbl[i](…)`): the
//     index must be a multiple of the element size, since a source subscript always is one.
// Anything else answers nothing, and the call stays one nothing declares: a value merged at a join
// (one path may bring a pointer of another type), a load at a byte offset inside an element, an
// address computed by anything but adding a constant or a scaled index to the object's address. A
// member of a struct a pointer reaches (`p->fn(…)`) is not read: the pointer's own type would have to
// be proven first.
import type { Op, Value } from '../ir/core';
import type { ContextGlobals } from '../proto-context';
import type { DeclaredPointer } from './call-plan';

/** The bytes of one element of an array of function pointers: a pointer is a word on every target
 *  this reads. */
const POINTER_BYTES = 4;

/** The declared pointer the call through `address` calls, where the address is a word loaded from
 *  an object `context` declares as a function pointer or an array of them; undefined otherwise. */
export function declaredPointerOf(
  blocks: readonly { readonly ops: readonly Op[] }[],
  address: Value,
  context: Pick<ContextGlobals, 'functionPointers'> | undefined,
): DeclaredPointer | undefined {
  const pointers = context?.functionPointers;
  if (pointers === undefined || pointers.size === 0) {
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
  let indexed = false;
  let base = load.operands[0];
  for (let hops = 0; hops < 8; hops++) {
    const d = defs.get(base);
    if (d?.opcode === 'gaddr' && typeof d.attrs.sym === 'string') {
      const entry = pointers.get(d.attrs.sym);
      if (entry === undefined) {
        return undefined;
      }
      const { elements } = entry;
      // a single pointer is read whole at its own address; an array's element is a whole element
      // at or past its start, and before its end where both the extent and the offset are known
      const exact =
        elements === undefined
          ? off === 0 && !indexed
          : off % POINTER_BYTES === 0 && off >= 0 && (indexed || elements === null || off / POINTER_BYTES < elements);
      return exact ? { proto: entry.proto, spelling: entry.spelling } : undefined;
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
    // one scaled index, added to the object's address
    if (indexed) {
      return undefined;
    }
    const scaledA = wholeElements(a, defs, constant);
    const scaledB = wholeElements(b, defs, constant);
    if (scaledA === scaledB) {
      return undefined;
    }
    indexed = true;
    base = scaledB ? a : b;
  }
  return undefined;
}

/** Whether `v` is surely a multiple of the element size: a constant one, a shift left by at least
 *  log2 of it, a product with a constant multiple of it, or a mask keeping none of its low bits. */
function wholeElements(v: Value, defs: ReadonlyMap<Value, Op>, constant: (v: Value) => number | undefined): boolean {
  const d = defs.get(v);
  const k = constant(v);
  if (k !== undefined) {
    return k % POINTER_BYTES === 0;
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
      return typeof by === 'number' && by >= 2 && by < 32;
    }
    case 'mul':
      return (ky ?? kx) !== undefined && (ky ?? kx)! % POINTER_BYTES === 0;
    case 'and':
      return (ky ?? kx) !== undefined && ((ky ?? kx)! & (POINTER_BYTES - 1)) === 0;
    default:
      return false;
  }
}
