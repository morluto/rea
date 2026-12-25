{
  system ? builtins.currentSystem,
}:

let
  rea = builtins.getFlake (toString ./..);
  pkgs = rea.inputs.nixpkgs.legacyPackages.${system};
  source = builtins.fetchTree {
    type = "github";
    owner = "nix-community";
    repo = "home-manager";
    rev = "2bceff1495c3d01fd16f646361c7916b4c1a577c";
    narHash = "sha256-k43TF/UcOVGea9bDjoanhevvhwjc2xe+JACCdN8cMys=";
  };
  manager = import "${source}/lib" { inherit (pkgs) lib; };
  configure =
    settings:
    (manager.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        rea.homeModules.default
        {
          home.username = "tester";
          home.homeDirectory = "/home/tester";
          home.stateVersion = "26.05";
          programs.rea = settings;
        }
      ];
    }).activationPackage;
  selected = rea.packages.${system}.default;
  other = pkgs.writeShellScriptBin "rea" "exit 1";
  disabled = configure { };
  enabled = configure { enable = true; };
  alternate = configure {
    enable = true;
    package = other;
  };
  check = pkgs.runCommand "rea-home-manager-check" {
    nativeBuildInputs = [ pkgs.jq ];
    passthru.vm = import ./test-home-manager-vm.nix {
      inherit
        pkgs
        rea
        source
        configure
        enabled
        disabled
        selected
        ;
    };
  };
in
check ''
  test ! -e ${disabled}/home-path/bin/rea
  test ! -e ${disabled}/home-path/bin/rea-agents
  test ${alternate}/home-path/bin/rea -ef ${other}/bin/rea
  test ! -e ${alternate}/home-path/bin/rea-agents
  test -x ${enabled}/activate
  for name in rea rea-agents; do
    test ${enabled}/home-path/bin/"$name" -ef ${selected}/bin/"$name"
  done
  for config in .claude.json .codex/config.toml .cursor/mcp.json; do
    test ! -e ${enabled}/home-files/"$config"
  done

  export HOME="$TMPDIR/home"
  mkdir "$HOME"
  cd "$HOME"
  ln -s ${enabled}/home-path .nix-profile
  cli="$HOME/.nix-profile/bin/rea"
  setup() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$cli" setup --client claude_code --skill=false --yes --json
  }
  setup > first.json
  jq -e '.status == "ready"' first.json
  jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
  cp .claude.json before.json
  setup > second.json
  jq -e '.status == "ready" and .appliedActions == []' second.json
  cmp .claude.json before.json
  touch "$out"
''
