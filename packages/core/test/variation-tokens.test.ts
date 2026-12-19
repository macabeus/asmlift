// The variation registry, held to itself and to the shipped targets.
//
// Whether the code that mints variations still mints every entry is `variation-mints.test.ts`. The
// corpus-scale checks live elsewhere: every name the enumerated corpus mints is refused by the
// bench's own `tallyFanVariations` (its refusals are pinned below), and every name the committed
// artifact publishes is `apps/benchmark/test/variation-closure.test.ts`, because only that tree
// reads the artifact and the dataset.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { enumerateCandidates } from '../src/rank';
import { SIGNEDNESS } from '../src/rank-variations';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC } from '../src/target';
import {
  VARIATION_KINDS,
  VARIATION_TOKENS,
  hasVariation,
  hasVariations,
  joinVariations,
  offeredOn,
  parseVariation,
  splitVariations,
  tallyFanVariations,
  variationToken,
  variationsDefect,
  withSubject,
} from '../src/variation-tokens';

const names = VARIATION_TOKENS.map((t) => t.name);

describe('the registry is well-formed', () => {
  test('one entry per name, each with exactly one known kind', () => {
    expect(new Set(names).size).toBe(names.length);
    for (const t of VARIATION_TOKENS) {
      expect(VARIATION_KINDS).toContain(t.variationKind);
    }
  });

  test('a name is one lowercase word that no candidate name or URL list splits', () => {
    for (const n of names) {
      expect(n).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    }
  });

  test('`winner` is never a variation: `bench fan --show` reserves it', () => {
    expect(names).not.toContain('winner');
  });

  test('the signedness variations are exactly the ones enumeration pins', () => {
    const signedness = VARIATION_TOKENS.filter((t) => t.variationKind === 'signedness').map((t) => t.name);
    expect(signedness).toEqual(SIGNEDNESS.map((s) => s.variation));
  });

  test('every subject-taking name is the longest match for its own subjects', () => {
    const cases: [string, string, string | undefined][] = [
      ['coalesce-v0-v1', 'coalesce', 'v0-v1'],
      ['coalesce-v1-v0', 'coalesce', 'v1-v0'],
      ['volatile', 'volatile', undefined],
      ['volatile-p1', 'volatile', 'p1'],
      ['volatile-p0-p1-p2', 'volatile', 'p0-p1-p2'],
      ['regcopy', 'regcopy', undefined],
      ['regcopy-ret', 'regcopy', 'ret'],
      ['regcopy-ret-fresh', 'regcopy', 'ret-fresh'],
      ['homesplit-0x40000d4.4s', 'homesplit', '0x40000d4.4s'],
      ['homesplit-gFoo<u8*>.1u', 'homesplit', 'gFoo<u8*>.1u'],
      ['sense-3', 'sense', '3'],
      ['livebase-block', 'livebase-block', undefined],
      ['orderbase-scoped', 'orderbase-scoped', undefined],
      ['vol-slot', 'vol-slot', undefined],
      ['site-sense', 'site-sense', undefined],
    ];
    for (const [part, name, subject] of cases) {
      expect(parseVariation(part)).toEqual(subject === undefined ? { name } : { name, subject });
    }
  });

  test('withSubject mints exactly what parseVariation reads back, and refuses a subject its pattern does not fit', () => {
    expect(withSubject('coalesce', 'v0-v1')).toBe('coalesce-v0-v1');
    expect(parseVariation(withSubject('regcopy', 'ret-fresh'))).toEqual({ name: 'regcopy', subject: 'ret-fresh' });
    expect(parseVariation(withSubject('homesplit', '0x40000d4.4s'))).toEqual({
      name: 'homesplit',
      subject: '0x40000d4.4s',
    });
    for (const [name, subject] of [
      ['sense', 'a'],
      ['coalesce', ''],
      ['volatile', 'slot'],
      ['regcopy', 'fresh'],
      ['homesplit', 'a/b'],
    ] as const) {
      expect(() => withSubject(name, subject)).toThrow(/takes no subject/);
    }
  });

  test('a part no registered variation spells throws, subject shape included', () => {
    for (const part of [
      'volatile-slot',
      'coalesce-',
      'coalesce-x',
      'sense-a',
      'regcopy-fresh',
      'livebase-p1',
      'scoped',
      'scopebase-coalesce-v2-v4',
      'nosuch',
      '',
    ]) {
      expect(() => parseVariation(part)).toThrow(/names no registered variation/);
    }
  });
});

describe('hasVariation / hasVariations compare whole variations and refuse unregistered names', () => {
  const v = ['signed', 'livebase-block', 'volatile-p0-p1', 'nearbase', 'sinkinit'];

  test('an omitted subject matches any subject; a given one matches exactly', () => {
    expect(hasVariation(v, 'volatile')).toBe(true);
    expect(hasVariation(v, 'volatile', 'p0-p1')).toBe(true);
    expect(hasVariation(v, 'volatile', 'p0')).toBe(false);
    expect(hasVariation(['unsigned', 'volatile'], 'volatile', 'p0')).toBe(false);
  });

  test('a `null` subject matches only the variation applied without one', () => {
    expect(hasVariation(['unsigned', 'regcopy'], 'regcopy', null)).toBe(true);
    expect(hasVariation(['unsigned', 'regcopy-ret'], 'regcopy', null)).toBe(false);
    expect(hasVariation(['unsigned', 'regcopy-ret'], 'regcopy')).toBe(true);
    expect(hasVariation(['unsigned', 'unmerge'], 'unmerge', null)).toBe(true);
  });

  test('never a substring: `livebase` is not `livebase-block`', () => {
    expect(hasVariation(v, 'livebase-block')).toBe(true);
    expect(hasVariation(v, 'livebase')).toBe(false);
  });

  test('a stale predicate throws instead of passing', () => {
    expect(() => hasVariation(v, 'nosuch')).toThrow(/not a registered variation/);
    expect(() => hasVariation(v, 'unmerge', 'p0')).toThrow(/takes no subject/);
    expect(() => hasVariation(v, 'volatile', 'slot')).toThrow(/takes no subject/);
    expect(() => hasVariation(['unsigned', 'nosuch'], 'unmerge')).toThrow(/names no registered variation/);
    expect(() => hasVariations(v, ['nearbase', 'nosuch'])).toThrow(/not a registered variation/);
    expect(() => hasVariations(v, [])).toThrow();
  });

  test('hasVariations matches an adjacent run, in order', () => {
    expect(hasVariations(v, ['nearbase', 'sinkinit'])).toBe(true);
    expect(hasVariations(v, ['livebase-block', 'volatile'])).toBe(true);
    expect(hasVariations(v, ['livebase-block', 'nearbase'])).toBe(false);
    expect(hasVariations(v, ['sinkinit', 'nearbase'])).toBe(false);
  });

  test('variationToken names a registered variation or throws', () => {
    expect(variationToken('raw-globals').variationKind).toBe('symbol-map');
    expect(() => variationToken('winner')).toThrow();
  });
});

// A name is printed, typed back, hashed and used as a key through its `/` join, so the join has to
// be injective: two different lists must never print alike.
describe('the `/` join names exactly one list of variations', () => {
  test('a list joins to its printed name and splits back to itself', () => {
    expect(joinVariations(['unsigned', 'defsite', 'raw-globals'])).toBe('unsigned/defsite/raw-globals');
    expect(splitVariations('unsigned/defsite/raw-globals')).toEqual(['unsigned', 'defsite', 'raw-globals']);
    expect(splitVariations(joinVariations(['signed']))).toEqual(['signed']);
  });

  test('an entry holding `/` cannot be joined, so `["a/b"]` and `["a", "b"]` never share a name', () => {
    expect(joinVariations(['a', 'b'])).toBe('a/b');
    expect(() => joinVariations(['a/b'])).toThrow(/cannot be one variation/);
    expect(() => joinVariations(['unsigned', 'orderbase/scoped'])).toThrow(/cannot be one variation/);
  });

  test('an empty entry or an empty list is refused both ways', () => {
    expect(() => joinVariations([])).toThrow();
    expect(() => joinVariations(['unsigned', ''])).toThrow(/cannot be one variation/);
    for (const name of ['', 'unsigned//defsite', '/unsigned', 'unsigned/']) {
      expect(() => splitVariations(name)).toThrow(/cannot be one variation/);
    }
  });
});

// A row's published `fanVariations` is this tally over ranking's partition of its fan.
describe('tallyFanVariations counts the candidates carrying each registered variation', () => {
  type Named = { variations: readonly string[] };
  /** A real fan with subject-taking variations (`volatile-p0`, `homesplit-…`) and three kinds,
   *  split four ways the way ranking partitions one. */
  const fan = enumerateCandidates(
    'dmapoll',
    readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-dmapoll.s'), 'utf8'),
    ARMV4T_AGBCC,
  );
  const quarter = (r: number): Named[] => fan.filter((_, i) => i % 4 === r);
  const partition = { candidates: quarter(0), dropped: quarter(1), withheld: quarter(2), notCompiled: quarter(3) };
  const carrying = (list: readonly Named[], name: string): number =>
    list.filter((c) => hasVariation(c.variations, name)).length;

  test('the fixture exercises subjects, several kinds and all four lists', () => {
    const parts = fan.flatMap((c) => c.variations);
    expect(parts.some((p) => parseVariation(p).subject !== undefined)).toBe(true);
    expect(new Set(parts.map((p) => variationToken(parseVariation(p).name).variationKind)).size).toBeGreaterThan(2);
    expect(Object.values(partition).every((l) => l.length > 0)).toBe(true);
  });

  test('each count equals a direct count over the enumeration, refusals included', () => {
    const expected = Object.fromEntries(
      names
        .filter((n) => carrying(fan, n) > 0)
        .map((n) => {
          const dropped = carrying(partition.dropped, n);
          const withheld = carrying(partition.withheld, n);
          const notCompiled = carrying(partition.notCompiled, n);
          return [
            n,
            {
              candidates: carrying(fan, n),
              ...(dropped ? { dropped } : {}),
              ...(withheld ? { withheld } : {}),
              ...(notCompiled ? { notCompiled } : {}),
            },
          ];
        }),
    );
    expect(tallyFanVariations(partition)).toEqual(expected);
  });

  test('the two signedness entries sum to the fan size', () => {
    const t = tallyFanVariations(partition);
    expect((t.unsigned?.candidates ?? 0) + (t.signed?.candidates ?? 0)).toBe(fan.length);
  });

  test('a candidate counts once under each registered name, however many subjects it applies', () => {
    const t = tallyFanVariations({
      candidates: [{ variations: ['unsigned', 'coalesce-v0-v1', 'coalesce-v2-v3', 'volatile-p0'] }],
      dropped: [{ variations: ['signed', 'volatile', 'raw-globals'] }],
      withheld: [],
      notCompiled: [{ variations: ['signed', 'coalesce-v4-v5'] }],
    });
    expect(t).toEqual({
      unsigned: { candidates: 1 },
      signed: { candidates: 2, dropped: 1, notCompiled: 1 },
      coalesce: { candidates: 2, notCompiled: 1 },
      volatile: { candidates: 2, dropped: 1 },
      'raw-globals': { candidates: 1, dropped: 1 },
    });
  });

  test('keys run in kind order, then by name, whatever order the fan is listed in', () => {
    const forward = tallyFanVariations(partition);
    const reversed = tallyFanVariations({
      candidates: [...partition.withheld].reverse(),
      dropped: [...partition.dropped].reverse(),
      withheld: [...partition.candidates].reverse(),
      notCompiled: [...partition.notCompiled].reverse(),
    });
    expect(Object.keys(reversed)).toEqual(Object.keys(forward));
    const kinds = Object.keys(forward).map((n) => VARIATION_KINDS.indexOf(variationToken(n).variationKind));
    expect(kinds).toEqual([...kinds].sort((a, b) => a - b));
    for (const kind of new Set(kinds)) {
      const inKind = Object.keys(forward).filter(
        (n) => VARIATION_KINDS.indexOf(variationToken(n).variationKind) === kind,
      );
      expect(inKind).toEqual([...inKind].sort());
    }
    expect(JSON.stringify(tallyFanVariations({ ...partition, candidates: [...partition.candidates].reverse() }))).toBe(
      JSON.stringify(forward),
    );
  });

  test('an unregistered variation throws', () => {
    expect(() =>
      tallyFanVariations({
        candidates: [{ variations: ['unsigned', 'nosuch'] }],
        dropped: [],
        withheld: [],
        notCompiled: [],
      }),
    ).toThrow(/names no registered variation/);
  });

  // The bench tallies every fan it ranks, so these throws are what refuse a malformed mint on both
  // tiers — each in whichever of the four lists the candidate landed in.
  test.each([
    [['defsite', 'unsigned'], /the first variation is 'defsite', not a signedness/],
    [['unsigned', 'raw-globals', 'defsite'], /'defsite' \(structure\) after a symbol-map variation/],
    [['signed', 'unmerge', 'setup-args'], /'setup-args' \(lift\) after a respell variation/],
    [[], /no variations/],
  ])('a candidate named %j throws', (variations, message) => {
    for (const list of ['candidates', 'dropped', 'withheld', 'notCompiled'] as const) {
      const lists: Record<typeof list, Named[]> = { candidates: [], dropped: [], withheld: [], notCompiled: [] };
      lists[list] = [{ variations }];
      expect(() => tallyFanVariations(lists)).toThrow(message);
    }
  });

  test('every candidate of a real fan is well-formed, and its tally does not throw', () => {
    expect(fan.flatMap((c) => variationsDefect(c.variations) ?? [])).toEqual([]);
    expect(() => tallyFanVariations(partition)).not.toThrow();
  });
});

describe('variationsDefect names what is wrong with a name, and nothing for a well-formed one', () => {
  test('well-formed: signedness first, kinds non-decreasing, repeats of one kind allowed', () => {
    expect(variationsDefect(['unsigned'])).toBeUndefined();
    expect(variationsDefect(['signed', 'defsite', 'flip-join', 'coalesce-v0-v1', 'volatile-p0', 'raw-globals'])).toBe(
      undefined,
    );
  });

  test('defects come back as text, an unregistered part included, never a throw', () => {
    expect(variationsDefect(['unsigned', 'nosuch'])).toMatch(/^unsigned\/nosuch: 'nosuch' names no registered/);
    expect(variationsDefect(['winner'])).toMatch(/names no registered variation/);
    expect(variationsDefect(['raw-globals', 'unsigned'])).toMatch(/not a signedness/);
  });
});

// A registry entry's target gate is the rule enumeration applies (`respell` and the hoist roster ask
// `offeredOn`), so what each shipped target withholds is stated here once, per target.
describe('a target gate withholds a variation where its compiler behavior says', () => {
  const withheld = (target: typeof ARMV4T_AGBCC) =>
    VARIATION_TOKENS.filter((t) => !offeredOn(target, [t.name])).map((t) => t.name);

  test('each shipped target withholds exactly these variations on their own', () => {
    expect(withheld(ARMV4T_AGBCC)).toEqual(['advance', 'int-cell']);
    const unfolding = ['offmember', 'basefold', 'unfolded', 'orderbase', 'orderbase-scoped', 'nearbase'];
    // and `/argmul`, whose two spellings agbcc alone builds apart; `/bound-local` only on mwcc, which
    // builds a bound held in a local and the literal into one object; `/top-test` only on IDO, which
    // builds a `for` and the guarded `do-while` it reads into one object; `/narrow-member` everywhere
    // but agbcc, whose narrow member store alone takes another path than the subscript
    expect(withheld(MIPS_IDO)).toEqual(['top-test', 'narrow-member', ...unfolding, 'argmul']);
    expect(withheld(MIPS_GCC)).toEqual(['narrow-member', ...unfolding, 'argmul']);
    expect(withheld(PPC_MWCC)).toEqual(['narrow-member', ...unfolding, 'bound-local', 'argmul']);
  });

  test('the variation a gate names in `unlessWith` lifts it, with or without a subject', () => {
    expect(offeredOn(ARMV4T_AGBCC, ['unsigned', 'advance'])).toBe(false);
    expect(offeredOn(ARMV4T_AGBCC, ['unsigned', 'advance', 'volatile'])).toBe(true);
    expect(offeredOn(ARMV4T_AGBCC, ['unsigned', 'advance', withSubject('volatile', 'p0')])).toBe(true);
    expect(offeredOn(MIPS_IDO, ['unsigned', 'basefold', 'sinkinit'])).toBe(false);
  });
});
