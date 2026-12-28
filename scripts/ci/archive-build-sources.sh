#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  clients|termux) inputs=(website/README.md ':(exclude,glob)src/**/*.test.ts') ;;
  nix) inputs=(nix tests/boundary/filesystem/nixToolchain.test.ts) ;;
  *) echo "Expected clients, termux or nix" >&2; exit 2 ;;
esac

GIT_NO_LAZY_FETCH=1 git --attr-source=HEAD archive --worktree-attributes HEAD -- ':(glob)*' \
  .agents .claude-plugin .codex-plugin .cursor-plugin \
  assets bridge licenses native patches scripts src third_party \
  website/public/assets/licenses "${inputs[@]}"
