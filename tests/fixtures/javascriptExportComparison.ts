export const defaultParserExportComparison = <Left, Right>(
  left: Left,
  right: Right,
) => ({
  left,
  right,
  left_module_path: "parser.mjs",
  left_export_name: "default",
  right_module_path: "parser.mjs",
  right_export_name: "default",
});
