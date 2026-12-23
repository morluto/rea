{
  description = "REA CLI and MCP server";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs, ... }:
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
      nixosModules.default = import ./nix/module.nix self;

      packages = withToolchain (
        pkgs: nodejs: rec {
          rea = pkgs.callPackage ./nix/package.nix { inherit nodejs; };
          default = rea;
        }
      );

      apps = forLinux (system: rec {
        rea = {
          type = "app";
          program = "${self.packages.${system}.rea}/bin/rea";
          meta.description = self.packages.${system}.rea.meta.description;
        };
        default = rea;
      });

      devShells = withToolchain (
        pkgs: nodejs: {
          default = pkgs.mkShell {
            TSRS_BINARY = "${pkgs.callPackage ./nix/tsrs.nix { }}/bin/tsrs";
            packages = [
              nodejs
              pkgs.git
              pkgs.python3
              pkgs.procps
              pkgs.pkg-config
              pkgs.patchelf
            ];
          };
        }
      );

      checks = withToolchain (
        pkgs: nodejs: {
          installed = pkgs.callPackage ./nix/installed.nix {
            inherit nodejs;
            rea = self.packages.${pkgs.stdenv.hostPlatform.system}.rea;
          };
          toolchain =
            pkgs.runCommand "rea-toolchain-check"
              {
                nativeBuildInputs = [ nodejs ];
                inherit (self.devShells.${pkgs.stdenv.hostPlatform.system}.default) TSRS_BINARY;
              }
              ''
                test "$(node --version)" = "v$(cat ${./.nvmrc})"
                test "npm@$(npm --version)" = "$(node -p 'require("${./package.json}").packageManager')"
                echo 'const values: Array<string> = ["rea"];' > sample.ts
                "$TSRS_BINARY" --noEmit sample.ts
                touch "$out"
              '';
          profile = pkgs.callPackage ./nix/check-profile.nix {
            inherit nodejs;
            rea = self.packages.${pkgs.stdenv.hostPlatform.system}.rea;
          };
          nixos = import ./nix/check-module.nix {
            inherit nixpkgs pkgs;
            rea = self;
          };
        }
      );
    };
}
