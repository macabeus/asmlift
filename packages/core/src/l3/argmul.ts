// L3 respell variation `/argmul`: a product of a parameter built in a copy of that parameter.
//
// `s32 v = x; v = v * y; return (s16)(v / (1 << s));` and `return (s16)(x * y / (1 << s));` are
// one program, and agbcc builds them as two objects: the copy keeps an `add r3, r1, #0` ahead of
// the parameter's sign extension and multiplies in place (`mul r3, r3, r2`), where the inline
// product extends the incoming register itself (pokeemerald MathUtil_Mul16Shift, whose source is
// `result = x; result *= y; result /= (1 << s);`). Measured on the pair at each toolchain's canonical
// flags: IDO 7.1, gcc 2.7.2 (both builds) and mwcc build one object from it, so the variation is
// offered on agbcc only (`copiesParamIntoProduct`). Which one the source wrote is not in the lift,
// so this is a ranked candidate beside the inline spelling, and the differ referees.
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
import { type IrType, T } from '../ir/types';
import type { Expr, SFn, Stmt } from './ast';
import { mapExprChildren, walkExprs } from './ast';
import { declaredTypes, exprCType } from './typing';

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
      return e.op !== 'f-' && overParams(e.e, params);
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
  const locals = [...sfn.locals];
  const taken = new Set([...sfn.params, ...sfn.locals].map((x) => x.name));
  let fresh = 0;
  const freshVar = (type: IrType): string => {
    let name = `w${fresh++}`;
    while (taken.has(name)) {
      name = `w${fresh++}`;
    }
    taken.add(name);
    locals.push({ name, type });
    return name;
  };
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
