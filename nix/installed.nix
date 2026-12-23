{
  runCommand,
  jq,
  nodejs,
  procps,
  rea,
}:

runCommand "rea-installed-check" { nativeBuildInputs = [ jq ]; } ''
  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cli=${rea}/bin/rea
  fromClient() {
    env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH=/no-ambient-tools "$@"
  }

  if fromClient "$cli" update --json > update.json; then
    echo "The Nix installation must decline in-place updates" >&2
    exit 1
  fi
  jq -e '.reason == "managed-installation" and .latestVersion == null' update.json
  test -z "$(ls -A "$HOME")"

  fromClient "$cli" setup --client claude_code --dry-run --json > plan.json
  jq -e '
    .status == "planned" and .appliedActions == []
    and any(.plannedActions[]; .kind == "configure_client")
    and any(.plannedActions[]; .kind == "install_skill")
  ' plan.json
  test -z "$(ls -A "$HOME")"

  fromClient "$cli" setup --client claude_code --yes --json > setup.json
  jq -e '.status == "ready"' setup.json
  config="$HOME/.claude.json"
  test -s "$HOME/.claude/skills/reverse-engineer-anything/SKILL.md"
  jq -e --arg node "${nodejs}/bin/node" --arg cli "$cli" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' "$config"
  cp "$config" before.json
  fromClient "$cli" setup --client claude_code --yes --json > repeated.json
  cmp before.json "$config"
  jq -e '.status == "ready" and .appliedActions == []' repeated.json

  jq '.mcpServers.rea.command = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-rea-nodejs-24.23.0/bin/node"' before.json > "$config"
  fromClient "$cli" setup --client claude_code --yes --json > repaired.json
  jq -e '.status == "ready"' repaired.json
  jq -e --slurp '.[0].mcpServers.rea == .[1].mcpServers.rea' before.json "$config"

  mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' "$config")
  fromClient "''${command[@]}" doctor --json > doctor.json
  jq -e '
    .healthy and .adapter == "production-stdio"
    and .inventory.tools.observed > 0
    and .inventory.tools.expected == .inventory.tools.observed
  ' doctor.json
  fromClient "$cli" inspect-artifact ${procps}/bin/ps --json > elf.json
  jq -e '
    .normalized_result.substeps[0].evidence.normalized_result
    | .manifest.root_format == "elf" and .coverage.status == "complete"
  ' elf.json
  fromClient ${nodejs}/bin/node ${./terminal.mjs} ${rea}
  touch "$out"
''
