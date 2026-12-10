// L3 respell variation: a loop's constant bound held in a local assigned before the loop.
//
// GCC canonicalizes a compare against a constant before register allocation (agbcc combine.c
// `simplify_comparison`): `x < C` becomes `x <= C - 1` and `x >= C` becomes `x > C - 1` for a
// positive C, so a literal bound never reaches the object as a strict compare. A strict compare
// against a constant in the asm therefore compared a REGISTER the source loaded the constant into:
// `n = 0x368; do { … } while (i < n);` compiles on agbcc to `mov r4, #0xda; lsl r4, #2; … cmp r1,
// r4; bcc`, while `while (i < 0x368)` compiles to `ldr r2, =0x367; … cmp r1, r2; bls` (sa3
// `GetSaveSectorChecksum`). The lift reads that compare as the literal again, so this writes the
// constant into a fresh local ahead of the loop and compares against the local.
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
import { T } from '../ir/types';
import type { Expr, SFn, Stmt } from './ast';
import { exprEquals, mapStmtLists } from './ast';

type Bin = Extract<Expr, { k: 'bin' }>;

/** The value of a constant-only expression, or null where it is not one (or uses an operator this
 *  does not fold). 32-bit wrapping, as the compilers fold it. */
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
  const locals = [...sfn.locals];
  const taken = new Set([...sfn.params, ...sfn.locals].map((x) => x.name));
  let fresh = 0;
  const freshVar = (unsigned: boolean): string => {
    let name = `w${fresh++}`;
    while (taken.has(name)) {
      name = `w${fresh++}`;
    }
    taken.add(name);
    locals.push({ name, type: unsigned ? T.u(32) : T.s(32) });
    return name;
  };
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
      const name = freshVar(cond.unsignedCmp === true);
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
