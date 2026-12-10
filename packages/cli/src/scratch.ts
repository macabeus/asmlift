// Temp directories this process makes, and who removes them.
//
// A compile writes its source and object into a directory of its own, and `mkdtemp` removes nothing:
// before this module every candidate compile left its directory behind, and on 2026-12-10 the host's
// root filesystem ran out of INODES (2.36M top-level dirs in /tmp, ~16M files) with 36 GB still free.
//
// Three lifetimes, one owner each:
//   • `withScratchDir` — the directory is read only inside one call: removed when it returns or throws.
//   • `scratchDir` — the directory holds an OBJECT a caller reads after the compile returns. The
//     reader calls `releaseScratch(obj)` once it has scored it; a path this process did not make with
//     `scratchDir` (a candidate store's entry, a caller's own file) is never touched.
//   • `processScratchDir` — a directory a module reuses for its whole life (a compile slot): removed
//     when the process exits, never by a reader.
// Whatever is still registered when the process exits is removed then, so a reader that never
// releases costs the process's lifetime, not the disk's. A process killed by a signal it does not
// handle removes nothing; that is the one leak left.
//
// The registry lives on `globalThis`: vitest re-imports this module for every test file a worker
// runs, and one registry (and one `exit` listener) serves every copy.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

interface Registry {
  /** each directory made here, and whether a reader may release it (`scratchDir`) or only the
   *  process's exit may (`processScratchDir`) */
  dirs: Map<string, boolean>;
  /** something else that holds a directory until it is disposed (a compile outcome) */
  held: Set<Disposable>;
}

const KEY = Symbol.for('asmlift.scratch');
const registry = ((globalThis as { [KEY]?: Registry })[KEY] ??= (() => {
  const r: Registry = { dirs: new Map(), held: new Set() };
  process.on('exit', () => releaseAll(r));
  return r;
})());

/** Removal never throws: a directory that cannot be removed is left, and the error the caller is
 *  already carrying (a compile's refusal, a test's failure) is the one that reaches it. Whether it
 *  went is returned, so a directory that did not stays registered and the exit tries it again. */
function remove(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function releaseAll(r: Registry): void {
  for (const d of r.held) {
    try {
      d[Symbol.dispose]();
    } catch {
      // as `remove`
    }
  }
  r.held.clear();
  for (const dir of r.dirs.keys()) {
    remove(dir);
  }
  r.dirs.clear();
}

/** A fresh directory under `root` (the OS temp dir by default) that a reader releases with
 *  `releaseScratch`, or the process's exit removes. */
export function scratchDir(prefix: string, root: string = tmpdir()): string {
  const dir = mkdtempSync(join(root, prefix));
  registry.dirs.set(dir, true);
  return dir;
}

/** A fresh directory under `root` that lives until the process exits: no reader releases it. */
export function processScratchDir(prefix: string, root: string = tmpdir()): string {
  const dir = mkdtempSync(join(root, prefix));
  registry.dirs.set(dir, false);
  return dir;
}

/** Remove the `scratchDir` that `path` names — the directory itself, or a file directly inside it.
 *  Anything else is left alone: a path this process did not make, a `processScratchDir`, or one
 *  already released. */
export function releaseScratch(path: string): void {
  for (const dir of [path, dirname(path)]) {
    if (registry.dirs.get(dir) === true) {
      if (remove(dir)) {
        registry.dirs.delete(dir);
      }
      return;
    }
  }
}

/** `fn` over a fresh directory, removed when `fn` returns or throws. */
export function withScratchDir<T>(prefix: string, fn: (dir: string) => T, root?: string): T {
  const dir = scratchDir(prefix, root);
  try {
    return fn(dir);
  } finally {
    releaseScratch(dir);
  }
}

/** `fn` over a fresh `scratchDir` whose result a reader releases: removed at once when `fn` throws,
 *  since then no reader holds anything in it. */
export function scratchFor<T>(prefix: string, fn: (dir: string) => T, root?: string): T {
  const dir = scratchDir(prefix, root);
  try {
    return fn(dir);
  } catch (e) {
    releaseScratch(dir);
    throw e;
  }
}

/** Dispose `d` when the process exits, unless the returned function is called first (which
 *  disposes it now). */
export function disposeAtExit(d: Disposable): () => void {
  registry.held.add(d);
  return () => {
    if (registry.held.delete(d)) {
      d[Symbol.dispose]();
    }
  };
}

/** Remove every directory this process still holds and dispose everything registered — what the
 *  process's exit does; a test file's teardown calls it too (vitest.scratch.ts). */
export function releaseAllScratch(): void {
  releaseAll(registry);
}
