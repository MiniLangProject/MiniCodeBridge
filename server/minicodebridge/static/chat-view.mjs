import { renderMarkdown } from "./markdown.mjs";
import { t, getLocale } from "./i18n.mjs";
import { summarizeMetrics } from "./metrics.mjs";
import { buildActivityIndex, describeBackground, describeTool, sourceInfo, summarizeLog } from "./activity-data.mjs";
import { renderLog, renderRawRecord, renderToolDetails } from "./tool-view.mjs";
import { getCodeBlockState, renderCodeBlock, restoreCodeBlockState } from "./code-view.mjs";
import { milliseconds } from "./opencode.mjs";

const TOOL_TYPES = new Set(["tool", "tool-call", "tool-result", "tool_call", "tool_result"]);
const RUNNING = new Set(["running", "pending", "queued", "in-progress", "in_progress"]);
const FAILED = new Set(["error", "failed", "failure"]);

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function turnParent(record) {
  const info = sourceInfo(record);
  return record.parentID || info.parentID || info.parentId || null;
}

/** Group presentation only. Source records, IDs, parts and order stay intact. */
export function groupConversation(records) {
  const groups = [];
  for (const record of records) {
    const role = record.role === "user" ? "user" : record.role === "assistant" ? "assistant" : "event";
    const previous = groups.at(-1);
    const parent = turnParent(record);
    const compatible = !parent || !previous?.parent || parent === previous.parent;
    if (previous && role !== "user" && compatible &&
        (previous.role === "assistant" || (previous.role === "event" && role === "event"))) {
      previous.records.push(record);
      if (parent) previous.parent = parent;
    } else {
      groups.push({ role, parent, records: [record] });
    }
  }
  return groups;
}

export function messageModelLabel(record) {
  const info = sourceInfo(record);
  const model = info.model || record.model;
  const id = typeof model === "string" ? model : model?.id || model?.modelID || model?.modelId || info.modelID || record.modelID;
  if (typeof id !== "string" || !id) return "";
  const provider = model?.providerID || model?.providerId || info.providerID || record.providerID;
  return typeof provider === "string" && provider ? provider + " / " + id : id;
}

function key(kind, record, part, index) {
  return JSON.stringify([kind, record.id, part?.id ?? index]);
}

// The connector removes only the base64 payload from a message's own data
// URIs; the empty URI and its MIME type stay in the record. That marker lets
// the reader ask for one original message instead of downloading every page's
// images unasked.
const STRIPPED_IMAGE = /data:image\/[a-z0-9.+-]+;base64,(?=")/i;
const ORIGINAL_IMAGE = /^data:(image\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]+$/i;

function strippedImage(value) {
  if (!value || typeof value !== "object") return false;
  try { return STRIPPED_IMAGE.test(JSON.stringify(value)); } catch { return false; }
}

function renderImages(entries, viewKey) {
  const wrap = node("div", "chat-images");
  wrap.dataset.viewKey = viewKey;
  for (const [index, entry] of entries.entries()) {
    if (typeof entry?.uri !== "string" || !ORIGINAL_IMAGE.test(entry.uri)) continue;
    const figure = node("figure", "chat-image");
    const image = node("img", "chat-image-content");
    image.src = entry.uri;
    image.alt = entry.name || entry.mime || t("Image attachment");
    image.loading = "lazy";
    image.decoding = "async";
    const caption = node("figcaption", "chat-image-caption", entry.name || entry.mime || t("Image attachment"));
    if (typeof entry.name === "string" && entry.name) {
      const save = node("a", "chat-image-save", t("Save image"));
      save.href = entry.uri;
      save.download = entry.name;
      caption.append(" ", save);
    }
    figure.append(image, caption);
    wrap.append(figure);
  }
  return wrap.childElementCount ? wrap : null;
}

function jsonText(value) {
  if (typeof value === "string") return value;
  return value == null ? "" : JSON.stringify(value, null, 2);
}

function errorSummary(value) {
  // OpenCode v2 uses message; v1 structured errors keep it under data.
  const message = typeof value?.message === "string" ? value.message
    : typeof value?.data?.message === "string" ? value.data.message
      : jsonText(value);
  return message.split("\n")[0];
}

function titleCase(value) {
  return t(String(value || "Event").replaceAll("_", " ").replaceAll("-", " ").replace(/^./, c => c.toUpperCase()));
}

function segmentsFor(record, context) {
  if (["synthetic", "system", "compaction", "idle"].includes(record.role)) {
    const background = record.role === "synthetic" ? describeBackground(record, context.index) : null;
    return [{ kind: background ? "background" : "context", record, part: null, index: 0, background }];
  }
  const parts = Array.isArray(record.parts) ? record.parts : [];
  const segments = parts.map((part, index) => {
    const type = part?.type || "data";
    const kind = type === "text" && typeof part.text === "string" && part.text.length
      ? "text" : type === "reasoning" ? "reasoning" : TOOL_TYPES.has(type) ? "tool" : type === "file" ? "file" : "event";
    const segment = { kind, record, part, index };
    if (kind === "tool") {
      segment.tool = describeTool(part, context.index, record);
      // Source-code/file reads can contain sample test output. Only execution
      // output is interpreted as an explicitly reported result summary.
      segment.summary = ["shell", "bash", "powershell", "pwsh"].includes(segment.tool.name.toLowerCase())
        ? summarizeLog(segment.tool.textOutput) : null;
    }
    return segment;
  });
  if (record.role === "assistant") {
    const info = sourceInfo(record);
    // Failures and scheduled retries are message metadata, not content parts.
    // Keep already streamed text visible and append inspectable status details.
    if (info.error != null) segments.push({ kind: "error", record, part: null, index: 0, error: info.error });
    if (info.retry != null) segments.push({ kind: "retry", record, part: null, index: 0, retry: info.retry });
  }
  return segments.length ? segments : [{ kind: "event", record, part: null, index: 0 }];
}

function rawBlock(parent, label, value) {
  if (value == null) return;
  parent.append(node("p", "chat-detail-label", t(label)));
  const pre = node("pre", "chat-detail-code");
  pre.append(node("code", "", jsonText(value)));
  parent.append(pre);
}

function timeBadge(record) {
  if (typeof record.time !== "number" || !Number.isFinite(record.time) || record.time <= 0) return null;
  const date = new Date(record.time);
  if (!Number.isFinite(date.getTime())) return null;
  const time = node("time", "chat-detail-time", date.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }));
  time.dateTime = date.toISOString();
  return time;
}

function contextTitle(record) {
  const info = sourceInfo(record);
  if (record.role === "compaction") return t("Context summarized");
  if (record.role === "system") return t("System context");
  if (record.role === "synthetic") return t("OpenCode notice");
  if (record.role === "idle" && info.outcome) return t("Run finished");
  return titleCase(record.role);
}

function exitBadge(exit) {
  if (!Number.isSafeInteger(exit)) return null;
  return node("span", "chat-exit" + (exit !== 0 ? " chat-exit-warning" : ""), t("Exit code {code}", { code: exit }));
}

function truncationNote(parent) {
  parent.append(node("p", "tool-notice tool-notice-warning", t("Output was truncated by OpenCode. Only the available output is shown.")));
}

function resultDescription(summary) {
  if (!summary?.failureCount) return "";
  const compileOnly = summary.counts.COMPILE_FAIL === summary.failureCount;
  const key = compileOnly
    ? summary.failureCount === 1 ? "{count} compilation reported as failed" : "{count} compilations reported as failed"
    : summary.failureCount === 1 ? "{count} check reported as failed" : "{count} checks reported as failed";
  return t(key, { count: formatNumber(summary.failureCount) });
}

function renderResultTable(summary, viewKey) {
  const section = node("section", "chat-result-section");
  section.append(node("h3", "tool-section-title", t("Reported test results")));
  const wrapper = node("div", "tool-table-wrap");
  wrapper.dataset.viewKey = viewKey + ":results";
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "region");
  wrapper.setAttribute("aria-label", t("Reported test results"));
  const table = node("table", "tool-table chat-result-table");
  const head = node("thead");
  const heading = node("tr");
  for (const text of ["Check", "Reported result"]) {
    const cell = node("th", "", t(text)); cell.scope = "col"; heading.append(cell);
  }
  head.append(heading);
  const body = node("tbody");
  const labels = { COMPILE_FAIL: "Compilation failed", PASS: "Passed", PASSED: "Passed", OK: "Passed", FAIL: "Failed", FAILED: "Failed", ERROR: "Error", RUN_FAIL: "Execution failed", SKIP: "Skipped", SKIPPED: "Skipped", TIMEOUT: "Timed out" };
  for (const row of summary.rows) {
    const tr = node("tr");
    const name = node("th"); name.scope = "row"; name.append(node("code", "", row.name));
    const status = node("td", row.failed ? "chat-result-failed" : "", t(labels[row.status] || row.status));
    status.title = row.status;
    tr.append(name, status); body.append(tr);
  }
  table.append(head, body); wrapper.append(table); section.append(wrapper);
  section.append(node("p", "tool-notice", t("These results are reported by the output. The original log remains available below.")));
  return section;
}

function jumpToBackground(recordID, context) {
  const target = [...context.container.querySelectorAll(".chat-background[data-message-id]")].find(element => element.dataset.messageId === recordID);
  if (!target) return;
  target.open = true;
  target.scrollIntoView?.({ block: "center", behavior: "smooth" });
  target.querySelector("summary")?.focus({ preventScroll: true });
}

function toolStatus(tool) {
  if (tool.backgroundLaunch) return t(tool.backgroundResult ? "Background result received" : "Background started");
  return titleCase(tool.invocationStatus || tool.status);
}

function renderContext(content, record, viewKey) {
  const info = sourceInfo(record);
  const appendText = (text, textKey) => {
    const markdown = renderMarkdown(text, { key: textKey });
    markdown.classList.add("chat-context-text");
    markdown.dataset.viewKey = textKey;
    markdown.tabIndex = 0;
    content.append(markdown);
  };
  if (typeof info.description === "string" && info.description) content.append(node("p", "tool-notice", info.description));
  if (record.role === "idle") {
    if (typeof info.outcome === "string") content.append(node("p", "tool-notice", t("Reported outcome: {outcome}", { outcome: titleCase(info.outcome) })));
  } else {
    const text = record.role === "compaction" ? info.summary : info.text;
    if (typeof text === "string" && text) appendText(text, viewKey + ":text");
    else for (const [index, part] of (record.parts || []).entries()) {
      if (typeof part?.text === "string") appendText(part.text, viewKey + ":text:" + index);
    }
  }
  content.append(renderRawRecord(record.source || record, { key: viewKey + ":raw", label: "Original message" }));
}

function renderActivityItem(segment, context) {
  const { kind, record, part, index } = segment;
  const detail = node("details", "chat-detail");
  detail.dataset.viewKey = key(kind, record, part, index);
  detail.dataset.messageId = record.id;
  const summary = node("summary", "chat-detail-summary");
  const content = node("div", "chat-detail-content");
  const media = context.media?.get(record.id);
  const hasMedia = Array.isArray(media) && media.length > 0;
  const needsMedia = !hasMedia && typeof context.loadMedia === "function" && strippedImage(part);
  if (hasMedia) {
    const images = renderImages(media, detail.dataset.viewKey + ":images");
    if (images) content.append(images);
  } else if (needsMedia) {
    const loader = node("button", "button ghost small-button", t("Show images"));
    loader.type = "button";
    loader.dataset.viewKey = detail.dataset.viewKey + ":load-images";
    loader.addEventListener("click", async () => {
      loader.disabled = true;
      loader.textContent = t("Loading images…");
      try {
        await context.loadMedia(record.id);
      } catch (error) {
        loader.disabled = false;
        loader.textContent = t("Show images");
        loader.after(node("p", "tool-notice chat-image-error", error?.message || t("The original images could not be loaded.")));
      }
    });
    content.append(loader);
  }
  if (kind === "tool") {
    const tool = segment.tool;
    summary.append(node("span", "chat-detail-name", tool.name), node("span", "chat-detail-status", toolStatus(tool)));
    const path = tool.input?.path || tool.input?.filePath || tool.input?.file_path;
    if (typeof path === "string") {
      const target = node("span", "chat-detail-target", path.split(/[\\/]/).at(-1)); target.title = path; summary.append(target);
    }
    const exit = exitBadge(tool.exit); if (exit) summary.append(exit);
    if (tool.truncated) summary.append(node("span", "chat-detail-status chat-truncated", t("Truncated output")));
    if (tool.backgroundLaunch) {
      const status = node("p", "tool-notice", t(tool.backgroundResult ? "A matching background result is available in this history." : "This is a background launch acknowledgement. Its completion result is not loaded."));
      if (tool.backgroundResult) {
        const show = node("button", "button ghost small-button", t("Show result"));
        show.type = "button";
        show.dataset.viewKey = detail.dataset.viewKey + ":result-link";
        show.addEventListener("click", () => jumpToBackground(tool.backgroundResult.recordID, context));
        status.append(" ", show);
      }
      content.append(status);
    }
    if (segment.summary) content.append(renderResultTable(segment.summary, detail.dataset.viewKey));
    content.append(renderToolDetails(tool, { key: detail.dataset.viewKey }));
  } else if (kind === "reasoning") {
    summary.append(node("span", "chat-detail-name", t("Reasoning")));
    if (typeof part.text === "string" && part.text) content.append(renderMarkdown(part.text, { key: detail.dataset.viewKey + ":text" }));
    else rawBlock(content, "Reasoning record", part);
    content.append(renderRawRecord(part, { key: detail.dataset.viewKey + ":raw", label: "Original reasoning record" }));
  } else if (kind === "error") {
    summary.append(node("span", "chat-detail-name", t("Response error")));
    rawBlock(content, "Error", segment.error);
  } else if (kind === "retry") {
    summary.append(node("span", "chat-detail-name", t("Retry scheduled")));
    if (Number.isInteger(segment.retry?.attempt) && segment.retry.attempt > 0) {
      summary.append(node("span", "chat-detail-status", t("Attempt {number}", {number: formatNumber(segment.retry.attempt)})));
    }
    rawBlock(content, "Retry details", segment.retry);
  } else if (kind === "context") {
    detail.classList.add("chat-context-detail");
    summary.append(node("span", "chat-detail-name", contextTitle(record)));
    if (typeof sourceInfo(record).status === "string") summary.append(node("span", "chat-detail-status", titleCase(sourceInfo(record).status)));
    renderContext(content, record, detail.dataset.viewKey);
  } else {
    const label = part?.type || (record.role === "assistant" ? "Response record" : record.role) || "Conversation event";
    summary.append(node("span", "chat-detail-name", titleCase(label)));
    rawBlock(content, "Recorded data", part || record.source || record);
  }
  if (needsMedia) summary.append(node("span", "chat-detail-status chat-image-badge", t("Image attachment")));
  const time = timeBadge(record); if (time) summary.append(time);
  detail.append(summary, content);
  return detail;
}

function renderActivity(segments, context) {
  const first = segments[0];
  const activity = node("details", "chat-activity");
  activity.dataset.viewKey = key("activity", first.record, first.part, first.index);
  if (segments.every(segment => segment.kind === "context")) activity.classList.add("chat-context-activity");
  const summary = node("summary", "chat-activity-summary");
  const count = (kind) => segments.filter(segment => segment.kind === kind).length;
  const labels = [];
  const tools = count("tool"), reasoning = count("reasoning"), events = count("event");
  const errors = count("error"), retries = count("retry"), contexts = count("context");
  const imageCount = segments.filter(segment => {
    const loaded = context.media?.get(segment.record.id);
    return (Array.isArray(loaded) && loaded.length > 0)
      || (typeof context.loadMedia === "function" && strippedImage(segment.part));
  }).length;
  if (tools) labels.push(t(tools === 1 ? "{count} tool call" : "{count} tool calls", {count: formatNumber(tools)}));
  if (imageCount) labels.push(t(imageCount === 1 ? "{count} image" : "{count} images", {count: formatNumber(imageCount)}));
  if (reasoning) labels.push(t(reasoning === 1 ? "{count} reasoning note" : "{count} reasoning notes", {count: formatNumber(reasoning)}));
  if (errors) labels.push(t(errors === 1 ? "{count} response error" : "{count} response errors", {count: formatNumber(errors)}));
  if (retries) labels.push(t(retries === 1 ? "{count} scheduled retry" : "{count} scheduled retries", {count: formatNumber(retries)}));
  if (events) {
    const label = segments.length === 1 && !first.part ? titleCase(first.record.role) : t(events === 1 ? "{count} event" : "{count} events", {count: formatNumber(events)});
    labels.push(label);
  }
  if (contexts) labels.push(segments.length === 1 ? contextTitle(first.record) : t(contexts === 1 ? "{count} context event" : "{count} context events", { count: formatNumber(contexts) }));
  summary.append(node("span", "chat-activity-label", labels.join(" · ")));
  let running = 0, failed = 0, warningCount = 0, truncated = 0;
  const failures = [], warnings = [];
  for (const segment of segments) {
    if (segment.kind === "tool") {
      const tool = segment.tool;
      if (!tool.backgroundLaunch && RUNNING.has(tool.invocationStatus || tool.status)) running++;
      if (FAILED.has(tool.invocationStatus || tool.status) || tool.error != null) {
        failed++;
        if (tool.error != null) failures.push(tool.name + ": " + errorSummary(tool.error));
      }
      const concerns = [];
      if (Number.isSafeInteger(tool.exit) && tool.exit !== 0) concerns.push(t("Exit code {code}", { code: tool.exit }));
      if (segment.summary?.failureCount) concerns.push(resultDescription(segment.summary));
      if (concerns.length) { warningCount++; warnings.push(tool.name + ": " + concerns.join(" · ")); }
      if (tool.truncated) truncated++;
    } else if (segment.kind === "error") {
      failed++;
      failures.push(t("Response error: {error}", {error: errorSummary(segment.error)}));
    } else if (segment.kind === "retry") {
      const label = Number.isInteger(segment.retry?.attempt) && segment.retry.attempt > 0
        ? t("Retry {number} scheduled", {number: formatNumber(segment.retry.attempt)}) : t("Retry scheduled");
      const reason = segment.retry?.error != null ? ": " + errorSummary(segment.retry.error) : "";
      failures.push(label + reason);
    } else if (FAILED.has(segment.record.role) || FAILED.has(segment.part?.type) || (segment.kind === "context" && FAILED.has(sourceInfo(segment.record).status))) {
      failed++;
      const text = segment.part?.text || sourceInfo(segment.record).error || sourceInfo(segment.record).message;
      if (text) failures.push(errorSummary(text));
    }
  }
  const badges = node("span", "chat-activity-badges");
  if (running) badges.append(node("span", "chat-activity-status running", t("{count} running", {count: formatNumber(running)})));
  if (failed) badges.append(node("span", "chat-activity-status failed", t("{count} failed", {count: formatNumber(failed)})));
  if (retries) badges.append(node("span", "chat-activity-status running", t("{count} retrying", {count: formatNumber(retries)})));
  if (warningCount) badges.append(node("span", "chat-activity-status warning", t("{count} with warnings", { count: formatNumber(warningCount) })));
  if (truncated) badges.append(node("span", "chat-activity-status warning", t("{count} truncated", { count: formatNumber(truncated) })));
  summary.append(badges);
  activity.append(summary);
  const content = node("div", "chat-activity-content");
  for (const segment of segments) content.append(renderActivityItem(segment, context));
  activity.append(content);
  const wrapper = node("div", "chat-activity-wrap");
  wrapper.append(activity);
  if (failures.length) {
    const preview = node("p", "chat-activity-error", failures.slice(0, 3).map(text => text.slice(0, 240)).join(" · "));
    preview.setAttribute("role", "status");
    wrapper.append(preview);
  }
  if (warnings.length) {
    const preview = node("p", "chat-activity-warning", warnings.slice(0, 3).map(text => text.slice(0, 240)).join(" · "));
    preview.setAttribute("role", "status");
    wrapper.append(preview);
  }
  return wrapper;
}

function backgroundState(value) {
  if (["completed", "finished", "done"].includes(value)) return t("Process finished");
  if (FAILED.has(value)) return t("Process reported a failure");
  if (RUNNING.has(value)) return t("Reported as running");
  return titleCase(value || "Recorded");
}

function renderBackground(segment) {
  const background = segment.background;
  const detail = node("details", "chat-background");
  detail.dataset.viewKey = key("background", segment.record, null, 0);
  detail.dataset.messageId = segment.record.id;
  const summary = node("summary", "chat-background-summary");
  const heading = node("span", "chat-background-heading");
  heading.append(node("span", "chat-background-title", t("Background shell result")));
  const status = node("span", "chat-background-state", backgroundState(background.state));
  const exit = exitBadge(background.exit);
  if (exit) status.append(" · ", exit);
  heading.append(status);
  if (background.summary?.failureCount) {
    heading.append(node("span", "chat-background-problem", resultDescription(background.summary)));
    detail.classList.add("has-warning");
  } else if (Number.isSafeInteger(background.exit) && background.exit !== 0 || FAILED.has(background.state)) detail.classList.add("has-warning");
  if (background.truncated) heading.append(node("span", "chat-truncated", t("Output truncated by OpenCode")));
  summary.append(heading);
  const time = timeBadge(segment.record); if (time) summary.append(time);
  const content = node("div", "chat-background-content");
  if (background.truncated) truncationNote(content);
  if (background.summary) content.append(renderResultTable(background.summary, detail.dataset.viewKey));
  if (background.command !== null) {
    content.append(node("h3", "tool-section-title", t("Command")));
    const language = /^(?:pwsh|powershell)(?:\.exe)?(?:\s|$)/i.test(background.command.trimStart()) ? "powershell" : "shell";
    content.append(renderCodeBlock(background.command, { language, key: detail.dataset.viewKey + ":command" }));
  }
  if (background.extracted) {
    const log = node("details", "chat-background-log");
    log.dataset.viewKey = detail.dataset.viewKey + ":output";
    log.append(node("summary", "", t(background.truncated ? "Available output" : "Original output")), renderLog(background.output, { key: log.dataset.viewKey + ":log" }));
    content.append(log);
  } else {
    content.append(node("p", "tool-notice", t("This message could not be split reliably. Its complete original text is available below.")));
    content.append(renderLog(background.rawText, { key: detail.dataset.viewKey + ":original-text" }));
  }
  if (background.jobID || background.shellID) content.append(node("p", "tool-notice chat-job-id", t("Background job: {id}", { id: background.jobID || background.shellID })));
  content.append(renderRawRecord(background.raw, { key: detail.dataset.viewKey + ":raw", label: "Original message" }));
  detail.append(summary, content);
  return detail;
}

function renderBody(records, context) {
  const body = node("div", "chat-turn-body");
  let activity = [];
  const flush = () => {
    if (activity.length) body.append(renderActivity(activity, context));
    activity = [];
  };
  for (const record of records) {
    for (const segment of segmentsFor(record, context)) {
      if (segment.kind === "text") {
        flush();
        const text = renderMarkdown(segment.part.text, { key: key("text", record, segment.part, segment.index) });
        text.dataset.messageId = record.id;
        text.dataset.viewKey = key("text", record, segment.part, segment.index);
        body.append(text);
      } else if (segment.kind === "background") {
        flush();
        body.append(renderBackground(segment));
      } else if (segment.kind === "file") {
        flush();
        const part = segment.part;
        const file = node("div", "chat-attachment", t("Attachment · {name}", {name: part.filename || part.name || part.mime || t("File")}));
        file.dataset.messageId = record.id;
        body.append(file);
      } else activity.push(segment);
    }
  }
  flush();
  return body;
}

function copyButton(records) {
  const texts = records.filter(record => ["user", "assistant"].includes(record.role)).flatMap(record => (record.parts || []).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text));
  if (!texts.some(Boolean)) return null;
  const button = node("button", "chat-copy", t("Copy"));
  button.type = "button";
  button.dataset.viewKey = key("copy", records[0], null, 0);
  button.setAttribute("aria-label", t("Copy message text"));
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    try {
      const clipboard = button.ownerDocument.defaultView?.navigator.clipboard;
      if (!clipboard?.writeText) throw new Error("Clipboard unavailable");
      await clipboard.writeText(texts.join("\n\n"));
      button.textContent = t("Copied");
      button.setAttribute("aria-label", t("Message text copied"));
    } catch {
      button.textContent = t("Select text to copy");
    }
    setTimeout(() => { button.textContent = t("Copy"); button.setAttribute("aria-label", t("Copy message text")); }, 2000);
  });
  return button;
}

function formatNumber(value, rate = false) {
  return new Intl.NumberFormat(getLocale(), {maximumFractionDigits: rate ? (value < 1 ? 3 : 1) : 0}).format(value);
}

function rateDescription(basis) {
  if (basis === "stream") return t("Output plus reasoning tokens divided by provider streaming time; excludes first-token waiting and tool execution.");
  if (basis === "request") return t("Output plus reasoning tokens divided by provider response time; includes first-token waiting and excludes tool execution.");
  return t("Output plus reasoning tokens divided by the full response duration; includes waiting and tool execution. Streaming timestamps were not reported.");
}

function appendMetricValues(target, metric, partial = false) {
  const pendingOnly = metric.pending && !(metric.outputTokens > 0 || metric.reasoningTokens > 0);
  if (pendingOnly || (metric.outputTokens === null && metric.reasoningTokens === null)) {
    target.append(node("span", "chat-metrics-note", t(metric.pending ? "Token usage pending" : "Token usage unavailable")));
    return;
  }
  if (metric.outputTokens !== null) {
    const label = partial ? "{count} reported output tokens" : "{count} output tokens";
    const output = node("span", "chat-metric", t(label, {count: formatNumber(metric.outputTokens)}));
    output.title = t("Reported output tokens; excludes input, cache and reasoning tokens.");
    target.append(output);
  }
  if (metric.reasoningTokens !== null && (metric.reasoningTokens > 0 || metric.outputTokens === null)) {
    target.append(node("span", "chat-metric", t("{count} reasoning tokens", {count: formatNumber(metric.reasoningTokens)})));
  }
  if (metric.tokensPerSecond !== null) {
    const label = metric.durationBasis === "stream" ? "{rate} tokens/s" : "Avg {rate} tokens/s";
    const rate = node("span", "chat-metric", t(label, {rate: formatNumber(metric.tokensPerSecond, true)}));
    rate.title = rateDescription(metric.durationBasis);
    target.append(rate);
  } else {
    const rate = node("span", "chat-metrics-note", t("Tokens/s unavailable"));
    rate.title = t("A rate requires reported output and reasoning counts with valid matching timestamps. It is never estimated from text or browser refreshes.");
    target.append(rate);
  }
  if (metric.pending) target.append(node("span", "chat-metrics-note", t("Reported so far")));
}

function renderMetrics(records) {
  const total = summarizeMetrics(records);
  const footer = node("div", "chat-metrics");
  footer.setAttribute("aria-label", t("Response usage"));
  if (total.responseCount === 1) {
    footer.dataset.messageId = total.responses[0].messageID || records[0].id;
    appendMetricValues(footer, total.responses[0]);
    return footer;
  }
  appendMetricValues(footer, {...total, pending: total.pendingResponseCount > 0}, !total.allOutput);
  if (!total.allUsage) {
    footer.append(node("span", "chat-metrics-note", t("Usage reported for {known} of {total} responses", {
      known: formatNumber(total.usageResponseCount), total: formatNumber(total.responseCount),
    })));
  }
  const details = node("details", "chat-metrics-steps");
  details.dataset.viewKey = key("metrics", records[0], null, 0);
  details.append(node("summary", "", t("{count} model responses", {count: formatNumber(total.responseCount)})));
  total.responses.forEach((metric, index) => {
    const row = node("div", "chat-metrics-step");
    if (metric.messageID) row.dataset.messageId = metric.messageID;
    const label = node("span", "chat-metrics-note", t("Response {number}", {number: formatNumber(index + 1)}));
    if (metric.messageID) label.title = metric.messageID;
    row.append(label);
    appendMetricValues(row, metric);
    details.append(row);
  });
  footer.append(details);
  return footer;
}

function automationInfo(record) {
  const value = sourceInfo(record).metadata?.automation;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return typeof value.id === "string" || typeof value.name === "string" ? value : null;
}

function renderGroup(group, context) {
  const { records, role } = group;
  const article = node("article", "chat-turn chat-turn-" + role);
  article.dataset.turnId = records[0].id;
  if (role === "event") {
    article.append(renderBody(records, context));
    return article;
  }
  const automation = role === "user" ? automationInfo(records[0]) : null;
  if (automation) article.classList.add("chat-turn-automation");
  const codex = records.some(record => record.service === "codex");
  const avatar = node("span", "chat-avatar", automation ? "↻" : role === "user" ? t("YOU") : codex ? "CX" : "OC");
  avatar.setAttribute("aria-hidden", "true");
  const content = node("div", "chat-turn-content");
  const meta = node("div", "chat-turn-meta");
  meta.append(node("span", "chat-turn-role", automation ? t("Automated task") : role === "user" ? t("You") : codex ? "Codex" : "OpenCode"));
  if (automation && typeof automation.name === "string") meta.append(node("span", "chat-automation-name", automation.name));
  const times = records.map(record => record.time).filter(time => typeof time === "number" && time > 0 && Number.isFinite(new Date(time).getTime()));
  if (times.length) {
    const time = node("time", "chat-turn-time", new Date(times[0]).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }));
    time.dateTime = new Date(times[0]).toISOString();
    if (times.length > 1 && times.at(-1) !== times[0]) time.title = t("Last activity {time}", {time: new Date(times.at(-1)).toLocaleTimeString(getLocale())});
    meta.append(time);
  }
  const models = [...new Set(records.filter(record => record.role === "assistant").map(messageModelLabel).filter(Boolean))];
  if (models.length) {
    const model = node("span", "chat-model", models.join(" → "));
    model.title = t("Model: {model}", {model: models.join(" → ")});
    meta.append(model);
  }
  const copy = copyButton(records);
  if (copy) meta.append(copy);
  content.append(meta);
  if (automation) {
    const metadata = node("div", "chat-automation-meta");
    if (Number.isSafeInteger(automation.run) && automation.run >= 0) metadata.append(node("span", "", t("Run {number}", { number: formatNumber(automation.run) })));
    const due = milliseconds(automation.dueAt);
    if (due > 0 && Number.isFinite(new Date(due).getTime())) metadata.append(node("span", "", t("Scheduled for {time}", { time: new Date(due).toLocaleString(getLocale()) })));
    if (automation.late === true) metadata.append(node("span", "chat-automation-late", t("Started late")));
    const instructions = node("details", "chat-automation-instructions");
    instructions.dataset.viewKey = key("automation", records[0], null, 0);
    instructions.dataset.messageId = records[0].id;
    instructions.append(node("summary", "", t("Task instructions")), renderBody(records, context));
    instructions.append(renderRawRecord(records[0].source || records[0], { key: instructions.dataset.viewKey + ":raw", label: "Original message" }));
    content.append(metadata, instructions);
  } else content.append(renderBody(records, context));
  if (role === "assistant") content.append(renderMetrics(records));
  article.append(avatar, content);
  return article;
}

function childPath(element, ancestor) {
  const path = [];
  while (element && element !== ancestor) {
    const parent = element.parentElement;
    if (!parent) return null;
    path.unshift([...parent.children].indexOf(element));
    element = parent;
  }
  return element === ancestor ? path : null;
}

function locate(anchors, locator) {
  if (!locator) return null;
  let element = anchors.get(locator.key);
  for (const index of locator.path) element = element?.children[index];
  return element;
}

function locationOf(element) {
  const anchor = element?.closest("[data-view-key]");
  if (!anchor) return null;
  const path = childPath(element, anchor);
  return path ? { key: anchor.dataset.viewKey, path } : null;
}

/** Rebuild the view while retaining the reader's expanded details and focus. */
export function renderConversation(container, records, options = {}) {
  const open = new Map([...container.querySelectorAll("details[data-view-key]")].map(detail => [detail.dataset.viewKey, detail.open]));
  const active = container.contains(document.activeElement) ? document.activeElement : null;
  const focus = locationOf(active);
  const scrolls = [...container.querySelectorAll("pre, .markdown-table-wrap, .tool-table-wrap, .chat-context-text")]
    .filter(element => element.scrollTop || element.scrollLeft)
    .map(element => ({ location: locationOf(element), top: element.scrollTop, left: element.scrollLeft }));
  const codeStates = [...container.querySelectorAll("[data-code-block]")].map(block => ({ location: locationOf(block), state: getCodeBlockState(block) }));
  const context = { container, index: buildActivityIndex(records), media: options.media, loadMedia: options.loadMedia };
  const fragment = document.createDocumentFragment();
  if (!records.length) fragment.append(node("p", "chat-empty", t("This conversation is empty. Send a message to begin.")));
  else for (const group of groupConversation(records)) fragment.append(renderGroup(group, context));
  container.replaceChildren(fragment);
  // Rich tool views contain several independently scrollable/copyable blocks.
  // Index once rather than scanning the entire conversation for each control.
  const anchors = new Map();
  for (const element of container.querySelectorAll("[data-view-key]")) {
    if (!anchors.has(element.dataset.viewKey)) anchors.set(element.dataset.viewKey, element);
  }
  for (const detail of container.querySelectorAll("details[data-view-key]")) {
    if (open.has(detail.dataset.viewKey)) detail.open = open.get(detail.dataset.viewKey);
  }
  for (const saved of codeStates) {
    const block = locate(anchors, saved.location);
    if (block?.hasAttribute("data-code-block")) restoreCodeBlockState(block, saved.state);
  }
  for (const scroll of scrolls) {
    const element = locate(anchors, scroll.location);
    if (element) { element.scrollTop = scroll.top; element.scrollLeft = scroll.left; }
  }
  locate(anchors, focus)?.focus({ preventScroll: true });
}
