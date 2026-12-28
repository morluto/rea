interface IdaDossierValues {
  readonly procedure: { readonly address: string; readonly name: string };
  readonly pseudocode: string;
  readonly assembly: readonly string[];
  readonly callees: readonly { readonly address: string }[];
}

export const assertSettledIdaDossier: (
  settled: Pick<IdaDossierValues, "procedure" | "pseudocode">,
  dossier: Pick<IdaDossierValues, "procedure" | "pseudocode">,
) => void;

export const assertIdaToolValue: (
  name: string,
  value: unknown,
  expected: {
    readonly dossier: IdaDossierValues;
    readonly settled: Pick<IdaDossierValues, "assembly">;
    readonly expectedString?: string | undefined;
    readonly expectedXref?: string | undefined;
  },
) => void;
