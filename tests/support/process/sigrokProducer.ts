import { chmod, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { onTestFinished } from "vitest";
import { SignalRecordingService } from "../../../src/application/signals/SignalRecordingService.js";
import { SigrokRecordingProvider } from "../../../src/signals/SigrokRecordingProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createArtifactProducerFaults } from "./artifactProducerFaults.js";

const producerSource = (mode: string, snapshotName: string): string =>
  `import {readFileSync, writeFileSync, chmodSync, truncateSync} from 'node:fs';
const mode = ${JSON.stringify(mode)};
const inputFileArgument = process.argv.find((argument) => argument.startsWith('--input-file='));
const snapshotName = inputFileArgument?.slice('--input-file='.length);
if (mode !== 'input-operand' && inputFileArgument !== undefined && inputFileArgument !== ${JSON.stringify(`--input-file=./${snapshotName}`)}) throw Error('wrong snapshot name');
if (!process.argv.includes('--')) console.log(process.argv.includes('--help') ? ' --as[=limits] --fsize[=limits] --cpu[=limits] --core[=limits]' : mode === 'foreign-limiter' ? 'prlimit (fixture) 1.0' : process.env.REA_FIXTURE_LIMITER + ' from util-linux 2.39.3');
else if (process.argv.includes('--version')) {
  if (mode === 'invalid-version-stdout') process.stdout.write(Buffer.concat([Buffer.from('sigrok-cli 0.7.2\\nlibsigrokdecode 0.5.3\\n'), Buffer.from([0xff])]));
  else console.log(mode === 'bad-version' ? 'sigrok-cli 0.7.1' : 'sigrok-cli 0.7.2\\nlibsigrokdecode 0.5.3');
  if (mode === 'nonzero-version') process.exitCode = 1;
  if (mode === 'invalid-version-stderr') process.stderr.write(Buffer.from([0xfe]));
  else console.error('version warning');
}
else if (mode === 'bad-version') console.log('unexpected version fallback');
else if (mode === 'nonzero') { console.error('invalid decoder'); process.exitCode = 1; }
else if (mode === 'unknown-input-format') { if (!process.argv.includes('--input-format=missingformat')) console.error('fixture: selected input format was not forwarded'); console.error("cli: Error: unknown input module 'missingformat'."); process.exitCode = 1; }
else if (mode === 'other-input-option-warning') { process.stdout.write('10-20 uart-1: 42\\n'); console.error('Unknown keyword: down_sample.'); }
else if (mode === 'unknown-decoder') { console.error("srd: ModuleNotFoundError: Failed to load decoder nosuchdecoder: import by name failed: No module named 'nosuchdecoder'\\nFailed to load protocol decoder nosuchdecoder."); process.exitCode = 1; }
else if (mode === 'unknown-annotation') { console.error("Annotation 'nosuchclass' not found for protocol decoder 'uart'."); process.exitCode = 1; }
else if (mode === 'unknown-channel') { process.stdout.write('1000-1105 uart-1: Start bit\\n'); console.error('cli: No channel with name "NONEXISTENT" found.'); }
else if (mode === 'invalid-stdout') { process.stdout.write(Buffer.concat([Buffer.from('10-20 uart-1: '), Buffer.from([0xff]), Buffer.from('\\n')])); }
else if (mode === 'invalid-stderr') { process.stdout.write('10-20 uart-1: 42\\n'); process.stderr.write(Buffer.from([0xfe])); }
else if (mode === 'literal-replacement') process.stdout.write('10-20 uart-1: �\\n');
else if (mode === 'invalid-catalog-stdout' && process.argv.includes('--list-supported')) process.stdout.write(Buffer.concat([Buffer.from('Supported protocol decoders:\\n  uart  '), Buffer.from([0xff])]));
else if (mode === 'invalid-help-stdout' && process.argv.includes('--show')) process.stdout.write(Buffer.concat([Buffer.from('ID: uart\\nOptions:\\n'), Buffer.from([0xfe])]));
else if (mode === 'malformed-copy') { chmodSync(snapshotName, 0o600); writeFileSync(snapshotName, 'changed'); }
else if (mode === 'oversized-copy') { chmodSync(snapshotName, 0o600); truncateSync(snapshotName, 32 * 1024 * 1024 + 1); }
else if (mode === 'long-help') process.stdout.write('ID: uart' + '\\n'.repeat(65540));
else if (mode === 'overflow') process.stdout.write('x'.repeat(5 * 1024 * 1024));
else if (mode === 'wait') { console.log('ready'); setInterval(() => {}, 1000); }
else if (mode === 'many') process.stdout.write(Array.from({length:90},(_,i)=>'line '+(i+1)+'\\r\\n').join(''));
else if (process.argv.includes('--list-supported')) { console.log('Supported hardware drivers:\\n  ignored Device\\nSupported protocol decoders:\\n  uart                 Universal Asynchronous Receiver/Transmitter\\n  i2c                  Inter-Integrated Circuit\\n'); console.error('catalog warning'); }
else if (process.argv.includes('--show')) console.log('ID: uart\\nOptions:\\n- baudrate: Baud rate (default 115200)\\n- parity: Parity');
else if (mode === 'csv-autodetect') { if (!process.argv.includes(${JSON.stringify(`--input-file=./${snapshotName}`)}) || readFileSync(snapshotName, 'utf8') !== 'CLK,MOSI\\n0,0\\n1,0\\n') throw Error('CSV suffix or copy bytes lost'); console.log('10-20 spi-1: 1'); }
else if (mode === 'input-operand') { console.log(readFileSync(snapshotName === '-' ? 0 : snapshotName).toString('hex')); }
else if (mode === 'long-basename') { if (!process.argv.includes('--input-format=vcd') || readFileSync(snapshotName, 'utf8') !== 'recording bytes') throw Error('long source basename or explicit format was lost'); console.log('10-20 uart-1: 42'); }
else { if(readFileSync(snapshotName, 'utf8') !== 'recording bytes') throw Error('wrong copy'); console.log('10-20 uart-1: 42'); console.error('producer warning'); }
`;

export const sigrokProducer = async (
  mode = "ok",
  failCleanup = false,
  recordingName?: string,
  launchEnvironment: Readonly<Record<string, string>> = {},
) => {
  const directory = await createTestTempDirectory("rea-signal-test-");
  const path = join(
    directory,
    recordingName ??
      (mode === "csv-autodetect" ? "capture.csv" : "recorded bytes.vcd"),
  );
  const snapshotName = basename(path);
  await writeFile(
    path,
    mode === "csv-autodetect" ? "CLK,MOSI\n0,0\n1,0\n" : "recording bytes",
  );
  const script = join(directory, "producer.mjs");
  await writeFile(script, producerSource(mode, snapshotName));
  await chmod(script, 0o700);
  const configuredCommand =
    mode === "symlink" ? join(directory, "configured-tool") : script;
  if (mode === "symlink") await symlink(script, configuredCommand);
  const limiter = join(directory, "limiter.mjs");
  if (mode === "limiter-refused") {
    await writeFile(
      limiter,
      "if (!process.argv.includes('--')) console.log(process.argv.includes('--help') ? ' --as --fsize --cpu --core' : process.env.REA_FIXTURE_LIMITER + ' from util-linux 2.39.3'); else { console.error('prlimit: failed to execute sigrok-cli'); process.exitCode = 1; }\n",
    );
    await chmod(limiter, 0o700);
  }
  const faults = createArtifactProducerFaults({
    mode,
    failCleanup,
    directory,
    script,
    launchScript: mode === "limiter-refused" ? limiter : script,
    snapshot: { name: snapshotName, contents: "already exists" },
    diskFullMessage: "fixture disk full",
    limiterProbes: true,
    oversizedAtCall: 4,
  });
  const provider = new SigrokRecordingProvider(
    {
      ...process.env,
      ...launchEnvironment,
      REA_SIGROK_COMMAND: configuredCommand,
      REA_SIGROK_PRLIMIT_COMMAND:
        mode === "limiter-refused" ? limiter : configuredCommand,
    },
    faults.launcher,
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
  const service = new SignalRecordingService(provider);
  return {
    service,
    directory,
    path,
    ...faults.controls,
  };
};
