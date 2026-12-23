// asmlift — the VARIATION REGISTRY: every variation a candidate's name can carry, as data.
//
// A candidate is named by the variations it applied, an ordered list: its signedness first, then
// its lift, structure and respell variations, then the symbol-map variation, e.g.
// `['unsigned', 'defsite', 'raw-globals']`. Joined with `/` — `unsigned/defsite/raw-globals` — the
// list is how a name is PRINTED and typed back (`bench fan --show`), and nothing else: the list is
// the name. A few variations are applied to something the entry has to name — `coalesce-v0-v1`
// merges `v0` into `v1`, `volatile-p1` qualifies `p1` — and that trailing `-…` is the variation's
// SUBJECT.
//
// WHY A CLOSED TABLE. Enumeration (`rank.ts`, `rank-variations.ts`) mints a name as a list of
// `Variation`s: a `VariationName`, or a subject-taking name applied through `withSubject`. So a
// variation the table does not hold is a type error at its mint site, and a subject that does not
// fit its pattern throws where it is minted. The other direction — an entry nothing mints any more
// — is `packages/core/test/variation-mints.test.ts`, which reads the mint sites off the type
// checker. What each name means to a reader is `variation-definitions.ts`, keyed by
// `VariationName` below.
//
// WHY A TEST PREDICATE GOES THROUGH HERE. A predicate written as a substring —
// `name.includes('/regcopy-ret')` inside `.toEqual([])` — keeps passing after the variation is
// spelled differently, and then asserts nothing. `hasVariation` throws on a name this table does
// not register, so a stale predicate fails instead. It also compares whole variations, never
// substrings: `hasVariation(v, 'livebase')` is false on `livebase-block`, so a predicate about a
// family of variations names each member.
//
// WHY A TARGET GATE IS HERE TOO. A variation offered only on some compilers is withheld by
// `offeredOn`, which enumeration asks before it builds a candidate, and the webapp's drawer reads the
// same entry. What a reader is told about the target is the rule enumeration applies.
//
// Pure data and pure functions: this module stays browser-safe.
import type { TargetDescription } from './target';

/** The variation kinds, in the order their variations appear in a candidate's name. */
export const VARIATION_KINDS = ['signedness', 'lift', 'structure', 'respell', 'symbol-map'] as const;
export type VariationKind = (typeof VARIATION_KINDS)[number];

/** The compiler behavior a variation's offer depends on: offered only where the target declares
 *  `behavior`, or, with `declared: false`, only where it does not. `unlessWith` names the variation
 *  whose company lifts the restriction; `RegisteredToken` holds it to a registered name. */
export interface TargetGate<B extends CompilerBehavior = CompilerBehavior, N extends string = string> {
  behavior: B;
  declared: boolean;
  unlessWith?: N;
}

type CompilerBehavior = keyof TargetDescription['compilerBehaviors'];

export interface VariationToken {
  /** the registered spelling; a `-` inside it is part of the name (`livebase-block`, `vol-slot`) */
  name: string;
  variationKind: VariationKind;
  /** what may follow `name-` when the variation names what it was applied to; absent for a
   *  variation that takes no subject. Anchored by `parseVariation`, never here. */
  subject?: RegExp;
  target?: TargetGate;
}

/** The local names a multi-result variation's subject lists, `-`-joined: `v0-v1`, `p0-p1-p2`. */
const LOCALS = /[a-z]+\d+(?:-[a-z]+\d+)*/;

/** Any C names, `-`-joined: a subject naming locals the structurer may have given a word name
 *  (`result`, `i`), not only a `v<n>`. */
const C_NAMES = /[A-Za-z_]\w*(?:-[A-Za-z_]\w*)*/;

/** Every variation, grouped by kind in name order. The order of this table is not published
 *  behaviour: enumeration order is decided in `rank.ts` and `rank-variations.ts`, never here. */
const TOKENS = [
  // signedness: always the first part of a name, because both answers are enumerated
  { name: 'unsigned', variationKind: 'signedness' },
  { name: 'signed', variationKind: 'signedness' },
  // lift: the assembly lifted or raised again
  { name: 'setup-args', variationKind: 'lift' },
  { name: 'connective', variationKind: 'lift' },
  { name: 'narrow-param', variationKind: 'lift' },
  { name: 'shared-ret', variationKind: 'lift' },
  { name: 'ret-copy', variationKind: 'lift' },
  { name: 'ret-join', variationKind: 'lift' },
  { name: 'shared-tail', variationKind: 'lift' },
  { name: 'kept-slot', variationKind: 'lift' },
  { name: 'far-cast', variationKind: 'lift' },
  // structure: `structure()` re-run with other options
  { name: 'flip-branch', variationKind: 'structure' },
  { name: 'defsite', variationKind: 'structure' },
  { name: 'loop-entry', variationKind: 'structure' },
  { name: 'flip-join', variationKind: 'structure' },
  { name: 'sense', variationKind: 'structure', subject: /\d+/ },
  { name: 'no-bitfield', variationKind: 'structure' },
  { name: 'no-ptr-elem', variationKind: 'structure' },
  { name: 'flat-rank', variationKind: 'structure' },
  { name: 'reread-globals', variationKind: 'structure' },
  { name: 'inplace', variationKind: 'structure' },
  { name: 'merge-names', variationKind: 'structure' },
  { name: 'addr-home', variationKind: 'structure' },
  { name: 'expr-home', variationKind: 'structure' },
  { name: 'derived-home', variationKind: 'structure' },
  { name: 'merge-home', variationKind: 'structure' },
  { name: 'merge-above', variationKind: 'structure' },
  { name: 'escape-home', variationKind: 'structure' },
  { name: 'signed-cmp', variationKind: 'structure' },
  { name: 'fresh-merge', variationKind: 'structure' },
  { name: 'copy-defpos', variationKind: 'structure' },
  { name: 'copy-name', variationKind: 'structure' },
  { name: 'site-sense', variationKind: 'structure' },
  { name: 'tail-copies', variationKind: 'structure' },
  { name: 'for-continue', variationKind: 'structure' },
  { name: 'for-steps', variationKind: 'structure' },
  { name: 'case-goto', variationKind: 'structure' },
  { name: 'loop-in-arg', variationKind: 'structure' },
  { name: 'top-test', variationKind: 'structure', target: { behavior: 'topTestedLoopsDiffer', declared: true } },
  // respell: the structured tree rewritten
  { name: 'unmerge', variationKind: 'respell' },
  { name: 'case-end-goto', variationKind: 'respell' },
  { name: 'preincr', variationKind: 'respell' },
  {
    name: 'narrow-member',
    variationKind: 'respell',
    target: { behavior: 'narrowMemberStoreDiffers', declared: true },
  },
  { name: 'argbase', variationKind: 'respell' },
  { name: 'zerosub', variationKind: 'respell' },
  { name: 'ret-split', variationKind: 'respell' },
  { name: 'switch-break', variationKind: 'respell' },
  { name: 'compound-expr', variationKind: 'respell' },
  { name: 'for-read', variationKind: 'respell' },
  { name: 'volatile', variationKind: 'respell', subject: LOCALS },
  { name: 'vol-slot', variationKind: 'respell' },
  { name: 'vol-store', variationKind: 'respell' },
  { name: 'unreduce', variationKind: 'respell' },
  { name: 'ptr-field', variationKind: 'respell' },
  { name: 'offmember', variationKind: 'respell', target: { behavior: 'foldsConstAddrOffset', declared: true } },
  { name: 'inlinebase', variationKind: 'respell' },
  { name: 'inlineconst', variationKind: 'respell', subject: C_NAMES },
  { name: 'scopebase', variationKind: 'respell' },
  { name: 'regionbase', variationKind: 'respell' },
  { name: 'coalesce', variationKind: 'respell', subject: LOCALS },
  { name: 'indexed', variationKind: 'respell' },
  { name: 'livebase', variationKind: 'respell' },
  { name: 'livebase-block', variationKind: 'respell' },
  { name: 'basefold', variationKind: 'respell', target: { behavior: 'foldsConstAddrOffset', declared: true } },
  { name: 'unfolded', variationKind: 'respell', target: { behavior: 'foldsConstAddrOffset', declared: true } },
  { name: 'orderbase', variationKind: 'respell', target: { behavior: 'arrayShapeFromStride', declared: true } },
  {
    name: 'orderbase-scoped',
    variationKind: 'respell',
    target: { behavior: 'arrayShapeFromStride', declared: true },
  },
  { name: 'homesplit', variationKind: 'respell', subject: /[^/,\s]+/ },
  { name: 'mulfirst', variationKind: 'respell' },
  { name: 'nearbase', variationKind: 'respell', target: { behavior: 'nearBaseSpan', declared: true } },
  {
    name: 'advance',
    variationKind: 'respell',
    target: { behavior: 'foldsPointerAdvance', declared: false, unlessWith: 'volatile' },
  },
  { name: 'parkfirst', variationKind: 'respell' },
  { name: 'argcopy', variationKind: 'respell', subject: /[A-Za-z_]\w*@[\d.]+/ },
  { name: 'sinkinit', variationKind: 'respell' },
  { name: 'sinkinit-scoped', variationKind: 'respell' },
  { name: 'callsplit', variationKind: 'respell' },
  { name: 'structbase', variationKind: 'respell' },
  { name: 'regcopy', variationKind: 'respell', subject: /ret|ret-fresh/ },
  {
    name: 'bound-local',
    variationKind: 'respell',
    target: { behavior: 'buildsLocalBoundApart', declared: true },
  },
  { name: 'argmul', variationKind: 'respell', target: { behavior: 'copiesParamIntoProduct', declared: true } },
  { name: 'initfirst', variationKind: 'respell' },
  { name: 'pollguard', variationKind: 'respell' },
  { name: 'pollread', variationKind: 'respell' },
  { name: 'narrow-decl', variationKind: 'respell' },
  { name: 'narrow-load', variationKind: 'respell' },
  { name: 'narrow-read', variationKind: 'respell' },
  { name: 'narrow-range', variationKind: 'respell' },
  { name: 'narrow-range-wide', variationKind: 'respell' },
  {
    name: 'int-cell',
    variationKind: 'respell',
    target: { behavior: 'pointerIntConversionIsFree', declared: false },
  },
  // symbol map: the map's shaped spellings withheld; always the last part
  { name: 'raw-globals', variationKind: 'symbol-map' },
] as const satisfies readonly VariationToken[];

/** A registered variation's name. `variation-definitions.ts` keys its definitions by this type, so a
 *  registry entry without a definition, or a definition for a name the registry does not hold, is a
 *  type error. */
export type VariationName = (typeof TOKENS)[number]['name'];

/** A registry entry: its name is registered, and its target gate names a behavior some entry gates on
 *  and, in `unlessWith`, a registered variation. */
export type RegisteredToken = VariationToken & {
  name: VariationName;
  target?: TargetGate<GatingBehavior, VariationName>;
};

export const VARIATION_TOKENS: readonly RegisteredToken[] = TOKENS;

/** A registered variation that names what it was applied to. */
export type SubjectVariationName = Extract<(typeof TOKENS)[number], { subject: RegExp }>['name'];

/** A compiler behavior some registered variation's offer depends on. */
export type GatingBehavior = Extract<(typeof TOKENS)[number], { target: TargetGate }>['target']['behavior'];

declare const subjectFitted: unique symbol;

/** A subject-taking variation applied to a subject, `coalesce-v0-v1`. Only `withSubject` makes one,
 *  so its subject fits the registered pattern. */
export type SubjectVariation = `${SubjectVariationName}-${string}` & { readonly [subjectFitted]: true };

/** One part of a candidate's name as enumeration mints it. */
export type Variation = VariationName | SubjectVariation;

const BY_NAME = new Map<string, RegisteredToken>(VARIATION_TOKENS.map((t) => [t.name, t]));

/** Each subject pattern, anchored. */
const SUBJECT = new Map<string, RegExp>(
  VARIATION_TOKENS.flatMap((t) => (t.subject === undefined ? [] : [[t.name, new RegExp(`^(?:${t.subject.source})$`)]])),
);

/** `name` applied to `subject`: `withSubject('coalesce', 'v0-v1')` is `coalesce-v0-v1`. Throws on a
 *  subject the registered pattern does not fit. */
export function withSubject(name: SubjectVariationName, subject: string): SubjectVariation {
  if (!SUBJECT.get(name)!.test(subject)) {
    throw new Error(`'${name}' takes no subject '${subject}' (packages/core/src/variation-tokens.ts)`);
  }
  return `${name}-${subject}` as SubjectVariation;
}

/** The registry entry for a name, or a throw naming what is registered. */
export function variationToken(name: string): RegisteredToken {
  const t = BY_NAME.get(name);
  if (t === undefined) {
    throw new Error(`'${name}' is not a registered variation (packages/core/src/variation-tokens.ts)`);
  }
  return t;
}

/** May enumeration offer a candidate carrying `variations` on `target`? False when one of them has a
 *  target gate the target's compiler behaviors fail and no variation its `unlessWith` names is among
 *  them. A behavior is declared when present and not `false`. */
export function offeredOn(target: TargetDescription, variations: readonly Variation[]): boolean {
  const names = variations.map((v) => parseVariation(v).name);
  return names.every((n) => {
    const gate = variationToken(n).target;
    if (gate === undefined || (gate.unlessWith !== undefined && names.includes(gate.unlessWith))) {
      return true;
    }
    const value = target.compilerBehaviors[gate.behavior];
    return (value !== undefined && value !== false) === gate.declared;
  });
}

/** One part of a candidate's name, split into the variation it names and that variation's subject.
 *  The longest registered name wins, so `livebase-block` is never `livebase` applied to `block`.
 *  Throws on a part no registered variation spells. */
export function parseVariation(part: string): { name: VariationName; subject?: string } {
  const exact = BY_NAME.get(part);
  if (exact !== undefined) {
    return { name: exact.name };
  }
  let best: { name: VariationName; subject: string } | undefined;
  for (const t of VARIATION_TOKENS) {
    if (t.subject === undefined || !part.startsWith(`${t.name}-`)) {
      continue;
    }
    const subject = part.slice(t.name.length + 1);
    if (SUBJECT.get(t.name)!.test(subject) && (best === undefined || t.name.length > best.name.length)) {
      best = { name: t.name, subject };
    }
  }
  if (best === undefined) {
    throw new Error(`'${part}' names no registered variation (packages/core/src/variation-tokens.ts)`);
  }
  return best;
}

/** Does this candidate apply the variation `name`? An omitted `subject` matches any subject
 *  (`hasVariation(v, 'volatile')` is true on `volatile` and on `volatile-p0-p1`); `null` matches
 *  only the variation applied with no subject (`regcopy`, not `regcopy-ret`). Throws when `name` is
 *  not registered, when a string `subject` is given for a variation that takes none or does not fit
 *  its pattern, and when any of the candidate's own variations is unregistered. */
export function hasVariation(variations: readonly string[], name: string, subject?: string | null): boolean {
  const t = variationToken(name);
  if (typeof subject === 'string' && !(SUBJECT.get(t.name)?.test(subject) ?? false)) {
    throw new Error(`'${name}' takes no subject '${subject}' (packages/core/src/variation-tokens.ts)`);
  }
  return variations.some((part) => {
    const p = parseVariation(part);
    return p.name === name && (subject === undefined || p.subject === (subject ?? undefined));
  });
}

/** Does this candidate apply the variations `names` consecutively, in that order — e.g.
 *  `['basefold', 'sinkinit']`? Each entry matches any subject. Throws like `hasVariation`. */
export function hasVariations(variations: readonly string[], names: readonly string[]): boolean {
  names.forEach(variationToken);
  if (names.length === 0) {
    throw new Error('hasVariations needs at least one name');
  }
  const parsed = variations.map((part) => parseVariation(part).name);
  for (let i = 0; i + names.length <= parsed.length; i++) {
    if (names.every((n, j) => parsed[i + j] === n)) {
      return true;
    }
  }
  return false;
}

/** A candidate's variations as ONE string, `/`-joined: how a name is printed, typed back, hashed
 *  and used as a key. Throws on an empty entry and on an entry that contains `/`, so the join is
 *  injective — `['a/b']` and `['a', 'b']` can never print, key or hash alike. */
export function joinVariations(variations: readonly string[]): string {
  if (variations.length === 0) {
    throw new Error('a candidate applies at least its signedness variation');
  }
  for (const v of variations) {
    if (v === '' || v.includes('/')) {
      throw new Error(`'${v}' cannot be one variation: an entry is non-empty and holds no '/'`);
    }
  }
  return variations.join('/');
}

/** The inverse of `joinVariations`: a printed name (`unsigned/defsite`) back to its variations.
 *  Throws on an empty entry (`unsigned//defsite`, a leading or trailing `/`). */
export function splitVariations(name: string): string[] {
  const variations = name.split('/');
  joinVariations(variations);
  return variations;
}

/** What is wrong with one candidate's name, or `undefined`: no variation at all, a variation the
 *  registry does not hold, a first variation that is not a signedness, or a variation after one of
 *  a later kind. The mint sites are typed, so none of these is a `tsc` error; enumeration data is
 *  the only place one shows, and `tallyFanVariations` asks this of every candidate it counts. */
export function variationsDefect(variations: readonly string[]): string | undefined {
  try {
    return orderDefect(variations, (part) => kindIndex(parseVariation(part).name));
  } catch (e) {
    return `${variations.join('/')}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const kindIndex = (name: string): number => VARIATION_KINDS.indexOf(variationToken(name).variationKind);

/** `variationsDefect` past the registry lookup, which `kindOf` does (and throws from) so the tally
 *  can serve it from its own cache. */
function orderDefect(variations: readonly string[], kindOf: (part: string) => number): string | undefined {
  if (variations.length === 0) {
    return 'a candidate with no variations: it applies at least its signedness';
  }
  let previous = -1;
  for (const [i, part] of variations.entries()) {
    const kind = kindOf(part);
    if (i === 0 && VARIATION_KINDS[kind] !== 'signedness') {
      return `${variations.join('/')}: the first variation is '${part}', not a signedness`;
    }
    if (kind < previous) {
      return `${variations.join('/')}: '${part}' (${VARIATION_KINDS[kind]}) after a ${VARIATION_KINDS[previous]} variation`;
    }
    previous = kind;
  }
  return undefined;
}

/** How many of one fan's candidates carry one variation. `candidates` counts the whole fan —
 *  scored, dropped, withheld and never compiled alike — and `dropped`, `withheld` and
 *  `notCompiled` are the parts of that count the ranking did not score, each absent when 0.
 *  `notCompiled` is not a refusal: nothing was compiled (core stillborn.ts), and a tally that
 *  folded it into `dropped` would report compile failures that never ran. */
export interface VariationTally {
  candidates: number;
  dropped?: number;
  withheld?: number;
  notCompiled?: number;
}

interface NamedCandidate {
  variations: readonly string[];
}

/** Every variation a fan carried, keyed by its REGISTERED name, with how many of the fan's
 *  candidates carry it. A variation applied to a subject counts under its registered name
 *  (`coalesce-v0-v1` and `coalesce-v2-v3` are both `coalesce`), and a candidate counts once under
 *  each name it carries however many subjects it applies it to.
 *
 *  `fan` is ranking's four-way partition, which puts every enumerated candidate in exactly one
 *  list, so each signedness entry's `candidates` sums with the other's to the fan size.
 *
 *  A tally, not a factorisation: enumeration gates prune the fan, so the counts do not multiply to
 *  its size. Keys run in kind order, then by name, so two tallies of one fan serialize to the same
 *  bytes whatever order the fan was listed in.
 *
 *  Throws on any candidate whose name `variationsDefect` refuses — an unregistered variation, a
 *  first variation that is not a signedness, parts out of kind order. The bench tallies every fan
 *  it ranks to a verdict or refuses whole, every candidate of it, on both tiers, so this is where a
 *  malformed mint is caught: the artifact keeps only the winner's and the refused candidates' names,
 *  and a test that re-enumerated the synthetic tier to read the rest cost minutes and never saw the
 *  real one. A rank a scorer dies in leaves a `noncompile` row with no fan, so nothing is tallied
 *  there. */
export function tallyFanVariations(fan: {
  candidates: readonly NamedCandidate[];
  dropped: readonly NamedCandidate[];
  withheld: readonly NamedCandidate[];
  notCompiled: readonly NamedCandidate[];
}): Record<string, VariationTally> {
  const registeredName = new Map<string, string>();
  const nameOf = (part: string): string => {
    let name = registeredName.get(part);
    if (name === undefined) {
      name = parseVariation(part).name;
      registeredName.set(part, name);
    }
    return name;
  };
  const kindOfName = new Map<string, number>();
  const kindOf = (part: string): number => {
    const name = nameOf(part);
    let kind = kindOfName.get(name);
    if (kind === undefined) {
      kind = kindIndex(name);
      kindOfName.set(name, kind);
    }
    return kind;
  };
  const counts = new Map<string, { candidates: number; dropped: number; withheld: number; notCompiled: number }>();
  const add = (list: readonly NamedCandidate[], refusal: 'dropped' | 'withheld' | 'notCompiled' | undefined): void => {
    for (const c of list) {
      const defect = orderDefect(c.variations, kindOf);
      if (defect !== undefined) {
        throw new Error(`a fan candidate's name is malformed — ${defect} (packages/core/src/variation-tokens.ts)`);
      }
      for (const name of new Set(c.variations.map(nameOf))) {
        let n = counts.get(name);
        if (n === undefined) {
          n = { candidates: 0, dropped: 0, withheld: 0, notCompiled: 0 };
          counts.set(name, n);
        }
        n.candidates++;
        if (refusal !== undefined) {
          n[refusal]++;
        }
      }
    }
  };
  add(fan.candidates, undefined);
  add(fan.dropped, 'dropped');
  add(fan.withheld, 'withheld');
  add(fan.notCompiled, 'notCompiled');
  const names = [...counts.keys()].sort((a, b) => kindIndex(a) - kindIndex(b) || (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(
    names.map((name) => {
      const n = counts.get(name)!;
      return [
        name,
        {
          candidates: n.candidates,
          ...(n.dropped ? { dropped: n.dropped } : {}),
          ...(n.withheld ? { withheld: n.withheld } : {}),
          ...(n.notCompiled ? { notCompiled: n.notCompiled } : {}),
        },
      ];
    }),
  );
}
