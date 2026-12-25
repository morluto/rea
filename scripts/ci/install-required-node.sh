#!/usr/bin/env bash
set -euo pipefail

version=$(<.nvmrc)
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || "$RUNNER_OS" != Linux || "$RUNNER_ARCH" != X64 ]]; then
  echo "The final CI gate requires an exact Node version and a Linux x64 runner." >&2
  exit 1
fi

work=$(mktemp -d "$RUNNER_TEMP/rea-required-node.XXXXXX")
installed=false
cleanup() {
  if ! "$installed"; then
    rm -rf -- "$work"
  fi
}
trap cleanup EXIT

archive_root="node-v$version-linux-x64"
archive="$archive_root.tar.xz"
distribution="https://nodejs.org/dist/v$version"
download() {
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 8 --max-time 30 --output "$work/$1" "$distribution/$1"
}
request_fallback() {
  echo "The Node distribution download failed. Trying setup-node." >&2
  echo "fallback=true" >> "$GITHUB_OUTPUT"
}
if ! download SHASUMS256.txt; then
  request_fallback
  exit 0
fi
checksum=$(awk -v archive="$archive" '$2 == archive { value = $1; found++ } END { if (found == 1) print value }' "$work/SHASUMS256.txt")
if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ ]]; then
  echo "The official Node release has no valid checksum for $archive." >&2
  exit 1
fi
if ! download "$archive"; then
  request_fallback
  exit 0
fi
actual=$(sha256sum "$work/$archive")
if [[ "${actual%% *}" != "$checksum" ]]; then
  echo "The official Node download did not match its SHA-256 checksum." >&2
  exit 1
fi
mkdir "$work/bin"
extract=(-xJf "$work/$archive" -C "$work/bin" --strip-components=2)
if [[ $(tar --version) == *"GNU tar"* ]]; then
  extract+=(--occurrence=1)
fi
tar "${extract[@]}" "$archive_root/bin/node"
if [[ "$("$work/bin/node" --version)" != "v$version" ]]; then
  echo "The installed Node version does not match .nvmrc." >&2
  exit 1
fi
rm -- "$work/$archive" "$work/SHASUMS256.txt"
printf '%s\n' "$work/bin" >> "$GITHUB_PATH"
installed=true
