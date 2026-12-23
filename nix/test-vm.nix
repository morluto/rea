{ pkgs, rea }:
let
  smoke = pkgs.writeShellScript "rea-user-check" ''
    set -euo pipefail
    trap 'echo "REA guest check failed at line $LINENO" >&2' ERR
    test "$(id -u)" != 0
    test ! -e "$HOME/.claude.json"
    test "$(command -v rea)" = /run/current-system/sw/bin/rea
    test "$(rea --version)" = "$(rea-agents --version)"
    rea doctor --json > host.json || test -s host.json
    jq -e '.checks[] | select(.name == "host") | .ok and (.detail | contains("nixos"))' host.json

    rea setup --client claude_code --yes --json > setup.json
    jq -e '.status == "ready"' setup.json
    cp .claude.json before.json
    rea setup --client claude_code --yes --json > again.json
    jq -e '.status == "ready" and .appliedActions == []' again.json
    cmp before.json .claude.json

    mapfile -t command < <(jq -r '.mcpServers.rea | .command, .args[]' .claude.json)
    env -i HOME="$HOME" PATH=/no-ambient-tools REA_MCP_DOCTOR_DEADLINE_MS=180000 \
      "''${command[@]}" doctor --json > mcp.json
    jq -e '
      .healthy and .adapter == "production-stdio"
      and .inventory.tools.observed > 0
      and .inventory.tools.expected == .inventory.tools.observed
    ' mcp.json

    cp /run/current-system/sw/bin/ls sample-elf
    rea inspect-artifact ./sample-elf --json > elf.json
    jq -e '.normalized_result.substeps[0].evidence.normalized_result.manifest.root_format == "elf"' elf.json
    if rea update --json > update.json; then exit 1; fi
    jq -e '.reason == "managed-installation"' update.json
  '';
in
pkgs.testers.runNixOSTest {
  name = "rea";
  requiredFeatures.kvm = false;
  globalTimeout = 1200;
  nodes.machine = {
    imports = [ rea.nixosModules.default ];
    programs.rea.enable = true;
    users.users.tester.isNormalUser = true;
    networking.useDHCP = false;
    environment.systemPackages = [ pkgs.jq ];
    virtualisation = {
      additionalPaths = [ smoke ];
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
    machine.succeed("su - tester -c ${smoke}", timeout=timedelta(minutes=15))
    machine.succeed("test ! -e /root/.claude.json")
  '';
}
