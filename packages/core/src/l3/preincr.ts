// L3 pre-respell variation `/preincr`: a read-modify-write of a memory cell whose new value the next
// statement uses, spelled as the cell update the source wrote inside that use.
//
//     v0 = g[i].a;                        v0 = g[i].a - 1;
//     g[i].a = v0 - 1;           or       g[i].a = v0;              →   if (--g[i].a == 255) …
//     if ((u8)(v0 - 1) == 255) …          if ((u8)v0 == 255) …
//
// The structurer reads the asm's load, add and store as three statements, because that is what they
// are. A source that wrote `--m` in the test is one program with them, and NOT one tree to every
// compiler. Compiled, each shape three ways (`if (--LV == K)`, `LV--; if (LV == K)`, and the temp
// spelling above) at each toolchain's canonical flags, 21 shapes: a u8, s8 and u16 member of a
// struct-array element, a member through a pointer, u8/s8/u16/s32 globals, a struct global's member,
// a frame local whose address escapes, two updates in one function, `x = --m` and `return --m`.
//   - agbcc: the cell update is the statement spelling on 15 of 17, and differs from both where a
//     constant register is shared — two updates, the second on another element: in
//     `kleod:sub_0801DE44` the first test's `(new & 0xff) == 255` keeps 0xff in a register and the
//     second test's `== 0` ANDs with it (`and r0, r4`), where the statement spelling shifts
//     (`lsl r0, #24`). Both cell updates, nothing else changed, compile .text-byte-identical.
//   - gcc 2.7.2 and KMC gcc: a third object on 12 and 7 shapes (a u16 member `== 0`, two updates).
//   - mwcc: a third object on 8 to 10 shapes (an s8 member `== -1`, `x = --m`, two updates).
//   - IDO 7.1: the statement spelling on all 21.
// Not uniform on agbcc, gcc 2.7.2, KMC gcc or mwcc — on each it is a new object on some shapes and
// an existing spelling's on others — so it is a RANKED candidate beside the structured tree, never a
// default. On IDO 7.1 it is never new: it stands in for the statement spelling, which the default
// tree, printing the asm's temp, does not offer (`synthetic:sw_jtholeif:ido7.1` matches by it).
//
// KNOWN GAP: a scalar global or a register local is updated by an `assign`, not a `store`
// (`gH = v0 + -1`), and a site inside a loop is refused (`outside-loops`), so neither is folded.
// The scalar gap HAS a measured cost: on agbcc `extern s8 gB; if (--gB == -1) f1();` compiles to
// `ldrb`, as do `gB--; if (gB == -1)` and `(gB -= 1) == -1`, and the default temp spelling to
// `mov r1, #0; ldrsb` — no candidate matches. (On the u8 and u16 scalar probes, agbcc and gcc 2.7.2,
// the temp spelling compiled identical to the cell update.) Closing it is a node over any lvalue,
// and a global written inside an expression is a write every pass that reads a global's writes off
// its `assign` statements would have to be taught; no row earns that yet. In a loop agbcc does tell
// the two apart (a timer `if (--g[i].t != 0) continue;`), and no row isolates what that costs.
//
// THE SPELLING IS `--lv` OR `(lv -= k)`, NEVER `(lv = lv - k)`: the two compound forms compiled alike
// on all seven toolchains, and the plain assignment expression did not — IDO 7.1 builds it
// differently from `--m` on 6 of 10 shapes, mwcc on 1 or 2.
//
// A PRE-RESPELL VARIATION, so the whole respell set derives from the folded tree: the row that earns
// it, `kleod:sub_0801DE44`, wins with `/inlineconst` on top of the folded tree. The node it builds
// writes memory inside an expression, which every pass consults through `exprHasEffect`, as it
// consults a call (l3/ast.ts `cellupdate`).
//
// SEMANTICS, BY THE GATES. The fold evaluates the cell's address once where the tree evaluated it
// twice, moves the read and the write into the use, and drops the local. Each of those is the same
// program only under one of PREINCR_GATES, and each refusal declines that site, never the tree:
//   - the address reads no memory and has no effect, so evaluating it once reads what twice did, and
//     no statement between the read and the use sets a name the address reads, or the local;
//   - the local is read by the store and by the one use and nowhere else, so nothing needs it;
//   - the local is a 32-bit integer, so it held the cell's value whole and `v - 1` is its sum;
//   - the cell is an integer the tree types, and the use reads it back at the cell's own width and
//     sign — `(T)(v - 1)`, `(v - 1) & mask` for an unsigned narrow cell, or the bare sum of a word
//     declared like the local — which is the value `--lv` has (C89 3.3.16: the type of its operand);
//     or it tests a narrow cell's new value against zero as a lift writes that, `(v - 1) << (32 - w)`
//     under an `==`/`!=` with 0, which holds when the low `w` bits are zero and so when `--lv` is 0;
//   - the use is an `if` test, an assignment to a local or a `return`, reached through no `&&`/`||`,
//     so the update runs exactly once, as the two statements did;
//   - nothing else in that statement reads memory, calls or names a local whose address is taken,
//     so no access the update now sits beside can see the cell between the two (C89 3.3: one
//     write between sequence points, and no other read of the object);
//   - the cell is reached through no `volatile` the tree spells (a qualified cast, a pointer local to
//     volatile data). The asm the fold reads makes ONE read of the cell (the temp it then updates),
//     and how often `--vol == K` reads it is the compiler's: compiled at canonical flags over
//     `extern volatile struct { u8 a, b; } gSa[]` with `if (--gSa[i].a == 0)`, agbcc makes 3 byte
//     loads (the read, a dead re-read before the store, a read back after it), gcc 2.7.2 and KMC
//     gcc 2 (the read and the read back), IDO 7.1 and mwcc 1. So the gcc family would add device
//     reads, and the refusal is conservative on IDO 7.1 and mwcc, where it loses nothing measured.
//     A per-compiler count (a `compilerBehaviors` entry) would admit those two; no row earns it.
//     A cell volatile by its DECLARATION alone, spelled bare (`gV[i]` under a map or context that
//     qualifies `gV`), shows no qualifier here: the effect count refuses that one, counting the
//     node's cell as read at least twice (contracts.ts). A respell
//     of the folded tree that would ADD the qualifier — `/volatile` over the pointer local the cell
//     is addressed through — runs after this gate and outside the effect count, so that variation
//     vetoes the local itself (l3/volatileptr.ts).
//   - the site sits in no loop: a loop's moved-store model (contracts.ts `movedWrite`, l3/pollpin.ts)
//     reads the writes of `store` statements, and this one is inside an expression. A reach limit,
//     not a semantic one: teaching those two the node's write is what would lift it.
// The statements that may stand between the read, the store and the use are QUIET: an assignment to
// a register local (one whose address nothing takes) from registers and literals alone, which no
// access to memory can see. They stay where they were, ahead of the use; the update moves past them.
import {
  type Expr,
  type SFn,
  type Stmt,
  exprChildren,
  exprEquals,
  exprHasEffect,
  exprReadsVolatile,
  fieldSpellsDot,
  mapExprChildren,
  walkExprs,
} from './ast';
import { type Gate, firstRejection } from './gates';
import { localMentions, readsOf } from './mentions';
import { declaredTypes, exprCType } from './typing';

/** What the gates judge at one site. */
export interface PreIncrSite {
  /** the cell's address reads memory, calls, updates or names a volatile or address-taken local */
  readonly addressReads: boolean;
  /** a statement between the read and the use sets a name the address reads, or the local */
  readonly addressMoves: boolean;
  /** the local is assigned elsewhere, read anywhere but the store and the use, or address-taken */
  readonly valueElsewhere: boolean;
  /** the local is not a 32-bit integer, or is a frame slot or volatile */
  readonly valueNarrow: boolean;
  /** the use reads the sum at a width or sign other than the cell's, or the cell's C type is no
   *  integer of the access's width, which leaves the value of the update unknown */
  readonly useNotNewValue: boolean;
  /** the use is no `if` test, assignment to a local or `return`, or a `&&`/`||` stands above it */
  readonly useNotOnce: boolean;
  /** the rest of the use statement reads memory, has an effect or names an address-taken local */
  readonly useTouchesMore: boolean;
  /** the cell is reached through a `volatile` qualifier the tree spells */
  readonly cellVolatile: boolean;
  /** the site is inside a loop */
  readonly inLoop: boolean;
}

/** When a read-modify-write and its use are folded into a cell update. The argument is the file's. */
export const PREINCR_GATES: readonly Gate<PreIncrSite>[] = [
  {
    id: 'address-reads-nothing',
    why: 'the address is evaluated once where it was evaluated twice',
    sound: true,
    guardedBy: 'preincr.test.ts: an address that reads memory is not folded',
    rejects: (s) => s.addressReads,
  },
  {
    id: 'address-unchanged',
    why: 'nothing between the read and the store may change the address or the value read',
    sound: true,
    guardedBy: 'preincr.test.ts: a statement between that sets a name of the address is not folded',
    rejects: (s) => s.addressMoves,
  },
  {
    id: 'value-used-once',
    why: 'the local is dropped, so the store and the one use must be all it does',
    sound: true,
    guardedBy: 'preincr.test.ts: a local read again later is not folded',
    rejects: (s) => s.valueElsewhere,
  },
  {
    id: 'value-holds-the-cell',
    why: 'only a word-wide local holds the whole cell and its sum',
    sound: true,
    guardedBy: 'preincr.test.ts: a local narrower than a word is not folded',
    rejects: (s) => s.valueNarrow,
  },
  {
    id: 'use-reads-new-value',
    why: 'the use must read the stored value back at the width and sign of a cell whose type is known',
    sound: true,
    guardedBy: [
      'preincr.test.ts: a use at another width or sign is not folded',
      'preincr.test.ts: a mask that is not the cell width is not folded',
      'preincr.test.ts: a shift that is not the cell width, or tested other than against zero, is not folded',
      'preincr.test.ts: a cell of unknown type is not folded',
    ],
    rejects: (s) => s.useNotNewValue,
  },
  {
    id: 'use-runs-once',
    why: 'the update must run exactly once, where the two statements ran',
    sound: true,
    guardedBy: [
      'preincr.test.ts: a use under a short-circuit operator is not folded',
      'preincr.test.ts: an assignment of the new value to a global is not folded',
    ],
    rejects: (s) => s.useNotOnce,
  },
  {
    id: 'use-touches-nothing-else',
    why: 'nothing else in the statement may see the cell between its read and write',
    sound: true,
    guardedBy: 'preincr.test.ts: a use beside a memory read is not folded',
    rejects: (s) => s.useTouchesMore,
  },
  {
    id: 'cell-not-volatile',
    why: 'agbcc and both gcc 2.7.2 builds read a volatile cell more than once for `--lv`, the asm once',
    sound: true,
    guardedBy: 'preincr.test.ts: a cell under a volatile cast is not folded',
    rejects: (s) => s.cellVolatile,
  },
  {
    id: 'outside-loops',
    why: 'a loop judges the writes it may move by its statements, and this one sits in an expression',
    sound: true,
    guardedBy: 'preincr.test.ts: a site inside a loop is not folded',
    rejects: (s) => s.inLoop,
  },
];

type Access = Extract<Expr, { k: 'index' } | { k: 'field' }>;
type Assign = Extract<Stmt, { k: 'assign' }>;
const isAccess = (e: Expr): e is Access => e.k === 'index' || e.k === 'field';

/** The operands an access's address is computed from: an element's base and subscripts, a pointer
 *  member's base, through the members and elements a dot member selects from. */
function addressOperands(e: Access): Expr[] {
  if (e.k === 'field') {
    return fieldSpellsDot(e) && isAccess(e.base) ? addressOperands(e.base) : [e.base];
  }
  return [e.base, ...(e.lead ?? []), e.idx];
}

/** Reads memory, has an effect, or steps something: an access, a call, a marker or an update. */
const touches = (e: Expr): boolean => isAccess(e) || exprHasEffect(e) || exprChildren(e).some(touches);

/** `v + k` / `v - k` over the local `v` and a literal, as the signed step it adds, or null. */
function stepOf(e: Expr, v: string): number | null {
  if (e.k !== 'bin' || (e.op !== '+' && e.op !== '-') || e.l.k !== 'var' || e.l.name !== v || e.r.k !== 'const') {
    return null;
  }
  const by = e.op === '+' ? e.r.value : -e.r.value;
  return Number.isInteger(by) && by !== 0 ? by : null;
}

/** `LV + k` / `LV - k` over an access and a literal: the access and the step, or null. */
function cellStep(e: Expr): { lv: Access; by: number } | null {
  if (e.k !== 'bin' || (e.op !== '+' && e.op !== '-') || !isAccess(e.l) || e.r.k !== 'const') {
    return null;
  }
  const by = e.op === '+' ? e.r.value : -e.r.value;
  return Number.isInteger(by) && by !== 0 ? { lv: e.l, by } : null;
}

/** The two statements of a read-modify-write at `list[i]`: the local, the cell, the step, and the
 *  expression in the use that is the new value before any narrowing (`v + k`, or `v` itself when the
 *  local already holds the sum); the QUIET statements standing between the read, the store and the
 *  use (a register local set from registers and literals — the structurer places a constant's
 *  materialization where the asm made it, `v1 = 0` between the `sub` and the `strb`), and the use,
 *  at `end`. Null when `list[i]` starts no such pair. */
function rmwAt(
  list: readonly Stmt[],
  i: number,
  quiet: (s: Stmt, v: string) => s is Assign,
): {
  v: string;
  lv: Access;
  by: number;
  sum: (e: Expr) => boolean;
  between: Assign[];
  use: Stmt | undefined;
  end: number;
} | null {
  const a = list[i];
  if (a?.k !== 'assign') {
    return null;
  }
  const v = a.name;
  // the QUIET statements from `at` on, and the index of the first statement after them
  const past = (at: number): { between: Assign[]; next: number } => {
    const between: Assign[] = [];
    let next = at;
    for (let s = list[next]; s !== undefined && quiet(s, v); s = list[++next]) {
      between.push(s);
    }
    return { between, next };
  };
  const toStore = past(i + 1);
  const b = list[toStore.next];
  if (b?.k !== 'store' || !isAccess(b.lval)) {
    return null;
  }
  const toUse = past(toStore.next + 1);
  const rest = { between: [...toStore.between, ...toUse.between], use: list[toUse.next], end: toUse.next };
  // `v = LV; LV = v ± k;` — the use reads `v ± k`
  if (isAccess(a.value) && exprEquals(a.value, b.lval)) {
    const by = stepOf(b.value, v);
    if (by === null) {
      return null;
    }
    return { v, lv: a.value, by, sum: (e) => stepOf(e, v) === by, ...rest };
  }
  // `v = LV ± k; LV = v;` — the use reads `v`
  const cs = cellStep(a.value);
  if (cs !== null && exprEquals(cs.lv, b.lval) && b.value.k === 'var' && b.value.name === v) {
    return { v, lv: cs.lv, by: cs.by, sum: (e) => e.k === 'var' && e.name === v, ...rest };
  }
  return null;
}

type Narrowing = { cast: Extract<Expr, { k: 'cast' }> } | { mask: number } | { shift: number } | null;

/** The node in `e` that reads the sum and how it narrows it: `(T)sum`, `sum & mask` (either
 *  operand order), `sum << n` or the bare sum, with the operators standing above it. Null when the
 *  sum is not read in `e` exactly once. */
function useIn(e: Expr, isSum: (x: Expr) => boolean): { node: Expr; narrow: Narrowing; above: Expr[] } | null {
  const found: { node: Expr; narrow: Narrowing; above: Expr[] }[] = [];
  const visit = (x: Expr, above: Expr[]): void => {
    if (x.k === 'cast' && isSum(x.e)) {
      found.push({ node: x, narrow: { cast: x }, above });
      return;
    }
    if (x.k === 'bin' && x.op === '&') {
      const m = isSum(x.l) ? x.r : isSum(x.r) ? x.l : null;
      if (m?.k === 'const') {
        found.push({ node: x, narrow: { mask: m.value }, above });
        return;
      }
    }
    if (x.k === 'bin' && x.op === '<<' && isSum(x.l) && x.r.k === 'const') {
      found.push({ node: x, narrow: { shift: x.r.value }, above });
      return;
    }
    if (isSum(x)) {
      found.push({ node: x, narrow: null, above });
      return;
    }
    exprChildren(x).forEach((c) => visit(c, [...above, x]));
  };
  visit(e, []);
  return found.length === 1 ? found[0] : null;
}

/** `node` is an operand of an `==` or `!=` whose other operand is the literal 0, the operator that
 *  stands right above it. `(sum << (32 - w)) == 0` is how a lift writes a narrow cell's new value
 *  tested against zero (agbcc's `lsl r0, #16` and the flags): it holds exactly when the low `w`
 *  bits are zero, which is when the cell's new value, of either sign, is zero — so `--lv == 0`. */
function testsAgainstZero(node: Expr, above: readonly Expr[]): boolean {
  const p = above.at(-1);
  if (p?.k !== 'bin' || (p.op !== '==' && p.op !== '!=')) {
    return false;
  }
  const other = p.l === node ? p.r : p.r === node ? p.l : undefined;
  return other?.k === 'const' && other.value === 0;
}

/** `e` with the node `at` (by identity) replaced by `by`. */
const replaceNode = (e: Expr, at: Expr, by: Expr): Expr =>
  e === at ? by : mapExprChildren(e, (c) => replaceNode(c, at, by));

/** Every read-modify-write whose new value the next statement uses, folded into a cell update at
 *  that use, or null where none is (the variation's decline). */
export function foldPreIncrements(sfn: SFn, gates: readonly Gate<PreIncrSite>[] = PREINCR_GATES): SFn | null {
  const mentions = localMentions(sfn);
  const vt = declaredTypes(sfn);
  const locals = new Map(sfn.locals.map((l) => [l.name, l]));
  const ownNames = new Set([...sfn.params.map((p) => p.name), ...sfn.locals.map((l) => l.name)]);
  const addressTaken = new Set([...walkExprs(sfn.body)].flatMap((e) => (e.k === 'addr' ? [e.name] : [])));
  const volatileLocals = new Set(sfn.locals.filter((l) => l.volatile || l.pointeeVolatile).map((l) => l.name));
  const dropped = new Set<string>();

  /** A name the rest of a use may read: a parameter or local of this function whose address
   *  nothing takes and which is not volatile — a register, which no update of memory can reach. */
  const plainName = (n: string): boolean => ownNames.has(n) && !addressTaken.has(n) && !volatileLocals.has(n);
  const namesIn = (e: Expr): string[] => (e.k === 'var' ? [e.name] : exprChildren(e).flatMap(namesIn));
  /** A register local set from registers and literals other than the read-modify-write's own `v`:
   *  no access to memory can see it, and it is no use of the sum. */
  const quiet = (s: Stmt, v: string): s is Assign =>
    s.k === 'assign' &&
    plainName(s.name) &&
    !touches(s.value) &&
    namesIn(s.value).every((n) => n !== v && plainName(n));

  const rewrite = (list: readonly Stmt[], inLoop: boolean): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < list.length; i++) {
      const folded = foldAt(list, i, inLoop);
      if (folded !== null) {
        // an `if` use's arms hold sites of their own (`if (--a == 255) { …; if (--b == 0) … }`)
        out.push(...folded.between, descend(folded.use, inLoop));
        i = folded.end;
        continue;
      }
      out.push(descend(list[i], inLoop));
    }
    return out;
  };

  const foldAt = (
    list: readonly Stmt[],
    i: number,
    inLoop: boolean,
  ): { between: Assign[]; use: Stmt; end: number } | null => {
    const rmw = rmwAt(list, i, quiet);
    if (rmw === null || rmw.use === undefined) {
      return null;
    }
    const { v, lv, by, use, between } = rmw;
    const target = use.k === 'if' ? use.cond : use.k === 'assign' || use.k === 'return' ? use.value : undefined;
    const found = target === undefined ? null : useIn(target, rmw.sum);
    if (target === undefined || found === null) {
      return null;
    }
    const cell = exprCType(lv, vt);
    const local = locals.get(v);
    const m = mentions.get(v);
    const narrow = found.narrow;
    const cellInt = cell?.kind === 'int' && (lv.k !== 'index' || cell.width === lv.width * 8) ? cell : undefined;
    const newValue =
      cellInt !== undefined &&
      (narrow === null
        ? cellInt.width === 32 && local?.type.kind === 'int' && local.type.signed === cellInt.signed
        : 'cast' in narrow
          ? narrow.cast.to.kind === 'int' &&
            narrow.cast.to.width === cellInt.width &&
            narrow.cast.to.signed === cellInt.signed &&
            narrow.cast.volatile !== true
          : 'mask' in narrow
            ? !cellInt.signed && cellInt.width < 32 && narrow.mask === 2 ** cellInt.width - 1
            : cellInt.width < 32 && narrow.shift === 32 - cellInt.width && testsAgainstZero(found.node, found.above));
    const rest = replaceNode(target, found.node, { k: 'const', value: 0 });
    const refused = firstRejection(gates, {
      addressReads: addressOperands(lv).some(
        (x) => touches(x) || namesIn(x).some((n) => volatileLocals.has(n) || (ownNames.has(n) && addressTaken.has(n))),
      ),
      addressMoves: between.some((s) => s.name === v || namesIn(lv).includes(s.name)),
      valueElsewhere:
        m === undefined || m.assigns !== 1 || m.addrTaken !== 0 || readsOf(m) !== 2 || namesIn(lv).includes(v),
      valueNarrow:
        local === undefined ||
        local.type.kind !== 'int' ||
        local.type.width !== 32 ||
        local.frame !== undefined ||
        local.volatile === true,
      useNotNewValue: !newValue,
      useNotOnce:
        found.above.some((x) => x.k === 'bin' && (x.op === '&&' || x.op === '||')) ||
        (use.k === 'assign' && (!plainName(use.name) || namesIn(lv).includes(use.name))),
      useTouchesMore: touches(rest) || !namesIn(rest).every(plainName),
      cellVolatile: exprReadsVolatile(lv, sfn),
      inLoop,
    });
    if (refused !== null) {
      return null;
    }
    dropped.add(v);
    const value = replaceNode(target, found.node, { k: 'cellupdate', lv, by });
    return { between, use: use.k === 'if' ? { ...use, cond: value } : ({ ...use, value } as Stmt), end: rmw.end };
  };

  const descend = (s: Stmt, inLoop: boolean): Stmt => {
    switch (s.k) {
      case 'if':
        return { ...s, then: rewrite(s.then, inLoop), else: rewrite(s.else, inLoop) };
      case 'while':
      case 'dowhile':
      case 'for':
        return { ...s, body: rewrite(s.body, true) };
      case 'switch':
        return {
          ...s,
          cases: s.cases.map((c) => ({ ...c, body: rewrite(c.body, inLoop) })),
          ...(s.default ? { default: rewrite(s.default, inLoop) } : {}),
        };
      default:
        return s;
    }
  };

  const body = rewrite(sfn.body, false);
  if (dropped.size === 0) {
    return null;
  }
  return { ...sfn, body, locals: sfn.locals.filter((l) => !dropped.has(l.name)) };
}
