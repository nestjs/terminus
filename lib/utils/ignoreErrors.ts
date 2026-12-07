/**
 * Runs `fn` and ignores whatever it throws or rejects with.
 * Takes a function, not a promise, so a synchronous throw is caught too.
 */
export async function ignoreErrors(fn: () => unknown) {
  try {
    await fn();
  } catch {}
}
