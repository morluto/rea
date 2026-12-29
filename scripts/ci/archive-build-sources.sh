#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  clients|termux)
    inputs=(
      website/README.md
      ':(glob)scripts/*' scripts/lib scripts/verify/clients scripts/verify/termux
      scripts/ci/archive-build-sources.sh
      scripts/ci/install-npm-toolchain.mjs scripts/ci/npm-toolchain-integrity.json
      ':(exclude)CHANGELOG.md'
      ':(exclude,glob)scripts/*website*.py'
      ':(exclude,glob)scripts/verify-real-*.mjs'
      ':(exclude,glob)src/**/*.fixture.ts'
      ':(exclude,glob)src/**/*.test.ts'
    )
    ;;
  nix) inputs=(nix scripts tests/boundary/filesystem/nixToolchain.test.ts) ;;
  *) echo "Expected clients, termux or nix" >&2; exit 2 ;;
esac

inputs+=(
  ':(glob)*' .agents .claude-plugin .codex-plugin .cursor-plugin
  assets bridge licenses native patches src third_party
  website/public/assets/licenses
)
if [[ ${CI_PREFETCH_ARCHIVE:-} == true ]]; then
  git backfill --no-sparse --no-walk --children HEAD -- "${inputs[@]}" >&2
fi
GIT_NO_LAZY_FETCH=1 git --attr-source=HEAD archive --worktree-attributes HEAD -- "${inputs[@]}"
