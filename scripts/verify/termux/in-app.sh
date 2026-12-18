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
  if [[ "${1:-browser}" == jvm ]]; then
    pkg install "${pkg_options[@]}" nodejs-lts npm git termux-exec
  else
    pkg install "${pkg_options[@]}" nodejs-lts npm git x11-repo termux-exec
    pkg install "${pkg_options[@]}" chromium
  fi
  # RUN_COMMAND does not start through Termux's login launcher. Re-enter through
  # it after installation so it loads interpreter translation for npm scripts.
  "$PREFIX/bin/login" "$0" --verify "${1:-browser}"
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
dpkg-query -W nodejs-lts termux-exec
npm ci
npm run build:termux
if [[ "${2:-browser}" == jvm ]]; then
  (cd "$report/jvm" && sha256sum --check SHA256SUMS)
  node -e 'require("node:assert/strict").equal(process.arch, "x64")'
  node scripts/verify/termux/jvm.mjs "$report/jvm"
  echo "PASS Termux JVM class inspection"
  exit
fi
dpkg-query -W chromium
unset PLAYWRIGHT_BROWSERS_PATH npm_config_playwright_browsers_path npm_package_config_playwright_browsers_path
node scripts/verify/termux/browser.mjs
