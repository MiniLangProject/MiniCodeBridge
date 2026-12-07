/**
 * Local, sanitized GitHub-flavored Markdown for untrusted conversation text.
 * Marked parses Markdown; DOMPurify creates the only HTML-derived DOM fragment.
 * Raw HTML is displayed literally and images never trigger background requests.
 */
import { Marked } from "./vendor/marked-18.4.0.mjs";
import createDOMPurify from "./vendor/dompurify-3.5.1.mjs";
import { t } from "./i18n.mjs";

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

function prepareCode(root) {
  const document = root.ownerDocument;
  for (const pre of root.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;
    const language = code.getAttribute("data-language") || "text";
    code.removeAttribute("data-language");
    const block = document.createElement("div");
    block.className = "markdown-code";
    const header = document.createElement("div");
    header.className = "markdown-code-header";
    const label = document.createElement("span");
    label.className = "markdown-code-language";
    label.textContent = language;
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "markdown-copy";
    copy.textContent = t("Copy");
    copy.setAttribute("aria-label", t("Copy code"));
    copy.setAttribute("aria-live", "polite");
    copy.addEventListener("click", async () => {
      copy.disabled = true;
      try {
        const clipboard = document.defaultView.navigator.clipboard;
        if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
        await clipboard.writeText(code.textContent);
        copy.textContent = t("Copied");
        copy.setAttribute("aria-label", t("Code copied"));
      } catch {
        copy.textContent = t("Select code");
        copy.setAttribute("aria-label", t("Select code to copy manually"));
        const selection = document.defaultView.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(code);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } finally {
        copy.disabled = false;
      }
    });
    header.append(label, copy);
    pre.replaceWith(block);
    block.append(header, pre);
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
export function renderMarkdown(text, { document = globalThis.document } = {}) {
  const root = document.createElement("div");
  root.className = "markdown-body";
  const source = String(text ?? "");
  try {
    root.append(sanitizer(document).sanitize(parser.parse(source), SANITIZE));
    prepareLinks(root);
    prepareCode(root);
    prepareTablesAndTasks(root);
  } catch {
    // Preserve original text if parsing or DOM sanitization is unavailable.
    root.classList.add("markdown-fallback");
    root.textContent = source;
  }
  return root;
}
