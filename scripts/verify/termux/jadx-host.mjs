import assert from "node:assert/strict";
import {
  runDoctorOwned,
  systemDoctorHost,
} from "../../../dist/application/Doctor.js";

assert.equal(process.platform, "android");
assert.equal(process.arch, "x64");
const report = await runDoctorOwned(undefined, systemDoctorHost());
const host = report.checks.find(({ name }) => name === "host");
assert.equal(host?.ok, true);
assert.match(host.detail, /^termux(?: |$)/u);
assert.equal(
  report.checks.find(({ name }) => name === "hopper")?.classification,
  "unsupported_host",
);
console.log("PASS doctor admits the real Termux host with Hopper unsupported");

const environment = { ...process.env };
delete environment.TERMUX_VERSION;
delete environment.PREFIX;
const bare = await runDoctorOwned(undefined, systemDoctorHost({ environment }));
assert.equal(
  bare.checks.find(({ name }) => name === "host")?.classification,
  "unsupported_host",
);
console.log(
  "PASS doctor refuses the Android host with explicit Termux markers removed",
);
