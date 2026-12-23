{
  runCommand,
  jq,
  nodejs,
  rea,
}:

runCommand "rea-installed-check" { nativeBuildInputs = [ jq ]; } ''
  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cli=${rea}/bin/rea
  fromClient() {
    env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH=/no-ambient-tools "$@"
  }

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

  mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' "$config")
  fromClient "''${command[@]}" doctor --json > doctor.json
  jq -e '
    .healthy and .adapter == "production-stdio"
    and .inventory.tools.observed > 0
    and .inventory.tools.expected == .inventory.tools.observed
  ' doctor.json
  fromClient ${nodejs}/bin/node ${./terminal.mjs} ${rea}
  touch "$out"
''
