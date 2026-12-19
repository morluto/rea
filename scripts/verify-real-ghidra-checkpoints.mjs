#!/usr/bin/env node
import { sha256File } from "./lib/verifier-file-sha256.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";

import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireMcpToolError } from "./lib/mcp-verifier-results.mjs";
import {
  requireCheckpointCliRefusal,
  assertCheckpointRefusalPreservesManifest,
} from "./lib/ghidra-checkpoint-refusal.mjs";
import {
  createVerifierRun,
  createVerifierPhaseRecorder,
} from "./lib/verifier-run.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import {
  finishGhidraRetainedWorkspace,
  openGhidraRetainedWorkspaceMcp,
} from "./lib/ghidra-retained-workspace.mjs";
import { ghidraCheckpointEnvironment } from "./lib/ghidra-checkpoint-environment.mjs";

if (process.platform === "win32")
  throw new Error(
    "Owned Ghidra checkpoints currently support Linux/macOS only.",
  );
const run = createVerifierRun();
const workspace = await VerifierFixture.open({
  prefix: "rea-ghidra-checkpoints-",
  private: false,
});
const root = workspace.path;
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const sourcePath = join(root, "fixture.c"),
  target = join(root, "checkpoint-fixture");
const env = ghidraCheckpointEnvironment(process.env, root);
const { TMPDIR: runtime, REA_GHIDRA_CHECKPOINT_DIR: checkpointDirectory } = env;
const commands = await createVerifierCommands();
const report = {
  verifier: "ghidra-owned-checkpoints",
  phases: [],
  target: null,
};

const phase = createVerifierPhaseRecorder(report.phases);
function assertEntryComment(analysis, text) {
  assert.deepEqual(
    analysis.comments
      .filter(
        (row) =>
          row.address === analysis.procedure.address && row.kind === "comment",
      )
      .map((row) => row.text),
    [text],
  );
  assert.match(analysis.pseudocode, /value/);
}

async function cli(
  procedure,
  flags = [],
  path = target,
  command = "decompile",
) {
  try {
    const { stdout } = await commands.exec(
      process.execPath,
      [
        entrypoint,
        command,
        "--detail",
        "complete",
        path,
        procedure,
        "--provider",
        "ghidra",
        "--json",
        ...flags,
      ],
      { env, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  } catch (cause) {
    if (cause instanceof Error && cause.snapshot?.stdout?.text !== undefined) {
      cause.stdout = cause.snapshot.stdout.text;
      cause.stderr = cause.snapshot.stderr.text;
    }
    throw cause;
  }
}
const connect = (environment = {}) =>
  openGhidraRetainedWorkspaceMcp({
    commands,
    entrypoint,
    env: { ...env, ...environment },
    name: "rea-ghidra-checkpoint-verifier",
    label: "checkpoint MCP connection",
  });
let manifestPath;
const manifest = async () => JSON.parse(await readFile(manifestPath, "utf8"));
try {
  await mkdir(runtime);
  await writeFile(
    sourcePath,
    `typedef struct CheckpointRecord { int value; int flag; } CheckpointRecord;
__attribute__((noinline)) int rea_checkpoint_leaf(CheckpointRecord *record) { return record->value * 7 + record->flag; }
int main(void) { CheckpointRecord record = { 3, 11 }; return rea_checkpoint_leaf(&record); }
`,
  );
  await commands.exec(
    "cc",
    [
      "-O0",
      "-g",
      "-gdwarf-4",
      "-fno-inline",
      ...(process.platform === "darwin" ? ["-c"] : []),
      sourcePath,
      "-o",
      target,
    ],
    { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const targetDigest = await sha256File(target);
  report.target = {
    sha256: targetDigest,
    source: `self-built C struct/function ${process.platform === "darwin" ? "object" : "executable"} fixture; never executed`,
    host: process.platform,
    architecture: process.arch,
  };
  let original, initialManifest;
  const snapshotPath = join(root, "analysis-snapshot.json");
  await phase(
    "a cold MCP session keeps its live Program across initial save and repeated open",
    async () => {
      const cold = await connect({
        REA_GHIDRA_CHECKPOINT_DIR: join(root, "cold-session-checkpoints"),
      });
      try {
        await cold.call("open_binary", { path: target, provider_id: "ghidra" });
        await cold.call("procedure_pseudo_code", {
          detail: "complete",
          procedure: "rea_checkpoint_leaf",
        });
        const id = (await cold.call("binary_session")).analysis_run.run_id;
        await cold.call("annotate_native_function", {
          procedure: "rea_checkpoint_leaf",
          comment: "cold-session unsaved comment",
        });
        await cold.call("open_binary", { path: target, provider_id: "ghidra" });
        assert.equal(
          (await cold.call("binary_session")).analysis_run.run_id,
          id,
        );
        const current = await cold.call("analyze_function", {
          detail: "complete",
          procedure: "rea_checkpoint_leaf",
        });
        assertEntryComment(current, "cold-session unsaved comment");
        await cold.call("close_binary");
        return { same_live_run: true, unsaved_metadata_retained: true };
      } finally {
        await cold.close();
      }
    },
  );
  await phase("first analysis creates a checkpoint", async () => {
    original = await cli("rea_checkpoint_leaf", ["--snapshot", snapshotPath]);
    assert.match(JSON.stringify(original.normalized_result), /value/);
    const keys = await readdir(checkpointDirectory);
    assert.equal(keys.length, 1);
    manifestPath = join(checkpointDirectory, keys[0], "current.json");
    initialManifest = await manifest();
    assert.equal(initialManifest.target_sha256, targetDigest);
    assert.deepEqual(
      original.analysis_profile.parameters.owned_checkpoint.state,
      { kind: "initial-analysis" },
    );
    return {
      provider_version: original.provider.version,
      response_bytes: Buffer.byteLength(JSON.stringify(original)),
    };
  });
  await phase(
    "the first checkpoint publication preserves initial immutable snapshot identity",
    async () => {
      const cached = await cli("rea_checkpoint_leaf", [
        "--snapshot",
        snapshotPath,
      ]);
      assert.deepEqual(cached, original);
      assert.deepEqual(await manifest(), initialManifest);
      return {};
    },
  );
  await phase(
    "fresh CLI restores the Program and does not rewrite it",
    async () => {
      const restored = await cli("rea_checkpoint_leaf");
      assert.deepEqual(restored.normalized_result, original.normalized_result);
      assert.equal(
        restored.analysis_profile.digest,
        original.analysis_profile.digest,
      );
      assert.ok(
        restored.limitations.some((value) =>
          value.includes(initialManifest.source.sha256),
        ),
      );
      assert.deepEqual(await manifest(), initialManifest);
      return {
        checkpoint_sha256: initialManifest.source.sha256,
        response_bytes: Buffer.byteLength(JSON.stringify(restored)),
      };
    },
  );
  await phase(
    "another path with identical target bytes reuses the same Program",
    async () => {
      const alias = join(root, "renamed-target");
      await copyFile(target, alias);
      const restored = await cli("rea_checkpoint_leaf", [], alias);
      assert.deepEqual(restored.normalized_result, original.normalized_result);
      assert.equal(restored.caller_input_path, alias);
      assert.deepEqual(await manifest(), initialManifest);
      return {};
    },
  );
  await phase(
    "refused edits leave a restored checkpoint untouched",
    async () => {
      const reader = await connect();
      try {
        await reader.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        const refused = requireMcpToolError(
          await reader.raw("define_native_data_types", {
            declarations: "struct CheckpointRejected { ;",
          }),
        );
        assert.equal(refused.code, "invalid_request");
        assert.equal(
          refused.details?.diagnostics?.remote_code,
          "invalid_type_declarations",
        );
        await reader.call("close_binary");
        assert.deepEqual(
          await manifest(),
          initialManifest,
          "A rejected definition must leave the saved checkpoint unchanged",
        );
        return { refused_definition_kept_checkpoint: true };
      } finally {
        await reader.close();
      }
    },
  );
  await phase(
    "MCP preserves a live run, shares the target with a second session, and refuses its later save",
    async () => {
      const active = await connect();
      try {
        await active.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        await active.call("procedure_pseudo_code", {
          detail: "complete",
          procedure: "rea_checkpoint_leaf",
        });
        const id = (await active.call("binary_session")).analysis_run.run_id;
        const other = await connect();
        try {
          await other.call("open_binary", {
            path: target,
            provider_id: "ghidra",
          });
          const shared = await other.call("procedure_pseudo_code", {
            detail: "complete",
            procedure: "rea_checkpoint_leaf",
          });
          assert.match(JSON.stringify(shared), /value/);
          await other.call("annotate_native_function", {
            procedure: "rea_checkpoint_leaf",
            comment: "REA checkpoint comment from the later session",
          });
          await active.call("open_binary", {
            path: target,
            provider_id: "ghidra",
          });
          assert.equal(
            (await active.call("binary_session")).analysis_run.run_id,
            id,
          );
          await active.call("annotate_native_function", {
            procedure: "rea_checkpoint_leaf",
            name: "rea_checkpoint_retained",
            comment: "REA checkpoint first comment",
          });
          const invalid = requireMcpToolError(
            await active.raw("annotate_native_function", {
              procedure: "rea_checkpoint_retained",
              signature: "double incomplete(int a",
            }),
          );
          assert.equal(invalid.code, "invalid_request");
          assert.equal(
            invalid.details?.diagnostics?.remote_code,
            "invalid_function_signature",
          );
          await active.call("close_binary");
          const published = await manifest();
          assert.notDeepEqual(published, initialManifest);
          const refused = requireMcpToolError(await other.raw("close_binary"));
          assert.equal(refused.code, "cleanup_incomplete");
          assert.equal(refused.recovery, undefined);
          assert.match(refused.remediation.action, /discards those edits/);
          assert.match(refused.remediation.action, /edits were not saved/);
          assert.deepEqual(await manifest(), published);
          const released = await other.call("close_binary");
          assert.equal(released.checkpoint.status, "discarded");
          assert.equal(released.checkpoint.reason, "superseded");
          assert.deepEqual(await manifest(), published);
        } finally {
          await other.close();
        }
        return {
          same_live_run: true,
          concurrent_session_answered: true,
          later_save_refused: true,
        };
      } finally {
        await active.close();
      }
    },
  );
  await phase("new MCP restores edits and remains editable", async () => {
    const resumed = await connect();
    try {
      await resumed.call("open_binary", {
        path: target,
        provider_id: "ghidra",
      });
      const analysis = await resumed.call("analyze_function", {
        procedure: "rea_checkpoint_retained",
        detail: "complete",
      });
      assert.equal(analysis.procedure.name, "rea_checkpoint_retained");
      assertEntryComment(analysis, "REA checkpoint first comment");
      await resumed.call("annotate_native_function", {
        procedure: "rea_checkpoint_retained",
        comment: "REA checkpoint second comment",
      });
      await resumed.call("close_binary");
      return { structure_field_preserved: true };
    } finally {
      await resumed.close();
    }
  });
  await phase("CLI sees the second MCP edit", async () => {
    const result = await cli("rea_checkpoint_retained", [], target, "function");
    assertEntryComment(
      result.normalized_result,
      "REA checkpoint second comment",
    );
    return {};
  });
  await phase(
    "an older immutable REA snapshot refuses the changed checkpoint",
    async () => {
      const refusal = await requireCheckpointCliRefusal(
        () => cli("rea_checkpoint_leaf", ["--snapshot", snapshotPath]),
        "evidence_integrity_mismatch",
      );
      assert.ok(refusal.details.binding_mismatch.profile_digest);
      return {};
    },
  );
  const aliasComment =
    "REA checkpoint second comment; saved during alias switch";
  await phase(
    "an edited live Program switches to identical bytes at another path",
    async () => {
      const active = await connect();
      const alias = join(root, "live-alias");
      await copyFile(target, alias);
      try {
        await active.call("open_binary", {
          path: target,
          provider_id: "ghidra",
        });
        await active.call("annotate_native_function", {
          procedure: "rea_checkpoint_retained",
          comment: aliasComment,
        });
        await active.call("open_binary", {
          path: alias,
          provider_id: "ghidra",
        });
        const result = await active.call("analyze_function", {
          detail: "complete",
          procedure: "rea_checkpoint_retained",
        });
        assertEntryComment(result, aliasComment);
        await active.call("close_binary");
        return { alias_switch_preserved_edits: true };
      } finally {
        await active.close();
      }
    },
  );
  const current = await manifest(),
    bytes = await readFile(manifestPath);
  await phase(
    "target/profile mismatch is refused without replacing the saved state",
    async () => {
      const attemptedBytes = Buffer.from(
        JSON.stringify({ ...current, target_sha256: "0".repeat(64) }),
      );
      try {
        await writeFile(manifestPath, attemptedBytes);
        await assertCheckpointRefusalPreservesManifest(
          () => cli("rea_checkpoint_retained"),
          manifestPath,
          attemptedBytes,
        );
      } finally {
        await writeFile(manifestPath, bytes);
      }
      return {};
    },
  );
  await phase(
    "malformed manifest is refused without a fresh import",
    async () => {
      const attemptedBytes = Buffer.from("{");
      try {
        await writeFile(manifestPath, attemptedBytes);
        await assertCheckpointRefusalPreservesManifest(
          () => cli("rea_checkpoint_retained"),
          manifestPath,
          attemptedBytes,
        );
      } finally {
        await writeFile(manifestPath, bytes);
      }
      return {};
    },
  );
  await phase(
    "corrupt packed data is refused and explicit restoration recovers",
    async () => {
      const packed = join(
          checkpointDirectory,
          (await readdir(checkpointDirectory))[0],
          current.source.file,
        ),
        backup = join(root, "good.gzf");
      await copyFile(packed, backup);
      try {
        await writeFile(packed, "corrupted packed data");
        await requireCheckpointCliRefusal(
          () => cli("rea_checkpoint_retained"),
          "configuration_invalid",
        );
      } finally {
        await copyFile(backup, packed);
      }
      const result = await cli(
        "rea_checkpoint_retained",
        [],
        target,
        "function",
      );
      assertEntryComment(result.normalized_result, aliasComment);
      return {};
    },
  );
  assert.equal(await sha256File(target), targetDigest);
  assert.deepEqual(await readdir(runtime), []);
  const checkpointFiles = await readdir(
    join(checkpointDirectory, (await readdir(checkpointDirectory))[0]),
  );
  assert.equal(
    checkpointFiles.length,
    2,
    "Only the current manifest and packed Program should remain",
  );
  report.status = "verified";
} catch (cause) {
  report.status = "failed";
  report.error = cause instanceof Error ? cause.stack : String(cause);
  if (typeof cause?.stdout === "string")
    report.failure_stdout = cause.stdout.slice(-12000);
  if (typeof cause?.stderr === "string")
    report.failure_stderr = cause.stderr.slice(-4000);
  process.exitCode = 1;
} finally {
  await finishGhidraRetainedWorkspace({ workspace, commands, run, report });
}
