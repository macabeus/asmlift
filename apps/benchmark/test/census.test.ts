// rank.ts states several of its arguments as PROPERTIES of the published winners' variations — "no
// winner carries both of these", "this arm's winners all ride inside that pairing", "exactly one
// row wins under this variation". Written as prose those decay silently: the corpus grows, a variation is
// widened, and the paragraph still reads as verified because nothing re-derives it.
//
// So each property is asserted here, against the COMMITTED artifact, and each message names the
// rank.ts paragraph it guards. A count is deliberately not what is asserted (a count moves with
// every row added and would fail for reasons the paragraph is not about) — what is asserted is
// the property the paragraph's argument rests on.
//
// WHAT THIS CANNOT DO, the same limit citations.test.ts states for itself: the artifact holds
// each row's winner, not what the row would win with a variation ablated. A green assertion here says
// the property still holds, never that the mechanism behind it is still load-bearing.
import { readArtifactDir } from '@asmlift/bench-schema/artifact-fs';
import { hasVariation } from '@asmlift/core/variation-tokens';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const rows = readArtifactDir(join(import.meta.dirname, '..', 'results')).results as {
  id: string;
  asmlift?: { winnerVariations?: string[] };
}[];

/** Every row that published a winner, as `id` → `winnerVariations`. A row with no winner
 *  (declined, or every candidate failed to build) says nothing about any of these properties. */
const winners = rows.flatMap((r) =>
  r.asmlift?.winnerVariations !== undefined ? [{ id: r.id, variations: r.asmlift.winnerVariations }] : [],
);

const carrying = (name: string) => winners.filter((w) => hasVariation(w.variations, name));

describe("the properties of the winners' variations rank.ts argues from", () => {
  it('nothing at all published a winner, or the artifact is not the one these assertions are about', () => {
    // The guard on every assertion below: they are all "no winner does X", which an empty list
    // satisfies vacuously.
    expect(winners.length).toBeGreaterThan(0);
  });

  it('no winner carries both /orderbase and /setup-args — the corpus gate cannot see the per-FUNCTION licence reading', () => {
    // Guards the paragraph at the `hoists` roster in rank.ts, "AND THE SAME SKIP KEYED ON THE
    // LICENCE ITSELF WOULD BUY NOTHING": three wrong readings of an `orderLicensedGlobals` skip
    // delete the same four candidates, and a per-row variations/source diff catches two of them. It
    // cannot catch the PER-FUNCTION one, and this is why — that reading needs both variations in one
    // name to be observable, and no published winner carries both.
    const both = winners.filter(
      (w) =>
        (hasVariation(w.variations, 'orderbase') || hasVariation(w.variations, 'orderbase-scoped')) &&
        hasVariation(w.variations, 'setup-args'),
    );
    expect(both.map((w) => `${w.id}  ${w.variations.join('/')}`)).toEqual([]);
  });

  it('every /unreduce and /ptr-field winner outside a /vol-store pairing is named here', () => {
    // Guards the `/vol-store` × `/unreduce` (× `/ptr-field`) pairing note in rank.ts, which argues
    // what the standalone `respell`s cost from how rarely they win alone. They are kept so a
    // variation can LOSE on its own terms, which is only observable while the single-variation
    // candidate is in the fan — and a standalone winner this list does not name means the note's
    // premise moved.
    const unpaired = [...carrying('unreduce'), ...carrying('ptr-field')].filter(
      (w) => !hasVariation(w.variations, 'vol-store'),
    );
    expect(unpaired.map((w) => `${w.id}  ${w.variations.join('/')}`)).toEqual([
      'pokeemerald:CreateBattleTowerMon:agbcc  unsigned/unreduce/for-read',
      // the two-level loop exit (a nested search loop, lifted with a flag) and its goto-free control
      'synthetic:brk2lvl_flag:mwcc_242_81  unsigned/unreduce',
      'synthetic:brk2lvl:mwcc_242_81  unsigned/unreduce',
      // the same search loop inside a switch arm (whose goto lands on the arm's break) and its
      // if/else-arm control
      'synthetic:brk2sw_ctl:mwcc_242_81  unsigned/unreduce',
      'synthetic:brk2sw:mwcc_242_81  unsigned/unreduce',
      // a counted loop whose arms each step two pointers by 2: once unpre recomputes the latch's
      // `p + 2`, IDO's pointer walk reads closest as the index it was reduced from
      'synthetic:loop_elsebreak:ido7.1  unsigned/defsite/loop-entry/merge-names/unreduce',
      // a member array walked beside constant-offset reads: the un-reduced walk reads the member
      // subscript, the spelling that puts agbcc's member address in the preheader (and its
      // do/while reads as the `for` /for-read composes onto the respelled source)
      'synthetic:mixwalk:agbcc  unsigned/unreduce/for-read',
      'synthetic:mixwalk32:agbcc  unsigned/unreduce/for-read',
      // a loop over a local array strength-reduced into a pointer stepped through the frame
      'synthetic:stkwalk_call:mwcc_242_81  unsigned/unreduce',
      'synthetic:stkwalk_kr:mwcc_242_81  unsigned/unreduce',
      'synthetic:stkwalk_up:mwcc_242_81  unsigned/unreduce',
      // a local array of pointers read through agbcc's stepped frame pointer, then a call
      'synthetic:stkword_ix:agbcc  unsigned/unreduce',
      // the case-label goto's control, a counted loop over `gE[i]` whose index mwcc reduced
      'synthetic:sw_gotocase_inner:mwcc_242_81  signed/copy-defpos/loop-in-arg/unreduce',
      // a switch on `p[i]` in a counted loop: the mwcc controls of the stolen-likely-slot rows
      'synthetic:sw_h3:mwcc_242_81  signed/unreduce',
      'synthetic:sw_h4:mwcc_242_81  signed/unreduce',
      'synthetic:sw_h5:mwcc_242_81  signed/unreduce',
      // a jump-table loop whose case stores index `p` by the counter, as its source does
      'synthetic:sw_jtloop:mwcc_242_81  signed/unreduce',
      // the same loop with a call after the switch
      'synthetic:sw_jtloopcall:mwcc_242_81  signed/unreduce',
      // a counted loop over `gK[i]` whose case bodies a cross-jump shares
      'synthetic:sw_xjsib2:mwcc_242_81  unsigned/unreduce',
      // a counted `for` over `gTtA[i]` under a global bound, whose index mwcc reduced to a pointer
      'synthetic:ttg_for:mwcc_242_81  signed/unreduce',
    ]);
  });

  it('exactly one winner carries /no-ptr-elem, and it is the synthetic row the variation was built for', () => {
    // Guards the `/no-ptr-elem` census paragraph, "EXACTLY ONE WINNER IN THE ARTIFACT
    // CARRIES `/no-ptr-elem` — READ THAT ONE, NOT A ZERO". The paragraph's whole point is that a
    // zero over the REAL tier is 0 of ONE reaching row, so the variation's two-sidedness has to be read
    // off the synthetic row that inhabits it. A second winner would not be a failure of the variation,
    // but it would make that paragraph's framing wrong.
    expect(carrying('no-ptr-elem').map((w) => w.id)).toEqual(['synthetic:ptrelem:agbcc']);
  });
});
