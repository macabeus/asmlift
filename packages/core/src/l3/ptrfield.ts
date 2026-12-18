// L3 respell variation: declare a recovered WORD field a POINTER (`void *field_4;` rather than
// `s32 field_4;`), and cast at each read.
//
// raise/structs.ts recovers a field's type from the ACCESS WIDTH alone — a 4-byte load is `s32`,
// because that is all a load says. On a 32-bit target `void *` fits the same evidence exactly:
// the two spellings load the same word with the same instruction, so the asm cannot referee them
// and the struct recovery's own byte-neutrality note applies to the field TYPE as much as to the
// `->field_N` vs `[idx]` question it was written about.
//
// IT IS NOT NEUTRAL TO THE COMPILER, which is the whole reason to spell it. A pointer and an `s32`
// are different alias sets, so under strict aliasing the loop optimizer may hoist a pointer field's
// load past an `s32`-typed store it must otherwise keep behind — and on synthetic:dmaptrsrc that
// hoist is the difference between a byte-exact match and a 35-point diff, once the accumulator is
// un-reduced back into the loop (that row's fan: `/vol-store/unreduce/ptr-field` 0,
// `/vol-store/unreduce` 35). Which side matches is per-field knowledge nothing in the asm
// carries, so both are enumerated and the differ referees.
//
// WHERE THE FLAG IS, because two readers have now looked for `-fstrict-aliasing` in the benchmark's
// agbcc line and not found it: it is not there, and it does not need to be. `-O2` turns it on
// (gcc 2.9 sets `flag_strict_aliasing` from `optimize >= 2`), which is why the CITATION is a
// behaviour rather than a flag. Verified in BOTH directions on this row's own shape, objects
// compared byte-for-byte:
//     `void *` field, harness flags        → the field load is HOISTED above the loop label
//     `s32`    field, harness flags        → it STAYS in the loop body
//     `void *` field, + -fno-strict-aliasing → byte-IDENTICAL to the `s32` build
//     `s32`    field, + -fstrict-aliasing    → byte-IDENTICAL to itself (the flag was already on)
// So adding the flag proves nothing and REMOVING it proves everything, which is the direction a
// reader checking this note should take. The stores the load is hoisted past are the loop's own
// `*(volatile s32 *)0x040000D4/D8/DC` device writes — `volatile` restricts what may be done with
// THOSE accesses and does not merge their type into the pointer's alias set.
//
// SEMANTICS ARE PRESERVED BY CONSTRUCTION on a target whose pointers are 32 bits — WHILE NO STORE
// OF ANOTHER ALIAS SET REACHES THE FIELD'S BYTES: the declaration changes, and every read is
// wrapped in a cast back to the field's own recovered integer type, so each use computes the same
// value it did. The cast keeps the VALUE, not the read's alias set: the load is still of a pointer
// type, which is the very freedom this variation exists to give agbcc, and which it uses to read
// stale past an integer store to the same bytes. Two such stores are knowable from the tree, and
// each has a gate. Over a local array the body IS that store: the frame audit licenses a wider
// runtime index into those bytes as one integer type (frontend/frame-objects.ts `indexedWidth`),
// so `over-local-storage` refuses a field selected out of one. And once a local's address has LEFT
// the function (a call argument, a stored or returned value) while the function writes local
// storage, a pointer it obtains from anywhere but its params or a fixed address may be that same
// address handed back (`k(buf); p = get(); x = p->a; buf[i] = v;`), so `frame-escaped` refuses a
// field read through one. Past those, a store the asm shows is tied to the field's bytes only by
// the caller's or a global's aliasing, which the tree cannot see — which spelling the original had
// is then what the differ referees, and it is the only referee there.
//
// THE 32-BIT ASSUMPTION IS ASSERTED, NOT CHECKED — there is no pointer-width field on
// TargetDescription to check it against, and the
// assumption is already tower-wide (`l3/typing.ts`'s `ptrElemBytes` returns 4 for any pointee). On
// a 64-bit target this variation would change a struct's LAYOUT rather than only its spelling, so the
// width field is what that target's first row must add, and this note is where to start.
//
// IT FLIPS EVERY ADMITTED FIELD AT ONCE, and its own paragraph above says the knowledge is
// PER-FIELD — so the subset enumeration `l3/volatileptr.ts` does for exactly this reason
// (`volatileSubsetCandidates`, capped at three locals) is the shape this variation will eventually
// want. It is not built yet because nothing demands it: swept over 834 corpus trees, the variation
// fires on 42, and 34 of those have a single admitted field. The six 2-field trees and the two
// 4-field ones (`sa3:sa2__sub_8083504` flips Struct0.field_8/12 and Struct2.field_8/12 together)
// are where 1 of 3 and 1 of 15 non-empty subsets is reachable. A row that needs one of the missing
// subsets is what earns the enumeration — and it will cost candidates, which is why "it might
// help" is not enough.
//
// GATE (PTR_FIELD_GATES, read once per field): the field's recovered type must be a 32-bit
// integer; it must never be a store LVALUE (the write side would need a cast on the value, which
// is a second question); it must never stand as the BASE of another access (a field the tree
// already dereferences is one the recovery typed from its own use, not from a width); and it must
// never be selected out of a local array's bytes (`over-local-storage`, the caveat above); and
// while a written local's address has escaped, it must be read through a param or a fixed address
// (`frame-escaped`, the same caveat). Nothing qualifying ⇒ decline (null).
//
// SCOPE, because both of this table's blind spots look exactly like a gate refusing. First, THERE
// IS NO PAD RULE, deliberately: `plan` builds a ctx only for fields the tree ACCESSES, so "a field
// nothing reaches" cannot arise — and a rule for it reads as one, then answers for the 78 corpus
// WRITE-ONLY fields that `written` owns. Second, a field whose
// BASE TYPE does not resolve is dropped by `plan` before any gate reads it — 151 of the corpus's
// 820 field nodes, on 20 trees, all of them `[map]` configurations (kleod:CheckTileCollisionVertical,
// FreeAllDecompBuffers, TransformSingleEntityToScreen and ConfigureEntityBehavior among them).
// Declining there is right; being unable to say which of the two happened is the defect.
import { type IrType, T } from '../ir/types';
import {
  type Expr,
  type SFn,
  type Stmt,
  type StructType,
  assignsIn,
  mapExprChildren,
  mapStmtExprs,
  mentionedName,
  stmtChildren,
  taintOverAssigns,
  walkExprs,
} from './ast';
import { type Gate, firstRejection } from './gates';
import { localAddresses, localStorageEscapesWritten, nameStorage } from './storage';
import { declaredTypes, exprCType } from './typing';

/** One recovered field as the gates read it — built only for fields the tree accesses. */
interface FieldCtx {
  /** the recovered type is a 32-bit integer — the width a pointer also fits */
  word: boolean;
  written: boolean;
  /** the field's value stands as the base of an `index` or another `field` */
  dereferenced: boolean;
  /** some access to the field selects it out of a local array's bytes */
  overLocalStorage: boolean;
  /** some access reads the field through a pointer that is neither a param nor a fixed address */
  obtainedPointer: boolean;
  /** a local's address leaves the function, and the function writes local storage */
  frameEscaped: boolean;
}

export const PTR_FIELD_GATES: readonly Gate<FieldCtx>[] = [
  {
    id: 'not-word',
    why: 'only a word-wide field fits a pointer as well as it fits an integer',
    sound: true,
    guardedBy: 'ptrfield.test.ts: a halfword field declines',
    rejects: (c) => !c.word,
  },
  {
    id: 'written',
    why: 'the write side needs a cast on the stored value, which is a separate question',
    sound: true,
    guardedBy: 'ptrfield.test.ts: a field the tree stores through declines',
    rejects: (c) => c.written,
  },
  {
    id: 'dereferenced',
    why: 'a field the tree already dereferences was typed from its use, not from a width',
    sound: true,
    guardedBy: 'ptrfield.test.ts: a field standing as an access base declines',
    rejects: (c) => c.dereferenced,
  },
  {
    id: 'over-local-storage',
    why:
      "a local array's bytes are typed by the frame audit, which licenses a wider runtime index only " +
      'while every access of one width is one integer type; a pointer field over them is an alias ' +
      'set of its own, and agbcc at -O2 reads it stale past an integer store to the same bytes',
    sound: true,
    guardedBy: 'ptrfield.test.ts: a field selected out of a local array declines',
    rejects: (c) => c.overLocalStorage,
  },
  {
    id: 'frame-escaped',
    why:
      "once a written local's address has left the function, a pointer it obtains later may be that " +
      'address handed back, and a pointer field read through it is then read stale past the integer ' +
      'store to the same bytes',
    sound: true,
    guardedBy: 'ptrfield.test.ts: a field read through a re-obtained pointer after a frame address escaped declines',
    rejects: (c) => c.frameEscaped && c.obtainedPointer,
  },
];

/** the struct a `field` node selects from, or null */
function structOf(base: Expr, vt: ReturnType<typeof declaredTypes>): Extract<IrType, { kind: 'struct' }> | null {
  const t = exprCType(base, vt);
  const st = t?.kind === 'ptr' ? t.to : t;
  return st?.kind === 'struct' ? st : null;
}

/** `<struct>.<field>` as one key — two structs may both carry a `field_4`. */
const keyOf = (structName: string, field: string): string => `${structName}.${field}`;

/** The fields PTR_FIELD_GATES admits, keyed by struct and name, each with the integer type its
 *  reads cast back to. */
function plan(sfn: SFn): Map<string, IrType> {
  const vt = declaredTypes(sfn);
  const storage = localStorageNames(sfn);
  const frameEscaped = localStorageEscapesWritten(sfn);
  const fixed = fixedPointer(sfn);
  const { accessAddress } = localAddresses(sfn);
  const seen = new Map<string, FieldCtx & { type: IrType }>();
  const note = (base: Expr, name: string, edit: (c: FieldCtx) => void): void => {
    const st = structOf(base, vt);
    const declared = st?.fields.find((f) => f.name === name)?.type;
    if (st === null || declared === undefined) {
      return;
    }
    const key = keyOf(st.name, name);
    const cur = seen.get(key) ?? {
      word: declared.kind === 'int' && declared.width === 32,
      written: false,
      dereferenced: false,
      overLocalStorage: false,
      obtainedPointer: false,
      frameEscaped,
      type: declared,
    };
    edit(cur);
    seen.set(key, cur);
  };
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'field') {
      note(e.base, e.name, (c) => {
        if (reachesStorage(e.base, storage)) {
          c.overLocalStorage = true;
        }
        if (!fixed(accessAddress(e))) {
          c.obtainedPointer = true;
        }
      });
    }
    // a field standing as an access base is one the recovery typed from its own use
    const inner = e.k === 'index' ? e.base : e.k === 'field' ? e.base : null;
    if (inner?.k === 'field') {
      note(inner.base, inner.name, (c) => (c.dereferenced = true));
    }
    // `--p->f` writes the field as a store to it does (l3/preincr.ts)
    if (e.k === 'cellupdate' && e.lv.k === 'field') {
      const lv = e.lv;
      note(lv.base, lv.name, (c) => (c.written = true));
    }
  }
  for (const s of stores(sfn.body)) {
    if (s.lval.k === 'field') {
      note(s.lval.base, s.lval.name, (c) => (c.written = true));
    }
  }
  const out = new Map<string, IrType>();
  for (const [key, ctx] of seen) {
    if (firstRejection(PTR_FIELD_GATES, ctx) === null) {
      out.set(key, ctx.type);
    }
  }
  return out;
}

/** The locals whose value is a LOCAL OBJECT'S ADDRESS: every local array (the bytes the frame
 *  audit typed — `u8 sp0[n]`), then every local assigned an expression that reaches one, or a
 *  local's address, to a fixpoint (`p0 = (s32 *)sp0;` carries the bytes into `p0`). Over-wide by
 *  design: a local holding `sp0[i]` (a value read OUT of the bytes) is swept in too, which only
 *  ever refuses a variation. */
function localStorageNames(sfn: SFn): { names: Set<string>; locals: Set<string> } {
  const locals = new Set(sfn.locals.map((l) => l.name));
  const names = taintOverAssigns(
    assignsIn(sfn.body),
    sfn.locals.filter((l) => l.type.kind === 'array').map((l) => l.name),
    (a, names) => locals.has(a.name) && reachesStorage(a.value, { names, locals }),
  );
  return { names, locals };
}

/** Does the expression hold a pointer the function did not OBTAIN — one no escaped frame address
 *  can come back through? A constant address, a global's address, or a param nothing assigns (the
 *  caller's value, which predates this frame), under casts and offsets. Anything else — a local, a
 *  call's result, a value loaded from memory — may be the frame. */
function fixedPointer(sfn: SFn): (e: Expr) => boolean {
  const storage = nameStorage(sfn);
  const assigned = new Set(assignsIn(sfn.body).map((a) => a.name));
  const fixed = (e: Expr): boolean => {
    switch (e.k) {
      case 'const':
        return true;
      case 'addr':
        return storage.get(e.name) !== 'local' && storage.get(e.name) !== 'param';
      case 'var':
        return storage.get(e.name) === 'param' && !assigned.has(e.name);
      case 'cast':
        return fixed(e.e);
      // An offset from a fixed pointer stays in the object it points into, but the tree does not
      // say which operand is the pointer: in `p + off` with `p = get()` and `off` a param, the
      // param is the fixed side and `p` may be the frame. So every operand must be fixed.
      case 'bin':
        return (e.op === '+' || e.op === '-') && fixed(e.l) && fixed(e.r);
      default:
        return false;
    }
  };
  return fixed;
}

/** does the expression name local storage, or take a local's address? */
function reachesStorage(
  e: Expr,
  storage: { readonly names: ReadonlySet<string>; readonly locals: ReadonlySet<string> },
): boolean {
  return [...walkExprs([{ k: 'exprstmt', value: e }])].some((x) => {
    const n = mentionedName(x);
    return n !== undefined && (storage.names.has(n) || (x.k === 'addr' && storage.locals.has(n)));
  });
}

/** Every `store` in the tree. ORDER-FREE by construction, which is what lets it use the shared
 *  `stmtChildren` (a switch's default sits at `defaultAt`, not last): its one caller only sets
 *  `written` on entries the preceding `walkExprs` pass already created — `note` builds an entry
 *  from the DECLARED field type, a function of the key alone, so this loop mints no key. */
function* stores(body: readonly Stmt[]): Generator<Extract<Stmt, { k: 'store' }>> {
  for (const s of body) {
    if (s.k === 'store') {
      yield s;
    }
    yield* stores(stmtChildren(s));
  }
}

/** The `/ptr-field` candidate, or null when no field qualifies. Read-only: returns a fresh SFn.
 *
 *  The struct type appears TWICE in a tree — inline in each `(struct S *)` cast and again in
 *  `SFn.structs`, which is what a backend prints — so both are re-typed here. Letting them drift
 *  would print a declaration the expressions' own types contradict. */
export function pointerFields(sfn: SFn): SFn | null {
  const admitted = plan(sfn);
  if (admitted.size === 0) {
    return null;
  }
  const flipStruct = <S extends { name: string; fields: { name: string; type: IrType }[] }>(st: S): S => ({
    ...st,
    fields: st.fields.map((f) => (admitted.has(keyOf(st.name, f.name)) ? { ...f, type: T.ptr(T.void()) } : f)),
  });
  const flip = (t: IrType): IrType => {
    switch (t.kind) {
      case 'struct':
        return flipStruct(t);
      case 'ptr':
        return T.ptr(flip(t.to));
      case 'array':
        return T.array(flip(t.elem), t.count);
      default:
        return t;
    }
  };
  const vt = declaredTypes(sfn);
  const sub = (e: Expr): Expr => {
    if (e.k === 'field') {
      const st = structOf(e.base, vt);
      const back = st === null ? undefined : admitted.get(keyOf(st.name, e.name));
      const inner = mapExprChildren(e, sub);
      return back === undefined ? inner : { k: 'cast', to: back, e: inner };
    }
    const m = mapExprChildren(e, sub);
    return m.k === 'cast' ? { ...m, to: flip(m.to) } : m;
  };
  return {
    ...sfn,
    params: sfn.params.map((p) => ({ ...p, type: flip(p.type) })),
    locals: sfn.locals.map((l) => ({ ...l, type: flip(l.type) })),
    ...(sfn.globals ? { globals: sfn.globals.map((g) => ({ ...g, type: flip(g.type) })) } : {}),
    ...(sfn.structs ? { structs: sfn.structs.map((s): StructType => flipStruct(s)) } : {}),
    // `mapStmtExprs` already recurses into nested statement lists, so ONE call per top-level
    // statement rewrites the whole subtree — a second walk over its children would apply `sub`
    // twice and cast each read back to an integer twice over.
    body: sfn.body.map((s) => mapStmtExprs(s, sub)),
  };
}
