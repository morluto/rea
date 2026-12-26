import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const execute = promisify(execFile);

it.each([
  "complete",
  "partial native",
  "drop CLI",
  "drop MCP",
  "close refused",
  "lineage unavailable",
])("verifies the native UI scenario and its cleanup (%s)", async (mode) => {
  const directory = await createTestTempDirectory("rea-ui-action-oracle-");
  await writeFile(
    join(directory, "recording.mjs"),
    `
import {writeFile} from 'node:fs/promises';
let closed=false;
export const createVerifierRun=()=>({});
export const completeVerifierRun=async()=>{
 if(!closed)throw new Error('Lineage was checked before command cleanup');
 return {process_lineage:{status:process.env.MODE==='lineage unavailable'?'unavailable':'verified',descendants:[]}};
};
export const assertVerifierCleanupComplete=({status})=>{if(status!=='verified')throw new Error('Unverified lineage');};
let count=0;
let fixtureLive=true;
const nodes=()=>[{role:'AXButton',path:[0],title:count===0?'Increment REA fixture':'REA fixture incremented '+count}];
const captured=()=>({steps:[{outcome:'completed'},{outcome:'completed',after:{nodes:nodes()}}]});
export const createVerifierCommands=async()=>({
 exec:async(file,args)=>{
  if(file==='/usr/bin/open'){
   if(args.includes('-W'))throw new Error('Launcher waited for app exit');
   await writeFile(args[args.indexOf('--stdout')+1],JSON.stringify({pid:424242})+'\\n'+JSON.stringify({pid:424242,window_id:7})+'\\n');
   return {stdout:''};
  }
  if(args.includes('capture-native-ui-scenario')){if(process.env.MODE!=='drop CLI')count++;return {stdout:JSON.stringify({normalized_result:captured()})};}
  return {stdout:'{"v":"slash/producer"}\\n{"v":1.0}\\n'};
 },
 close:async()=>{
  if(process.env.MODE==='close refused')throw new Error('Command cleanup failed');
  closed=true;
 },
});
export const parseBinaryTarget=async path=>({ok:true,value:{path,sha256:'a'.repeat(64)}});
export const observeProcessStartIdentity=async()=>({state:'readable',identity:'authored-process-identity'});
export const observeProcessStartIdentityExit=async()=>fixtureLive?'present':'exited';
export const signalProcessWithStartIdentity=async()=>{fixtureLive=false;return 'signaled';};
export const observeNativeUi=async(target,operation)=>{
 if(target.sha256==='0'.repeat(64))return {ok:false,error:{issues:[{message:'target-mismatch: authored changed digest'}]}};
 if(operation==='capture_native_ui_scenario'){
  count++;
  const value=captured();
  if(process.env.MODE==='partial native')value.steps.shift();
  return {ok:true,value};
 }
 return {ok:true,value:{initial:{nodes:nodes()}}};
};
export const withArtifactMcp=async(_path,run)=>run({});
export const artifactMcpResult=async(_client,name)=>{if(name==='observe_native_ui')return {initial:{nodes:nodes()}};if(process.env.MODE!=='drop MCP')count++;return captured();};
`,
  );
  await writeFile(
    join(directory, "hook.mjs"),
    `
import {registerHooks} from 'node:module';import {pathToFileURL} from 'node:url';
const darwinHost='data:text/javascript,'+encodeURIComponent('export const HOST_PLATFORM=Object.freeze({platform:"darwin",architecture:'+JSON.stringify(process.arch)+'});');
registerHooks({resolve(specifier,context,next){if(context.parentURL?.endsWith('/scripts/verify-native-ui.mjs')&&specifier==='../dist/platform/HostPlatform.js')return {shortCircuit:true,url:darwinHost};if(context.parentURL?.endsWith('/scripts/verify-native-ui.mjs')&&['./lib/verify-commands.mjs','./lib/verifier-run.mjs','../dist/application/BinaryTargetResolver.js','../dist/native/NativeUiObservation.js','./lib/artifact-e2e.mjs','../dist/process/ProcessOwnershipObservation.js'].includes(specifier))return {shortCircuit:true,url:pathToFileURL(process.env.RECORDING).href};return next(specifier,context);}});
`,
  );
  const result = execute(
    process.execPath,
    [
      "--import",
      join(directory, "hook.mjs"),
      fileURLToPath(
        new URL("../../../scripts/verify-native-ui.mjs", import.meta.url),
      ),
    ],
    {
      timeout: 10_000,
      env: {
        ...process.env,
        TMPDIR: directory,
        TMP: directory,
        TEMP: directory,
        RECORDING: join(directory, "recording.mjs"),
        MODE: mode,
      },
    },
  );
  if (mode === "complete") {
    expect(JSON.parse((await result).stdout)).toMatchObject({
      ok: true,
      positive_e2e: true,
      scenario: "selected-AX-button-action-and-CLI-MCP-parity-observed",
    });
  } else if (mode === "close refused" || mode === "lineage unavailable") {
    await expect(result).rejects.toMatchObject({
      stdout: "",
      stderr: expect.stringContaining(
        mode === "close refused"
          ? "Command cleanup failed"
          : "Unverified lineage",
      ),
    });
    expect(
      (await readdir(directory)).filter((name) =>
        name.startsWith("rea-ui-fixture-"),
      ),
    ).toHaveLength(1);
  } else {
    await expect(result).rejects.toMatchObject({
      stderr: expect.stringContaining(
        mode === "partial native"
          ? "Source-owned AX scenario failed"
          : mode === "drop CLI"
            ? "Native UI CLI did not preserve the selected scenario"
            : "MCP did not observe the selected fixture's AX action",
      ),
    });
  }
});
