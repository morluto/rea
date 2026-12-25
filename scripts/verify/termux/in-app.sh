#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

report="$HOME/rea-ci"
if [[ "${1:-}" != --verify ]]; then
  exec </dev/null > "$report/run.log" 2>&1
  trap 'printf "%s\n" "$?" > "$report/status"' EXIT
  set -x
  [[ "$(id -u)" != 0 ]]
  export DEBIAN_FRONTEND=noninteractive
  export HUSKY=0
  pkg_options=(-y -o Dpkg::Options::=--force-confnew)
  pkg update -y
  pkg upgrade "${pkg_options[@]}"
  pkg install "${pkg_options[@]}" nodejs-lts npm git termux-exec openjdk-21 procps
  "$PREFIX/bin/login" "$0" --verify
  exit
fi

set -x
mkdir -p "$report/source"
tar -xf "$report/source.tar" -C "$report/source"
cd "$report/source"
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
dpkg-query -W nodejs-lts termux-exec openjdk-21 procps
npm ci
printf '%s\n' 'Building the verifier-only unbundled Android runtime'
node scripts/clean-build-output.mjs
node --max-old-space-size=3072 node_modules/typescript-termux/lib/tsc.js --noCheck -p tsconfig.build.json
node scripts/record-catalog-digests.mjs
node scripts/record-mcp-catalog.mjs
node scripts/record-cli-commands.mjs
node scripts/verify/termux/jadx-unbundled-runtime.mjs
npm run artifacts:skills
node scripts/verify/termux/jadx-host.mjs
fixtures="$report/android-fixtures"
mkdir -p "$fixtures"
tar -xf "$report/android-fixtures.tar" -C "$fixtures"
apk=$(node -p "require(\"./scripts/fixtures/android/apidemos.json\").filename")
set -- "$fixtures"/jadx-headless-mcp-*-all.jar
[[ "$#" == 1 && -f "$1" ]]
REA_ANDROID_TEST_APK="$fixtures/$apk" \
  REA_JADX_MCP_JAR="$1" \
  REA_ANDROID_REPORT="$report/jadx-report.json" \
  node scripts/verify/android/analysis.mjs
