import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  debuglinkSection,
  elfDebugCandidateFixture,
  elfDebugLinkFixture,
  FIXTURE_BUILD_ID_HEX,
  FIXTURE_DEBUG_NAME,
} from "../../src/native/elf/ElfDebugLink.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const debugLinkContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_elf_debug_link",
);

cliTest(
  "verifies a debug file while preserving both relative caller paths",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-elf-debug-link-cli-");
    const candidate = elfDebugCandidateFixture();
    const image = elfDebugLinkFixture({
      debuglink: debuglinkSection(FIXTURE_DEBUG_NAME, 0xae159abd, true),
    });
    const imagePath = join(root, "prog");
    const candidatePath = join(root, "prog.debug");
    await writeFile(imagePath, image);
    await writeFile(candidatePath, candidate);
    const selected = await cli.run({
      arguments: [
        "inspect-elf-debug-link",
        "prog",
        "--candidate-path",
        "prog.debug",
        "--json",
      ],
      cwd: root,
    });
    expect(selected.exitCode, selected.stderr).toBe(0);
    const evidence = debugLinkContract.outputSchema.parse(selected.json);
    expect(evidence.subject.local_path).toBe(imagePath);
    expect(evidence.caller_input_path).toBe("prog");
    expect(evidence.caller_input_paths).toEqual({
      candidate_path: "prog.debug",
    });
    expect(evidence.parameters).toEqual({
      path: imagePath,
      candidate_path: candidatePath,
    });
    expect(evidence.normalized_result.verification).toMatchObject({
      status: "matches",
      reason: null,
      crc32: {
        status: "match",
        expected_hex: "ae159abd",
        observed_hex: "ae159abd",
      },
      build_id: { status: "match", candidate_hex: FIXTURE_BUILD_ID_HEX },
    });
    expect(evidence.normalized_result.candidate).toMatchObject({
      path: candidatePath,
      format: "elf64",
      debug_info: "present",
      symtab: "present",
    });
    expect(evidence.normalized_result.debuglink.crc32_hex).toBe("ae159abd");
    expect(evidence.normalized_result.build_id.hex).toBe(FIXTURE_BUILD_ID_HEX);
    expect(evidence.normalized_result.debuglink.filename?.trust).toBe(
      "observed-untrusted",
    );
    const directory = dirname(imagePath);
    const globalDirectory =
      process.platform === "win32"
        ? `${directory.slice(0, 1)}/${directory.slice(3).replaceAll("\\", "/")}`
        : directory.slice(1);
    const separator = process.platform === "win32" ? "\\" : "/";
    expect(evidence.normalized_result.lookup_paths).toEqual(
      [
        [
          "build_id",
          `/usr/lib/debug/.build-id/${FIXTURE_BUILD_ID_HEX.slice(0, 2)}/${FIXTURE_BUILD_ID_HEX.slice(2)}.debug`,
        ],
        [
          "debug_subdirectory",
          `${directory}${separator}.debug${separator}${FIXTURE_DEBUG_NAME}`,
        ],
        [
          "global_debug_directory",
          `/usr/lib/debug/${globalDirectory}/${FIXTURE_DEBUG_NAME}`,
        ],
      ].map(([kind, path]) => ({ kind, path, trust: "observed-untrusted" })),
    );
  },
);

cliTest(
  "refuses an oversized debug candidate with --max-candidate-bytes recovery and recovers on retry",
  async ({ cli }) => {
    const root = await createTestTempDirectory(
      "rea-elf-debug-link-cli-candidate-budget-",
    );
    const candidate = elfDebugCandidateFixture();
    const image = elfDebugLinkFixture({
      debuglink: debuglinkSection(FIXTURE_DEBUG_NAME, 0xae159abd, true),
    });
    const imagePath = join(root, "prog");
    const candidatePath = join(root, "prog.debug");
    await writeFile(imagePath, image);
    await writeFile(candidatePath, candidate);

    const refused = await cli.run({
      arguments: [
        "inspect-elf-debug-link",
        imagePath,
        "--candidate-path",
        candidatePath,
        "--max-candidate-bytes",
        "16",
        "--json",
      ],
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_candidate_bytes",
          cli_flag: "--max-candidate-bytes",
          effective_value: 16,
          unit: "bytes",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default_value: 0xffffffff,
          applies_at: "next_call",
          required_value: candidate.length,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_elf_debug_link",
          control: "max_candidate_bytes",
        },
      },
      remediation: {
        action: expect.stringContaining("--max-candidate-bytes"),
      },
    });
    const partialObservation = debugLinkContract.outputSchema.parse(
      (refused.json as { details?: { partial_observation?: unknown } }).details
        ?.partial_observation,
    );
    expect(partialObservation.normalized_result.artifact.path).toBe(imagePath);
    expect(partialObservation.normalized_result.candidate).toBeNull();
    expect(partialObservation.normalized_result.limitation_codes).toContain(
      "candidate_read_incomplete",
    );

    const retried = await cli.run({
      arguments: [
        "inspect-elf-debug-link",
        imagePath,
        "--candidate-path",
        candidatePath,
        "--max-candidate-bytes",
        String(candidate.length),
        "--json",
      ],
    });
    expect(retried.exitCode, retried.stderr).toBe(0);
    const evidence = debugLinkContract.outputSchema.parse(retried.json);
    expect(evidence.parameters).toEqual({
      path: imagePath,
      candidate_path: candidatePath,
      max_candidate_bytes: candidate.length,
    });
    expect(evidence.normalized_result.verification?.status).toBe("matches");
  },
);
