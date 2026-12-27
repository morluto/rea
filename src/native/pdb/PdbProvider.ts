import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import { PDB_PROVIDER } from "../../domain/investigationProviders.js";
import {
  MAX_INSPECT_PDB_READ_BYTES,
  PDB_FILE_CEILING_BYTES,
  pdbNameTextLimit,
  type InspectPdbInput,
  type Pdb,
} from "../../domain/native/pdb.js";
import { err, ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { PdbPort } from "../../ports/binaryDiagnostics/PdbPort.js";
import {
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  withStableArtifactHandle,
  type StableArtifactHandle,
} from "../../resources/index.js";
import { projectPeBinaryFailure } from "../pe/PeBinaryFailure.js";
import { parsePdbFromHandle, PDB_TEXT_LIMIT } from "./PdbParser.js";
import { matchPdbToPe, readPdbPeSide, withUnreadPe } from "./PdbPeMatch.js";

const OPERATION = "inspect_pdb";
const HEADER_PREFIX_BYTES = 4096;

const SELECTIONS = {
  path: {
    description: "PDB file",
    ceiling: {
      name: "The PDB whole-file ceiling (MSF block sizes up to 4096)",
      bytes: PDB_FILE_CEILING_BYTES,
    },
  },
  pe_path: {
    description: "image",
    ceiling: {
      name: "The PE whole-file ceiling (32-bit file offsets)",
      bytes: PE_FILE_CEILING_BYTES,
    },
  },
} as const;

interface Selection {
  readonly field: keyof typeof SELECTIONS;
  readonly path: string;
  completed?: Pdb;
  observed?: { readonly sha256: string; readonly bytes: number };
}

export class PdbProvider implements PdbPort {
  readonly identity = PDB_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, PDB_PROVIDER, OPERATION);
  }

  async inspect(input: InspectPdbInput, options?: ExecutionOptions) {
    let selection: Selection = { field: "path", path: input.path };
    try {
      return await this.#resources.run(async () => {
        const report = await this.#read(selection, input, options, (handle) =>
          parsePdbFromHandle(
            handle,
            { path: input.path, sha256: handle.sha256, bytes: handle.size },
            input,
            options?.signal,
          ),
        );
        const { pe_path: pePath } = input;
        if (pePath === undefined) return ok(report);
        selection = {
          field: "pe_path",
          path: pePath,
          ...(selection.completed === undefined
            ? {}
            : { completed: selection.completed }),
        };
        return ok(
          await this.#read(selection, input, options, async (handle) =>
            matchPdbToPe(
              report,
              await readPdbPeSide(handle, pePath, options?.signal),
            ),
          ),
        );
      }, options?.signal);
    } catch (cause) {
      return err(pdbFailure(cause, input, selection));
    }
  }

  #read(
    selection: Selection,
    input: InspectPdbInput,
    options: ExecutionOptions | undefined,
    parse: (handle: StableArtifactHandle) => Promise<Pdb>,
  ): Promise<Pdb> {
    return withStableArtifactHandle<Pdb>(
      selection.path,
      SELECTIONS[selection.field].ceiling.bytes,
      {
        readBudget: maxFileBytesReadBudget(
          input.max_file_bytes,
          MAX_INSPECT_PDB_READ_BYTES,
        ),
        retainBytes: (size) =>
          Math.min(size, HEADER_PREFIX_BYTES, input.max_file_bytes),
        signal: options?.signal,
        resourceScope: this.#resources,
        onIdentity: (identity) => {
          selection.observed = identity;
        },
        onVerifiedResult: (report) => {
          selection.completed =
            selection.field === "path" && input.pe_path !== undefined
              ? withUnreadPe(report)
              : report;
        },
      },
      async (handle) => {
        assertArtifactReadActive(options?.signal);
        const report = await parse(handle);
        assertArtifactReadActive(options?.signal);
        return report;
      },
    );
  }
}

const pdbFailure = (
  cause: unknown,
  input: InspectPdbInput,
  { field, path, completed, observed }: Selection,
) => {
  const { description, ceiling } = SELECTIONS[field];
  return projectPeBinaryFailure<typeof PDB_TEXT_LIMIT>(
    cause,
    { path, max_file_bytes: input.max_file_bytes },
    {
      operation: OPERATION,
      providerId: PDB_PROVIDER.id,
      field,
      description,
      fileCeiling: ceiling,
      limits: [PDB_TEXT_LIMIT],
      limitRecovery: (_limit, failure) => ({
        retryable: false,
        limit: pdbNameTextLimit(
          failure.maximum_bytes,
          failure.failure.limit.required,
        ),
      }),
      ...(completed === undefined ? {} : { completed }),
    },
    observed,
  );
};
