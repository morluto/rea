export class ServedOrder {
  #keys: string[] = [];
  readonly #known = new Map<string, Set<string>>();

  get keys(): readonly string[] {
    return this.#keys;
  }

  reset(keys: readonly string[]): void {
    this.#keys = [...keys];
  }

  place(key: string, members: readonly string[], at: number): void {
    const anchor =
      at < members.length
        ? this.#keys.indexOf(members[at]!)
        : members.length > 0
          ? this.#keys.indexOf(members.at(-1)!) + 1
          : this.#keys.length;
    this.#keys.splice(anchor, 0, key);
  }

  arrange(keys: readonly string[]): void {
    if (keys.length === 0) return;
    const wanted = new Set(keys);
    let next = 0;
    for (let index = 0; index < this.#keys.length; index++) {
      if (wanted.has(this.#keys[index]!)) this.#keys[index] = keys[next++]!;
    }
  }

  remove(key: string): void {
    const index = this.#keys.indexOf(key);
    if (index !== -1) this.#keys.splice(index, 1);
  }

  remember(type: string, collection: string): void {
    const collections = this.#known.get(type) ?? new Set<string>();
    this.#known.set(type, collections.add(collection));
  }

  known(type: string): readonly string[] {
    return [...(this.#known.get(type) ?? [])];
  }
}
