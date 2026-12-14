// asmlift — CodeWarrior (Metrowerks) C++ name mangling + demangling.
//
// objdiff aligns a candidate to its target by SYMBOL, and a C++ target's symbol is the MANGLED
// string (`Vec::dot(Vec*)` → `dot__3VecFP3Vec`). The backend GENERATES that symbol from the
// recovered signature (`mangle`); to name it idiomatically for a human it RECOVERS the
// scope/signature from the target symbol (`demangle`). Both directions are pure string
// transforms, fully offline-testable (test/mangle.test.ts) — no toolchain needed.
//
// Scheme (Metrowerks, NOT Itanium). A function symbol is `<name>__<qual><F><argcodes>`:
//   • free function      `f(int,int)`       → `f__Fii`
//   • member function    `Vec::dot(Vec*)`   → `dot__3VecFP3Vec`   (`3Vec` = class, len-prefixed)
//   • no-arg             `g()`              → `g__Fv`
// The implicit `this` of a member is NOT in the arg list. The builtins' codes are one table,
// `CW_BUILTIN`, which `mangleCw` writes, `mangle` writes through it, and `demangle` reads backwards;
// `demangle` reads no reference, array, qualifier or nested class (`R`, `A<n>_`, `C`, `V`, `Q`), which a
// `CppType` cannot hold, and answers null for a symbol that spells one.

/** A recovered C++ type: a base (builtin name or a class) with a pointer depth. */
export interface CppType {
  base: string;
  ptr: number;
} // e.g. {base:"Vec", ptr:1} = `Vec *`
export interface CppSig {
  name: string;
  cls?: string;
  params: CppType[];
}

/** Mangle a recovered signature into its CodeWarrior symbol: {@link mangleCw}'s, each type a builtin
 *  where {@link CW_BUILTIN} codes its name and a class otherwise, under its pointers. */
export function mangle(sig: CppSig): string {
  const sym = cwSymbol({
    name: sig.name,
    scopes: sig.cls ? [sig.cls] : [],
    const: false,
    volatile: false,
    params: sig.params.map(cwOf),
  });
  if (sym === undefined) {
    throw new Error(`mangle: CodeWarrior spells no symbol for ${sig.cls ? `${sig.cls}::` : ''}${sig.name}`);
  }
  return sym;
}

/** A recovered type as {@link mangleCw} reads one. */
function cwOf(t: CppType): CwType {
  let out: CwType = Object.hasOwn(CW_BUILTIN, t.base)
    ? { kind: 'builtin', name: t.base }
    : { kind: 'class', scopes: [t.base] };
  for (let k = 0; k < t.ptr; k++) {
    out = { kind: 'pointer', to: out };
  }
  return out;
}

/** Parse one argument type off the front of `s`, returning the type and the remaining string. */
function parseType(s: string): { t: CppType; rest: string } {
  let ptr = 0;
  while (s[0] === 'P') {
    ptr++;
    s = s.slice(1);
  }
  const digits = s.match(/^(\d+)/);
  if (digits) {
    // a class type: <len><name>
    const len = parseInt(digits[1], 10);
    const name = s.slice(digits[1].length, digits[1].length + len);
    // A length prefix that overruns the symbol is NOT a mangled type (e.g. the plain-C name
    // `map__Fill16`) — reject rather than fabricate an empty/truncated class name.
    if (len === 0 || name.length !== len) {
      throw new Error(`mangle: class-name length prefix overruns the symbol at '${s}'`);
    }
    return { t: { base: name, ptr }, rest: s.slice(digits[1].length + len) };
  }
  // a builtin, by the same table `mangleCw` codes them by: a two-letter code (`Uc`, `Sc`) before a
  // one-letter one
  for (const code of [s.slice(0, 2), s.slice(0, 1)]) {
    const base = CW_CODE.get(code);
    if (base !== undefined) {
      return { t: { base, ptr }, rest: s.slice(code.length) };
    }
  }
  throw new Error(`mangle: unrecognized type code at '${s}'`);
}

/** Demangle a CodeWarrior function symbol back into its recovered signature. Returns null if `sym`
 *  is not a mangled function name (e.g. an unmangled C symbol), so callers can treat it as plain C. */
export function demangle(sym: string): CppSig | null {
  const i = sym.indexOf('__');
  if (i <= 0) {
    return null;
  }
  const name = sym.slice(0, i);
  let rest = sym.slice(i + 2);
  let cls: string | undefined;
  // An optional class qualifier precedes `F` (a leading digit = the class-name length prefix).
  const q = rest.match(/^(\d+)/);
  if (q) {
    const len = parseInt(q[1], 10);
    cls = rest.slice(q[1].length, q[1].length + len);
    if (len === 0 || cls.length !== len) {
      return null;
    } // overrunning qualifier ⇒ not a mangled name
    rest = rest.slice(q[1].length + len);
  }
  if (rest[0] !== 'F') {
    return null;
  } // not a function signature
  rest = rest.slice(1);
  const params: CppType[] = [];
  if (rest === 'v') {
    rest = '';
  } // `Fv` = ()
  // A type code this scheme-subset doesn't model (const `C`, reference `R`, …) means the symbol is
  // outside our vocabulary, not malformed input — honor the documented contract and return null so
  // the caller treats it as un-recoverable rather than crashing.
  try {
    while (rest.length) {
      const { t, rest: r } = parseType(rest);
      params.push(t);
      rest = r;
    }
  } catch {
    return null;
  }
  return { name, cls, params };
}

/** How a class opens where gcc 2 names one: a length (`3Foo`), a nesting count (`Q21A1B`, and
 *  `Q_12_` past nine levels) or a template (`t3Vec1Zi`). A member function's const and volatile
 *  marks come before it (`get__C3Fooi`, `get__V3Fooi`, `get__CQ21A1Bi`), and CodeWarrior's class
 *  opens the same way, its marks following the class (`getStartHour__11PlayerStateCFv`). */
const GCC2_CLASS = String.raw`(?:\d|Q(?:\d|_\d+_)|t\d)`;

/** How many argument words a C++ symbol may be handed ahead of its declared parameters: 1 where it
 *  may name a MEMBER function, whose `this` the declared list leaves out; 0 where it cannot; and
 *  `undefined` for a constructor or destructor, which may also take a flag no declaration states
 *  (an in-charge or delete flag, beside `this`). Either mangling scheme a target here compiles with
 *  puts the class right after the `__`, length-prefixed or `Q<n>`-nested: CodeWarrior's
 *  `pick__3FooFiPi` (`__ct__3FooFv`, `__dt__3FooFv`), and gcc 2's `pick__3FooiPi` (a const method
 *  `pick__C3FooiPi`, a volatile one `pick__V3FooiPi`, a constructor `__3Foo`, a destructor `_$_3Foo`
 *  or `_._3Foo`, every one of which this abstains on, nested `_._Q21A1B` included), where a
 *  TEMPLATE class is spelled `t<n><name><args>` in the class's place (`get__t3Vec1Zii`, a
 *  constructor `__t3Vec1Zii`, `operator=` `__as__t3Vec1ZiRCt3Vec1Zi`). A free function (`f__Fii`)
 *  and a plain C name answer 0. A STATIC member mangles as a method does and takes no
 *  `this`, so 1 is "may", and a reader that needs the exact count must not take it as one: the
 *  declaration says (`FnProto.memberThis`, proto.ts `ownArguments`).
 *
 *  THE PATTERNS ERR TOWARDS A MEMBER, because the errors cost differently: a method read as free
 *  loses its `this` word, and the own-declaration bound (`proto.ts` `ownArgumentWords`) then turns
 *  its last parameter into an uninitialised local, where a C name read as a method only leaves one
 *  more register a parameter. */
export function implicitArgumentWords(sym: string): 0 | 1 | undefined {
  if (/^__(?:ct|dt)__/.test(sym) || new RegExp(`^__${GCC2_CLASS}`).test(sym) || /^_[$.]_/.test(sym)) {
    return undefined;
  }
  return new RegExp(`__[CV]*${GCC2_CLASS}`).test(sym) ? 1 : 0;
}

/** A class qualifier off the front of `s` — `12RefCountable`, or `Q23zen17particleGenerator` for a
 *  nested one — as its scope names and the remaining string; null when `s` does not open with one. */
function parseQualifier(s: string): { scopes: string[]; rest: string } | null {
  const nested = /^Q(\d)/.exec(s);
  let count = nested === null ? 1 : Number(nested[1]);
  let rest = nested === null ? s : s.slice(2);
  const scopes: string[] = [];
  for (; count > 0; count--) {
    const digits = /^(\d+)/.exec(rest);
    if (digits === null) {
      return null;
    }
    const len = Number(digits[1]);
    const id = rest.slice(digits[1].length, digits[1].length + len);
    if (len === 0 || id.length !== len) {
      return null;
    }
    scopes.push(id);
    rest = rest.slice(digits[1].length + len);
  }
  return { scopes, rest };
}

/** The name a CodeWarrior function symbol has in its SOURCE — `PlayerState::getStartHour` for
 *  `getStartHour__11PlayerStateFv`, `zen::particleGenerator::RotAxisX` for a nested class, and the
 *  constructor and destructor spelled as they are declared (`RefCountable::RefCountable`,
 *  `System::~System`). Only the name: unlike `demangle` it reads no parameter code, so it answers
 *  for the references, arrays and const qualifiers that one refuses. Null where `sym` is not a
 *  mangled function, and for an operator, whose source name is not an identifier. */
export function demangledName(sym: string): string | null {
  for (let at = sym.indexOf('__', 1); at > 0; at = sym.indexOf('__', at + 1)) {
    const name = sym.slice(0, at);
    const rest = sym.slice(at + 2);
    const qualified = /^[\dQ]/.test(rest) ? parseQualifier(rest) : { scopes: [], rest };
    if (qualified === null || !/^C?F/.test(qualified.rest)) {
      continue;
    }
    const { scopes } = qualified;
    const cls = scopes.at(-1);
    // every other special name — `__as`, `__nw`, `__pl` — is an operator
    const member = name === '__ct' ? cls : name === '__dt' && cls !== undefined ? `~${cls}` : name;
    if (member === undefined || member.startsWith('__')) {
      return null;
    }
    return [...scopes, member].join('::');
  }
  return null;
}

/** Spell a CppType as C++ source where no declarator is involved — a return type, a cast
 *  (`Vec *`, `unsigned int`). */
export function spellType(t: CppType): string {
  return t.base + (t.ptr ? ' ' + '*'.repeat(t.ptr) : '');
}

/** Declare a name of a CppType, C declarator rules: a pointer binds its `*` to the declarator
 *  (`Vec *p`), everything else is the prefix `spellType name`. The C-family backend's `cDeclare`
 *  says the same of an `IrType`; C++ has its own type vocabulary (`CppType`, from the mangled
 *  name) and so needs its own declarator, or one function spells its pointers two ways — the type
 *  prefix in the parameter list and the declarator form in the body. */
export function declareCpp(t: CppType, name: string): string {
  return t.ptr > 0 ? `${t.base} ${'*'.repeat(t.ptr)}${name}` : `${t.base} ${name}`;
}

/** A C++ type as CodeWarrior's mangling spells it, every typedef resolved: a builtin by its
 *  canonical spelling (`unsigned int`, `signed char`), a class, struct, union or enum by the scopes
 *  that name it (`['zen', 'particleGenerator']`), and the derivations built on them, a cv-qualified
 *  type included. */
export type CwType =
  | { readonly kind: 'builtin'; readonly name: string }
  | { readonly kind: 'class'; readonly scopes: readonly string[] }
  | { readonly kind: 'pointer' | 'reference'; readonly to: CwType }
  | { readonly kind: 'array'; readonly size: number; readonly of: CwType }
  | { readonly kind: 'qualified'; readonly const: boolean; readonly volatile: boolean; readonly of: CwType };

/** A C++ function as its declaration states it, for {@link mangleCw}: its name, the scopes it is
 *  declared in (namespaces and classes, outermost first, none at the top level), the qualifiers a
 *  member function writes after its list (`int get() const`), and its parameters, each with its
 *  top-level qualifiers dropped and an array or function adjusted to a pointer, as a declaration's
 *  type is. */
export interface CwFunction {
  readonly name: string;
  readonly scopes: readonly string[];
  readonly const: boolean;
  readonly volatile: boolean;
  readonly params: readonly CwType[];
}

/** The builtins CodeWarrior codes by letters, measured on mwcc 2.3.3 (`b__FScSccUcsUslUlxUx`,
 *  `c__Ffdrbw`): plain `char` and `signed char` are two types with two codes. */
const CW_BUILTIN: Readonly<Record<string, string>> = {
  void: 'v',
  bool: 'b',
  char: 'c',
  'signed char': 'Sc',
  'unsigned char': 'Uc',
  short: 's',
  'unsigned short': 'Us',
  int: 'i',
  'unsigned int': 'Ui',
  long: 'l',
  'unsigned long': 'Ul',
  'long long': 'x',
  'unsigned long long': 'Ux',
  float: 'f',
  double: 'd',
  'long double': 'r',
  wchar_t: 'w',
};

/** {@link CW_BUILTIN} read backwards: the builtin each code names. */
const CW_CODE: ReadonlyMap<string, string> = new Map(Object.entries(CW_BUILTIN).map(([name, code]) => [code, name]));

/** A class's scopes as CodeWarrior qualifies a name: `3Vec`, and `Q23zen17particleGenerator` for a
 *  nested one; undefined past the nine levels the one-digit count spells. */
function cwQualifier(scopes: readonly string[]): string | undefined {
  const parts = scopes.map((s) => `${s.length}${s}`).join('');
  return scopes.length === 1
    ? parts
    : scopes.length > 1 && scopes.length <= 9
      ? `Q${scopes.length}${parts}`
      : undefined;
}

/** One type's code, measured on mwcc 2.3.3 (`a__Q23zen1KFRA3_A4_fRfRCf`, `d__Q23zen1KFPCcPcPCPCcPViPCVi`,
 *  `h__Q23zen1KFPA4_iRA2_f`): `P` a pointer, `R` a reference, `A<n>_` an array, `C` and `V` (in that
 *  order) the qualifiers of what follows them. Undefined for a qualified array, which this never
 *  measured. */
function cwType(t: CwType): string | undefined {
  switch (t.kind) {
    case 'builtin':
      return CW_BUILTIN[t.name];
    case 'class':
      return cwQualifier(t.scopes);
    case 'pointer':
    case 'reference': {
      const to = cwType(t.to);
      return to === undefined ? undefined : `${t.kind === 'pointer' ? 'P' : 'R'}${to}`;
    }
    case 'array': {
      const of = cwType(t.of);
      return of === undefined || !Number.isInteger(t.size) || t.size <= 0 ? undefined : `A${t.size}_${of}`;
    }
    case 'qualified': {
      const of = t.of.kind === 'array' || t.of.kind === 'qualified' ? undefined : cwType(t.of);
      return of === undefined ? undefined : `${t.const ? 'C' : ''}${t.volatile ? 'V' : ''}${of}`;
    }
  }
}

/** THE SYMBOL CODEWARRIOR GIVES A FUNCTION ITS DECLARATION STATES (`RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf`
 *  for `namespace zen { class particleGenerator { void RotAxisX(Mtx&, f32&, f32&); }; }`), or
 *  undefined where it spells a type this does not code: a template, a function or member pointer,
 *  an ellipsis (none reach here), a builtin outside {@link CW_BUILTIN}. The name, the scopes and every
 *  parameter's type are in the symbol, and nothing else is: not the return, and not whether a
 *  member is static. A member function's own qualifiers follow its class (`f__Q23zen1KCFv`, measured);
 *  a free function in a namespace is qualified by it as a member is by its class
 *  (`free2__3zenFPQ23zen1K`). */
export function mangleCw(fn: CwFunction): string | undefined {
  return /^[A-Za-z_]\w*$/.test(fn.name) ? cwSymbol(fn) : undefined;
}

/** {@link mangleCw}'s symbol, whatever the function's name: a recovered one ({@link mangle}) is
 *  spelled as the target's symbol has it (`@128@4@inform`). */
function cwSymbol(fn: CwFunction): string | undefined {
  const qual = fn.scopes.length === 0 ? '' : cwQualifier(fn.scopes);
  const params = fn.params.map(cwType);
  if (qual === undefined || params.some((p) => p === undefined)) {
    return undefined;
  }
  const marks = `${fn.const ? 'C' : ''}${fn.volatile ? 'V' : ''}`;
  return `${fn.name}__${qual}${marks}F${params.length === 0 ? 'v' : params.join('')}`;
}
