// The argv scripts/gate-vitest.sh hands vitest, read off a stand-in `pnpm` that prints what it was
// given: no vitest starts, so the gate then fails on the missing summary, which is not under test.
import { processScratchDir } from '@asmlift/cli/scratch';
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { REPO_ROOT } from '../src/config';

const GATE = join(REPO_ROOT, 'scripts', 'gate-vitest.sh');

/** The arguments the gate passes to `pnpm`, one per element. */
function resolved(args: string[], env: Record<string, string> = {}): string[] {
  const bin = processScratchDir('gate-vitest-args-');
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nfor a in "$@"; do printf \'ARG %s\\n\' "$a"; done\n');
  chmodSync(join(bin, 'pnpm'), 0o755);
  const run = spawnSync('sh', [GATE, ...args], {
    encoding: 'utf8',
    env: { ...process.env, VITEST_MAX_WORKERS: '', ...env, PATH: `${bin}:${process.env.PATH}` },
  });
  expect(run.status).toBe(1);
  return (
    run.stdout
      .split('\n')
      .filter((l) => l.startsWith('ARG '))
      .map((l) => l.slice(4))
      // the JSON report's path is a fresh temp name on every run
      .filter((a) => !a.startsWith('--outputFile.json='))
  );
}

describe('the argv scripts/gate-vitest.sh resolves', () => {
  test('keeps `--maxWorkers 2` and carries no `--`, with or without the `--` pnpm forwards', () => {
    const plain = resolved(['--maxWorkers', '2']);
    expect(plain.slice(0, 3)).toEqual(['exec', 'vitest', 'run']);
    expect(plain).not.toContain('--');
    expect(plain.slice(-2)).toEqual(['--maxWorkers', '2']);
    expect(plain.filter((a) => a.startsWith('--maxWorkers'))).toEqual(['--maxWorkers']);
    expect(resolved(['--', '--maxWorkers', '2'])).toEqual(plain);
    expect(resolved(['--', '--maxWorkers=2', 'a file.test.ts']).slice(-2)).toEqual([
      '--maxWorkers=2',
      'a file.test.ts',
    ]);
  });

  test('starts 3 workers when none is named, and VITEST_MAX_WORKERS when it is set', () => {
    expect(resolved([])).toContain('--maxWorkers=3');
    expect(resolved(['--'])).toContain('--maxWorkers=3');
    expect(resolved(['--', 'x.test.ts'], { VITEST_MAX_WORKERS: '1' })).toContain('--maxWorkers=1');
  });
});
