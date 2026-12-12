// L3 respell variation: a call's narrowed call argument written as its own statement first.
//
// `f((u8)a, (u8)g(x))` and `v = g(x); f((u8)a, (u8)v);` are one program when nothing else the
// outer call's arguments read can see `g` run: the inner call happens before the outer one either
// way, and its value reaches the argument through the same conversion. They are not one tree to
// agbcc. Compiled on pokeemerald:DrawListIndexNumber's own context, the nested spelling
// zero-extends `g`'s result right after the call and before `a`'s narrowing, while the split one
// narrows `a` first, which is the target's order; the split with a `u8` local read bare does NOT
// reproduce it, and with an `s32` or `u32` local it is byte-identical. Which one the source wrote
// is per-function knowledge, so the nested spelling stays in the fan beside this one and the
// differ referees.
//
// WHERE IT FIRES. The compiler fact is the ARGUMENT LIST's, not the statement's: where the outer
// call sits does not change how agbcc narrows the nested one. So the outer call is looked for
// anywhere in the value of `f(…);`, `x = f(…);` or `return f(…);` — the whole value, an argument of
// an enclosing call (`sink(take(…, (u8)g(x)))`), or an operand of a cast or a non-logical operator —
// in any statement list (never a loop's `for` header, which no list holds), and the inner call
// becomes a statement placed immediately before that statement. The outer call has exactly ONE
// argument that is a cast to an integer narrower than a word of a DIRECT call, and every other
// argument (and an indirect callee) is CALL-BLIND: built only of constants, addresses, operators,
// non-volatile casts, and reads of a parameter or local that is not volatile and whose address the
// function never takes, or of a local array (which reads as its address). Every SIBLING on the path
// from the statement's value down to the outer call is call-blind too, and the path never crosses
// `&&` or `||` (whose right operand may not run at all). That rule is what makes the split
// SEMANTICS-PRESERVING BY CONSTRUCTION: nothing it moves the inner call ahead of can observe it, so
// the C order of evaluation the nested spelling left open cannot matter, and every enclosing node
// runs after its operands either way. A memory read, a global, an escaped local, a second call or
// any other effect in a sibling declines.
//
// THE LOCAL is `s32`, C's own `int`: the inner call is returned in one register and the cast
// takes its low bits, which `(T)(s32)x` and `(T)x` agree on for every integer return of a word or
// less. A call whose return is wider than a word, a struct, or fitted as a float declines, and so
// does a callee its prototype declares returning a pointer or a floating type.
import { T } from '../ir/types';
import type { FnProto } from '../proto';
import type { Expr, SFn, Stmt } from './ast';
import { exprChildren, mapExprChildren, mapStmtLists, stmtChildren, stmtExprs } from './ast';
import { takenNames } from './hoist';

type Call = Extract<Expr, { k: 'call' }>;

/** Whether the inner call's value fits the `s32` local this pass declares. */
function intReturn(call: Call, prototypes: Readonly<Record<string, FnProto>>): boolean {
  if (typeof call.fn !== 'string' || call.wide64 || call.sret || call.returns || call.fitted) {
    return false;
  }
  const ret = Object.hasOwn(prototypes, call.fn) ? prototypes[call.fn].returns : undefined;
  return (
    ret === undefined || !/\*|\bfloat\b|\bdouble\b|\bvoid\b|\bstruct\b|\bunion\b|\b[su]64\b|\blong long\b/.test(ret)
  );
}

export function splitCallArgs(sfn: SFn, prototypes: Readonly<Record<string, FnProto>> = {}): SFn | null {
  const addressed = new Set<string>();
  const visitAll = (e: Expr): void => {
    if (e.k === 'addr') {
      addressed.add(e.name);
    }
    exprChildren(e).forEach(visitAll);
  };
  const walkAll = (stmts: readonly Stmt[]): void => {
    for (const s of stmts) {
      stmtExprs(s).forEach(visitAll);
      walkAll(stmtChildren(s));
    }
  };
  walkAll(sfn.body);
  const arrays = new Set(sfn.locals.filter((l) => l.type.kind === 'array').map((l) => l.name));
  const plain = new Set(
    [...sfn.params, ...sfn.locals]
      .filter((v) => !('volatile' in v && v.volatile) && !addressed.has(v.name) && v.type.kind !== 'array')
      .map((v) => v.name),
  );
  const blind = (e: Expr): boolean => {
    switch (e.k) {
      case 'const':
      case 'fconst':
      case 'addr':
        return true;
      case 'var':
        return plain.has(e.name) || arrays.has(e.name);
      case 'bin':
      case 'un':
        return exprChildren(e).every(blind);
      case 'cast':
        return e.volatile !== true && blind(e.e);
      default:
        return false;
    }
  };
  const narrowCall = (e: Expr): Call | null =>
    e.k === 'cast' &&
    e.volatile !== true &&
    e.to.kind === 'int' &&
    e.to.width < 32 &&
    e.e.k === 'call' &&
    intReturn(e.e, prototypes)
      ? e.e
      : null;

  const taken = takenNames(sfn);
  const minted: string[] = [];
  const fresh = (): string => {
    let n = 0;
    while (taken.has(`v${n}`)) {
      n++;
    }
    const nm = `v${n}`;
    taken.add(nm);
    minted.push(nm);
    return nm;
  };
  /** The outer call `e` holds on a call-blind path (`e` itself first): the inner call, and `e`
   *  rebuilt with the narrowing cast reading `v` in its place; or null. */
  const site = (e: Expr): { inner: Call; rebuild: (v: string) => Expr } | null => {
    if (e.k === 'call' && !e.sret) {
      const at = e.args.flatMap((a, i) => (narrowCall(a) ? [i] : []));
      const others = [...(typeof e.fn === 'string' ? [] : [e.fn]), ...e.args.filter((_, i) => i !== at[0])];
      if (at.length === 1 && others.every(blind)) {
        const arg = e.args[at[0]] as Extract<Expr, { k: 'cast' }>;
        const rebuild = (v: string): Expr => ({
          ...e,
          args: e.args.map((a, i) => (i === at[0] ? { ...arg, e: { k: 'var', name: v } } : a)),
        });
        return { inner: arg.e as Call, rebuild };
      }
    }
    // An enclosing node: a call (its callee and every other argument blind), a non-volatile cast, or
    // an operator that evaluates every operand. One operand may hold the site; the rest are blind.
    const path =
      (e.k === 'call' && !e.sret) ||
      (e.k === 'cast' && e.volatile !== true) ||
      e.k === 'un' ||
      (e.k === 'bin' && e.op !== '&&' && e.op !== '||');
    if (!path) {
      return null;
    }
    const kids = exprChildren(e);
    for (const [i, kid] of kids.entries()) {
      if (!kids.every((o, j) => j === i || blind(o))) {
        continue;
      }
      const found = site(kid);
      if (found) {
        return {
          inner: found.inner,
          rebuild: (v) => {
            let n = 0;
            return mapExprChildren(e, (c) => (n++ === i ? found.rebuild(v) : c));
          },
        };
      }
    }
    return null;
  };
  /** `s` split into the inner call's statement and `s` reading its local, or null. */
  const split = (s: Stmt): Stmt[] | null => {
    const value = s.k === 'exprstmt' || s.k === 'assign' || s.k === 'return' ? s.value : undefined;
    const found = value && site(value);
    if (!found) {
      return null;
    }
    const v = fresh();
    return [{ k: 'assign', name: v, value: found.inner }, { ...s, value: found.rebuild(v) } as Stmt];
  };
  const list = (stmts: Stmt[]): Stmt[] => stmts.flatMap((s) => split(s) ?? [mapStmtLists(s, list)]);
  const body = list(sfn.body);
  return minted.length === 0
    ? null
    : { ...sfn, locals: [...sfn.locals, ...minted.map((name) => ({ name, type: T.s(32) }))], body };
}
