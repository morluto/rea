import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it as test, onTestFinished, vi } from "vitest";

import { AscProvider } from "../../../src/android/AscProvider.js";
import {
  ascInterruptedObservation,
  parseAscProbe,
} from "../../../src/android/AscProtocol.js";
import type { JsonValue } from "../../../src/domain/jsonValue.js";
import { AndroidAnalysisService } from "../../../src/application/android/AndroidAnalysisService.js";
import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { EvidenceIntegrityError } from "../../../src/domain/evidenceErrors.js";
import { parseEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { err, ok } from "../../../src/domain/result.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { ANDROID_CLASS_SEARCH_PAGE } from "../../../src/domain/android/androidAnalysis.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const it = test.skipIf(process.platform === "win32");

const fixture = async (
  mode = "normal",
  settings: Readonly<Record<string, string>> = {},
  denyCleanup?: () => boolean,
  beforeCleanup?: () => Promise<void>,
  launcherCommandCheck = true,
) => {
  const root = await createTestTempDirectory("rea-asc-provider-");
  const apk = join(root, "fixture.apk");
  const worker = join(root, "producer.mjs");
  const marker = join(root, "started");
  await writeOrderedZip(apk, ["AndroidManifest.xml", "classes.dex"]);
  await writeFile(
    worker,
    `
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const field = name => args.find(arg=>arg.startsWith(name+"="))?.slice(name.length+1) ?? args[args.indexOf(name) + 1];
const operation = field("--operation");
const query = operation === "probe" ? undefined : JSON.parse(field("--query-json"));
const provider = {name:"droidasc",version:null,python_executable:process.execPath,
  fingerprint_scope:"Imported entry modules, not the complete dependency tree.",
  modules:[{name:"droidasc.fixture",path:${JSON.stringify(worker)},sha256:"${"b".repeat(64)}"}]};
const mode = ${JSON.stringify(mode)};
const totalClasses = mode === "wide" ? 1200 : 4;
const classes = mode === "wide"
  ? Array.from({length: totalClasses}, (_, i) => ({dex:0,descriptor:"Lfixture/Class"+i+";",name:"fixture.Class"+i}))
  : [{dex:0,descriptor:"Lfixture/Target;",name:"fixture.Target"},
    {dex:0,descriptor:"Lfixture/Target;",name:"fixture.Target"},
    {dex:0,descriptor:"Lfixture/Other;",name:"fixture.Other"},
    {dex:0,descriptor:"Lfixture/target;",name:"fixture.target"}];
const result = operation === "probe" ? {complete:true,provider,error:null} : {
  complete:true,input:{path:field("--apk"),sha256:field("--expected-sha256")},
  operation,query,provider,total_classes:totalClasses,
  coverage:{root_dex_entries:1,examined_entries:["classes.dex"],excluded_entries:1,
    scope:"Root ZIP DEX definitions; no embedded DEX, split merge or resources."},
  dexes:[{entry:"classes.dex",logical_name:"classes.dex",entry_sha256:"${"c".repeat(64)}",sha256:"${"c".repeat(64)}"}],
  classes:classes.filter(cls=>cls.name.includes(query)),occurrences:[],error:null};
if (mode === "malformed") result.classes[0].dex = 9;
if (mode === "namespace") result.provider.modules.unshift({name:"droidasc",path:null,sha256:null});
if (mode === "wrong-identity") result.input.sha256 = "${"d".repeat(64)}";
if (mode === "incomplete") result.coverage.examined_entries = [];
if (mode === "unavailable") {result.complete=false; result.error={kind:"provider_unavailable",message:"missing reviewed ASC installation"};}
if (mode === "changed-target") writeFileSync(field("--apk"),"changed input");
const interrupted = mode.startsWith("interrupted");
if (interrupted) { result.complete = false; result.error = {kind:"cancelled",message:"Cancelled; retained evidence is partial."}; }
if (mode === "interrupted-wrong-identity") result.input.sha256 = "${"d".repeat(64)}";
const late = ["interrupted-late-dex", "interrupted-dangling-dex", "interrupted-stray-dex"].includes(mode);
if (late) {
  result.coverage.root_dex_entries = 2;
  result.total_classes = 3;
}
if (mode === "interrupted-stray-dex") result.dexes.push({...result.dexes[0], entry:"classes2.dex", logical_name:"classes2.dex"});
if (mode === "interrupted-dangling-dex") result.coverage.examined_entries.push("classes2.dex");
if (mode === "output-limit") process.stdout.write("x".repeat(16384));
else if (mode === "stall") {writeFileSync(${JSON.stringify(marker)},"started");setInterval(()=>{},1000);}
else if (mode === "sigterm-report" || mode === "sigterm-ignore") {
  const interruptedReport = {...result, complete:false, error:{kind:"cancelled",message:"Cancelled; retained evidence is partial."}};
  if (mode === "sigterm-ignore") process.on("SIGTERM", () => {});
  else process.on("SIGTERM", () => process.stdout.write(JSON.stringify(interruptedReport), () => process.exit(130)));
  writeFileSync(${JSON.stringify(marker)},"started");setInterval(()=>{},1000);
}
else if (interrupted) {const text=JSON.stringify(result);process.stdout.write(mode === "interrupted-invalid" ? text.slice(0, Math.floor(text.length / 2)) : text, () => writeFileSync(${JSON.stringify(marker)},"started"));setInterval(()=>{},1000);}
else {process.stdout.write(JSON.stringify(result));process.exitCode=result.complete?0:1;}
`,
  );
  const launches: {
    readonly pid: number | undefined;
    readonly args: readonly string[];
    readonly expectedCommand: string | null | undefined;
  }[] = [];
  const provider = new AscProvider(
    { ...process.env, REA_ASC_PYTHON: process.execPath, ...settings },
    async (options) => {
      const spawned = await spawnOwnedProviderProcess({
        ...options,
        command: process.execPath,
        arguments: [worker, ...options.arguments.slice(2)],
        ...(launcherCommandCheck ? { expectedCommand: process.execPath } : {}),
      });
      launches.push({
        pid: spawned.process.pid,
        args: options.arguments,
        expectedCommand: options.expectedCommand,
      });
      return denyCleanup === undefined && beforeCleanup === undefined
        ? spawned
        : {
            ...spawned,
            cleanup: async () => {
              await beforeCleanup?.();
              return denyCleanup?.()
                ? { cleaned: false, reason: "controlled ASC ownership denial" }
                : cleanupOwnedProcessGroup(spawned.ownership);
            },
          };
    },
  );
  onTestFinished(() => provider.close());
  return {
    provider,
    service: new AndroidAnalysisService(provider),
    apk,
    marker,
    launches,
  };
};

it("returns raw DEX definition matches and provenance without claiming JADX inventory equivalence", async () => {
  const { service, apk, launches } = await fixture();
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    provider: { id: "asc", version: null },
    parameters: { path: apk, query: "Target" },
    subject: {
      identity: {
        sha256: createHash("sha256")
          .update(await readFile(apk))
          .digest("hex"),
      },
    },
    normalized_result: {
      inventory_kind: "dex_definitions",
      total_classes: 4,
      matches: ["fixture.Target", "fixture.Target"],
      duplicate_names: [{ name: "fixture.Target", occurrences: 2 }],
      coverage: "complete",
      engine: {
        name: "DroidASC",
        version: null,
        worker_count: 1,
        heap_limit_mib: null,
      },
    },
    raw_result: {
      dexes: [{ entry: "classes.dex" }],
      classes: [
        { descriptor: "Lfixture/Target;" },
        { descriptor: "Lfixture/Target;" },
      ],
    },
  });
  expect(launches[0]?.args).toContain("--expected-sha256");
  await expect(
    service.execute("inspect_android_method", {
      path: apk,
      class_name: "fixture.Target",
      method_name: "run",
    }),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCapabilityUnavailableError", providerId: "asc" },
  });
  expect(launches).toHaveLength(1);
});

it("elides ASC raw classes from retained search summaries while retaining complete Evidence", async () => {
  const { provider, apk } = await fixture("wide");
  const recorded: Evidence[] = [];
  const service = new AndroidAnalysisService(provider, (evidence) => {
    recorded.push(evidence);
    return ok("added");
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "",
  });
  if (!result.ok) throw result.error;
  const summary = result.value;
  const normalized = summary.normalized_result as unknown as {
    readonly matches: readonly string[];
    readonly total_classes: number;
    readonly next_offset: number | null;
    readonly coverage: string;
    readonly inventory_kind: string;
  };
  expect(normalized).toMatchObject({
    total_classes: 1200,
    next_offset: 256,
    coverage: "partial",
    inventory_kind: "dex_definitions",
  });
  expect(normalized.matches).toHaveLength(256);
  expect(normalized.matches[0]).toBe("fixture.Class0");
  expect(recorded).toHaveLength(1);
  const complete = recorded[0]!;
  const raw = summary.raw_result as Record<string, unknown>;
  expect(raw).not.toHaveProperty("classes");
  expect(raw).toMatchObject({
    classes_omitted: 1200,
    complete_evidence_id: complete.evidence_id,
  });
  expect(JSON.stringify(summary.raw_result)).not.toContain("fixture.Class");
  expect(summary.evidence_links).toEqual([complete.evidence_id]);
  expect(summary.parameters).toEqual({ path: apk, query: "" });
  expect(complete.normalized_result).toEqual(summary.normalized_result);
  expect(JSON.stringify(complete.raw_result)).toContain("fixture.Class0");
  expect(
    (complete.raw_result as unknown as { readonly classes: readonly unknown[] })
      .classes,
  ).toHaveLength(1200);
});

it("keeps complete ASC raw classes inline when no retaining writer exists", async () => {
  const { service, apk } = await fixture("wide");
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "",
    limit: 2000,
  });
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toMatchObject({
    total_classes: 1200,
    next_offset: null,
    coverage: "complete",
  });
  const raw = result.value.raw_result as unknown as {
    readonly classes: readonly unknown[];
  };
  expect(raw.classes).toHaveLength(1200);
  expect(result.value.raw_result).not.toHaveProperty("classes_omitted");
  expect(result.value.evidence_links).toEqual([]);
});

it("withholds the ASC inline summary when recording complete Evidence fails", async () => {
  const { provider, apk } = await fixture("wide");
  const writeFailure = new EvidenceIntegrityError(
    "The complete ASC search Evidence could not be retained",
  );
  const recorded: Evidence[] = [];
  const service = new AndroidAnalysisService(provider, (evidence) => {
    recorded.push(evidence);
    return err(writeFailure);
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "",
  });
  expect(result).toEqual({ ok: false, error: writeFailure });
  expect(recorded).toHaveLength(1);
  expect(JSON.stringify(recorded[0]!.raw_result)).toContain("fixture.Class0");
  expect(JSON.stringify(recorded[0]!.raw_result)).not.toContain(
    "classes_omitted",
  );
  expect(recorded[0]!.evidence_links).toEqual([]);
});

it("delivers a bounded ASC search summary through MCP while keeping complete raw classes retained", async () => {
  const { provider, apk } = await fixture("wide");
  const harness = await createApplicationMcpHarness({
    serverOptions: { androidAnalysis: provider },
    clientIdentity: { name: "android-asc-search-summary", version: "1" },
  });
  const response = await harness.client.callTool({
    name: "search_android_classes",
    arguments: { path: apk, query: "" },
  });
  expect(response.isError).not.toBe(true);
  const evidence = parseEvidence(response.structuredContent);
  const raw = evidence.raw_result as Record<string, unknown>;
  expect(raw).not.toHaveProperty("classes");
  expect(raw).toMatchObject({ classes_omitted: 1200 });
  expect(JSON.stringify(evidence.raw_result)).not.toContain("fixture.Class");
  expect(Buffer.byteLength(JSON.stringify(evidence))).toBeLessThan(64 * 1024);
  expect(evidence.evidence_links).toHaveLength(1);
  expect(raw.complete_evidence_id).toBe(evidence.evidence_links[0]);
  const complete = harness.session.evidenceById(evidence.evidence_links[0]!);
  if (complete === undefined) throw new Error("Missing retained ASC Evidence");
  expect(
    (
      complete.raw_result as unknown as {
        readonly classes: readonly unknown[];
      }
    ).classes,
  ).toHaveLength(1200);
  expect(JSON.stringify(complete.raw_result)).toContain("fixture.Class0");
  await harness.close();
});

it.each(["malformed", "wrong-identity", "incomplete"])(
  "rejects %s producer facts instead of promoting them to complete Evidence",
  async (mode) => {
    const { service, apk } = await fixture(mode);
    await expect(
      service.execute("search_android_classes", { path: apk, query: "Target" }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisOutputError",
        partialObservation: expect.anything(),
      },
    });
  },
);

it.each([
  { query: "--help", matches: [] },
  { query: "-foo", matches: [] },
  { query: "\0", matches: [] },
  { query: "\ud800", matches: [] },
  {
    query: "",
    matches: [
      "fixture.Target",
      "fixture.Target",
      "fixture.Other",
      "fixture.target",
    ],
  },
])(
  "preserves literal option-like and empty substring $query at the Python argument boundary",
  async ({ query, matches }) => {
    const { service, apk, launches } = await fixture();
    const result = await service.execute("search_android_classes", {
      path: apk,
      query,
    });
    if (!result.ok) throw result.error;
    expect(result.value.normalized_result).toMatchObject({
      query,
      matches,
      coverage: "complete",
    });
    expect(launches[0]?.args).toContain(
      `--query-json=${JSON.stringify(query)}`,
    );
  },
);

it("reports a missing BYO Python and never tries to install or fall back to JADX", async () => {
  const provider = new AscProvider({});
  onTestFinished(() => provider.close());
  await expect(provider.inspectAvailability()).resolves.toMatchObject({
    status: "unavailable",
    code: "not_configured",
    reason: expect.stringContaining("REA_ASC_PYTHON"),
    diagnostics: {
      asc_availability_code: "not_configured",
      remediation_action: expect.stringContaining("REA_ASC_PYTHON"),
    },
  });
});

it.each([
  "REA_ASC_OPERATION_TIMEOUT_MS",
  "REA_ASC_MAX_APK_BYTES",
  "REA_ASC_MAX_DEX_BYTES",
  "REA_ASC_MAX_OUTPUT_BYTES",
])("rejects invalid %s before launch", async (name) => {
  const { service, provider, apk, launches } = await fixture("normal", {
    [name]: "0",
  });
  await expect(
    service.execute("search_android_classes", { path: apk, query: "Target" }),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCapabilityUnavailableError" },
  });
  expect(launches).toHaveLength(0);
  await expect(provider.inspectAvailability()).resolves.toMatchObject({
    status: "unavailable",
    code: "open_options_invalid",
    diagnostics: {
      asc_availability_code: "open_options_invalid",
      setting: name,
      remediation_action: expect.stringContaining(name),
    },
  });
});

it.each([
  { python: "python-relative", code: "open_options_invalid" },
  { python: "/REA_MISSING_PYTHON_157c9d/python", code: "executable_missing" },
])(
  "preserves the configuration owner's $code availability classification",
  async ({ python, code }) => {
    const provider = new AscProvider({ REA_ASC_PYTHON: python });
    onTestFinished(() => provider.close());
    await expect(provider.inspectAvailability()).resolves.toMatchObject({
      status: "unavailable",
      code,
      diagnostics: {
        asc_availability_code: code,
        remediation_action: expect.stringContaining("REA_ASC_PYTHON"),
      },
    });
  },
);

it("reports the configuration owner's unsupported host without re-deriving it from Python settings", async () => {
  const provider = new AscProvider(
    { REA_ASC_PYTHON: process.execPath },
    undefined,
    { platform: "win32", architecture: "x64" },
  );
  try {
    await expect(provider.inspectAvailability()).resolves.toMatchObject({
      status: "unavailable",
      code: "unsupported_host",
      diagnostics: {
        asc_availability_code: "unsupported_host",
        platform: "win32",
      },
    });
  } finally {
    await provider.close();
  }
});

it("probes the explicit interpreter's actual imports without loading a target", async () => {
  const { provider, launches } = await fixture();
  await expect(provider.inspectAvailability()).resolves.toMatchObject({
    status: "available",
    diagnostics: {
      provider: { version: null, modules: [{ name: "droidasc.fixture" }] },
    },
  });
  expect(launches[0]?.args).not.toContain("--apk");
});

it("keeps namespace modules' missing file identity explicit instead of inventing a digest", async () => {
  const { service, apk } = await fixture("namespace");
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (!result.ok) throw result.error;
  expect(result.value.raw_result).toMatchObject({
    provider: {
      modules: [
        { name: "droidasc", path: null, sha256: null },
        { name: "droidasc.fixture" },
      ],
    },
  });
});

it("reports absent ASC modules as a repairable optional dependency", async () => {
  const { service, provider, apk } = await fixture("unavailable");
  await expect(
    service.execute("search_android_classes", { path: apk, query: "Target" }),
  ).resolves.toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisCapabilityUnavailableError",
      providerId: "asc",
      remediationAction: expect.stringContaining("PYTHONPATH"),
    },
  });
  await expect(provider.inspectAvailability()).resolves.toMatchObject({
    status: "unavailable",
    code: "runtime_unavailable",
    diagnostics: { remediation_action: expect.stringContaining("PYTHONPATH") },
  });
});

it("rejects a changed admitted target before any producer acquisition", async () => {
  const { provider, apk, launches } = await fixture();
  const target = await parseBinaryTarget(apk);
  if (!target.ok) throw target.error;
  await writeFile(apk, "replacement input");
  await expect(
    provider.execute(target.value, {
      operation: "search_android_classes",
      input: {
        path: apk,
        query: "Target",
        limit: ANDROID_CLASS_SEARCH_PAGE,
      },
    }),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
  expect(launches).toHaveLength(0);
});

it("rejects post-worker target changes while retaining the producer observation", async () => {
  const { service, apk } = await fixture("changed-target");
  await expect(
    service.execute("search_android_classes", { path: apk, query: "Target" }),
  ).resolves.toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      partialObservation: {
        normalized_result: { matches: ["fixture.Target", "fixture.Target"] },
      },
    },
  });
});

it("preserves an opaque caller cancellation reason and releases the active owned process", async () => {
  const { service, apk, marker, launches } = await fixture("stall");
  const controller = new AbortController();
  const reason = { request: "cancel ASC" };
  const pending = service.execute(
    "search_android_classes",
    { path: apk, query: "Target" },
    { signal: controller.signal },
  );
  await expect
    .poll(() => readFile(marker, "utf8").catch(() => ""))
    .toBe("started");
  controller.abort(reason);
  const result = await pending;
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error).toMatchObject({ _tag: "AnalysisCancelledError" });
  expect(result.error.cause).toBe(reason);
  expect(() => process.kill(-launches[0]!.pid!, 0)).toThrowError(
    expect.objectContaining({ code: "ESRCH" }),
  );
});

it("close cancels active and queued work and prevents replacement acquisition", async () => {
  const { service, provider, apk, marker, launches } = await fixture("stall");
  const first = service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  await expect
    .poll(() => readFile(marker, "utf8").catch(() => ""))
    .toBe("started");
  const second = service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  await provider.close();
  for (const pending of [
    first,
    second,
    service.execute("search_android_classes", { path: apk, query: "Target" }),
  ])
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
  expect(launches).toHaveLength(1);
});

it.each([
  {
    mode: "stall",
    settings: { REA_ASC_OPERATION_TIMEOUT_MS: "1000" },
    tag: "AnalysisTimeoutError",
  },
  {
    mode: "output-limit",
    settings: { REA_ASC_MAX_OUTPUT_BYTES: "8192" },
    tag: "AnalysisResourceConstraintError",
  },
])(
  "classifies $mode without returning incomplete class-search success",
  async ({ mode, settings, tag }) => {
    const { service, apk } = await fixture(mode, settings);
    await expect(
      service.execute("search_android_classes", { path: apk, query: "Target" }),
    ).resolves.toMatchObject({ ok: false, error: { _tag: tag } });
  },
);

it("binds failed command cleanup to its exact owner, blocks replacement, and resolves it after retry", async () => {
  let denied = true;
  const { service, provider, apk, launches } = await fixture(
    "normal",
    {},
    () => denied,
  );
  try {
    const first = await service.execute("search_android_classes", {
      path: apk,
      query: "Target",
    });
    if (first.ok) throw new Error("Expected incomplete cleanup");
    expect(first.error).toMatchObject({
      cleanupIncomplete: true,
      partialObservation: {
        raw_result: {
          classes: [
            { descriptor: "Lfixture/Target;" },
            { descriptor: "Lfixture/Target;" },
          ],
        },
      },
    });
    const blocked = await service.execute("search_android_classes", {
      path: apk,
      query: "Target",
    });
    if (blocked.ok)
      throw new Error("Expected retained cleanup to block acquisition");
    expect(blocked.error.cleanupIncomplete).toBe(true);
    expect(launches).toHaveLength(1);
    denied = false;
    await provider.close();
    expect(first.error.cleanupIncomplete).toBe(false);
    expect(blocked.error.cleanupIncomplete).toBe(false);
  } finally {
    denied = false;
    await provider.close();
  }
});

it.each([false, true])(
  "joins final cleanup and preserves completed facts, cancelled=%s",
  async (cancelled) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, apk } = await fixture(
      "normal",
      {},
      undefined,
      async () => {
        enter();
        await barrier;
      },
    );
    const controller = new AbortController();
    const reason = { phase: "final cleanup" };
    const pending = service.execute(
      "search_android_classes",
      { path: apk, query: "Target" },
      { signal: controller.signal },
    );
    try {
      await entered;
      if (cancelled) controller.abort(reason);
    } finally {
      release();
    }
    const result = await pending;
    if (!cancelled) {
      if (!result.ok) throw result.error;
      expect(result.value.normalized_result).toMatchObject({
        matches: ["fixture.Target", "fixture.Target"],
      });
      return;
    }
    if (result.ok) throw new Error("Expected late cancellation");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: { raw_result: { complete: true } },
    });
    expect(result.error.cause).toBe(reason);
  },
);

it("retains a hash descriptor and the exact late cancellation reason until its owner closes", async () => {
  const { provider, apk, launches } = await fixture();
  const target = await parseBinaryTarget(apk);
  if (!target.ok) throw target.error;
  const controller = new AbortController();
  const reason = { stage: "hash descriptor final close" };
  const original = OwnedFileHandle.prototype.close;
  const owners: OwnedFileHandle[] = [];
  let denied = true;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      owners.push(this);
      if (denied) {
        controller.abort(reason);
        throw new Error("controlled hash descriptor denial");
      }
      await original.call(this);
    });
  try {
    const result = await provider.execute(
      target.value,
      {
        operation: "search_android_classes",
        input: {
          path: apk,
          query: "Target",
          limit: ANDROID_CLASS_SEARCH_PAGE,
        },
      },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected failed descriptor cleanup");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupPrimary).toMatchObject({
      _tag: "AnalysisCancelledError",
    });
    expect(result.error.cleanupPrimary?.cause).toBe(reason);
    expect(owners[0]?.handle.fd).toBeGreaterThanOrEqual(0);
    expect(launches).toHaveLength(0);
    denied = false;
    await provider.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(owners[0]?.handle.fd).toBe(-1);
  } finally {
    denied = false;
    await provider.close();
    close.mockRestore();
  }
});

it.each([false, true])(
  "keeps invalid identity primary when cancellation follows output closure, cleanupDenied=%s",
  async (cleanupDenied) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let denied = cleanupDenied;
    const { service, provider, apk } = await fixture(
      "wrong-identity",
      {},
      () => denied,
      async () => {
        enter();
        await barrier;
      },
    );
    const controller = new AbortController();
    const pending = service.execute(
      "search_android_classes",
      { path: apk, query: "Target" },
      { signal: controller.signal },
    );
    try {
      await entered;
      controller.abort({ stage: "after invalid producer output" });
      release();
      const result = await pending;
      if (result.ok) throw new Error("Expected invalid output");
      if (cleanupDenied) {
        expect(result.error.cleanupPrimary).toMatchObject({
          _tag: "AnalysisOutputError",
        });
        expect(result.error.cleanupIncomplete).toBe(true);
      } else
        expect(result.error).toMatchObject({ _tag: "AnalysisOutputError" });
      denied = false;
      await provider.close();
      expect(result.error.cleanupIncomplete).toBe(false);
    } finally {
      denied = false;
      release();
      await provider.close();
    }
  },
);

test("a directory metadata capacity names the budget that actually applied", () => {
  const snapshot = {
    exitCode: 1,
    signal: null,
    stdout: { text: "", bytes: 0, observedBytes: 0 },
    stderr: { text: "", bytes: 0, observedBytes: 0 },
  } as never;
  const limits = {
    maxApkBytes: 1_000_000,
    maxDexBytes: 500,
    maxOutputBytes: 1_000_000,
  };
  const refused = (error: JsonValue) => {
    try {
      parseAscProbe(
        { complete: false, provider: null, error },
        snapshot,
        "search_android_classes",
        limits,
      );
    } catch (failure) {
      return failure as { limit?: Record<string, unknown> };
    }
    throw new Error("expected a refusal");
  };
  expect(
    refused({
      kind: "capacity",
      message:
        "ZIP central directory metadata exceeds its budget before entries are constructed.",
      budget: {
        name: "REA_ASC_MAX_DEX_BYTES",
        effective_bytes: 16_777_216,
        floor_bytes: 16_777_216,
      },
    }).limit,
  ).toMatchObject({
    environment: "REA_ASC_MAX_DEX_BYTES",
    effective_value: 16_777_216,
    minimum: 16_777_216,
    unit: "bytes",
  });
  expect(
    refused({
      kind: "capacity",
      message:
        "Expanded DEX bytes exceed the remaining max-dex-bytes during decompression.",
    }).limit,
  ).toMatchObject({
    environment: "REA_ASC_MAX_DEX_BYTES",
    effective_value: 500,
  });
  expect(
    refused({
      kind: "capacity",
      message: "APK exceeds max-apk-bytes before hashing or parsing.",
    }).limit,
  ).toMatchObject({
    environment: "REA_ASC_MAX_APK_BYTES",
    effective_value: 1_000_000,
  });
  expect(
    refused({
      kind: "capacity",
      message:
        "Successful evidence exceeds max-output-bytes; no complete result was truncated.",
    }).limit,
  ).toMatchObject({
    environment: "REA_ASC_MAX_OUTPUT_BYTES",
    effective_value: 1_000_000,
  });
  expect(() =>
    parseAscProbe(
      {
        complete: false,
        provider: null,
        error: {
          kind: "capacity",
          message: "unexpected",
          budget: {
            name: "REA_ASC_MAX_OUTPUT_BYTES",
            effective_bytes: 1,
            floor_bytes: 1,
          },
        },
      },
      snapshot,
      "search_android_classes",
      limits,
    ),
  ).toThrow(/REA_ASC_MAX_DEX_BYTES/u);
});

it("launches the interpreter without a launcher-path command check and still cleans up on timeout", async () => {
  const { service, apk, launches } = await fixture(
    "stall",
    { REA_ASC_OPERATION_TIMEOUT_MS: "1000" },
    undefined,
    undefined,
    false,
  );
  await expect(
    service.execute("search_android_classes", { path: apk, query: "Target" }),
  ).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisTimeoutError" },
  });
  expect(launches[0]?.expectedCommand).toBeNull();
  expect(() => process.kill(-launches[0]!.pid!, 0)).toThrowError(
    expect.objectContaining({ code: "ESRCH" }),
  );
});

it("retains the examined classes of a report interrupted by the worker deadline", async () => {
  const { service, apk } = await fixture("interrupted-timeout", {
    REA_ASC_OPERATION_TIMEOUT_MS: "1000",
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (result.ok) throw new Error("Expected a timeout");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTimeoutError",
    partialObservation: {
      raw_result: {
        complete: false,
        error: { kind: "cancelled" },
        classes: [
          { descriptor: "Lfixture/Target;" },
          { descriptor: "Lfixture/Target;" },
        ],
      },
    },
  });
  const evidence = parseEvidence(
    JSON.parse(JSON.stringify(result.error.partialObservation)),
  );
  expect(evidence.normalized_result).toEqual({
    status: "partial",
    complete: false,
  });
  expect(evidence.subject).toMatchObject({
    identity: {
      sha256: createHash("sha256")
        .update(await readFile(apk))
        .digest("hex"),
    },
  });
  expect(evidence.limitations.join(" ")).toMatch(/interrupted/u);
});

it("retains the examined classes of a report interrupted by caller cancellation", async () => {
  const { service, apk, marker } = await fixture("interrupted-cancel");
  const controller = new AbortController();
  const reason = { request: "cancel ASC" };
  const pending = service.execute(
    "search_android_classes",
    { path: apk, query: "Target" },
    { signal: controller.signal },
  );
  await expect
    .poll(() => readFile(marker, "utf8").catch(() => ""))
    .toBe("started");
  controller.abort(reason);
  const result = await pending;
  if (result.ok) throw new Error("Expected a cancellation");
  expect(result.error).toMatchObject({
    _tag: "AnalysisCancelledError",
    partialObservation: {
      raw_result: {
        complete: false,
        classes: [
          { descriptor: "Lfixture/Target;" },
          { descriptor: "Lfixture/Target;" },
        ],
      },
    },
  });
  expect(result.error.cause).toBe(reason);
});

it.each(["interrupted-invalid", "interrupted-wrong-identity"])(
  "keeps the interruption as the only outcome when the final report is unusable, %s",
  async (mode) => {
    const { service, apk } = await fixture(mode, {
      REA_ASC_OPERATION_TIMEOUT_MS: "1000",
    });
    const result = await service.execute("search_android_classes", {
      path: apk,
      query: "Target",
    });
    if (result.ok) throw new Error("Expected a timeout");
    expect(result.error).toMatchObject({ _tag: "AnalysisTimeoutError" });
    expect(result.error.partialObservation).toBeUndefined();
  },
);

it("exposes the retained interrupted report through the MCP error result", async () => {
  const { provider, apk } = await fixture("interrupted-timeout", {
    REA_ASC_OPERATION_TIMEOUT_MS: "1000",
  });
  const harness = await createApplicationMcpHarness({
    serverOptions: { androidAnalysis: provider },
    clientIdentity: { name: "android-asc-interrupted", version: "1" },
  });
  try {
    const response = await harness.client.callTool({
      name: "search_android_classes",
      arguments: { path: apk, query: "Target" },
    });
    expect(response.isError).toBe(true);
    const delivered = JSON.stringify([
      response.content,
      response.structuredContent,
    ]);
    expect(delivered).toContain("fixture.Target");
    expect(delivered).toContain("cancelled");
  } finally {
    await harness.close();
  }
});

it.each([
  {
    mode: "sigterm-report",
    timeout: "1000",
    cancel: false,
    tag: "AnalysisTimeoutError",
    partial: true,
  },
  {
    mode: "sigterm-report",
    timeout: undefined,
    cancel: true,
    tag: "AnalysisCancelledError",
    partial: true,
  },
  {
    mode: "sigterm-ignore",
    timeout: "1000",
    cancel: false,
    tag: "AnalysisTimeoutError",
    partial: false,
  },
])(
  "gives the worker the SIGTERM grace period before forced cleanup, $mode cancel=$cancel",
  async ({ mode, timeout, cancel, tag, partial }) => {
    const settings =
      timeout === undefined ? {} : { REA_ASC_OPERATION_TIMEOUT_MS: timeout };
    const { service, apk, marker, launches } = await fixture(mode, settings);
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = service.execute(
      "search_android_classes",
      { path: apk, query: "Target" },
      { signal: controller.signal },
    );
    await expect
      .poll(() => readFile(marker, "utf8").catch(() => ""))
      .toBe("started");
    if (cancel) controller.abort({ request: "cancel ASC" });
    const result = await pending;
    if (result.ok) throw new Error("Expected an interrupted search");
    expect(result.error).toMatchObject({ _tag: tag });
    if (partial)
      expect(result.error.partialObservation).toMatchObject({
        raw_result: {
          complete: false,
          error: { kind: "cancelled" },
          classes: [
            { descriptor: "Lfixture/Target;" },
            { descriptor: "Lfixture/Target;" },
          ],
        },
      });
    else expect(result.error.partialObservation).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    expect(() => process.kill(-launches[0]!.pid!, 0)).toThrowError(
      expect.objectContaining({ code: "ESRCH" }),
    );
  },
);

it("retains the finished DEX progress with its definition total when interrupted inside a later DEX", async () => {
  const { service, apk } = await fixture("interrupted-late-dex", {
    REA_ASC_OPERATION_TIMEOUT_MS: "1000",
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (result.ok) throw new Error("Expected a timeout");
  expect(result.error).toMatchObject({
    _tag: "AnalysisTimeoutError",
    partialObservation: {
      raw_result: {
        complete: false,
        coverage: {
          root_dex_entries: 2,
          examined_entries: ["classes.dex"],
          excluded_entries: 1,
        },
        provider: { name: "droidasc", version: null },
        dexes: [{ entry: "classes.dex" }],
        total_classes: 3,
        classes: [
          { dex: 0, descriptor: "Lfixture/Target;" },
          { dex: 0, descriptor: "Lfixture/Target;" },
        ],
      },
    },
  });
  expect(JSON.stringify(result.error.partialObservation)).not.toContain(
    "TargetLate",
  );
  expect(JSON.stringify(result.error.partialObservation)).not.toContain(
    "classes2.dex",
  );
  expect(
    parseEvidence(JSON.parse(JSON.stringify(result.error.partialObservation)))
      .normalized_result,
  ).toEqual({ status: "partial", complete: false });
});

it("rejects an interrupted report that still lists a DEX it did not finish", async () => {
  const { service, apk } = await fixture("interrupted-stray-dex", {
    REA_ASC_OPERATION_TIMEOUT_MS: "1000",
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (result.ok) throw new Error("Expected a timeout");
  expect(result.error).toMatchObject({ _tag: "AnalysisTimeoutError" });
  expect(result.error.partialObservation).toBeUndefined();
});

it("checks a large interrupted report without rescanning its rows", async () => {
  const { apk } = await fixture();
  const resolved = await parseBinaryTarget(apk);
  if (!resolved.ok) throw resolved.error;
  const dexCount = 10_000;
  const rowCount = 100_000;
  const dexes = Array.from({ length: dexCount }, (_, index) => ({
    entry: `classes${index}.dex`,
    logical_name: `classes${index}.dex`,
    entry_sha256: "c".repeat(64),
    sha256: "c".repeat(64),
  }));
  const report = {
    complete: false,
    input: {
      path: apk,
      sha256: createHash("sha256")
        .update(await readFile(apk))
        .digest("hex"),
    },
    operation: "classes",
    query: "Target",
    provider: {
      name: "droidasc",
      version: null,
      python_executable: process.execPath,
      fingerprint_scope: "Imported entry modules.",
      modules: [{ name: "droidasc.fixture", path: null, sha256: null }],
    },
    total_classes: rowCount,
    coverage: {
      root_dex_entries: dexCount,
      examined_entries: dexes.map((dex) => dex.entry),
      excluded_entries: 0,
      scope: "Root ZIP DEX definitions.",
    },
    dexes,
    classes: Array.from({ length: rowCount }, (_, index) => ({
      dex: index % dexCount,
      descriptor: "Lfixture/Target;",
      name: "fixture.Target",
    })),
    occurrences: [],
    error: {
      kind: "cancelled",
      message: "Cancelled; retained evidence is partial.",
    },
  };
  const startedAt = Date.now();
  const evidence = ascInterruptedObservation(
    report as never,
    {
      exitCode: 130,
      signal: null,
      stdout: { text: "", bytes: 0, observedBytes: 0 },
      stderr: { text: "", bytes: 0, observedBytes: 0 },
    } as never,
    resolved.value,
    {
      operation: "search_android_classes",
      input: { path: apk, query: "Target" },
    } as never,
  );
  expect((evidence.raw_result as { classes: unknown[] }).classes).toHaveLength(
    rowCount,
  );
  expect(Date.now() - startedAt).toBeLessThan(1_500);
});

it("keeps the interruption as the only outcome when an examined DEX has no record", async () => {
  const { service, apk } = await fixture("interrupted-dangling-dex", {
    REA_ASC_OPERATION_TIMEOUT_MS: "1000",
  });
  const result = await service.execute("search_android_classes", {
    path: apk,
    query: "Target",
  });
  if (result.ok) throw new Error("Expected a timeout");
  expect(result.error).toMatchObject({ _tag: "AnalysisTimeoutError" });
  expect(result.error.partialObservation).toBeUndefined();
});
