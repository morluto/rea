import {
  capaMatchesSchema,
  inspectCapaMatchesInputSchema,
} from "../../domain/capa/capaMatches.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata, toolEffects } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

/** Capability rules matched by the caller-selected capa command. */
export const CAPA_TOOL_CONTRACTS = [
  {
    name: "inspect_capa_matches",
    cli: true,
    ...toolContractMetadata(
      "inspect_capa_matches",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        writesFilesystem: true,
      }),
    ),
    kind: "artifact-provider",
    description:
      "Report what one local PE, ELF, .NET or shellcode file can do by running the installed capa command (REA_CAPA_COMMAND or capa on PATH) on a hashed private copy. The file is read, never executed; REA bundles no rules and downloads nothing. Rules from rules_path are copied into the same snapshot and bound by rule_set.sha256. Returns each matched capability rule with its namespace, ATT&CK and MBC identifiers and the addresses that satisfied it, bound to the file SHA-256 and the capa version capa reports. Library rules are counted, not listed. Addresses beyond max_matches_per_rule are counted and coverage is partial. A file capa cannot analyze is an input error with capa's reason. command_timeout_ms, max_output_bytes and max_matches_per_rule also have runtime settings. Complete Evidence is the result.",
    inputSchema: inspectCapaMatchesInputSchema,
    outputSchema: evidenceResultOf(capaMatchesSchema),
    examples: [
      {
        title: "List the capabilities of a Windows sample",
        input: { path: "/artifacts/sample.exe" },
      },
      {
        title: "Use a local rules checkout on 64-bit shellcode",
        input: {
          path: "/artifacts/payload.bin",
          rules_path: "/rules/capa-rules",
          format: "sc64",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
