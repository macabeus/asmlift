// The temp-dir registry (src/scratch.ts): every directory a compile makes has one owner that removes
// it. Pinned because the opposite was the default for every compile seam, and on 2026-12-10 the
// leaked directories exhausted the host's inodes.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { compileFromCommand } from '../../src/compile-command';
import {
  disposeAtExit,
  processScratchDir,
  releaseAllScratch,
  releaseScratch,
  scratchDir,
  scratchFor,
  withScratchDir,
} from '../../src/scratch';

const HERE = import.meta.dirname;

// Each test reads a temp root of its own, so a directory another process makes cannot be counted.
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scratch-test-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('scratch directories', () => {
  test('a reader releases a scratchDir by the object in it; a path it did not make is left alone', () => {
    const dir = scratchDir('a-', root);
    const obj = join(dir, 'cand.o');
    writeFileSync(obj, 'x');
    const foreign = join(root, 'store');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'cand.o'), 'x');

    releaseScratch(join(foreign, 'cand.o'));
    expect(existsSync(foreign)).toBe(true);
    releaseScratch(obj);
    expect(existsSync(dir)).toBe(false);
    releaseScratch(obj); // twice is nothing
  });

  test('withScratchDir removes its directory on a throw, and the throw is the caller’s', () => {
    let seen = '';
    expect(() =>
      withScratchDir(
        'b-',
        (dir) => {
          seen = dir;
          throw new Error('the compile refused');
        },
        root,
      ),
    ).toThrow('the compile refused');
    expect(existsSync(seen)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  test('scratchFor keeps the directory for its reader on success and removes it on a throw', () => {
    const kept = scratchFor('c-', (dir) => dir, root);
    expect(existsSync(kept)).toBe(true);
    expect(() =>
      scratchFor(
        'c-',
        () => {
          throw new Error('no object');
        },
        root,
      ),
    ).toThrow('no object');
    expect(readdirSync(root)).toEqual([kept.slice(root.length + 1)]);
    releaseScratch(kept);
    expect(readdirSync(root)).toEqual([]);
  });

  test('a processScratchDir is not a reader’s to release; the end of the process removes it', () => {
    const slot = processScratchDir('d-', root);
    writeFileSync(join(slot, 'cand.o'), 'x');
    releaseScratch(join(slot, 'cand.o'));
    expect(existsSync(slot)).toBe(true);
    releaseAllScratch();
    expect(existsSync(slot)).toBe(false);
  });

  test('disposeAtExit: disposed once, by its own call or at the end', () => {
    let n = 0;
    const done = disposeAtExit({ [Symbol.dispose]: () => n++ });
    done();
    done();
    disposeAtExit({ [Symbol.dispose]: () => n++ });
    releaseAllScratch();
    releaseAllScratch();
    expect(n).toBe(2);
  });

  test('a process that exits normally leaves none of its scratch directories behind', () => {
    const script = join(root, 'child.ts');
    writeFileSync(
      script,
      [
        `import { processScratchDir, scratchDir } from ${JSON.stringify(join(HERE, '../../src/scratch.ts'))};`,
        `scratchDir('e-', ${JSON.stringify(root)});`,
        `processScratchDir('f-', ${JSON.stringify(root)});`,
      ].join('\n'),
    );
    const tsx = join(HERE, '../../../../node_modules/.bin/tsx');
    const r = spawnSync(tsx, [script], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(readdirSync(root)).toEqual(['child.ts']);
  });
});

describe('a decomp.yaml compile command', () => {
  test('the object a worker holds for its reader is removed at the end, not left behind', async () => {
    const was = process.env.TMPDIR;
    process.env.TMPDIR = root; // where @match-kit/compiler makes each compile's directory
    try {
      const compile = compileFromCommand('cp {{inputPath}} {{outputPath}}', { cwd: root });
      const obj = await compile('int f(void) { return 0; }\n', 'f', 'c');
      expect(existsSync(obj)).toBe(true);
      expect(obj.startsWith(root)).toBe(true);
      releaseAllScratch();
      expect(readdirSync(root)).toEqual([]);
    } finally {
      if (was === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = was;
      }
    }
  });
});
