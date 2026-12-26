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
  homeDir = "/home/tester";
  home =
    settings:
    manager.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        rea.homeModules.default
        {
          home.username = "tester";
          home.homeDirectory = homeDir;
          home.stateVersion = "26.05";
        }
        settings
      ];
    };
  configure = settings: (home { programs.rea = settings; }).activationPackage;
  stateDir = ".state";
  xdg = home {
    programs.rea.enable = true;
    nix.assumeXdg = true;
    xdg.enable = true;
    xdg.stateHome = "${homeDir}/${stateDir}";
  };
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
  test "${xdg.config.home.profileDirectory}" = "${homeDir}/${stateDir}/nix/profile"
  state="$HOME/${stateDir}"
  mkdir -p "$state/nix"
  ln -s ${xdg.activationPackage}/home-path "$state/nix/profile"
  setup() {
    env -i HOME="$HOME" PATH=/no-ambient-tools "$@" \
      "$cli" setup --client claude_code --skill=false --yes --json
  }
  for cli in "$HOME/.nix-profile/bin/rea" "$state/nix/profile/bin/rea"; do
    test "$cli" -ef ${selected}/bin/rea
    setup XDG_STATE_HOME="$state" > first.json
    jq -e '.status == "ready"' first.json
    jq -e --arg cli "$cli" '.mcpServers.rea | .command == $cli and .args == ["mcp"]' .claude.json
    cp .claude.json before.json
    setup > second.json
    jq -e '.status == "ready" and .appliedActions == []' second.json
    cmp .claude.json before.json
  done
  touch "$out"
''
