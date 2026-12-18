import { existsSync } from 'node:fs';

export const WATCHED_POLL_MS = 10_000;
export const MISSING_ROOT_POLL_MS = 30_000;

/**
 * Resolve adapter polling interval based on active watchers and existing roots.
 * Missing roots fall back to low-frequency probing so uninstalled tools stay quiet.
 */
export function resolveAdapterPollMs({
  watcherCount = 0,
  existingRootCount = 0,
  watchedMs = WATCHED_POLL_MS,
  fallbackMs = 4000,
  missingRootMs = MISSING_ROOT_POLL_MS,
} = {}) {
  if (watcherCount > 0) return watchedMs;
  if (existingRootCount > 0) return fallbackMs;
  return missingRootMs;
}

/**
 * Attach watchers for newly present directories and compute the next poll interval.
 */
export function syncAdapterWatchers({
  dirs = [],
  watchedDirs,
  watchers,
  createWatcher,
  watchedMs = WATCHED_POLL_MS,
  fallbackMs = 4000,
  missingRootMs = MISSING_ROOT_POLL_MS,
} = {}) {
  let existingRootCount = 0;
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    existingRootCount += 1;
    if (watchedDirs?.has(dir)) continue;
    try {
      const watcher = createWatcher?.(dir);
      if (watcher) {
        watcher.on?.('error', () => {});
        watchers?.push(watcher);
        watchedDirs?.add(dir);
      }
    } catch {
      // Unwatchable directory stays on fallbackMs polling
    }
  }
  const watcherCount = watchers?.length ?? 0;
  const pollMs = resolveAdapterPollMs({
    watcherCount,
    existingRootCount,
    watchedMs,
    fallbackMs,
    missingRootMs,
  });
  return {
    existingRootCount,
    watcherCount,
    pollMs,
    missingRoots: existingRootCount === 0,
  };
}
