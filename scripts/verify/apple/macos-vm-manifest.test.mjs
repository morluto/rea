import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  APPLE_ID_ACCOUNTS_SCRIPT,
  GUEST_SCRIPT_PRELUDE,
  assertIsolation,
  comparableManifest,
  manifestDifferences,
  parseGuestManifest,
} from "./macos-vm-manifest.mjs";

const manifest = () => ({
  collected_at: "2026-12-21T00:00:00Z",
  macos: { product_version: "15.1", build_version: "24B83", arch: "arm64" },
  guest_agent_version: "0.5.0",
  user: { name: "lab", admin: false },
  apple_id_accounts: 0,
  tcc_user: [
    {
      service: "kTCCServiceAll",
      client: "agent",
      target: "UNUSED",
      auth_value: "2",
    },
  ],
  tcc_system: [],
  keychains: {
    search_list: ["/Users/lab/Library/Keychains/login.keychain-db"],
    files: [
      { name: "./0A1B/keychain-2.db", sha256: "cc" },
      { name: "./login.keychain-db", sha256: "aa" },
    ],
  },
  quarantine: [{ path: "/Applications/My App.app", value: "0081;0;Safari;" }],
  virtiofs_mounts: [],
});

const output = [
  "collected_at\t2026-12-21T00:00:00Z",
  "product_version\t15.1",
  "build_version\t24B83",
  "arch\tarm64",
  "guest_agent_version\t0.5.0",
  "user_name\tlab",
  "user_admin\tfalse",
  "apple_id_accounts\t0",
  "tcc_user\tkTCCServiceAll\tagent\tUNUSED\t2",
  "search_list\t/Users/lab/Library/Keychains/login.keychain-db",
  "keychain_file\t./0A1B/keychain-2.db\tcc",
  "keychain_file\t./login.keychain-db\taa",
  "quarantine\t/Applications/My App.app\t0081;0;Safari;",
  "end",
  "",
].join("\n");

test("parses guest output, including paths with spaces", () => {
  assert.deepEqual(parseGuestManifest(output), manifest());
});

test("rejects malformed guest output", () => {
  assert.throws(
    () => parseGuestManifest(output.replace("end\n", "")),
    /truncated/,
  );
  assert.throws(
    () => parseGuestManifest(output.replace("arch\tarm64\n", "")),
    /missing arch/,
  );
  assert.throws(
    () =>
      parseGuestManifest(
        output.replace("user_admin\tfalse", "user_admin\tmaybe"),
      ),
    /user_admin/,
  );
  assert.throws(
    () =>
      parseGuestManifest(
        output.replace("tcc_user\tkTCCServiceAll", "tcc_user"),
      ),
    /tcc_user/,
  );
  assert.throws(
    () => parseGuestManifest(output.replace("end", "toString\tx\nend")),
    /malformed line/,
  );
  assert.throws(() => parseGuestManifest("not a manifest"), /truncated/);
});

test("rejects blank required values", () => {
  for (const [name, value] of [
    ["build_version", "24B83"],
    ["guest_agent_version", "0.5.0"],
  ])
    for (const blank of ["", "  "])
      assert.throws(
        () =>
          parseGuestManifest(
            output.replace(`${name}\t${value}`, `${name}\t${blank}`),
          ),
        new RegExp(`blank ${name}`, "u"),
      );
  assert.throws(
    () =>
      parseGuestManifest(
        output.replace("login.keychain-db\taa", "login.keychain-db\t"),
      ),
    /blank keychain_file/,
  );
});

test("manifests differing only in collected_at are equal", () => {
  const later = { ...manifest(), collected_at: "2026-12-22T00:00:00Z" };
  assert.deepEqual(
    manifestDifferences(
      comparableManifest(manifest()),
      comparableManifest(later),
    ),
    [],
  );
});

test("reports changed TCC rows, keychain digests and length changes", () => {
  const changed = manifest();
  changed.tcc_user[0].target = "com.apple.finder";
  changed.tcc_user[0].auth_value = "0";
  changed.keychains.files[0].sha256 = "bb";
  changed.quarantine.push({ path: "/x", value: "0081" });
  assert.deepEqual(manifestDifferences(manifest(), changed), [
    "keychains.files.0.sha256",
    "quarantine.1",
    "quarantine.length",
    "tcc_user.0.auth_value",
    "tcc_user.0.target",
  ]);
});

test("rejects admin users, Apple IDs and virtiofs mounts", () => {
  assertIsolation(manifest());
  assert.throws(
    () => assertIsolation({ ...manifest(), user: { name: "a", admin: true } }),
    /administrator/,
  );
  assert.throws(
    () => assertIsolation({ ...manifest(), apple_id_accounts: 1 }),
    /Apple ID/,
  );
  assert.throws(
    () => assertIsolation({ ...manifest(), virtiofs_mounts: ["share"] }),
    /virtiofs/,
  );
});

test(
  "counts Apple ID accounts only from a successful, well-typed export",
  { skip: process.platform !== "darwin" && "requires macOS plutil and zsh" },
  () => {
    const exporter = "/usr/bin/defaults export MobileMeAccounts -";
    assert.ok(APPLE_ID_ACCOUNTS_SCRIPT.includes(exporter));
    const script =
      GUEST_SCRIPT_PRELUDE +
      APPLE_ID_ACCOUNTS_SCRIPT.replace(
        exporter,
        `/bin/sh -c 'printf %s "$PLIST"; exit "$EXPORT_STATUS"'`,
      );
    const collect = (body, status = 0) =>
      spawnSync("/bin/zsh", ["-c", script], {
        encoding: "utf8",
        env: {
          PLIST: `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body}</dict></plist>`,
          EXPORT_STATUS: String(status),
        },
      });
    for (const [body, count] of [
      ["", 0],
      ["<key>Accounts</key><array/>", 0],
      ["<key>Accounts</key><array><dict/></array>", 1],
    ]) {
      const result = collect(body);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `apple_id_accounts\t${count}\n`);
    }
    for (const value of [
      "<string>x</string>",
      "<dict/>",
      "<integer>0</integer>",
    ]) {
      const result = collect(`<key>Accounts</key>${value}`);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /cannot read Apple ID accounts/u);
    }
    const failed = collect("", 17);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /cannot export Apple ID accounts/u);
  },
);
