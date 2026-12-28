import { createDocument } from "@mixmark-io/domino";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

class MarkdownConverter extends TurndownService {
  override escape(text: string): string {
    // Normalize prose only. Code spans and blocks retain their original whitespace.
    // Turndown already escapes the first tilde of a leading fence.
    const normalized = text.replace(/[ \u00a0]+/g, " ");
    const prefix = normalized.startsWith(" ") ? " " : "";
    const prose = super.escape(normalized.slice(prefix.length));
    return prefix + prose.replace(/^\x5c~~~/, "~~~").replaceAll("~", "\\~");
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

function countCells(row: Element): number {
  return Array.from(row.children).filter(child => child.nodeName === "TD" || child.nodeName === "TH").length;
}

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
    const widths = Array.from(node.querySelectorAll("tr"))
      .filter(row => row.closest("table") === node)
      .map(countCells);
    const first = widths.find(width => width > 0);
    if (!first) return content;
    // A spanning title may have fewer cells than the data. Bound the width by
    // actual cells, never by an arbitrary colspan attribute.
    const columns = widths.reduce((max, width) => Math.max(max, width), first);
    const rows = content.trim().split("\n").filter(Boolean);
    const firstRow = rows.findIndex(line => line.startsWith("|"));
    if (firstRow < 0) return content;
    const header = rows.at(firstRow) ?? "";
    rows.splice(firstRow, 1, header + "  |".repeat(columns - first), "|" + " - |".repeat(columns));
    if (firstRow > 0) rows.splice(firstRow, 0, "");
    return `\n\n${rows.join("\n")}\n\n`;
  },
});

const CODE_LINE_SELECTOR = "pre > div, pre > code > div, pre > ol > li, pre > code > ol > li";

function prepareCodeBlocks(doc: Document): void {
  // Preserve explicit breaks before reading textContent, which omits br elements.
  for (const br of Array.from(doc.body.querySelectorAll("pre br"))) br.replaceWith("\n");
  // Some highlighters put each line in its own block and leave the break to layout.
  for (const line of Array.from(doc.body.querySelectorAll(CODE_LINE_SELECTOR))) {
    const next = line.nextSibling;
    if (!next || line.textContent.endsWith("\n")) continue;
    if (next.nodeName === "#text" && next.textContent?.startsWith("\n")) continue;
    line.appendChild(doc.createTextNode("\n"));
  }
  // Turndown fences only pre elements whose first child is code.
  for (const pre of Array.from(doc.body.querySelectorAll("pre"))) {
    const inner = pre.firstElementChild;
    const code = inner?.nodeName === "CODE" ? inner : doc.createElement("code");
    if (pre.childNodes.length === 1 && code === pre.firstChild) continue;
    code.textContent = pre.textContent;
    pre.textContent = "";
    pre.appendChild(code);
  }
}

// Readability's time grows with both, and it runs on the event loop. Beyond them the page is converted whole.
const MAX_MAIN_CONTENT_ELEMENTS = 20_000;
const MAX_MAIN_CONTENT_DEPTH = 256;

function isWithinMainContentLimits(root: Element): boolean {
  const pending = [{ element: root, depth: 1 }];
  let elements = 0;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { element, depth } = next;
    if (++elements > MAX_MAIN_CONTENT_ELEMENTS || depth > MAX_MAIN_CONTENT_DEPTH) return false;
    for (let child = element.firstElementChild; child; child = child.nextElementSibling) {
      pending.push({ element: child, depth: depth + 1 });
    }
  }
  return true;
}

// The HTML of the main text, or null when there is none to find (an index, an app shell).
function extractMainContent(source: string): string | null {
  try {
    const { document } = parseHTML(source);
    if (!isWithinMainContentLimits(document.documentElement)) return null;
    const article = new Readability(document, {
      keepClasses: true, // Code fences take their language from the class.
    }).parse();
    return article?.textContent?.trim() ? article.content ?? null : null;
  } catch {
    return null;
  }
}

export function htmlToMarkdown(source: string, options: { mainContent?: boolean } = {}): string {
  // Parse a document without a browser window and convert only the page body.
  // Readability needs a fuller DOM than Turndown does, so it parses the page itself.
  const doc = createDocument(options.mainContent ? extractMainContent(source) ?? source : source);
  // Fenced code uses textContent directly, so exclude non-content before conversion.
  for (const ignored of Array.from(doc.body.querySelectorAll("script, style"))) ignored.remove();
  for (const title of Array.from(doc.body.querySelectorAll("title"))) {
    if (!title.closest("svg")) title.remove();
  }
  prepareCodeBlocks(doc);
  return converter.turndown(doc.body);
}
