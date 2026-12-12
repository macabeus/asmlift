// L3 respell variation: a declared struct global's members read and written through a pointer
// local taken at entry, `struct S *p = &gS; … p->m …`, where the tree spells `gS.m`.
//
// THE COMPILER FACT. Both spellings reach the same cells through one `.word gS` pool load, and
// agbcc keeps statement order, so WHERE that load sits is the source's choice. Spelled `gS.m`, the
// address is loaded where the first access is; spelled through `p` assigned at the top of the
// body, agbcc loads it at entry into a callee-saved register and holds it across every call that
// follows. Compiled on pokeemerald:DoForcedMovement's own context: `struct PlayerAvatar *p =
// &gPlayerAvatar;` at entry with `p->flags` is byte-identical to the target, which loads
// `.word gPlayerAvatar` before its first call; the dot spelling, and the pointer assigned at its
// first use, both load it after that call. Which one the source wrote is per-function knowledge,
// so the dot spelling stays in the fan beside this one and the differ referees.
//
// WHY NOT `l3/basecse.ts`. That pass keys an `index` over a leaf base and mints the pointer type
// the access needs; it refuses an AGGREGATE base by design (its header), and a member access here
// is a `field` over the global's NAME, typed by the project's declaration rather than by the
// access. What this pass needs is the declaration — the map's tag and layout — which is a
// different input, not a wider gate.
//
// WHERE IT FIRES. Each global the tree reads or writes ONLY as `gS.m` (a `field` with `dot` over
// `var gS`), at two or more sites, whose address the lift's entry block loads before its first
// call, whose symbol-map entry is a struct with a layout, neither `volatile` nor `const` (the
// pointer would have to carry the qualifier, and dropping it changes what an access means), and
// every member those sites name is a plain integer of that layout: no bitfield, no array, no
// pointer member, a size of 1, 2 or 4 bytes with a stated signedness. A global mentioned any other
// way (`gS` bare, a struct copy, an assignment to the name) is left alone; `&gS` elsewhere is
// untouched and still names the same object.
//
// THE LOCAL'S TYPE IS SPELLED AS THE PROJECT DECLARES THE GLOBAL. Where a declaration context
// declares `gS`, the local is typed by that declaration as written (`ContextGlobals.objectTypes`,
// carried as the struct's `declared` spelling, which the printer prints in place of its tag): the
// map names an untagged `typedef struct {…} StageData;` by its typedef ALIAS, and `struct
// StageData *` under that context is a different, incomplete type, so every access through it is
// a compile error on gcc and C++ alike (sa3's `extern StageData gStageData;`). A context that
// declares `gS` as no struct (its spelling does not resolve through the typedefs to a struct or
// union, `structNamed`), or with a volatile byte, declines. With no context declaration, the map's tag
// is the one the declarations block defines the global by, so it stays.
//
// ONLY A GLOBAL THE ENTRY BLOCK LOADS BEFORE ITS FIRST CALL. A bound on the fan, read off the
// common case, not a compiler fact. Where `p` gets a register, agbcc compiles `p = &gS;` at the top
// to a `.word gS` load in the entry block, ahead of its first branch or call, and holds it there;
// every /structbase match loads the global so (pokeemerald:DoForcedMovement, synthetic:structbase).
// So the pass offers the pointer only for a global whose address the lift's entry block loads
// before that block's first call (`entryAddressOrder`); on agbcc a global loaded later is one the
// dot spelling already places. IDO reloads `&gS` after each call as its normal output, so there the
// pointer spelling can match with no such load; that case is left to `/raw-globals` too, which
// matches there. Under register pressure the premise fails: when `p` is left without a hard
// register, reload rematerializes `&gS` at each use, the entry block loads nothing, and the pointer
// spelling can still be byte-identical. That case is left to `/raw-globals`, whose map-less `u8 *`
// local spells the same placement without the gate (on an agbcc probe with four live call results
// across the uses, it matches where this pass is not offered).
//
// TWO SITES, NOT ONE. A bound on the fan, not a compiler fact. On a one-site probe (`p = &gS;
// r = probe(a); p->state = r;`) the map-less `/basefold` `u8 *` local spells the load at entry
// byte-identically, so the pointer would add readability there but no match.
//
// TWO OR MORE GLOBALS ARE TAKEN IN THE ORDER THE ENTRY BLOCK LOADS THEM. The pass exists because a
// pointer taken at entry is loaded in SOURCE STATEMENT ORDER, ahead of its first use, so its first
// use in the tree says nothing about where its init stood: `q = &gB; p = &gA;` loads `.word gB`
// first however the body goes on to read them, and the inits in the other order compile to the
// same loads swapped. The asm states that order — the `gaddr` loads of the lift's entry block
// (`entryAddressOrder`) — and the inits follow it.
//
// SEMANTICS BY CONSTRUCTION. `p` holds `&gS` from the first statement on and is never written
// again, so `p->m` names the cell `gS.m` named at every site, in the same order and with the same
// type: the local points at the global's own declared type, so `p->m` has the declared member's type.
import type { Fn } from '../ir/core';
import { T } from '../ir/types';
import type { IrType, StructField } from '../ir/types';
import { type ContextGlobals, structNamed } from '../proto-context';
import { type SymbolInfo, type SymbolStructField, structTag } from '../symbols';
import type { Expr, SFn, Stmt } from './ast';
import { exprChildren, mapExprChildren, mapFusedGuardTests, mapStmtExprs, stmtChildren, stmtExprs } from './ast';
import { nameAllocator } from './hoist';

/** The member's C type, where the layout states one this pass may type an access by: an integer
 *  of a stated width and signedness. A pointer member declines — `p->m` would be typed where
 *  `gS.m` is not, and pointer arithmetic on it would be legalized by that type. */
function memberType(f: SymbolStructField): IrType | null {
  if (f.bitWidth !== undefined || f.elemSize !== undefined || f.pointer || f.size === null) {
    return null;
  }
  return f.signed !== undefined && (f.size === 1 || f.size === 2 || f.size === 4) ? T.int(f.size * 8, f.signed) : null;
}

/** The spelling the context declares `g` by (`objectTypes`, qualifiers dropped), where the local
 *  may be typed by it; `null` where the context declares `g` some way a pointer local cannot carry
 *  (no struct, or a volatile byte); `undefined` where no context declares `g`, so the map's tag
 *  stands. A `const` object is the map's `const`, which the caller declines on. */
function contextSpelling(
  g: string,
  context: Pick<ContextGlobals, 'declared' | 'objectTypes' | 'structTypes' | 'volatiles'> | undefined,
): string | null | undefined {
  if (context === undefined || !context.declared.has(g)) {
    return undefined;
  }
  const spelling = context.objectTypes.get(g);
  if (spelling === undefined || context.volatiles.has(g)) {
    return null;
  }
  return structNamed(spelling, context) !== undefined ? spelling : null;
}

/** The globals whose address `fn`'s entry block loads before its first call, each once, in load
 *  order: the order the source took them in, where it took them at entry. Read off the LIFTED
 *  form, before any pass moves an op. */
export function entryAddressOrder(fn: Fn): string[] {
  const order = new Set<string>();
  for (const op of fn.blocks[0]?.ops ?? []) {
    if (op.opcode === 'call') {
      break;
    }
    if (op.opcode === 'gaddr' && typeof op.attrs.sym === 'string') {
      order.add(op.attrs.sym);
    }
  }
  return [...order];
}

export function hoistStructGlobals(
  sfn: SFn,
  info: (name: string) => SymbolInfo | undefined,
  context: Pick<ContextGlobals, 'declared' | 'objectTypes' | 'structTypes' | 'volatiles'> | undefined,
  entryOrder: readonly string[],
): SFn | null {
  const own = new Set([...sfn.params, ...sfn.locals].map((v) => v.name));
  const members = new Map<string, Set<string>>();
  const sites = new Map<string, number>();
  const other = new Set<string>();
  const visit = (e: Expr): void => {
    if (e.k === 'field' && e.dot === true && e.base.k === 'var') {
      const g = e.base.name;
      sites.set(g, (sites.get(g) ?? 0) + 1);
      members.set(g, (members.get(g) ?? new Set()).add(e.name));
      return;
    }
    if (e.k === 'var' || e.k === 'postincr') {
      other.add(e.name);
    }
    exprChildren(e).forEach(visit);
  };
  const walk = (stmts: readonly Stmt[]): void => {
    for (const s of stmts) {
      if (s.k === 'assign') {
        other.add(s.name);
      }
      stmtExprs(s).forEach(visit);
      if ((s.k === 'while' || s.k === 'for') && s.fusedGuard !== undefined) {
        visit(s.fusedGuard.test);
      }
      walk(stmtChildren(s));
    }
  };
  walk(sfn.body);

  const fresh = nameAllocator(sfn);
  const hoisted = new Map<string, string>();
  const locals: SFn['locals'] = [];
  const inits: Stmt[] = [];
  // In entry-block load order, and only the globals that block loads.
  for (const g of entryOrder) {
    const n = sites.get(g) ?? 0;
    const si = own.has(g) || other.has(g) || n < 2 ? undefined : info(g);
    if (si?.shape !== 'struct' || si.layout === undefined || si.volatile || si.const) {
      continue;
    }
    const declared = contextSpelling(g, context);
    if (declared === null) {
      continue;
    }
    const fields: StructField[] = [];
    for (const m of members.get(g)!) {
      const f = si.layout.find((x) => x.name === m);
      const type = f && memberType(f);
      if (!type) {
        fields.length = 0;
        break;
      }
      fields.push({ name: m, off: f!.offset, type });
    }
    if (fields.length === 0) {
      continue;
    }
    const tag = structTag(g, si);
    const p = fresh();
    hoisted.set(g, p);
    locals.push({
      name: p,
      type: T.ptr({
        kind: 'struct',
        name: tag,
        fields: fields.sort((a, b) => a.off - b.off),
        size: si.size,
        ...(declared !== undefined ? { declared } : {}),
      }),
    });
    inits.push({ k: 'assign', name: p, value: { k: 'addr', name: g } });
  }
  if (hoisted.size === 0) {
    return null;
  }
  const respell = (e: Expr): Expr => {
    if (e.k === 'field' && e.dot === true && e.base.k === 'var' && hoisted.has(e.base.name)) {
      const { dot: _dot, ...rest } = e;
      return { ...rest, base: { k: 'var', name: hoisted.get(e.base.name)! } };
    }
    return mapExprChildren(e, respell);
  };
  const body = sfn.body.map((s) => mapFusedGuardTests(mapStmtExprs(s, respell), respell));
  return { ...sfn, locals: [...sfn.locals, ...locals], body: [...inits, ...body] };
}
