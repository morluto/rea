import { chmod, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { PacketCaptureService } from "../../../src/application/captures/PacketCaptureService.js";
import { TsharkCaptureProvider } from "../../../src/captures/TsharkCaptureProvider.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import type { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createArtifactProducerFaults } from "./artifactProducerFaults.js";

const limiterSetting = (mode: string, directory: string, script: string) =>
  mode === "relative-limiter"
    ? "relative/prlimit"
    : mode === "directory-limiter"
      ? directory
      : script;

const withProbeCleanupGate = (
  spawned: Awaited<ReturnType<typeof spawnOwnedProviderProcess>>,
  mayClean: () => boolean,
) => {
  const cleanupOwned =
    spawned.cleanup ?? (() => cleanupOwnedProcessGroup(spawned.ownership));
  return {
    ...spawned,
    cleanup: async () => {
      const cleaned = await cleanupOwned();
      if (!mayClean()) throw new Error("injected probe cleanup failure");
      return cleaned;
    },
  };
};

export const tsharkProducer = async (
  mode = "ok",
  failCleanup = false,
  settings: Readonly<Record<string, string>> = {},
) => {
  const directory = await createTestTempDirectory("rea-capture-test-");
  const path = join(directory, "recorded bytes.pcap");
  await writeFile(path, "recording bytes");
  const script = join(directory, "producer.mjs");
  await writeFile(
    script,
    `import {readFileSync, writeFileSync, chmodSync, truncateSync} from 'node:fs';
const mode = ${JSON.stringify(mode)};
if (!process.argv.includes('--')) { if (process.argv.includes('--help')) process.stdout.write(mode === 'probe-help-overflow' ? 'h'.repeat(65 * 1024) : Buffer.from([...Buffer.from(' --as[=limits] --fsize[=limits] --cpu[=limits] --core[=limits]'), ...(mode === 'probe-invalid-utf8' ? [0xff] : []), 10])); else { console.log(mode === 'foreign-limiter' ? 'prlimit (fixture) 1.0' : process.env.REA_FIXTURE_LIMITER + ' from util-linux 2.39.3'); if (mode === 'probe-wait') setInterval(() => {}, 1000); } }
else if (process.argv.includes('--version')) { console.log(mode === 'bad-version' ? 'TShark (Wireshark) 3.0.0' : mode === 'foreign-version' ? 'tcpdump version 4.99.4' : 'TShark (Wireshark) 4.6.9 (fixture)'); console.error('version warning'); }
else if (['invalid-stdout', 'invalid-stderr', 'replacement', 'invalid-nonzero'].includes(mode)) {
  const marker = mode.startsWith('invalid-') && mode !== 'invalid-stderr' ? Buffer.from([0xff]) : Buffer.from('�');
  if (mode === 'invalid-stderr') process.stderr.write(Buffer.from([0xff]));
  if (mode === 'invalid-nonzero') { console.error('physical decoder failure'); process.exitCode = 1; }
  process.stdout.write(Buffer.concat(process.argv.includes('-G')
    ? [Buffer.from('P\\t'), marker, Buffer.from('\\tobserved\\n')]
    : [Buffer.from('[{"_source":{"layers":{"frame.number":["1"],"observed":["'), marker, Buffer.from('"]}}}]')]));
}
else if (mode === 'nonzero') { console.error('invalid decoder'); process.exitCode = 1; }
else if (mode === 'malformed-copy') { chmodSync('capture', 0o600); writeFileSync('capture', 'changed'); }
else if (mode === 'oversized-copy') { chmodSync('capture', 0o600); truncateSync('capture', 32 * 1024 * 1024 + 1); console.log('[]'); }
else if (mode === 'overflow') process.stdout.write('x'.repeat((process.argv.includes('-G') ? 33 : 5) * 1024 * 1024));
else if (mode === 'wait') { console.log('ready'); setInterval(() => {}, 1000); }
else if (mode === 'invalid-json') console.log('not json');
else if (mode === 'unordered') console.log(JSON.stringify([2, 1].map((frame) => ({_source:{layers:{"frame.number":[String(frame)]}}}))));
else if (mode === 'large') console.log(JSON.stringify(Array.from({length:2000},(_,i)=>({_source:{layers:{"frame.number":[String(i+1)],"ip.addr":["192.0.2.1"]}}}))));
else if (mode === 'many') console.log(JSON.stringify(Array.from({length:90},(_,i)=>({_source:{layers:{"frame.number":[String(i+1)],"ip.addr":["192.0.2.1"]}}}))));
else if (mode === 'alias-canonical') { if (!process.argv.includes('bootp.type')) throw Error('alias selector missing'); console.log(JSON.stringify([{_source:{layers:{"frame.number":["1"],"dhcp.type":["1"]}}}])); }
else if (process.argv.includes('-G')) { console.log(mode === 'unicode-search' ? 'P\\tΟΣ\\tgreek.proto\\nF\\tΟΣ field\\tgreek.field\\tFT_STRING\\tgreek.proto\\tBASE_NONE\\t0x0\\tGreek description' : 'P\\tUniversal Serial Bus\\tusb\\nF\\tVendor ID\\tusb.idVendor\\tFT_UINT16\\tusb\\tBASE_HEX\\t0x0\\t\\nF\\tOther Vendor\\tusb.idVendor\\tFT_UINT32\\tusb\\tBASE_HEX\\t0x0\\tSecond registration\\nP\\tInternet Protocol\\tip\\nF\\tAddress\\tip.addr\\tFT_IPv4\\tip\\t\\t0x0\\tSource or destination'); console.error('glossary warning'); }
else { if(readFileSync('capture', 'utf8') !== 'recording bytes') throw Error('wrong copy'); console.log(JSON.stringify([{_source:{layers:{"frame.number":["1"],"ip.addr":["192.0.2.1","192.0.2.2"]}}}])); console.error('producer warning'); }
`,
  );
  await chmod(script, 0o700);
  const configuredCommand =
    mode === "symlink" ? join(directory, "configured-tool") : script;
  if (mode === "symlink") await symlink(script, configuredCommand);
  if (mode === "path") await symlink(script, join(directory, "tshark"));
  const faults = createArtifactProducerFaults({
    mode,
    failCleanup,
    directory,
    script,
    snapshot: { name: "capture", contents: "existing" },
    diskFullMessage: "No space left on device",
    probeArguments: ["plugins"],
    limiterProbes: true,
    oversizedAtCall: 4,
  });
  const probeEnvironments: (NodeJS.ProcessEnv | undefined)[] = [];
  let probeMayClean = !failCleanup;
  const launcher: typeof spawnOwnedProviderProcess = async (input) => {
    const probe = !input.arguments.includes("--");
    if (probe) probeEnvironments.push(input.hostEnvironment);
    const spawned = await faults.launcher(input);
    if (mode === "probe-wait" && probe)
      spawned.process.stdout?.once("data", () =>
        faults.controls.controller.abort(),
      );
    return mode === "probe-cleanup" && probe
      ? withProbeCleanupGate(spawned, () => probeMayClean)
      : spawned;
  };
  const provider = new TsharkCaptureProvider(
    {
      ...process.env,
      ...(mode === "path"
        ? { PATH: directory, REA_TSHARK_COMMAND: undefined }
        : { REA_TSHARK_COMMAND: configuredCommand }),
      REA_TSHARK_PRLIMIT_COMMAND: limiterSetting(
        mode,
        directory,
        configuredCommand,
      ),
      ...settings,
    },
    launcher,
    faults.createRuntime,
    "linux",
    faults.readArtifact,
    async (limits) => ({ ...limits, file_bytes: 1048576 }),
  );
  onTestFinished(async () => {
    faults.controls.release();
    faults.controls.allowCleanup();
    await provider.close();
  });
  const service = new PacketCaptureService(provider);
  return {
    service,
    directory,
    path,
    probeEnvironments,
    ...faults.controls,
    allowCleanup: () => {
      probeMayClean = true;
      faults.controls.allowCleanup();
    },
  };
};

export const addresses = (f: { readonly path: string }) => ({
  path: f.path,
  fields: ["ip.addr"],
});
