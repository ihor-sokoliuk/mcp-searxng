import { createDocument } from "@mixmark-io/domino";
import TurndownService from "turndown";

class MarkdownConverter extends TurndownService {
  override escape(text: string): string {
    // Normalize prose only. Code spans and blocks retain their original whitespace.
    // Turndown already escapes the first tilde of a leading fence.
    const prose = super.escape(text.replaceAll("\u00a0", " "));
    return prose.replace(/^\x5c~~~/, "~~~").replaceAll("~", "\\~");
  }
}

// The URL reader locates sections by ATX headings and excludes fenced code.
const converter = new MarkdownConverter({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  hr: "---",
});
converter.addRule("strike", {
  filter: node => ["DEL", "S", "STRIKE"].includes(node.nodeName),
  replacement: content => `~~${content}~~`,
});

// Use the first row as the header even for HTML tables made entirely of td cells.
converter.addRule("cell", {
  filter: ["th", "td"],
  replacement: content => ` ${content.trim().replaceAll("\n", " ").replaceAll("|", "\\|")} |`,
});
converter.addRule("row", {
  filter: "tr",
  replacement: content => `\n|${content}\n`,
});
converter.addRule("table", {
  filter: "table",
  replacement(content, node) {
    const table = node as HTMLTableElement;
    const first = table.rows[0]?.cells.length;
    if (!first) return content;
    // A spanning title may have fewer cells than the data. Bound the width by
    // actual cells, never by an arbitrary colspan attribute.
    let columns = first;
    for (const row of Array.from(table.rows)) columns = Math.max(columns, row.cells.length);
    const rows = content.trim().split("\n").filter(Boolean);
    const firstRow = rows.findIndex(line => line.startsWith("|"));
    if (firstRow < 0) return content;
    const header = rows.at(firstRow) ?? "";
    rows.splice(firstRow, 1, header + "  |".repeat(columns - first), "|" + " - |".repeat(columns));
    if (firstRow > 0) rows.splice(firstRow, 0, "");
    return `\n\n${rows.join("\n")}\n\n`;
  },
});

export function htmlToMarkdown(source: string): string {
  // Parse a document without a browser window and convert only the page body.
  const doc = createDocument(source);
  if (!doc.body) return "";
  // Fenced code uses textContent directly, so exclude non-content before conversion.
  for (const ignored of Array.from(doc.body.querySelectorAll("title, script, style"))) ignored.remove();
  // Turndown fences only pre elements whose first child is code.
  for (const pre of Array.from(doc.body.querySelectorAll("pre"))) {
    if (pre.childNodes.length === 1 && pre.firstChild?.nodeName === "CODE") continue;
    const code = doc.createElement("code");
    code.textContent = pre.textContent;
    pre.textContent = "";
    pre.appendChild(code);
  }
  return converter.turndown(doc.body);
}
