{
  runCommand,
  buildEnv,
  jq,
  rea,
  nodejs,
}:

let
  profile = buildEnv {
    name = "profile";
    paths = [ rea ];
  };
  systemPath = buildEnv {
    name = "system-path";
    paths = [ rea ];
  };
in
runCommand "rea-profile-check" { nativeBuildInputs = [ jq ]; } ''
  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${profile} .nix-profile
  cli="$HOME/.nix-profile/bin/rea"
  setup() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$cli" setup --client claude_code --json "$@"
  }
  setup --yes > setup.json
  jq -e '.status == "ready"' setup.json
  jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
  cp .claude.json before.json
  ln -sfn ${systemPath} .nix-profile
  setup --yes > second.json
  jq -e '.status == "ready" and .appliedActions == []' second.json
  cmp before.json .claude.json
  mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
  env -i HOME="$HOME" PATH=/no-ambient-tools "''${command[@]}" doctor --json > mcp.json
  jq -e '.healthy and .inventory.tools.observed > 0' mcp.json

  jq --arg node "${nodejs}/bin/node" --arg cli "$cli" '
    .mcpServers.rea.command = $node | .mcpServers.rea.args = [$cli, "mcp"]
  ' before.json > .claude.json
  cp .claude.json pinned.json
  setup --dry-run > plan.json
  jq -e 'any(.plannedActions[]; .kind == "configure_client")' plan.json
  cmp pinned.json .claude.json
  setup --yes > refreshed.json
  jq -e '.status == "ready"' refreshed.json
  jq -e --slurp '.[0].mcpServers.rea == .[1].mcpServers.rea' before.json .claude.json

  export HOME="$TMPDIR/other"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${rea} result
  cli="$HOME/result/bin/rea"
  setup --yes > local.json
  jq -e --arg node "${nodejs}/bin/node" --arg cli "$cli" '
    .mcpServers.rea | .command == $node and .args == [$cli, "mcp"]
  ' .claude.json
  touch "$out"
''
