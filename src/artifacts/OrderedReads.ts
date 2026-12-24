type Settled<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: unknown };

export const consumeWithOrderedReads = async <Item, Value>(
  items: AsyncIterable<Item>,
  width: number,
  read: (item: Item) => Promise<Value> | undefined,
  consume: (item: Item, value: Value) => Promise<void>,
): Promise<void> => {
  const pending: {
    readonly item: Item;
    readonly result: Promise<Settled<Value>>;
  }[] = [];
  const consumeNext = async (): Promise<void> => {
    const next = pending.shift();
    if (next === undefined) return;
    const result = await next.result;
    if (!result.ok) throw result.error;
    await consume(next.item, result.value);
  };
  const iterator = items[Symbol.asyncIterator]();
  let iterating = true;
  try {
    while (iterating) {
      let step: IteratorResult<Item>;
      try {
        step = await iterator.next();
      } catch (cause: unknown) {
        iterating = false;
        while (pending.length > 0) await consumeNext();
        throw cause;
      }
      if (step.done === true) {
        iterating = false;
        break;
      }
      let started: Promise<Value> | undefined;
      try {
        started = read(step.value);
      } catch (cause: unknown) {
        while (pending.length > 0) await consumeNext();
        throw cause;
      }
      if (started === undefined) continue;
      pending.push({
        item: step.value,
        result: started.then(
          (value) => ({ ok: true, value }) as const,
          (error: unknown) => ({ ok: false, error }) as const,
        ),
      });
      if (pending.length >= width) await consumeNext();
    }
    while (pending.length > 0) await consumeNext();
  } finally {
    if (iterating) {
      try {
        await iterator.return?.();
      } catch {
        // Preserve the failure that interrupted enumeration and join every read.
      }
    }
    await Promise.all(pending.map(({ result }) => result));
  }
};
