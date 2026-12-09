import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";

export const renderedText = (node: DefaultTreeAdapterTypes.Node): string =>
  node.nodeName === "#text" && "value" in node
    ? node.value
    : "childNodes" in node
      ? node.childNodes.map(renderedText).join("")
      : "";

export const renderedCells = (
  html: string,
  mode: "all" | "data" = "all",
): string[] => {
  const cells: string[] = [];
  const visit = (node: DefaultTreeAdapterTypes.Node): void => {
    if (
      "tagName" in node &&
      (node.tagName === "td" || (mode === "all" && node.tagName === "th"))
    )
      cells.push(renderedText(node));
    else if ("childNodes" in node) node.childNodes.forEach(visit);
  };
  visit(parseFragment(html));
  return cells;
};
