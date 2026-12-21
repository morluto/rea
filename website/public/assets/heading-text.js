export function isAriaHidden(node) {
  return (node.getAttribute?.("aria-hidden") ?? "").toLowerCase() === "true";
}

export function headingText(heading, skip) {
  if (!heading.childNodes) return heading.textContent.trim();
  const collect = (node) => {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1 || node.hidden || node.inert) return "";
    if (isAriaHidden(node) || skip?.(node)) return "";
    if (["script", "style", "noscript"].includes(node.localName)) return "";
    if (node.tagName === "BR") return " ";
    if (node.tagName === "IMG") return node.getAttribute("alt") ?? "";
    return Array.from(node.childNodes, collect).join("");
  };
  return collect(heading).replace(/\s+/g, " ").trim();
}
