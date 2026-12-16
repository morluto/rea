/** Carry the artifact provider and delegate its required close operation. */
export abstract class ArtifactProviderService<
  Provider extends { close(): Promise<void> },
> {
  constructor(readonly provider: Provider) {}

  close(): Promise<void> {
    return this.provider.close();
  }
}
