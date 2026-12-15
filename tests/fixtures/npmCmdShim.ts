/** Node launcher layouts emitted by npm cmd-shim. */
export const npmCmdShim = (
  script: string,
  template: "legacy" | "v9" = "legacy",
) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ...(template === "legacy" ? ["  SET PATHEXT=%PATHEXT:;.JS;=;%"] : []),
    ")",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${template === "v9" ? "set PATHEXT=%PATHEXT:;.JS;=;% & " : ""}"%_prog%"  "%dp0%\\${script}" %*`,
    "",
  ].join("\r\n");
