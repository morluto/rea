import {
  flossStringsSchema,
  inspectFlossStringsInputSchema,
} from "../../domain/floss/flossStrings.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

/** Strings recovered by the caller-selected FLOSS command. */
export const FLOSS_TOOL_CONTRACTS = [
  {
    name: "inspect_floss_strings",
    cli: true,
    ...toolContractMetadata(
      "inspect_floss_strings",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        writesFilesystem: true,
      }),
    ),
    kind: "artifact-provider",
    description:
      "Recover the strings a local PE or shellcode file builds at run time (stack, tight and decoded strings) by running the installed FLOSS command (REA_FLOSS_COMMAND or floss on PATH) on a hashed private copy. Use it when static strings look sparse or a function assembles strings byte by byte. FLOSS emulates candidate functions; the file is never executed natively, and REA downloads nothing. Returns each string with its class, encoding and the function, program counter or decoding routine that produced it, bound to the file SHA-256 and the FLOSS version FLOSS reports. string_types selects classes (default stack, tight, decoded); static adds strings stored as bytes. A class FLOSS did not examine is reported as not examined, not as zero strings. Strings beyond max_strings are counted and coverage is partial. A file FLOSS cannot analyze is an input error with FLOSS's reason. command_timeout_ms, max_output_bytes and max_strings also have runtime settings. Complete Evidence is the result.",
    inputSchema: inspectFlossStringsInputSchema,
    outputSchema: evidenceResultOf(flossStringsSchema),
    examples: [
      {
        title: "Recover obfuscated strings from a Windows sample",
        input: { path: "/artifacts/sample.exe" },
      },
      {
        title:
          "Recover stack strings of at least 6 characters from 64-bit shellcode",
        input: {
          path: "/artifacts/payload.bin",
          string_types: ["stack", "tight"],
          min_length: 6,
          format: "sc64",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
