export type ClientCatalogReader = (
  families: ReadonlySet<string> | undefined,
) => readonly { readonly name: string }[];

export function clientCatalogFixture(
  mode: string,
  readContracts?: ClientCatalogReader,
): {
  setupArguments: string[];
  assertNames(names: readonly string[], prefix?: string): void;
  check<T extends { readonly name: string }>(
    tools: readonly T[],
    prefix: string,
  ): T[];
};
