/** Literal, copyable source blocks. Syntax tokens become text nodes and spans only. */
import Prism from "./vendor/prism-1.30.0.mjs";
import { bindText, t } from "./i18n.mjs";

export const MAX_HIGHLIGHT_CHARACTERS = 32768;
export const MAX_HIGHLIGHT_LINE_CHARACTERS = 4096;
export const MAX_HIGHLIGHT_LINES = 600;
const MAX_HIGHLIGHT_TOKENS = 12000;
const MAX_HIGHLIGHT_DEPTH = 24;

// Cosmetic lexer subset, not a MiniLang parser or semantic validator. Keywords
// and token categories follow MiniLangCompilerPy 1.3.20, minilang_parser.py at
// bf7dec4c9ef2993b37e02e3de82b21d42928d2e2. Unknown syntax remains literal text.
Prism.languages.minilang = {
  comment: [{ pattern: /\/\*[\s\S]*?\*\//, greedy: true }, { pattern: /\/\/[^\r\n]*/, greedy: true }],
  string: { pattern: /"(?:[^"\\]|\\.)*"/, greedy: true },
  boolean: /\b(?:true|false)\b/,
  keyword: /\b(?:print|if|then|else|end|while|loop|and|or|not|function|return|global|const|for|to|each|in|break|continue|switch|case|default|struct|class|binary|extends|override|abstract|final|private|protected|public|enum|are|namespace|import|as|package|extern|from|returns|symbol|out|static|inline|synchronized|void|is|defer|interface|implements|iterator|yield|async|await|operator|div)\b/,
  number: /\b(?:0[xX][0-9A-Fa-f]+|0[bB][01]+|\d+\.\d+|\d+)\b/,
  operator: /<<=|>>=|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|=>|\?\?|==|!=|>=|<=|<<|>>|[+\-*/%=<>&|^~>]/,
  punctuation: /\.\.\.|\?\.|[?.,;()[\]]/,
};

const languages = new Map([
  ["json", "json"], ["jsonc", "json"], ["jsonl", "json"], ["ndjson", "json"],
  ["python", "python"], ["py", "python"],
  ["javascript", "javascript"], ["js", "javascript"], ["jsx", "jsx"],
  ["typescript", "typescript"], ["ts", "typescript"], ["tsx", "tsx"],
  ["powershell", "powershell"], ["ps1", "powershell"], ["pwsh", "powershell"],
  ["bash", "bash"], ["sh", "bash"], ["shell", "bash"],
  ["sql", "sql"], ["c", "c"], ["cpp", "cpp"], ["c++", "cpp"],
  ["csharp", "csharp"], ["cs", "csharp"], ["c#", "csharp"],
  ["html", "markup"], ["xml", "markup"], ["svg", "markup"], ["markup", "markup"],
  ["css", "css"], ["diff", "diff"], ["patch", "diff"],
  ["minilang", "minilang"], ["ml", "minilang"],
]);
const extensions = new Map([
  ["json", "json"], ["jsonc", "jsonc"], ["jsonl", "jsonl"], ["ndjson", "ndjson"],
  ["py", "python"], ["pyw", "python"], ["js", "javascript"], ["mjs", "javascript"], ["cjs", "javascript"], ["jsx", "jsx"],
  ["ts", "typescript"], ["mts", "typescript"], ["cts", "typescript"], ["tsx", "tsx"],
  ["ps1", "powershell"], ["psm1", "powershell"], ["psd1", "powershell"],
  ["sh", "bash"], ["bash", "bash"], ["sql", "sql"],
  ["c", "c"], ["h", "c"], ["cpp", "cpp"], ["cc", "cpp"], ["cxx", "cpp"], ["hpp", "cpp"], ["hh", "cpp"], ["hxx", "cpp"], ["cs", "csharp"],
  ["html", "html"], ["htm", "html"], ["xml", "xml"], ["svg", "svg"], ["css", "css"],
  ["diff", "diff"], ["patch", "diff"], ["ml", "minilang"], ["md", "markdown"], ["txt", "text"],
]);

function languageInfo(language, filename) {
  // An explicit unknown/plain-text language must not be overridden by a filename.
  const explicit = typeof language === "string" ? language.trim().split(/\s/, 1)[0].slice(0, 64) : "";
  const extension = typeof filename === "string" ? filename.split(/[\\/]/).pop().split(".").pop().toLowerCase() : "";
  const label = explicit || extensions.get(extension) || "text";
  return { label, grammar: languages.get(label.toLowerCase()) || null };
}

function canHighlight(text, grammarName) {
  if (!grammarName || text.length > MAX_HIGHLIGHT_CHARACTERS) return false;
  const lines = text.split("\n");
  return lines.length <= MAX_HIGHLIGHT_LINES && lines.every(line => line.length <= MAX_HIGHLIGHT_LINE_CHARACTERS);
}

function highlightInto(code, text, grammarName) {
  let count = 0;
  const document = code.ownerDocument;
  const append = (parent, value, depth = 0) => {
    if (++count > MAX_HIGHLIGHT_TOKENS || depth > MAX_HIGHLIGHT_DEPTH) throw new RangeError("Syntax token limit");
    if (typeof value === "string") { parent.append(document.createTextNode(value)); return; }
    if (Array.isArray(value)) { for (const child of value) append(parent, child, depth + 1); return; }
    const token = document.createElement("span");
    token.className = "token";
    for (const name of [value.type, ...[].concat(value.alias || [])]) {
      if (typeof name === "string" && /^[a-z][a-z0-9-]{0,63}$/i.test(name)) token.classList.add(name);
    }
    append(token, value.content, depth + 1);
    parent.append(token);
  };
  try {
    const tokens = Prism.tokenize(text, Prism.languages[grammarName]);
    const fragment = document.createDocumentFragment();
    append(fragment, tokens);
    // Neither highlighting nor a future grammar update may alter source text.
    if (fragment.textContent !== text) return false;
    code.replaceChildren(fragment);
    return true;
  } catch {
    return false;
  }
}

function prepareHighlighting(block, code, text, grammarName, defer) {
  block.dataset.codeHighlighted = "false";
  block.dataset.codeHighlightState = "plain";
  if (!canHighlight(text, grammarName)) return;
  const ancestors = new Set();
  const cleanup = () => {
    for (const detail of ancestors) detail.removeEventListener("toggle", attempt);
    ancestors.clear();
  };
  const highlight = () => {
    cleanup();
    const highlighted = highlightInto(code, text, grammarName);
    block.dataset.codeHighlighted = String(highlighted);
    block.dataset.codeHighlightState = highlighted ? "ready" : "plain";
  };
  const attempt = () => {
    if (!block.isConnected) { cleanup(); block.dataset.codeHighlightState = "plain"; return; }
    let closed = false;
    for (let parent = block.parentElement; parent; parent = parent.parentElement) {
      if (parent.tagName !== "DETAILS") continue;
      if (!ancestors.has(parent)) { parent.addEventListener("toggle", attempt); ancestors.add(parent); }
      if (!parent.open) closed = true;
    }
    if (closed) block.dataset.codeHighlightState = "deferred";
    else highlight();
  };
  if (defer) {
    block.dataset.codeHighlightState = "pending";
    // Blocks are composed while detached, then appended by the chat renderer.
    // Local details listeners are collected with a removed subtree; no global
    // registry or observer holds old conversations in memory.
    queueMicrotask(attempt);
  } else highlight();
}

function bindLabel(element, key) {
  element.dataset.i18nAriaLabel = key;
  element.setAttribute("aria-label", t(key));
}

function setWrapped(block, wrapped) {
  block.classList.toggle("code-wrap", Boolean(wrapped));
  block.querySelector("[data-code-wrap]")?.setAttribute("aria-pressed", String(Boolean(wrapped)));
}

export function getCodeBlockState(block) {
  const pre = block.querySelector("[data-code-scroll]");
  return { wrapped: block.classList.contains("code-wrap"), scrollTop: pre?.scrollTop || 0, scrollLeft: pre?.scrollLeft || 0 };
}

export function restoreCodeBlockState(block, state) {
  if (!state) return;
  setWrapped(block, state.wrapped);
  const pre = block.querySelector("[data-code-scroll]");
  if (pre) {
    pre.scrollTop = Number.isFinite(state.scrollTop) ? state.scrollTop : 0;
    pre.scrollLeft = Number.isFinite(state.scrollLeft) ? state.scrollLeft : 0;
  }
}

/**
 * Returns a fresh HTMLElement. `displayText` can normalize presentation; the
 * clipboard always receives the original `text`, including whitespace/escapes.
 * A caller may use `key` to preserve wrapping, scroll position and keyboard focus.
 * Highlighting waits until attachment and all ancestor disclosures are open.
 */
export function renderCodeBlock(text, {
  document = globalThis.document, language, filename, key, displayText, deferHighlight = true,
} = {}) {
  const source = String(text ?? "");
  const shown = displayText === undefined ? source : String(displayText);
  const info = languageInfo(language, filename);
  const block = document.createElement("div");
  block.className = "code-block markdown-code";
  block.dataset.codeBlock = "";
  if (typeof key === "string" && key) block.dataset.viewKey = key;
  const keyed = (element, suffix) => {
    if (block.dataset.viewKey) element.dataset.viewKey = block.dataset.viewKey + ":" + suffix;
    return element;
  };
  const header = document.createElement("div");
  header.className = "code-block-header markdown-code-header";
  const labels = document.createElement("div");
  labels.className = "code-block-labels";
  const caption = document.createElement("span");
  caption.className = "markdown-code-language";
  caption.textContent = info.label;
  labels.append(caption);
  if (typeof filename === "string" && filename) {
    const name = document.createElement("span");
    name.className = "code-block-filename";
    name.textContent = filename;
    name.title = filename;
    labels.append(name);
  }
  const controls = document.createElement("div");
  controls.className = "code-block-controls";
  const wrap = keyed(document.createElement("button"), "wrap");
  wrap.type = "button";
  wrap.className = "code-wrap-toggle";
  wrap.dataset.codeWrap = "";
  wrap.setAttribute("aria-pressed", "false");
  bindText(wrap, "Wrap lines");
  wrap.addEventListener("click", () => setWrapped(block, !block.classList.contains("code-wrap")));
  const copy = keyed(document.createElement("button"), "copy");
  copy.type = "button";
  copy.className = "markdown-copy code-copy";
  copy.dataset.codeCopy = "";
  bindText(copy, "Copy");
  bindLabel(copy, "Copy code");
  copy.setAttribute("aria-live", "polite");
  const pre = keyed(document.createElement("pre"), "code");
  pre.dataset.codeScroll = "";
  pre.tabIndex = 0;
  bindLabel(pre, "Code block");
  const code = document.createElement("code");
  code.textContent = shown;
  pre.append(code);
  if (info.grammar) block.dataset.codeLanguage = info.grammar;
  let manualCode = null;
  copy.addEventListener("click", async () => {
    copy.disabled = true;
    try {
      const clipboard = document.defaultView?.navigator.clipboard;
      if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
      await clipboard.writeText(source);
      bindText(copy, "Copied");
      bindLabel(copy, "Code copied");
    } catch {
      bindText(copy, "Select code");
      bindLabel(copy, "Select code to copy manually");
      let selected = code;
      if (shown !== source) {
        // A normalized display cannot serve as the manual-copy fallback.
        if (!manualCode) {
          const note = document.createElement("p");
          note.className = "code-copy-notice";
          bindText(note, "Select the original text below to copy it.");
          const original = keyed(document.createElement("pre"), "original");
          original.className = "code-copy-original";
          original.tabIndex = 0;
          bindLabel(original, "Original text");
          manualCode = document.createElement("code");
          manualCode.textContent = source;
          original.append(manualCode);
          block.append(note, original);
        }
        selected = manualCode;
      }
      const selection = document.defaultView?.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(selected);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } finally { copy.disabled = false; }
  });
  controls.append(wrap, copy);
  header.append(labels, controls);
  block.append(header, pre);
  prepareHighlighting(block, code, shown, info.grammar, deferHighlight);
  return block;
}
