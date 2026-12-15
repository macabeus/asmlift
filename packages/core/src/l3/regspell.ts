// asmlift L3 — the REGISTER-COPY respell variation, differ-ranked like the three before it (the fourth,
// after signedness / branch sense / walk-vs-index).
//
// A compiler's register allocation leaves SOURCE-visible footprints the coalescing structurer
// legitimately erases: a phi materialized as an unconditional copy plus an IN-PLACE update on
// one arm (`adds r1, r0, #0; …; adds r1, #255` — thumb's 2-operand add-immediate REQUIRES the
// in-place form for imm > 7), a big constant staged in its own register before use, a return
// value built in a register other than the one it was computed in. Whether the source spelled
// the coalesced or the copy-carrying form is genuinely ambiguous from asm — so BOTH are emitted
// as candidates and the objdiff score referees (measured: the copy-carrying spelling is
// byte-exact on kleod's MultiplyQ8/Q4 + ReciprocalQ8/Q4 and pokeemerald's MathUtil_Mul16,
// where the coalesced form scores 3–4).
//
// Three composable rewrites, all decline-over-approximate (a shape outside the template is left
// untouched; if nothing fires, no candidate is emitted). SCOPE (adversarially learned): R1 fires
// ONLY in the top-level statement list — under a loop the "downstream rename" is temporally
// unsound (the next iteration reads the phi var BEFORE the diamond; reproduced as a wrong
// candidate outscoring a correct sibling), and under any nesting the rename cannot see the
// enclosing continuation. R2 fires only on top-level assign/return statements. Fresh vars use
// the `w*` space (pipeline naming is a*/v*/t*, reindex reserves i*, the hoists p*), checked
// against hoist.ts `takenNames` — every declared, mentioned, assigned and CALLED name, so a minted
// local shadows neither a global nor a callee (`localMinter`).
//   R1 — diamond → copy + in-place update: `if (cmp(E, K0)) { v = E } else { v = E ⊕ K }` (either
//        arm order; E deep-equal and PURE — no calls/derefs/markers) becomes
//        `v = E; w = v; if (cmp'(w, K0)) { w = w ⊕ K }` with every LATER use of `v` renamed to
//        `w` (the phi variable split from the value variable — the machine's copy).
//   R2 — constant-expression staging: a const-only subtree (depth ≥ 1, e.g. `128 << 9`) used as
//        a bin operand materializes into its own fresh local first (`v = 128 << 9; … v / x …`) —
//        the register the compiler staged the constant in.
//   R3 — return assign-back: a non-var return expression lands in a fresh local first
//        (`r = E; return r`). Emitted as a SEPARATE result (with/without R3) when R1/R2 fired:
//        which tail the source spelled is itself ambiguous.
//
// Two more spellings of the same footprints live here, each its OWN candidate under its own token,
// because each is offered only on a target that declares the behavior that makes it worth a
// compile, where R1–R3 are offered everywhere:
//   `/bound-local` (`stageLoopBounds`) — R2's constant staging at one more site, a LOOP CONDITION,
//        for any constant operand (a bare literal included), on `buildsLocalBoundApart`.
//   `/argmul` (`copyParamIntoProduct`) — R1's copy-plus-in-place-update for a PARAMETER read by a
//        product, on `copiesParamIntoProduct`. `l3/argcopy.ts` copies a pointer parameter for a
//        region and stays apart: its obligation is region-shaped (see its header), this one's is a
//        single statement.
//
// THE VALUE-HOME FORK (docs/level-tower.md, the third fork). R2 and `/bound-local` answer, by
// substitution after `structure()`, the question `structure/analysis.ts` answers for a constant
// before it — whether its value lives in a named local — and that `/derived-home`, `/expr-home` and
// `/addr-home` answer as structure variations. The structure side would name the constant's IR def,
// putting a local wherever that def is read, and re-run `structure()` for every function holding
// such a constant; the respell pays one walk of a tree already structured, and reaches only the
// operand shapes it rewrites (a binary operand, a loop condition), which is every shape a row has
// asked for so far. A row needing the constant named at a use neither shape covers is the signal to
// take the structure variation.
import { IrType, T } from '../ir/types';
import {
  Expr,
  SFn,
  Stmt,
  exprEquals,
  mapExprChildren,
  mapStmtLists,
  renameInExpr,
  renameVariables,
  walkExprs,
} from './ast';
import { takenNames } from './hoist';
import { declaredTypes, exprCType } from './typing';

const exprEq = exprEquals;

/** PURE = re-evaluable and hoistable: vars, consts, arithmetic, casts. No calls (effects), no
 *  derefs (memory order), no markers. */
function isPure(e: Expr): boolean {
  switch (e.k) {
    case 'var':
    case 'const':
    case 'fconst':
      return true;
    case 'un':
    case 'cast':
      return isPure(e.e);
    case 'bin':
      return isPure(e.l) && isPure(e.r);
    default:
      return false;
  }
}

/** The phi split renames reads, steps and writes of the value variable and, as it always has, no
 *  address of it (ast.ts `RenameOptions`). */
const KEEP_ADDRESSES = { addresses: false } as const;

const FLIP: Record<string, string> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<', '==': '!=', '!=': '==' };

/** A const-only tree of depth ≥ 1 (`128 << 9`, `-(1 << 4)`) — the staged-constant shape. */
export function isConstExpr(e: Expr): boolean {
  switch (e.k) {
    case 'const':
      return true;
    case 'un':
      return isConstExpr(e.e);
    case 'bin':
      return isConstExpr(e.l) && isConstExpr(e.r);
    default:
      return false;
  }
}

/** The value of a constant-only expression, or null where it is not one (or uses an operator this
 *  does not fold). 32-bit wrapping, as the compilers fold it. `isConstExpr` asks the shape question
 *  for R2; this asks for the value, which `/bound-local` needs to read the compare's direction.
 *  (l3/ast.ts `constantValue` is the exact evaluator a byte offset or a count reads, which declines
 *  where this wraps: see its comment for why the two stay apart.)
 *  (unreduce.ts `foldConsts` is a narrower fold to an `Expr` over `+`, `*` and `<<`, kept where it is
 *  because widening it changes which starts unreduce relates.) */
function constValue(e: Expr): number | null {
  switch (e.k) {
    case 'const':
      return e.value | 0;
    case 'un': {
      const v = constValue(e.e);
      return v === null ? null : e.op === '-' ? -v | 0 : e.op === '~' ? ~v : null;
    }
    case 'bin': {
      const l = constValue(e.l);
      const r = constValue(e.r);
      if (l === null || r === null) {
        return null;
      }
      switch (e.op) {
        case '+':
          return (l + r) | 0;
        case '-':
          return (l - r) | 0;
        case '*':
          return Math.imul(l, r);
        case '<<':
          return r >= 0 && r < 32 ? l << r : null;
        case '|':
          return l | r;
        case '&':
          return l & r;
        case '^':
          return l ^ r;
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/** Fresh `w<n>` locals for `sfn`: `locals` is a copy of its locals each minted one is appended to,
 *  and `mint` collides with nothing `takenNames` reports nor with an earlier mint. */
function localMinter(sfn: SFn): { locals: SFn['locals']; mint: (type: IrType) => string } {
  const locals = [...sfn.locals];
  const taken = takenNames(sfn);
  let fresh = 0;
  const mint = (type: IrType): string => {
    let name = `w${fresh++}`;
    while (taken.has(name)) {
      name = `w${fresh++}`;
    }
    taken.add(name);
    locals.push({ name, type });
    return name;
  };
  return { locals, mint };
}

/** ONE R3 TAIL, NAMED BY WHAT IT DID rather than by where it landed in the list.
 *
 *  The tail is the assign-back before the `return`, and there are two spellings of it: reuse R1's
 *  now-dead value var, or take a fresh one. R1 may not have fired, in which case there is no dead
 *  var and only the fresh spelling exists — so the tails are a 1- OR 2-element list and the SECOND
 *  spelling is not at a fixed index.
 *
 *  This field exists because the caller names these, and a candidate's variations are the instrument
 *  every census in this repo reads (a `bench diff` FIELD). Index a `['/regcopy', '/regcopy-ret',
 *  '/regcopy-ret-fresh']` table by POSITION instead and an R1-less function publishes its fresh
 *  tail as `/regcopy-ret` — the dead-var-reuse name on the spelling that has no dead var to reuse
 *  — and a census over the token `/regcopy-ret-fresh` then censuses nothing wherever R1 declines,
 *  which is most of the corpus. */
export type RegcopyTail = 'none' | 'reuse' | 'fresh';

export interface RegcopySpelling {
  /** which R3 tail this result carries — `none` is the un-tailed base */
  tail: RegcopyTail;
  sfn: SFn;
}

interface Diamond {
  v: string;
  E: Expr;
  updArm: 'then' | 'else';
  upd: Expr;
  cond: Expr;
}
/** `if (cmp) { v = E } else { v = f(E) }` (or arms swapped), f = bin(E, const-ish). */
function matchDiamond(s: Extract<Stmt, { k: 'if' }>): Diamond | null {
  if (s.then.length !== 1 || s.else.length !== 1) {
    return null;
  }
  const a = s.then[0];
  const b = s.else[0];
  if (a.k !== 'assign' || b.k !== 'assign' || a.name !== b.name) {
    return null;
  }
  const isUpdOf = (upd: Expr, base: Expr): boolean =>
    upd.k === 'bin' && isPure(upd.r) && exprEq(upd.l, base) && isConstExpr(upd.r);
  if (isUpdOf(b.value, a.value)) {
    return { v: a.name, E: a.value, updArm: 'else', upd: b.value, cond: s.cond };
  }
  if (isUpdOf(a.value, b.value)) {
    return { v: a.name, E: b.value, updArm: 'then', upd: a.value, cond: s.cond };
  }
  return null;
}
/** Does the cond's NON-E operand mention `v`? (The E side becomes the copy; the other side
 *  must be v-free or the hoisted assignment changes what it compares against.) */
function condOtherMentions(cond: Expr, E: Expr, v: string): boolean {
  if (cond.k !== 'bin') {
    return false;
  }
  const other = exprEq(cond.l, E) ? cond.r : exprEq(cond.r, E) ? cond.l : null;
  const mentions = (e: Expr): boolean => {
    if (e.k === 'var') {
      return e.name === v;
    }
    let hit = false;
    mapExprChildren(e, (c) => {
      hit = hit || mentions(c);
      return c;
    });
    return hit;
  };
  return other ? mentions(other) : false;
}
/** cond compares E against a pure operand → same comparison reading the named var.
 *  Both rebuilds below SPREAD the compare, so its `unsignedCmp` evidence (l3/ast.ts) rides along:
 *  the copy is declared at E's type, which keeps the compare's C meaning but not its asm meaning,
 *  and rank.ts's judgment of the finished tree (typing.ts `signedOverUnsignedCompare`) is what
 *  says whether `w0 >= a1` still compares the way the machine did. The negation keeps it too: the
 *  complement of an unsigned ordering is unsigned. */
function rewriteCond(cond: Expr, E: Expr, name: string): Expr | null {
  if (cond.k !== 'bin' || !(cond.op in FLIP)) {
    return null;
  }
  if (exprEq(cond.l, E) && isPure(cond.r)) {
    return { ...cond, l: { k: 'var', name } };
  }
  if (exprEq(cond.r, E) && isPure(cond.l)) {
    return { ...cond, r: { k: 'var', name } };
  }
  return null;
}
function flipCmp(cond: Expr): Expr | null {
  if (cond.k !== 'bin') {
    return null;
  }
  const op = FLIP[cond.op];
  return op ? { ...cond, op: op as Extract<Expr, { k: 'bin' }>['op'] } : null;
}
/** in `upd`, the occurrence of subtree E replaced by var `name` (E was just assigned to it). */
function renameSubexpr(e: Expr, E: Expr, name: string): Expr {
  if (exprEq(e, E)) {
    return { k: 'var', name };
  }
  return mapExprChildren(e, (c) => renameSubexpr(c, E, name));
}

/** Apply the register-copy re-spelling. Returns 0–3 results — the base, plus the R3 tail in each
 *  spelling that exists (reuse needs R1 to have fired, fresh always does) — and an EMPTY list when
 *  nothing fired. Pure — never mutates the input. */
export function registerishSpellings(sfn: SFn): RegcopySpelling[] {
  const { locals, mint: freshVar } = localMinter(sfn);
  const typeOf = (name: string): IrType => [...sfn.params, ...locals].find((x) => x.name === name)?.type ?? T.s(32);

  let fired = 0;
  // R1's value var — DEAD after the copy (every later read renamed to w), so R3 REUSES it for
  // the tail: gcc 2.9's allocator is sensitive to the live-name count, and a fresh tail var
  // scored 3 where the reused one scored 0 (measured on MultiplyQ8).
  let deadValueVar: string | null = null;

  // R1 over a statement list: rewrite the diamond and rename v→w in every LATER statement.
  const r1List = (stmts: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.k === 'if' && s.then.length === 1 && s.else.length === 1) {
        const m = matchDiamond(s);
        if (m) {
          const { v, E, updArm, upd, cond } = m;
          // GUARDS BEFORE ALLOCATION (a declined shape must leave no residue — the leaked
          // dead `w` even perturbed the live-name count this variation exists to reproduce):
          //   • E and the cond pure; the cond's non-E operand must NOT mention v (a clamp's
          //     `if (a < v)` would compare against the POST-assignment v — reproduced);
          //   • the copy w carries E's RENDERED type, not v's declared one (retyping a u32
          //     comparison signed flipped its sense — reproduced), PROMOTED: the update assigns
          //     back into w, and a narrow w would truncate what the update computed;
          //   • v not narrow, because then v's declaration IS the update's truncation, which a
          //     word-wide w would drop.
          const vType = typeOf(v);
          if (
            !isPure(E) ||
            !isPure(cond) ||
            condOtherMentions(cond, E, v) ||
            (vType.kind === 'int' && vType.width < 32)
          ) {
            out.push(s);
            continue;
          }
          const rendered = exprCType(E, declaredTypes({ ...sfn, locals })) ?? vType;
          const wType = rendered.kind === 'int' && rendered.width < 32 ? T.s(32) : rendered;
          const w = freshVar(wType);
          const condOnW = rewriteCond(cond, E, w);
          if (condOnW) {
            const flipped = updArm === 'else' ? flipCmp(condOnW) : condOnW;
            if (flipped) {
              out.push({ k: 'assign', name: v, value: E });
              out.push({ k: 'assign', name: w, value: { k: 'var', name: v } });
              out.push({
                k: 'if',
                cond: flipped,
                then: [
                  {
                    k: 'assign',
                    name: w,
                    value: renameInExpr(renameSubexpr(upd, E, v), new Map([[v, w]]), KEEP_ADDRESSES),
                  },
                ],
                else: [],
              });
              // every LATER statement reads the phi var under its new name
              const rest = renameVariables(stmts.slice(i + 1), new Map([[v, w]]), KEEP_ADDRESSES);
              out.push(...r1List(rest));
              fired++;
              deadValueVar = v;
              return out;
            }
          }
        }
      }
      out.push(s); // nested constructs are NOT rewritten — see the SCOPE note
    }
    return out;
  };

  // R2: stage const-expressions used as bin operands into fresh locals, at statement level.
  const r2Stmt = (s: Stmt): Stmt[] => {
    const staged: Stmt[] = [];
    const stage = (e: Expr): Expr => {
      if (e.k === 'bin') {
        const l = isConstExpr(e.l) && e.l.k !== 'const' ? materialize(e.l) : stage(e.l);
        const r = isConstExpr(e.r) && e.r.k !== 'const' ? materialize(e.r) : stage(e.r);
        return { ...e, l, r };
      }
      return mapExprChildren(e, stage);
    };
    const materialize = (e: Expr): Expr => {
      const name = freshVar(T.s(32));
      staged.push({ k: 'assign', name, value: e });
      fired++;
      return { k: 'var', name };
    };
    switch (s.k) {
      case 'return': {
        if (!s.value) {
          return [s];
        }
        const v = stage(s.value);
        return [...staged, { ...s, value: v }];
      }
      case 'assign': {
        const v = stage(s.value);
        return [...staged, { ...s, value: v }];
      }
      default:
        return [s];
    }
  };

  // pass 1: R1 (may rename downstream), then R2 statement-wise
  const afterR1 = r1List(sfn.body);
  const afterR2 = afterR1.flatMap(r2Stmt);
  if (!fired) {
    return [];
  }
  const base: SFn = { ...sfn, locals: [...locals], body: afterR2 };

  // R3 results: the tail assign-back — a non-var return lands in a local first. WHICH local is
  // itself allocator-ambiguous (gcc 2.9 wanted R1's dead value var — live-name-count sensitive;
  // another allocator may want the fresh one), so BOTH tails are emitted as candidates rather
  // than asserting one compiler's preference; the source dedupe collapses them when identical.
  const tails: RegcopySpelling[] = [];
  const last = base.body[base.body.length - 1];
  if (last?.k === 'return' && last.value !== undefined && last.value.k !== 'var') {
    // bound here rather than re-read inside `mk`: a PROPERTY's narrowing does not survive into a
    // closure, and re-asserting it is what the three casts this replaces were doing
    const retVal: Expr = last.value;
    const mk = (name: string): SFn => ({
      ...base,
      locals: [...locals],
      body: [
        ...base.body.slice(0, -1),
        { k: 'assign', name, value: retVal },
        { k: 'return', value: { k: 'var', name } },
      ],
    });
    if (deadValueVar) {
      tails.push({ tail: 'reuse', sfn: mk(deadValueVar) });
    }
    tails.push({ tail: 'fresh', sfn: mk(freshVar(T.s(32))) });
  }

  return [{ tail: 'none', sfn: base }, ...tails];
}

// ── `/bound-local`: a loop's constant bound held in a local assigned before the loop ──────────────
//
// agbcc canonicalizes a compare against a constant before register allocation (combine.c
// `simplify_comparison`): `x < C` becomes `x <= C - 1` and `x >= C` becomes `x > C - 1` for a
// positive C, so a literal bound never reaches the object as a strict compare. A strict compare
// against a constant in the asm therefore compared a REGISTER the source loaded the constant into:
// `n = 0x368; do { … } while (i < n);` compiles on agbcc to `mov r4, #0xda; lsl r4, #2; … cmp r1,
// r4; bcc`, while `while (i < 0x368)` compiles to `ldr r2, =0x367; … cmp r1, r2; bls` (sa3
// `GetSaveSectorChecksum`). The lift reads that compare as the literal again, so this writes the
// constant into a fresh local ahead of the loop and compares against the local. On MIPS (gcc 2.7.2,
// KMC gcc, IDO) the same pair compiles to `sltiu` against `li; sltu`, which the lift also erases,
// so there the strict compare is the shape both spellings print rather than evidence, and the
// candidate is a guess the differ referees (target.ts `buildsLocalBoundApart`).
//
// SCOPE (decline over approximate). The condition of a `while`, `do`-`while` or `for`, at any depth,
// whose top node is an ordering compare against a constant-only operand of value C > 1 in the strict
// orientation: `x < C` or `x >= C` (`C > x` and `C <= x` read the same way round). The local takes
// the type of the literal it replaces (`int`), or `unsigned int` where the compare was lowered
// from an unsigned one, so the compare keeps its signedness. A fused guard's test (never printed)
// is rewritten the same way so the contract reads the condition as the tree prints it. Declines
// (null) where no loop qualifies.
//
// SEMANTICS BY CONSTRUCTION: the local is assigned once, from a constant, immediately before the
// loop, and read nowhere but the loop's condition, so every evaluation of the condition reads the
// same value the literal had.
type Bin = Extract<Expr, { k: 'bin' }>;

/** The bound side of a loop condition a literal would have canonicalized away, or null. */
function strictBound(cond: Expr): { side: 'l' | 'r'; bound: Expr } | null {
  if (cond.k !== 'bin') {
    return null;
  }
  const holds = (bound: Expr, other: Expr): boolean => {
    const c = constValue(bound);
    return c !== null && constValue(other) === null && (cond.unsignedCmp ? c >>> 0 > 1 : c > 1);
  };
  if ((cond.op === '<' || cond.op === '>=') && holds(cond.r, cond.l)) {
    return { side: 'r', bound: cond.r };
  }
  if ((cond.op === '>' || cond.op === '<=') && holds(cond.l, cond.r)) {
    return { side: 'l', bound: cond.l };
  }
  return null;
}

export function stageLoopBounds(sfn: SFn): SFn | null {
  const { locals, mint } = localMinter(sfn);
  let staged = 0;
  const rewriteList = (list: Stmt[]): Stmt[] =>
    list.flatMap((s0): Stmt[] => {
      const s = mapStmtLists(s0, rewriteList);
      if (s.k !== 'while' && s.k !== 'dowhile' && s.k !== 'for') {
        return [s];
      }
      const hit = strictBound(s.cond);
      if (hit === null) {
        return [s];
      }
      const cond = s.cond as Bin;
      const name = mint(cond.unsignedCmp === true ? T.u(32) : T.s(32));
      const local: Expr = { k: 'var', name };
      const replaced: Bin = hit.side === 'r' ? { ...cond, r: local } : { ...cond, l: local };
      const guard =
        s.k !== 'dowhile' && s.fusedGuard !== undefined && exprEquals(s.fusedGuard.test, cond)
          ? { fusedGuard: { ...s.fusedGuard, test: replaced } }
          : {};
      staged++;
      return [
        { k: 'assign', name, value: hit.bound },
        { ...s, cond: replaced, ...guard },
      ];
    });
  const body = rewriteList(sfn.body);
  return staged === 0 ? null : { ...sfn, locals, body };
}

// ── `/argmul`: a product of a parameter built in a copy of that parameter ─────────────────────────
//
// `s32 v = x; v = v * y; return (s16)(v / (1 << s));` and `return (s16)(x * y / (1 << s));` are
// one program, and agbcc builds them as two objects: the copy keeps an `add r3, r1, #0` ahead of
// the parameter's sign extension and multiplies in place (`mul r3, r3, r2`), where the inline
// product extends the incoming register itself (pokeemerald MathUtil_Mul16Shift, whose source is
// `result = x; result *= y; result /= (1 << s);`). That is a REGISTER-ALLOCATION outcome, not a
// rewrite like combine's LT->LE, and agbcc does not reach it on every product: the pair differs
// where a second narrow parameter is extended beside the product (s16 or s8 operands with a u8
// shift, divisor or addend), and compiles to one object for s32 operands, for one narrow operand
// pair alone, for a constant right operand, and for `+`/`-` in place of `*`. Which one the source
// wrote is not in the lift and the allocator's answer is not predicted here, so this is a ranked
// candidate beside the inline spelling, like R1, and the differ referees. Measured on the
// MathUtil_Mul16Shift pair at each toolchain's canonical flags: IDO 7.1, gcc 2.7.2 (both builds) and
// mwcc build one object from it, so the variation is offered on agbcc only (`copiesParamIntoProduct`).
//
// SCOPE (decline over approximate). The TOP-LEVEL `assign` and `return` statements only. In each,
// the first product (`*`, in evaluation order) whose left operand is a parameter (or a cast of one)
// and whose right operand reads nothing but parameters and constants, through scalar nodes only,
// moves into a fresh local: `w = a; w = w * b;` ahead of the statement, which then reads `w`. Neither
// parameter may have its address taken anywhere in the function. Both operands must be integers of
// at most 32 bits in C: a product of `(s64)` operands (`(s32)(((s64)a * b) >> 16)`, pokeemerald
// MathUtil_Mul32) or of `long long` parameters is 64 bits wide, and no 32-bit local holds it. A
// product the statement evaluates only conditionally, in the right operand of `&&` or `||`, is
// not taken: staged ahead of the statement it would run on the path the left operand excluded
// (`c < 8 && a * (b >> c) > 3` would shift by `c` when `c >= 32`). Declines (null) where no
// statement qualifies.
//
// SEMANTICS BY CONSTRUCTION: the product reads only parameters no statement can write through a
// pointer, and constants, and the statement evaluates it on every path, so computing it one
// statement early reads the same values and evaluates nothing the statement did not; both operands
// promote to `int` or `unsigned int`, so the local is declared `unsigned int` where either operand
// is an unsigned word, and `int` otherwise, the type C gives the product, and `w * b` computes the
// product the inline spelling computed.
/** A parameter, read through scalar casts only. */
const paramLeaf = (e: Expr, params: ReadonlySet<string>): boolean =>
  e.k === 'var' ? params.has(e.name) : e.k === 'cast' ? paramLeaf(e.e, params) : false;

/** Reads nothing but parameters and integer constants, through scalar nodes only. */
const overParams = (e: Expr, params: ReadonlySet<string>): boolean => {
  switch (e.k) {
    case 'var':
      return params.has(e.name);
    case 'const':
      return true;
    case 'un':
      return e.op !== 'f-' && e.op !== 'fabs' && overParams(e.e, params);
    case 'cast':
      return overParams(e.e, params);
    case 'bin':
      return overParams(e.l, params) && overParams(e.r, params);
    default:
      return false;
  }
};

const unsignedWord = (t: IrType | undefined): boolean => t?.kind === 'int' && t.width === 32 && !t.signed;

/** An integer C promotes to `int` or `unsigned int`: no wider than a word. */
const wordOrNarrower = (t: IrType | undefined): boolean => t?.kind === 'int' && t.width <= 32;

export function copyParamIntoProduct(sfn: SFn): SFn | null {
  const addressed = new Set<string>();
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'addr') {
      addressed.add(e.name);
    }
  }
  const params = new Set(sfn.params.map((p) => p.name).filter((n) => !addressed.has(n)));
  if (params.size === 0) {
    return null;
  }
  const types = declaredTypes(sfn);
  const { locals, mint: freshVar } = localMinter(sfn);
  let fired = 0;
  const body = sfn.body.flatMap((s): Stmt[] => {
    if ((s.k !== 'assign' && s.k !== 'return') || s.value === undefined) {
      return [s];
    }
    let staged: Stmt[] | null = null;
    // the first qualifying product in evaluation order (left operands first), replaced once
    const visit = (e: Expr): Expr => {
      if (staged !== null) {
        return e;
      }
      if (e.k === 'bin' && (e.op === '&&' || e.op === '||')) {
        // the right operand runs only where the left one lets it: only the left is staged from
        return { ...e, l: visit(e.l) };
      }
      if (e.k === 'bin' && e.op === '*' && paramLeaf(e.l, params) && overParams(e.r, params)) {
        const lt = exprCType(e.l, types);
        const rt = exprCType(e.r, types);
        if (!wordOrNarrower(lt) || !wordOrNarrower(rt)) {
          // a 64-bit (or non-integer) product no word-wide local holds: declined whole, without
          // looking for a narrower product inside its operands
          return e;
        }
        const type = unsignedWord(lt) || unsignedWord(rt) ? T.u(32) : T.s(32);
        const name = freshVar(type);
        const w: Expr = { k: 'var', name };
        staged = [
          { k: 'assign', name, value: e.l },
          { k: 'assign', name, value: { ...e, l: w } },
        ];
        return w;
      }
      return mapExprChildren(e, visit);
    };
    const value = visit(s.value);
    if (staged === null) {
      return [s];
    }
    fired++;
    return [...(staged as Stmt[]), { ...s, value }];
  });
  return fired === 0 ? null : { ...sfn, locals, body };
}
