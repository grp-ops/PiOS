import { DomUtils, parseDocument, Parser } from "htmlparser2";
import type { Element } from "domhandler";
import TurndownService from "turndown";

const DISCARD = new Set([
  "head", "script", "style", "noscript", "template", "iframe", "object", "embed",
  "nav", "footer", "aside", "form", "button", "input", "select", "textarea", "svg",
]);
const BLOCK = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "section", "article", "main", "li", "tr", "br", "table"]);
const BOILERPLATE = /(^|[-_\s])(nav|sidebar|cookie|consent|promo|advert|breadcrumb|pagination|newsletter|toolbar)([-_\s]|$)/i;

function mainElement(html: string): Element | ReturnType<typeof parseDocument> {
  const document = parseDocument(html);
  const body = DomUtils.findOne(node => node.name === "body", document) ?? document;
  const preferred = ["article", "main"];
  for (const tag of preferred) {
    const candidate = DomUtils.findOne(node => node.name === tag && DomUtils.getText(node).trim().length > 0, body);
    if (candidate) return candidate;
  }
  const named = DomUtils.findOne(node => /^(?:readme|content|main-content|article-content)$/.test(node.attribs.id ?? ""), body);
  return named ?? body;
}

function cleanHtml(html: string, baseUrl?: string): string {
  const root = mainElement(html);
  for (const element of DomUtils.findAll(node => DISCARD.has(node.name) || BOILERPLATE.test(`${node.attribs.id ?? ""} ${node.attribs.class ?? ""}`), root)) {
    if (element !== root) DomUtils.removeElement(element);
  }
  for (const element of DomUtils.findAll(node => Boolean(node.attribs.href || node.attribs.src), root)) {
    for (const attribute of ["href", "src"] as const) {
      const value = element.attribs[attribute];
      if (!value) continue;
      try {
        const url = new URL(value, baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) delete element.attribs[attribute];
        else element.attribs[attribute] = url.toString();
      } catch { delete element.attribs[attribute]; }
    }
  }
  return DomUtils.getOuterHTML(root);
}

export function extractTextFromHtml(html: string, baseUrl?: string): string {
  const readable = cleanHtml(html, baseUrl);
  let text = "";
  const newline = () => { if (text && !text.endsWith("\n")) text += "\n"; };
  const parser = new Parser({
    onopentag(name) { if (BLOCK.has(name)) newline(); },
    ontext(value) { text += value.replace(/\s+/g, " "); },
    onclosetag(name) { if (BLOCK.has(name)) newline(); },
  }, { decodeEntities: true });
  parser.end(readable);
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function convertHtmlToMarkdown(html: string, baseUrl?: string): string {
  const turndown = new TurndownService({
    headingStyle: "atx", hr: "---", bulletListMarker: "-", codeBlockStyle: "fenced", emDelimiter: "*",
  });
  turndown.addRule("data-tables", {
    filter: "table",
    replacement(_content, node) {
      const rows = Array.from(node.getElementsByTagName("tr"))
        .map(row => Array.from(row.children).filter(cell => cell.nodeName === "TD" || cell.nodeName === "TH")
          .map(cell => (cell.textContent ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")))
        .filter(row => row.length > 0);
      if (!rows.length) return "";
      const width = Math.max(...rows.map(row => row.length));
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
      return `\n\n${line(rows[0]!)}\n${line(Array(width).fill("---"))}\n${rows.slice(1).map(line).join("\n")}\n\n`;
    },
  });
  turndown.remove(["script", "style", "noscript", "iframe", "object", "embed"]);
  return turndown.turndown(cleanHtml(html, baseUrl));
}
