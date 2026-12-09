// The Pipeline tab prints the PLAIN emitted source in its stage cards, so a callee declaration
// that source was fitted (`g1(a0 * a1)` hands a float only beside `int g1(float);`) has to show
// beside them whatever the ranking says. The Source tab's winner block is not on this tab.
import { TOOLCHAIN_TARGETS, targetFor } from '@asmlift/core/target';
import { decompileTraced } from '@asmlift/core/trace';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { Pipeline } from '../src/pages/playground/Pipeline';
import type { Ranking } from '../src/pages/playground/useRanking';

const FCALLV =
  '\t.text\n\t.globl\tfcallv\n\t.thumb_func\nfcallv:\n\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tg1\n\tpop\t{r0}\n\tbx\tr0\n';

test('the fitted callee declaration renders beside the stage cards, ranking off or settled', () => {
  const { report } = decompileTraced('fcallv', FCALLV, targetFor('agbcc', TOOLCHAIN_TARGETS.agbcc.canonicalFlags), {
    onGap: 'annotate',
  });
  expect(report.fittedCallees.map((r) => r.name)).toEqual(['g1']);
  for (const ranking of [{ status: 'off' }, { status: 'error', error: 'x' }] satisfies Ranking[]) {
    const out = renderToStaticMarkup(<Pipeline report={report} ranking={ranking} />);
    expect(out).toContain('int g1(float); /* fitted */');
  }
});
