import { renderCodeBlock } from "./code-view.mjs";
import { renderMarkdown } from "./markdown.mjs";
import { getLocale, t } from "./i18n.mjs";

// Formatting changes presentation only. The shared code control always receives
// the complete original string for copying; unfamiliar data stays inspectable.
export const MAX_JSON_FORMAT_CHARS = 128 * 1024;
export const MAX_FORMATTED_JSON_CHARS = 512 * 1024;
export const MAX_TERMINAL_FORMAT_CHARS = 1024 * 1024;
const MAX_JSON_DEPTH = 32;
const SHELL_TOOLS = new Set(["shell", "bash", "powershell", "pwsh"]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const childKey = (key, ...parts) => JSON.stringify([key ?? "tool", ...parts]);

function node(document, tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function notice(document, text, tone = "") {
  return node(document, "p", "tool-notice" + (tone ? " tool-notice-" + tone : ""), t(text));
}

function section(document, label, name) {
  const result = node(document, "section", "tool-section");
  result.dataset.toolSection = name;
  result.append(node(document, "h4", "tool-section-title", t(label)));
  return result;
}

/** Validate bounded JSON, then indent its lexemes without rebuilding values.
 * Duplicate keys, huge numbers, exponents, escapes and key order all survive.
 */
function formattedJSON(source) {
  const trimmed = source.trim();
  if (!/^[\[{]/.test(trimmed)) return null;
  if (source.length > MAX_JSON_FORMAT_CHARS) return { limited: true, unvalidated: true };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object") return null;
  } catch { return null; }
  const chunks = [];
  let length = 0, depth = 0, previous = "";
  const append = value => {
    length += value.length;
    if (length > MAX_FORMATTED_JSON_CHARS) return false;
    chunks.push(value);
    return true;
  };
  const newline = () => append("\n" + "  ".repeat(depth));
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (/\s/.test(char)) continue;
    if (char === '"') {
      let end = index + 1;
      for (; end < trimmed.length; end += 1) {
        if (trimmed[end] === "\\") end += 1;
        else if (trimmed[end] === '"') break;
      }
      if (!append(trimmed.slice(index, end + 1))) return { limited: true };
      index = end;
    } else if (char === "{" || char === "[") {
      depth += 1;
      if (depth > MAX_JSON_DEPTH || !append(char)) return { limited: true };
      let next = index + 1;
      while (/\s/.test(trimmed[next] || "") && next < trimmed.length) next += 1;
      const empty = trimmed[next] === (char === "{" ? "}" : "]");
      if (!empty && !newline()) return { limited: true };
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (previous !== (char === "}" ? "{" : "[") && !newline()) return { limited: true };
      if (!append(char)) return { limited: true };
    } else if (char === ",") {
      if (!append(char) || !newline()) return { limited: true };
    } else if (char === ":") {
      if (!append(": ")) return { limited: true };
    } else if (!append(char)) return { limited: true };
    previous = char;
  }
  return { text: chunks.join("") };
}

/** Strip complete CSI/OSC terminal controls only; never execute terminal actions.
 * Incomplete/unknown sequences remain literal. Indentation and line order stay.
 */
function terminalText(source) {
  const chunks = [];
  const starts = /[\u001b\u009b\u009d]/g;
  let copied = 0, match;
  while ((match = starts.exec(source))) {
    const start = match.index;
    const escape = source[start] === "\u001b";
    const kind = escape ? source[start + 1] : source[start] === "\u009b" ? "[" : "]";
    let cursor = start + (escape ? 2 : 1), end = -1;
    if (kind === "[") {
      while (cursor < source.length && cursor - start <= 4096) {
        const code = source.charCodeAt(cursor);
        if (code >= 0x40 && code <= 0x7e) { end = cursor + 1; break; }
        if (code < 0x20 || code > 0x3f) break;
        cursor += 1;
      }
    } else if (kind === "]") {
      while (cursor < source.length) {
        if (source[cursor] === "\u0007" || source[cursor] === "\u009c") { end = cursor + 1; break; }
        if (source[cursor] === "\u001b") {
          if (source[cursor + 1] === "\\") end = cursor + 2;
          break;
        }
        cursor += 1;
      }
    }
    if (end < 0) continue;
    chunks.push(source.slice(copied, start));
    copied = end;
    starts.lastIndex = end;
  }
  chunks.push(source.slice(copied));
  // Keep every progress line rather than emulating destructive carriage returns.
  return chunks.join("").replace(/\r\n?/g, "\n");
}

function serialized(value) {
  if (typeof value === "string") return { raw: value, language: "text" };
  const raw = JSON.stringify(value) ?? String(value);
  const formatted = formattedJSON(raw);
  return { raw, displayText: formatted?.text ?? raw, language: "json" };
}

/** Complete source data, in a stable disclosure. JSON copy retains every field. */
export function renderRawRecord(value, { document = globalThis.document, key, label = "Original record" } = {}) {
  const details = node(document, "details", "tool-raw");
  details.dataset.viewKey = childKey(key, "raw-disclosure");
  details.append(node(document, "summary", "", t(label)));
  const source = serialized(value);
  details.append(renderCodeBlock(source.raw, { document, language: source.language, displayText: source.displayText, key: childKey(key, "raw-code") }));
  return details;
}

/** Literal terminal output or a lossless, bounded JSON view; no HTML inference. */
export function renderLog(text, { document = globalThis.document, key } = {}) {
  const raw = String(text ?? "");
  const result = node(document, "div", "tool-log");
  let display = raw, language = "text";
  if (raw.length <= MAX_TERMINAL_FORMAT_CHARS) display = terminalText(raw);
  else result.append(notice(document, "Large output is shown as plain text. The full content is retained."));
  const cleaned = display !== raw;
  const json = formattedJSON(display);
  if (json?.limited) result.append(notice(document, json.unvalidated ? "Large output is shown as plain text. The full content is retained." : "JSON formatting was skipped. The full text is retained."));
  else if (json) {
    display = json.text;
    language = "json";
    if (display !== raw) result.append(notice(document, "Formatted JSON. Copy preserves the original text."));
  }
  if (cleaned) result.append(notice(document, "Terminal control sequences are hidden for display. Copy preserves the original text."));
  if (!raw) result.append(notice(document, "Empty output"));
  result.append(renderCodeBlock(raw, { document, language, displayText: display, key: childKey(key, "log-code") }));
  if (display !== raw) result.append(renderRawRecord(raw, { document, key: childKey(key, "log-source"), label: "Original text" }));
  return result;
}

function renderValue(value, { document, key }) {
  if (typeof value === "string") return renderLog(value, { document, key });
  const source = serialized(value);
  return renderCodeBlock(source.raw, { document, language: source.language, displayText: source.displayText, key });
}

function addCode(parent, label, name, text, { document, key, filename, language } = {}) {
  const block = section(document, label, name);
  block.append(renderCodeBlock(text, { document, filename, language, key: childKey(key, name) }));
  parent.append(block);
}

function addPath(parent, label, value, { document, name = "path" } = {}) {
  const block = section(document, label, name);
  const line = node(document, "p", "tool-path");
  line.append(node(document, "code", "", value));
  block.append(line);
  parent.append(block);
}

function commandLanguage(kind, command) {
  if (["powershell", "pwsh"].includes(kind) || /^(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/i.test(command.trimStart())) return "powershell";
  if (kind === "bash" || /^bash(?:\.exe)?(?:\s|$)/i.test(command.trimStart())) return "bash";
  return undefined;
}

function renderDiffs(files, { document, key }) {
  const result = section(document, "File changes", "diffs");
  files.forEach((file, index) => {
    if (!object(file) || typeof file.patch !== "string") {
      result.append(renderRawRecord(file, { document, key: childKey(key, "file", index), label: "File change data" }));
      return;
    }
    const card = node(document, "article", "tool-diff");
    const heading = node(document, "div", "tool-diff-heading");
    heading.append(node(document, "strong", "tool-path", typeof file.file === "string" ? file.file : t("File")));
    if (typeof file.status === "string") {
      const status = node(document, "span", "tool-diff-status", file.status);
      status.title = t("Reported file status");
      heading.append(status);
    }
    const counts = node(document, "span", "tool-diff-counts");
    for (const [field, label] of [["additions", "{count} additions"], ["deletions", "{count} deletions"]]) {
      if (Number.isSafeInteger(file[field]) && file[field] >= 0) counts.append(node(document, "span", "tool-diff-" + field, t(label, {count: file[field].toLocaleString(getLocale())})));
    }
    heading.append(counts);
    card.append(heading, renderCodeBlock(file.patch, { document, language: "diff", key: childKey(key, "patch", index) }));
    result.append(card);
  });
  return result;
}

function renderCalls(calls, { document, key }) {
  const result = section(document, "Nested tool calls", "calls");
  const wrap = node(document, "div", "tool-table-wrap");
  wrap.tabIndex = 0;
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", t("Nested tool calls"));
  const table = node(document, "table", "tool-table");
  const head = node(document, "thead"), header = node(document, "tr"), body = node(document, "tbody");
  for (const title of ["Tool", "Status", "Input"]) {
    const cell = node(document, "th", "", t(title));
    cell.scope = "col";
    header.append(cell);
  }
  head.append(header);
  calls.forEach((call, index) => {
    const row = node(document, "tr");
    if (!object(call)) {
      const cell = node(document, "td");
      cell.colSpan = 3;
      cell.append(renderRawRecord(call, { document, key: childKey(key, "call", index) }));
      row.append(cell);
    } else {
      row.append(node(document, "td", "", typeof call.tool === "string" ? call.tool : t("Tool")), node(document, "td", "", typeof call.status === "string" ? call.status : t("Unknown")));
      const input = node(document, "td");
      input.append(renderRawRecord(call, { document, key: childKey(key, "call", index), label: "Call details" }));
      row.append(input);
    }
    body.append(row);
  });
  table.append(head, body); wrap.append(table); result.append(wrap);
  return result;
}

function skillText(text, metadata) {
  // Only strip a wrapper reconstructed from this explicit tool's metadata.
  // Nested/unknown markup remains literal through the sanitized Markdown path.
  const prefix = typeof metadata.name === "string" && metadata.name.length <= 256 && !/["<>\r\n]/.test(metadata.name)
    ? '<skill_content name="' + metadata.name + '">' : null;
  if (prefix && text.startsWith(prefix) && text.trimEnd().endsWith("</skill_content>")) {
    return text.trimEnd().slice(prefix.length, -"</skill_content>".length);
  }
  if (/^\s*</.test(text)) return null;
  return text;
}

function outputText(text, tool, { document, key }) {
  if (tool.name.toLowerCase() === "skill" && text.length <= MAX_JSON_FORMAT_CHARS) {
    const body = skillText(text, tool.metadata);
    if (body !== null) {
      const result = node(document, "div", "tool-skill-output");
      result.append(renderMarkdown(body, { document }), renderRawRecord(text, { document, key, label: "Original text" }));
      return result;
    }
  }
  return renderLog(text, { document, key });
}

/** Render a describeTool descriptor. The native source remains unmodified. */
export function renderToolDetails(tool, { document = globalThis.document, key } = {}) {
  const result = node(document, "div", "tool-details");
  const name = typeof tool.name === "string" ? tool.name : "";
  const kind = name.toLowerCase();
  const input = tool.input;
  const metadata = object(tool.metadata) ? tool.metadata : {};
  const descriptor = { ...tool, name, metadata };
  const files = Array.isArray(metadata.files) ? metadata.files : [];
  const calls = Array.isArray(metadata.toolCalls) ? metadata.toolCalls : [];
  const used = new Set();
  const options = { document, key };
  if (tool.exit !== null && tool.exit !== undefined) {
    const values = node(document, "dl", "tool-metadata");
    values.append(node(document, "dt", "", t("Exit code")), node(document, "dd", "tool-metadata-value", String(tool.exit)));
    result.append(values);
  }
  if (tool.truncated === true) result.append(notice(document, "OpenCode truncated this output; some content is unavailable.", "warning"));
  if (object(input)) {
    if (SHELL_TOOLS.has(kind)) {
      if (typeof input.command === "string") { addCode(result, "Command", "command", input.command, { ...options, language: commandLanguage(kind, input.command) }); used.add("command"); }
      if (typeof input.workdir === "string") { addPath(result, "Working directory", input.workdir, { document, name: "workdir" }); used.add("workdir"); }
    }
    if (["write", "edit", "read", "grep", "glob"].includes(kind) && typeof input.path === "string") {
      addPath(result, "File", input.path, { document }); used.add("path");
    }
    if (kind === "write" && typeof input.content === "string") {
      addCode(result, "Content", "content", input.content, { ...options, filename: typeof input.path === "string" ? input.path : undefined }); used.add("content");
    }
    if (kind === "edit") {
      const supplied = files.some(file => object(file) && typeof file.patch === "string" && (typeof input.path !== "string" || file.file === input.path));
      for (const [field, title, part] of [["oldString", "Before", "before"], ["newString", "After", "after"]]) {
        if (typeof input[field] !== "string") continue;
        if (!supplied) addCode(result, title, part, input[field], { ...options, filename: typeof input.path === "string" ? input.path : undefined });
        used.add(field);
      }
    }
    if (kind === "execute" && typeof input.code === "string") {
      addCode(result, "Code", "code", input.code, options); used.add("code");
    }
    const remaining = Object.fromEntries(Object.entries(input).filter(([field]) => !used.has(field)));
    if (Object.keys(remaining).length) {
      if (used.size) result.append(renderRawRecord(remaining, { ...options, key: childKey(key, "input-extra"), label: "Additional input" }));
      else { const block = section(document, "Input", "input"); block.append(renderValue(input, { ...options, key: childKey(key, "input") })); result.append(block); }
    }
  } else if (input !== null && input !== undefined) {
    const block = section(document, "Input", "input");
    block.append(renderValue(input, { ...options, key: childKey(key, "input") })); result.append(block);
  }
  if (files.length) result.append(renderDiffs(files, { ...options, key: childKey(key, "diffs") }));
  if (calls.length) result.append(renderCalls(calls, { ...options, key: childKey(key, "calls") }));
  const output = section(document, "Output", "output");
  const value = tool.output;
  if (value === undefined || value === null) output.append(notice(document, "No output was reported."));
  else if (value === "" || (Array.isArray(value) && !value.length)) output.append(notice(document, "Empty output"));
  else if (Array.isArray(value) && (value === tool.raw?.state?.content || value.some(item => object(item) && typeof item.type === "string"))) {
    value.forEach((part, index) => {
      const block = node(document, "div", "tool-output-block");
      if (value.length > 1) block.append(node(document, "h5", "tool-section-title", t("Output {number}", {number: (index + 1).toLocaleString(getLocale())})));
      if (object(part) && part.type === "text" && typeof part.text === "string") {
        block.append(outputText(part.text, descriptor, { ...options, key: childKey(key, "output", index) }));
        if (Object.keys(part).some(field => field !== "type" && field !== "text")) block.append(renderRawRecord(part, { ...options, key: childKey(key, "output-extra", index), label: "Additional output data" }));
      } else block.append(renderRawRecord(part, { ...options, key: childKey(key, "output", index), label: "Output data" }));
      output.append(block);
    });
  } else output.append(typeof value === "string" ? outputText(value, descriptor, { ...options, key: childKey(key, "output") }) : renderValue(value, { ...options, key: childKey(key, "output") }));
  result.append(output);
  if (tool.error !== null && tool.error !== undefined) {
    const error = section(document, "Error", "error");
    error.classList.add("tool-notice-error");
    error.append(renderValue(tool.error, { ...options, key: childKey(key, "error") }));
    result.append(error);
  }
  result.append(renderRawRecord(tool.raw ?? tool, { ...options, key: childKey(key, "record") }));
  return result;
}
