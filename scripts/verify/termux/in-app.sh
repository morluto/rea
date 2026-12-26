#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

report="$HOME/rea-ci"
if [[ "${1:-}" != --verify ]]; then
  exec </dev/null > "$report/run.log" 2>&1
  trap 'printf "%s\n" "$?" > "$report/status"' EXIT
fi
set -x
if (( EUID == 0 )); then
  echo 'Run Termux verification as the app user' >&2
  exit 1
fi
if [[ "${1:-}" != --verify ]]; then
  export DEBIAN_FRONTEND=noninteractive
  pkg_options=(-y -o Dpkg::Options::=--force-confnew)
  refresh_termux_index() {
    printf '%s\n' 'deb https://packages.termux.dev/apt/termux-main stable main' > "$PREFIX/etc/apt/sources.list"
    apt-get -o APT::Update::Error-Mode=any update
  }
  refresh_termux_index
  apt-get "${pkg_options[@]}" dist-upgrade
  refresh_termux_index
  apt-get "${pkg_options[@]}" install nodejs-lts npm git termux-exec openjdk-21 procps
  "$PREFIX/bin/login" "$0" --verify
  exit
fi

export HUSKY=0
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
npm_bin=$(node scripts/ci/install-npm-toolchain.mjs "$report")
export PATH="$npm_bin:$PATH"
node --version
npm --version
dpkg-query -W nodejs-lts termux-exec openjdk-21 procps
[[ "$(command -v ps)" == "$PREFIX/bin/ps" ]]
ps --version
npm ci
printf '%s\n' 'Building the verifier-only unbundled Android runtime'
node scripts/clean-build-output.mjs
node --max-old-space-size=3072 node_modules/typescript-termux/lib/tsc.js --noCheck -p tsconfig.build.json
node --import ./scripts/record-catalog-digests.mjs scripts/record-runtime-metadata.mjs
node scripts/verify/termux/jadx-unbundled-runtime.mjs
npm run artifacts:skills
node scripts/verify/termux/jadx-host.mjs
fixtures="$report/android-fixtures"
mkdir -p "$fixtures"
tar -xf "$report/android-fixtures.tar" -C "$fixtures"
apk=$(node -p "require(\"./scripts/fixtures/android/apidemos.json\").filename")
set -- "$fixtures"/jadx-headless-mcp-*-all.jar
[[ "$#" == 1 && -f "$1" ]]
chmod 400 "$fixtures/$apk" "$1"
REA_ANDROID_TEST_APK="$fixtures/$apk" \
  REA_JADX_MCP_JAR="$1" \
  REA_ANDROID_REPORT="$report/jadx-report.json" \
  node scripts/verify/android/analysis.mjs
