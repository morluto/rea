#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

report="$HOME/rea-ci"
if [[ "${1:-}" != --verify ]]; then
  exec </dev/null > "$report/run.log" 2>&1
  # Publish the result only after all commands have settled. The host reads it as
  # root; no shared-storage permission or helper Android application is needed.
  trap 'printf "%s\n" "$?" > "$report/status"' EXIT
  set -x
  [[ "$(id -u)" != 0 ]]
  export DEBIAN_FRONTEND=noninteractive
  export HUSKY=0
  # The fresh emulator has no user configuration to preserve. apt's -y alone
  # still lets dpkg ask which version of openssl.cnf to keep.
  pkg_options=(-y -o Dpkg::Options::=--force-confnew)
  pkg update -y
  pkg upgrade "${pkg_options[@]}"
  pkg install "${pkg_options[@]}" nodejs-lts npm git openjdk-21 termux-exec
  # RUN_COMMAND does not start through Termux's login launcher. Re-enter through
  # it after installation so it loads interpreter translation for npm scripts.
  "$PREFIX/bin/login" "$0" --verify
  exit
fi

set -x
mkdir -p "$report/source"
tar -xf "$report/source.tar" -C "$report/source"
cd "$report/source"
# Termux supplies a rolling Android build. Use REA's runtime check before
# installing the exact npm version from packageManager.
node --input-type=module -e '
  import pkg from "./package.json" with { type: "json" };
  import { unsupportedRuntimeMessage } from "./scripts/lib/runtime-admission.mjs";
  if (process.platform !== "android") throw new Error("Expected Android Node.js");
  const problem = unsupportedRuntimeMessage(pkg.engines.node, process.versions.node);
  if (problem) throw new Error(problem);
'
npm install --prefix "$report/toolchain" --no-package-lock --ignore-scripts \
  "$(node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).packageManager')"
export PATH="$report/toolchain/node_modules/.bin:$PATH"
node --version
npm --version
dpkg-query -W nodejs-lts openjdk-21 termux-exec
npm ci
npm run build:termux
fixture_root="$report/android"
mkdir -p "$fixture_root"
tar -xf "$report/android-fixtures.tar" -C "$fixture_root"
(cd "$fixture_root" && sha256sum --check SHA256SUMS)
apk_name=$(node --input-type=module -e '
  import fixture from "./scripts/fixtures/android/apidemos.json" with { type: "json" };
  console.log(fixture.filename);
')
jar_name=$(node --input-type=module -e '
  import { JADX_RELEASE } from "./src/android/JadxRelease.ts";
  console.log("jadx-headless-mcp-" + JADX_RELEASE.version + "-all.jar");
')
java_binary=$(readlink -f "$(command -v java)")
test -x "$java_binary"
export JAVA_HOME="$(dirname "$(dirname "$java_binary")")"
export REA_ANDROID_TEST_APK="$fixture_root/$apk_name"
export REA_JADX_MCP_JAR="$fixture_root/$jar_name"
export REA_ANDROID_REPORT="$report/android-report.json"
test -s "$REA_ANDROID_TEST_APK"
test -s "$REA_JADX_MCP_JAR"
node scripts/verify/android/analysis.mjs
