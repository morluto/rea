rea:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.programs.rea;
in
{
  options.programs.rea = {
    enable = lib.mkEnableOption "the REA command line and MCP server";
    package = lib.mkOption {
      type = lib.types.package;
      default = rea.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalExpression "rea.packages.\${pkgs.stdenv.hostPlatform.system}.default";
      description = "The REA package to install system-wide. Users configure their own clients with `rea setup`.";
    };
  };
  config = lib.mkIf cfg.enable { environment.systemPackages = [ cfg.package ]; };
}
