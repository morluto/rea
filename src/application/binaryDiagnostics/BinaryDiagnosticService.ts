export abstract class BinaryDiagnosticService<
  Provider extends { close?(): Promise<void> },
> {
  constructor(readonly provider: Provider) {}

  close(): Promise<void> {
    return this.provider.close?.() ?? Promise.resolve();
  }
}
