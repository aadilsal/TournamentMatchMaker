import { lazy, type ComponentType } from 'react';

const RELOAD_KEY = 'chunk-reload-at';

/** After a deploy an open tab asks for code files that no longer exist; reload once to get the new build. */
function reloadOnceForNewBuild(err: unknown): never {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(RELOAD_KEY) ?? 0);
  } catch {
    /* storage blocked: still reload once below */
  }
  if (Date.now() - last > 60_000) {
    try {
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
    window.location.reload();
  }
  throw err;
}

/** Lazy-load a named export from a dynamic import (pages use named exports). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyNamed(importer: () => Promise<Record<string, ComponentType<any>>>, exportName: string) {
  return lazy(() => importer().then((mod) => ({ default: mod[exportName] }), reloadOnceForNewBuild));
}
