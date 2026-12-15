// A tree interpreter for the float programs the FPU tests lift: single precision (`Math.fround` after
// every float operator, which is exact for + - * / of floats), C's compares (false on a NaN), and
// 32-bit integers of either signedness. Shared by the files that RUN a lifted tree against the
// source it came from, because a candidate that prints plausible C with a different answer is what
// no byte score sees.
import { isSingleBits, singleOf } from '../src/ir/float-bits';
import type { IrType } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';

const f = Math.fround;

/** The C type an expression evaluates at: a float, or a 32-bit integer of one signedness. */
export type Ty = 'f' | 's' | 'u';
export const tyOf = (t: IrType): Ty => (t.kind === 'float' ? 'f' : t.kind === 'int' && !t.signed ? 'u' : 's');
export const asTy = (v: number, t: Ty): number => (t === 'f' ? f(v) : t === 'u' ? v >>> 0 : v | 0);

/** A callee the run calls by name: what it returns, and the type it returns it as. */
export interface HostCallee {
  readonly ty: Ty;
  readonly f: (...args: number[]) => number;
}

/** Run `sfn` on `args`, calling each named callee from `callees` with its arguments as their
 *  expressions evaluate (a float as the float, an integer as its 32 bits). Throws on any node it does
 *  not model, so a shape it cannot judge is loud. */
export function run(sfn: SFn, args: number[], callees: Readonly<Record<string, HostCallee>> = {}): number {
  const types = new Map<string, Ty>([...sfn.params, ...sfn.locals].map((d) => [d.name, tyOf(d.type)]));
  const env = new Map<string, number>(sfn.params.map((p, i) => [p.name, asTy(args[i], tyOf(p.type))]));
  let steps = 0;
  const ev = (e: Expr): { v: number; t: Ty } => {
    switch (e.k) {
      case 'var': {
        const v = env.get(e.name);
        if (v === undefined) {
          throw new Error(`read of unassigned ${e.name}`);
        }
        return { v, t: types.get(e.name)! };
      }
      case 'const':
        return { v: e.value | 0, t: 's' };
      case 'fconst':
        // a single only: every value here is one, and a double would round
        if (!isSingleBits(e.bits)) {
          throw new Error(`unmodelled double literal ${e.bits}`);
        }
        return { v: singleOf(e.bits), t: 'f' };
      case 'cast': {
        const x = ev(e.e);
        const t = tyOf(e.to);
        return { v: x.t === 'f' && t !== 'f' ? asTy(Math.trunc(x.v), t) : asTy(x.v, t), t };
      }
      case 'un': {
        const x = ev(e.e);
        if (e.op === 'f-') {
          return { v: f(-x.v), t: 'f' };
        }
        if (e.op === '-') {
          return { v: asTy(-x.v, x.t), t: x.t };
        }
        if (e.op === '~') {
          return { v: asTy(~x.v, x.t), t: x.t };
        }
        return { v: x.v === 0 ? 1 : 0, t: 's' };
      }
      case 'bin': {
        const l = ev(e.l);
        if (e.op === '&&' || e.op === '||') {
          const short = (l.v !== 0) === (e.op === '||');
          return { v: short ? (e.op === '||' ? 1 : 0) : ev(e.r).v !== 0 ? 1 : 0, t: 's' };
        }
        const r = ev(e.r);
        const t: Ty = l.t === 'f' || r.t === 'f' ? 'f' : l.t === 'u' || r.t === 'u' ? 'u' : 's';
        const a = asTy(l.v, t);
        const b = asTy(r.v, t);
        switch (e.op) {
          case 'f+':
            return { v: f(l.v + r.v), t: 'f' };
          case 'f-':
            return { v: f(l.v - r.v), t: 'f' };
          case 'f*':
            return { v: f(l.v * r.v), t: 'f' };
          case 'f/':
            return { v: f(l.v / r.v), t: 'f' };
          case '+':
            return { v: asTy(a + b, t), t };
          case '-':
            return { v: asTy(a - b, t), t };
          case '*':
            return { v: asTy(Math.imul(a, b), t), t };
          case '&':
            return { v: asTy(a & b, t), t };
          case '|':
            return { v: asTy(a | b, t), t };
          case '^':
            return { v: asTy(a ^ b, t), t };
          case '<<':
            return { v: asTy(a << (b & 31), l.t), t: l.t };
          case '>>>':
            return { v: asTy(l.v, 'u') >>> (b & 31), t: 'u' };
          case '>>':
            return { v: l.t === 'u' ? asTy(l.v, 'u') >>> (b & 31) : (l.v | 0) >> (b & 31), t: l.t };
          // the float relations: false on a NaN, as C's are
          case 'f<':
            return { v: l.v < r.v ? 1 : 0, t: 's' };
          case 'f<=':
            return { v: l.v <= r.v ? 1 : 0, t: 's' };
          case 'f>':
            return { v: l.v > r.v ? 1 : 0, t: 's' };
          case 'f>=':
            return { v: l.v >= r.v ? 1 : 0, t: 's' };
          case 'f==':
            return { v: l.v === r.v ? 1 : 0, t: 's' };
          case 'f!=':
            return { v: l.v !== r.v ? 1 : 0, t: 's' };
          case '<':
            return { v: a < b ? 1 : 0, t: 's' };
          case '>':
            return { v: a > b ? 1 : 0, t: 's' };
          case '<=':
            return { v: a <= b ? 1 : 0, t: 's' };
          case '>=':
            return { v: a >= b ? 1 : 0, t: 's' };
          case '==':
            return { v: a === b ? 1 : 0, t: 's' };
          case '!=':
            return { v: a !== b ? 1 : 0, t: 's' };
          default:
            throw new Error(`unmodelled operator ${e.op}`);
        }
      }
      case 'call': {
        const callee = typeof e.fn === 'string' && Object.hasOwn(callees, e.fn) ? callees[e.fn] : undefined;
        if (callee === undefined) {
          throw new Error(`unmodelled call to ${typeof e.fn === 'string' ? e.fn : 'an address'}`);
        }
        return { v: asTy(callee.f(...e.args.map((a) => ev(a).v)), callee.ty), t: callee.ty };
      }
      default:
        throw new Error(`unmodelled expression ${e.k}`);
    }
  };
  const truthy = (e: Expr): boolean => ev(e).v !== 0;
  const exec = (list: Stmt[]): { ret: number } | 'break' | 'continue' | null => {
    for (const s of list) {
      if (++steps > 100_000) {
        throw new Error('step cap');
      }
      switch (s.k) {
        case 'assign': {
          const t = types.get(s.name);
          if (t === undefined) {
            throw new Error(`assignment to undeclared ${s.name}`);
          }
          env.set(s.name, asTy(ev(s.value).v, t));
          break;
        }
        case 'if': {
          const sig = exec(truthy(s.cond) ? s.then : (s.else ?? []));
          if (sig !== null) {
            return sig;
          }
          break;
        }
        case 'while':
          while (truthy(s.cond)) {
            const sig = exec(s.body);
            if (sig === 'break') {
              break;
            }
            if (sig !== null && sig !== 'continue') {
              return sig;
            }
          }
          break;
        case 'dowhile':
          do {
            const sig = exec(s.body);
            if (sig === 'break') {
              break;
            }
            if (sig !== null && sig !== 'continue') {
              return sig;
            }
          } while (truthy(s.cond));
          break;
        case 'return':
          if (s.value === undefined) {
            throw new Error('a float function returned nothing');
          }
          return { ret: asTy(ev(s.value).v, tyOf(sfn.retType)) };
        case 'exprstmt':
          ev(s.value);
          break;
        case 'break':
          return 'break';
        case 'continue':
          return 'continue';
        default:
          throw new Error(`unmodelled statement ${s.k}`);
      }
    }
    return null;
  };
  const out = exec(sfn.body);
  if (out === null || typeof out === 'string') {
    throw new Error('fell off the end of a float function');
  }
  return out.ret;
}
