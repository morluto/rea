{
  pkgs,
  enabled,
  disabled,
  selected,
}:

let
  activate = pkgs.writeShellScript "rea-home-activation" ''
    set -euo pipefail
    trap 'echo "Home Manager guest check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    test ! -e "$HOME/.claude.json"
    cli="$HOME/.nix-profile/bin/rea"

    ${enabled}/activate
    test "$cli" -ef ${selected}/bin/rea
    test "$HOME/.nix-profile/bin/rea-agents" -ef ${selected}/bin/rea-agents
    test ! -e "$HOME/.claude.json"
    setup() {
      env -i HOME="$HOME" PATH=/no-ambient-tools "$cli" setup --client claude_code --skill=false --yes --json
    }
    setup > setup.json
    jq -e '.status == "ready"' setup.json
    jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
    cp .claude.json before.json
    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)

    ${disabled}/activate
    test ! -e "$cli"
    test ! -e "$HOME/.nix-profile/bin/rea-agents"
    cmp before.json .claude.json

    ${enabled}/activate
    test "$cli" -ef ${selected}/bin/rea
    cmp before.json .claude.json
    env -i HOME="$HOME" PATH=/no-ambient-tools REA_MCP_DOCTOR_DEADLINE_MS=300000 \
      "''${command[@]}" doctor --json > mcp.json
    jq -e '.healthy and .inventory.tools.observed > 0' mcp.json
    setup > again.json
    jq -e '.status == "ready" and .appliedActions == []' again.json
    cmp before.json .claude.json
  '';
in
pkgs.testers.runNixOSTest {
  name = "rea-home-manager";
  requiredFeatures.kvm = false;
  globalTimeout = 1800;
  nodes.machine = {
    users.users.tester.isNormalUser = true;
    networking.useDHCP = false;
    environment.systemPackages = [ pkgs.jq ];
    virtualisation = {
      additionalPaths = [ activate ];
      cores = 3;
      memorySize = 3072;
      useNixStoreImage = true;
      writableStore = true;
      writableStoreUseTmpfs = true;
      vlans = [ ];
      qemu.networkingOptions = pkgs.lib.mkForce [ "-nic none" ];
    };
  };
  testScript = ''
    from datetime import timedelta

    machine.wait_for_unit("multi-user.target")
    machine.succeed("su - tester -c ${activate}", timeout=timedelta(minutes=20))
    machine.succeed("test ! -e /root/.claude.json")
  '';
}
