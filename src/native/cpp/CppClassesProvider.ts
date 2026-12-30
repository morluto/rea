import {
  maxFileBytesReadBudget,
  PE_FILE_CEILING_BYTES,
} from "../../domain/artifactReadBudget.js";
import { projectPeBinaryFailure } from "../pe/PeBinaryFailure.js";
import {
  closeArtifactScope,
  withStableArtifactHandle,
  assertArtifactReadActive,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type { CppClassesPort } from "../../ports/binaryDiagnostics/CppClassesPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  BinaryFormatFailure,
  hasElfMagic,
} from "../../domain/binaryContainer.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  cppRecordLimit,
  MAX_INSPECT_CPP_FILE_BYTES,
  type CppClasses,
  type InspectCppClassesInput,
} from "../../domain/native/cppClasses.js";
import { readPeImageFromReader } from "../../domain/native/peImage.js";
import { err, ok } from "../../domain/result.js";
import { CPP_CLASSES_PROVIDER } from "../../domain/investigationProviders.js";
import { CPP_RECORD_LIMIT } from "./CppRecordBudget.js";
import { parseItaniumClassesFromHandle } from "./ItaniumClassesParser.js";
import { parseMfcClassesFromHandle } from "../pe/MfcClassesParser.js";
import { peCodeStubMachine } from "../pe/PeCodeStub.js";
import { PeSectionBytes } from "../pe/PeSectionBytes.js";
import { parseRttiClassesFromHandle } from "../pe/RttiClassesParser.js";

const OPERATION = "inspect_cpp_classes";
const HEADER_PREFIX_BYTES = 4096;

const parseCppClasses = async (
  source: PrefixedByteSource,
  artifact: CppClasses["artifact"],
  input: InspectCppClassesInput,
  signal: AbortSignal | undefined,
): Promise<CppClasses> => {
  if (hasElfMagic(source.prefix)) {
    if (input.kind !== "rtti")
      throw new BinaryFormatFailure(
        "unsupported",
        `MFC records exist only in Windows PE images and this file is ELF; use kind rtti instead of ${input.kind}`,
      );
    return parseItaniumClassesFromHandle(
      source,
      artifact,
      OPERATION,
      input,
      signal,
    );
  }
  if (!isMzImage(source.prefix))
    throw new BinaryFormatFailure(
      "unrecognized",
      "C++ classes are read from Windows PE and ELF files, and this file is neither",
    );
  const pe = await readPeImageFromReader(source);
  if (!peCodeStubMachine(pe.pe_machine))
    throw new BinaryFormatFailure(
      "unsupported",
      `C++ classes are read from x86, x64 and ARM64 images; this image is for machine ${hex(pe.pe_machine)}`,
    );
  const image = { pe, sections: await PeSectionBytes.load(source, pe) };
  const { kind } = input;
  return kind === "rtti"
    ? parseRttiClassesFromHandle(source, artifact, image, input, signal)
    : parseMfcClassesFromHandle(
        source,
        artifact,
        image,
        { ...input, kind },
        signal,
      );
};

const isMzImage = (prefix: Buffer): boolean =>
  prefix[0] === 0x4d && prefix[1] === 0x5a;

export class CppClassesProvider implements CppClassesPort {
  readonly identity = CPP_CLASSES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, CPP_CLASSES_PROVIDER, OPERATION);
  }

  async inspect(input: InspectCppClassesInput, options?: ExecutionOptions) {
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    let completed: CppClasses | undefined;
    try {
      return await this.#resources.run(async () => {
        const report = await withStableArtifactHandle<CppClasses>(
          input.path,
          PE_FILE_CEILING_BYTES,
          {
            readBudget: maxFileBytesReadBudget(
              input.max_file_bytes,
              MAX_INSPECT_CPP_FILE_BYTES,
            ),
            retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
            signal: options?.signal,
            resourceScope: this.#resources,
            onIdentity: (identity) => {
              observed = identity;
            },
            onVerifiedResult: (value) => {
              completed = value;
            },
          },
          async (handle) => {
            assertArtifactReadActive(options?.signal);
            const report = await parseCppClasses(
              handle,
              { path: input.path, sha256: handle.sha256, bytes: handle.size },
              input,
              options?.signal,
            );
            assertArtifactReadActive(options?.signal);
            return report;
          },
        );
        return ok(report);
      }, options?.signal);
    } catch (cause) {
      const failure = projectPeBinaryFailure<typeof CPP_RECORD_LIMIT>(
        cause,
        input,
        {
          operation: OPERATION,
          providerId: CPP_CLASSES_PROVIDER.id,
          fileCeiling: {
            name: "The C++ classes whole-file ceiling (4 GiB)",
            bytes: PE_FILE_CEILING_BYTES,
          },
          limits: [CPP_RECORD_LIMIT],
          limitRecovery: (_limit, failure) => {
            const { required } = failure.failure.limit;
            return {
              retryable: false,
              limit: {
                ...cppRecordLimit(failure.maximum_bytes),
                ...(typeof required === "number"
                  ? { required_value: required }
                  : {}),
              },
            };
          },
          ...(completed === undefined ? {} : { completed }),
        },
        observed,
      );
      return err(failure);
    }
  }
}
