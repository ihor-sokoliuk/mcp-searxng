import { createDocument } from "@mixmark-io/domino";
import TurndownService from "turndown";

class MarkdownConverter extends TurndownService {
  override escape(text: string): string {
    // Normalize prose only. Code spans and blocks retain their original whitespace.
    return super.escape(text.replaceAll("\u00a0", " ")).replace(/(?<!\x5c)~/g, "\\~");
  }
}

// The URL reader locates sections by ATX headings and excludes fenced code.
const converter = new MarkdownConverter({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  hr: "---",
});
converter.remove(["title", "script", "style"]);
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
    const columns = node.querySelector("tr")?.children.length;
    if (!columns) return content;
    const rows = content.trim().split("\n").filter(Boolean);
    const firstRow = rows.findIndex(line => line.startsWith("|"));
    if (firstRow < 0) return content;
    rows.splice(firstRow + 1, 0, "|" + " - |".repeat(columns));
    if (firstRow > 0) rows.splice(firstRow, 0, "");
    return `\n\n${rows.join("\n")}\n\n`;
  },
});

export function htmlToMarkdown(source: string): string {
  // Parse a document without a browser window and convert only the page body.
  const { body } = createDocument(source);
  return body ? converter.turndown(body) : "";
}
