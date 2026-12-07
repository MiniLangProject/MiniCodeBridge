/**
 * Local, sanitized GitHub-flavored Markdown for untrusted conversation text.
 * Marked parses Markdown; DOMPurify creates the only HTML-derived DOM fragment.
 * Raw HTML is displayed literally and images never trigger background requests.
 */
import { Marked } from "./vendor/marked-18.4.0.mjs";
import createDOMPurify from "./vendor/dompurify-3.5.1.mjs";
import { renderCodeBlock } from "./code-view.mjs";
import { t } from "./i18n.mjs";

// Conversation/tool text is untrusted. Keep parsing and DOM expansion bounded
// independently of the considerably larger transport/history limits. Oversized
// input stays complete, selectable literal text rather than freezing the page.
export const MAX_MARKDOWN_CHARACTERS = 128 * 1024;
export const MAX_MARKDOWN_LINES = 2048;
export const MAX_MARKDOWN_LINE_CHARACTERS = 8192;
const MAX_MARKDOWN_MARKERS = 4096;
const MAX_MARKDOWN_HTML_CHARACTERS = 1024 * 1024;
const MAX_MARKDOWN_TAGS = 8192;

function withinMarkdownBudget(source) {
  if (source.length > MAX_MARKDOWN_CHARACTERS) return false;
  let lines = 1, lineLength = 0, markers = 0;
  for (const character of source) {
    if (character === "\n") { lines += 1; lineLength = 0; }
    else lineLength += 1;
    if (lines > MAX_MARKDOWN_LINES || lineLength > MAX_MARKDOWN_LINE_CHARACTERS) return false;
    if ("`*_[]<>|!\\".includes(character) && ++markers > MAX_MARKDOWN_MARKERS) return false;
  }
  return true;
}

const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);

const parser = new Marked({
  gfm: true,
  breaks: true,
  async: false,
  renderer: {
    html({ text }) {
      return escapeHTML(text);
    },
    image({ href, text, title }) {
      // The generated anchor is sanitized and its URL is checked before use.
      // Keeping images as links also prevents image trackers or local URL probes.
      const label = text || t("Image");
      const caption = title ? ` title="${escapeHTML(title)}"` : "";
      return `<a class="markdown-image" href="${escapeHTML(href)}"${caption}>${escapeHTML(t("Image: {label}", {label}))}</a>`;
    },
    code({ text, lang }) {
      const language = String(lang || "").split(/\s/, 1)[0].slice(0, 64);
      return `<pre><code data-language="${escapeHTML(language)}">${escapeHTML(text)}</code></pre>\n`;
    },
  },
});

const SANITIZE = {
  RETURN_DOM_FRAGMENT: true,
  ALLOWED_TAGS: [
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "del",
    "blockquote", "ul", "ol", "li", "pre", "code", "a", "span", "table", "thead",
    "tbody", "tr", "th", "td", "input",
  ],
  ALLOWED_ATTR: ["href", "title", "class", "start", "align", "type", "checked", "disabled", "data-language"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  SANITIZE_DOM: true,
  SANITIZE_NAMED_PROPS: true,
};

const sanitizers = new WeakMap();

function sanitizer(document) {
  const view = document.defaultView;
  if (!view) throw new Error("Markdown requires a browser document.");
  if (!sanitizers.has(view)) sanitizers.set(view, createDOMPurify(view));
  return sanitizers.get(view);
}

function safeLink(value) {
  // Relative project files cannot be opened through the portal's own origin.
  // Only explicit web/email links are actionable; the rest retain their label.
  if (typeof value !== "string" || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!["https:", "http:", "mailto:"].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function prepareLinks(root) {
  for (const link of root.querySelectorAll("a")) {
    const href = safeLink(link.getAttribute("href"));
    if (!href) {
      const label = root.ownerDocument.createElement("span");
      if (link.classList.contains("markdown-image")) label.className = "markdown-image";
      label.append(...link.childNodes);
      link.replaceWith(label);
      continue;
    }
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer nofollow";
    link.referrerPolicy = "no-referrer";
  }
}

function prepareCode(root, key) {
  const document = root.ownerDocument;
  let index = 0;
  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;
    const language = code.getAttribute("data-language") || "text";
    pre.replaceWith(renderCodeBlock(code.textContent, {
      document, language, key: typeof key === "string" && key ? key + ":fence:" + index : undefined,
    }));
    index += 1;
  }
}

function prepareTablesAndTasks(root) {
  const document = root.ownerDocument;
  for (const table of root.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table-wrap";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", t("Table"));
    table.replaceWith(wrapper);
    wrapper.append(table);
    for (const header of table.querySelectorAll("thead th")) header.scope = "col";
  }
  for (const checkbox of root.querySelectorAll("input")) {
    // The only form control produced by Markdown is an inert task checkbox.
    if (checkbox.type !== "checkbox") { checkbox.remove(); continue; }
    checkbox.disabled = true;
    checkbox.tabIndex = -1;
    checkbox.setAttribute("aria-label", t(checkbox.checked ? "Completed task" : "Incomplete task"));
    checkbox.closest("li")?.classList.add("markdown-task");
  }
}

/** Return a fresh DOM element; callers must append it, never stringify it as HTML. */
export function renderMarkdown(text, { document = globalThis.document, key } = {}) {
  const root = document.createElement("div");
  root.className = "markdown-body";
  const source = String(text ?? "");
  try {
    if (!withinMarkdownBudget(source)) throw new RangeError("Markdown input limit");
    const html = parser.parse(source);
    if (html.length > MAX_MARKDOWN_HTML_CHARACTERS || (html.match(/</g)?.length || 0) > MAX_MARKDOWN_TAGS) {
      throw new RangeError("Markdown expansion limit");
    }
    root.append(sanitizer(document).sanitize(html, SANITIZE));
    prepareLinks(root);
    prepareCode(root, key);
    prepareTablesAndTasks(root);
  } catch {
    // Preserve original text if parsing or DOM sanitization is unavailable.
    root.classList.add("markdown-fallback");
    root.textContent = source;
  }
  return root;
}
