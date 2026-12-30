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
  pkg update -y
  pkg upgrade "${pkg_options[@]}"
  pkg install "${pkg_options[@]}" nodejs-lts npm git x11-repo termux-exec
  pkg install "${pkg_options[@]}" chromium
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
dpkg-query -W nodejs-lts chromium termux-exec
npm ci
npm run build:termux
unset PLAYWRIGHT_BROWSERS_PATH npm_config_playwright_browsers_path npm_package_config_playwright_browsers_path
node scripts/verify/termux/browser.mjs
