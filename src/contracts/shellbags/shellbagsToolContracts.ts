import {
  inspectShellbagsInputSchema,
  shellbagsResultSchema,
} from "../../domain/shellbags/shellbags.js";
import type { ToolContract } from "../toolContractTypes.js";
import { toolContractMetadata } from "../toolEffects.js";
import { evidenceResultOf } from "../toolOutputSchemaPrimitives.js";

export const SHELLBAGS_TOOL_CONTRACTS = [
  {
    name: "inspect_shellbags",
    ...toolContractMetadata("inspect_shellbags"),
    kind: "artifact-provider",
    description:
      "Inspect one explicit offline NTUSER.DAT or UsrClass.dat hive read-only and return bounded BagMRU/ShellItem Evidence. No live-registry access, hive mutation or deleted-record carving. Embedded FAT timestamps, MRU order and folder-view settings are retained separately; timestamps are not filesystem access logs and MRU chronology across folders is not established. Caller-supplied user attribution is the only attribution accepted.",
    inputSchema: inspectShellbagsInputSchema,
    outputSchema: evidenceResultOf(shellbagsResultSchema),
    examples: [
      {
        title: "Inspect an NTUSER hive",
        input: { path: "/artifacts/NTUSER.DAT", hiveKind: "ntuser" },
      },
      {
        title: "Inspect a hive with explicit profile attribution",
        input: {
          path: "/artifacts/UsrClass.dat",
          hiveKind: "usrclass",
          user: "alice",
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
