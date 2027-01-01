const entryChains = new Map<number, Promise<void>>();

/** Serialize sni443 host-level reconcile on one entry profile. */
export async function withHostSni443MutationLock<T>(
  entryProfileId: number,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = entryChains.get(entryProfileId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  entryChains.set(entryProfileId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (entryChains.get(entryProfileId) === tail) {
      entryChains.delete(entryProfileId);
    }
  }
}

export function resetHostSni443LocksForTests(): void {
  entryChains.clear();
}