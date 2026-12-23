{
  description = "REA CLI and MCP server";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      forLinux = nixpkgs.lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
      ];
      withToolchain =
        build:
        forLinux (
          system:
          let
            pkgs = nixpkgs.legacyPackages.${system};
            nodejs = pkgs.callPackage ./nix/toolchain.nix { };
          in
          build pkgs nodejs
        );
    in
    {
      devShells = withToolchain (
        pkgs: nodejs: {
          default = pkgs.mkShell {
            packages = [
              nodejs
              pkgs.git
              pkgs.python3
              pkgs.procps
              pkgs.pkg-config
              pkgs.patchelf
              pkgs.prefetch-npm-deps
            ];
          };
        }
      );

      checks = withToolchain (
        pkgs: nodejs: {
          toolchain = pkgs.runCommand "rea-toolchain-check" { nativeBuildInputs = [ nodejs ]; } ''
            test "$(node --version)" = "v$(cat ${./.nvmrc})"
            test "npm@$(npm --version)" = "$(node -p 'require("${./package.json}").packageManager')"
            touch "$out"
          '';
        }
      );
    };
}
