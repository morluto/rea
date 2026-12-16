export abstract class ArtifactProviderService<
  Provider extends { close(): Promise<void> },
> {
  constructor(readonly provider: Provider) {}

  close(): Promise<void> {
    return this.provider.close();
  }
}
