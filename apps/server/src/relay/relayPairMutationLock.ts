const chains = new Map<number, Promise<void>>();

/** Serialize stop, start, apply, rollback, and teardown for one relay pair. */
export async function withRelayPairMutationLock<T>(
  relayPairId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = chains.get(relayPairId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  chains.set(relayPairId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (chains.get(relayPairId) === tail) {
      chains.delete(relayPairId);
    }
  }
}

/** Test-only: reset lock state between tests. */
export function resetRelayPairMutationLocksForTests(): void {
  chains.clear();
}