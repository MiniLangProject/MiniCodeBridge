import { renderMarkdown } from "./markdown.mjs";
import { t, getLocale } from "./i18n.mjs";
import { summarizeMetrics } from "./metrics.mjs";

const TOOL_TYPES = new Set(["tool", "tool-call", "tool-result", "tool_call", "tool_result"]);
const RUNNING = new Set(["running", "pending", "queued", "in-progress", "in_progress"]);
const FAILED = new Set(["error", "failed", "failure"]);

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== "") element.textContent = text;
  return element;
}

function sourceInfo(record) {
  return record.source?.info || record.source || {};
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

function toolData(part) {
  const state = part.state && typeof part.state === "object" ? part.state : {};
  const output = state.output ?? state.content ?? part.output ?? part.result;
  const error = state.error ?? part.error;
  const status = String(state.status || part.status || (error != null ? "failed" : output != null ? "completed" : "recorded"));
  return {
    name: String(part.tool || part.name || part.toolID || t("Tool")),
    status,
    input: state.input ?? part.input ?? part.arguments,
    output,
    error,
  };
}

function segmentsFor(record) {
  const parts = Array.isArray(record.parts) ? record.parts : [];
  const segments = parts.map((part, index) => {
    const type = part?.type || "data";
    const kind = type === "text" && typeof part.text === "string" && part.text.length
      ? "text" : type === "reasoning" ? "reasoning" : TOOL_TYPES.has(type) ? "tool" : type === "file" ? "file" : "event";
    return { kind, record, part, index };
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

function renderActivityItem(segment) {
  const { kind, record, part, index } = segment;
  const detail = node("details", "chat-detail");
  detail.dataset.viewKey = key(kind, record, part, index);
  detail.dataset.messageId = record.id;
  const summary = node("summary", "chat-detail-summary");
  const content = node("div", "chat-detail-content");
  if (kind === "tool") {
    const tool = toolData(part);
    summary.append(node("span", "chat-detail-name", tool.name), node("span", "chat-detail-status", titleCase(tool.status)));
    rawBlock(content, "Input", tool.input);
    rawBlock(content, "Output", tool.output);
    rawBlock(content, "Error", tool.error);
    if (tool.input == null && tool.output == null && tool.error == null) rawBlock(content, "Tool record", part);
  } else if (kind === "reasoning") {
    summary.append(node("span", "chat-detail-name", t("Reasoning")));
    if (typeof part.text === "string" && part.text) content.append(renderMarkdown(part.text));
    else rawBlock(content, "Reasoning record", part);
  } else if (kind === "error") {
    summary.append(node("span", "chat-detail-name", t("Response error")));
    rawBlock(content, "Error", segment.error);
  } else if (kind === "retry") {
    summary.append(node("span", "chat-detail-name", t("Retry scheduled")));
    if (Number.isInteger(segment.retry?.attempt) && segment.retry.attempt > 0) {
      summary.append(node("span", "chat-detail-status", t("Attempt {number}", {number: formatNumber(segment.retry.attempt)})));
    }
    rawBlock(content, "Retry details", segment.retry);
  } else {
    const label = part?.type || (record.role === "assistant" ? "Response record" : record.role) || "Conversation event";
    summary.append(node("span", "chat-detail-name", titleCase(label)));
    rawBlock(content, "Recorded data", part || record.source || record);
  }
  if (typeof record.time === "number" && Number.isFinite(record.time) && record.time > 0) {
    const time = node("time", "chat-detail-time", new Date(record.time).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" }));
    time.dateTime = new Date(record.time).toISOString();
    summary.append(time);
  }
  detail.append(summary, content);
  return detail;
}

function renderActivity(segments) {
  const first = segments[0];
  const activity = node("details", "chat-activity");
  activity.dataset.viewKey = key("activity", first.record, first.part, first.index);
  const summary = node("summary", "chat-activity-summary");
  const count = (kind) => segments.filter(segment => segment.kind === kind).length;
  const labels = [];
  const tools = count("tool"), reasoning = count("reasoning"), events = count("event");
  const errors = count("error"), retries = count("retry");
  if (tools) labels.push(t(tools === 1 ? "{count} tool call" : "{count} tool calls", {count: formatNumber(tools)}));
  if (reasoning) labels.push(t(reasoning === 1 ? "{count} reasoning note" : "{count} reasoning notes", {count: formatNumber(reasoning)}));
  if (errors) labels.push(t(errors === 1 ? "{count} response error" : "{count} response errors", {count: formatNumber(errors)}));
  if (retries) labels.push(t(retries === 1 ? "{count} scheduled retry" : "{count} scheduled retries", {count: formatNumber(retries)}));
  if (events) {
    const label = segments.length === 1 && !first.part ? titleCase(first.record.role) : t(events === 1 ? "{count} event" : "{count} events", {count: formatNumber(events)});
    labels.push(label);
  }
  summary.append(node("span", "chat-activity-label", labels.join(" · ")));
  let running = 0, failed = 0;
  const failures = [];
  for (const segment of segments) {
    if (segment.kind === "tool") {
      const tool = toolData(segment.part);
      if (RUNNING.has(tool.status)) running++;
      if (FAILED.has(tool.status) || tool.error != null) {
        failed++;
        if (tool.error != null) failures.push(tool.name + ": " + errorSummary(tool.error));
      }
    } else if (segment.kind === "error") {
      failed++;
      failures.push(t("Response error: {error}", {error: errorSummary(segment.error)}));
    } else if (segment.kind === "retry") {
      const label = Number.isInteger(segment.retry?.attempt) && segment.retry.attempt > 0
        ? t("Retry {number} scheduled", {number: formatNumber(segment.retry.attempt)}) : t("Retry scheduled");
      const reason = segment.retry?.error != null ? ": " + errorSummary(segment.retry.error) : "";
      failures.push(label + reason);
    } else if (FAILED.has(segment.record.role) || FAILED.has(segment.part?.type)) {
      failed++;
      const text = segment.part?.text || sourceInfo(segment.record).error || sourceInfo(segment.record).message;
      if (text) failures.push(errorSummary(text));
    }
  }
  const badges = node("span", "chat-activity-badges");
  if (running) badges.append(node("span", "chat-activity-status running", t("{count} running", {count: formatNumber(running)})));
  if (failed) badges.append(node("span", "chat-activity-status failed", t("{count} failed", {count: formatNumber(failed)})));
  if (retries) badges.append(node("span", "chat-activity-status running", t("{count} retrying", {count: formatNumber(retries)})));
  summary.append(badges);
  activity.append(summary);
  const content = node("div", "chat-activity-content");
  for (const segment of segments) content.append(renderActivityItem(segment));
  activity.append(content);
  const wrapper = node("div", "chat-activity-wrap");
  wrapper.append(activity);
  if (failures.length) {
    const preview = node("p", "chat-activity-error", failures.slice(0, 3).map(text => text.slice(0, 240)).join(" · "));
    preview.setAttribute("role", "status");
    wrapper.append(preview);
  }
  return wrapper;
}

function renderBody(records) {
  const body = node("div", "chat-turn-body");
  let activity = [];
  const flush = () => {
    if (activity.length) body.append(renderActivity(activity));
    activity = [];
  };
  for (const record of records) {
    for (const segment of segmentsFor(record)) {
      if (segment.kind === "text") {
        flush();
        const text = renderMarkdown(segment.part.text);
        text.dataset.messageId = record.id;
        text.dataset.viewKey = key("text", record, segment.part, segment.index);
        body.append(text);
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
  const texts = records.flatMap(record => (record.parts || []).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text));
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

function renderGroup(group) {
  const { records, role } = group;
  const article = node("article", "chat-turn chat-turn-" + role);
  article.dataset.turnId = records[0].id;
  if (role === "event") {
    article.append(renderBody(records));
    return article;
  }
  const avatar = node("span", "chat-avatar", role === "user" ? t("YOU") : "OC");
  avatar.setAttribute("aria-hidden", "true");
  const content = node("div", "chat-turn-content");
  const meta = node("div", "chat-turn-meta");
  meta.append(node("span", "chat-turn-role", role === "user" ? t("You") : "OpenCode"));
  const times = records.map(record => record.time).filter(time => typeof time === "number" && Number.isFinite(time) && time > 0);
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
  content.append(meta, renderBody(records));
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

function locate(container, locator) {
  if (!locator) return null;
  let element = [...container.querySelectorAll("[data-view-key]")].find(candidate => candidate.dataset.viewKey === locator.key);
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
export function renderConversation(container, records) {
  const open = new Map([...container.querySelectorAll("details[data-view-key]")].map(detail => [detail.dataset.viewKey, detail.open]));
  const active = container.contains(document.activeElement) ? document.activeElement : null;
  const focus = locationOf(active);
  const scrolls = [...container.querySelectorAll("pre, .markdown-table-wrap")]
    .filter(element => element.scrollTop || element.scrollLeft)
    .map(element => ({ location: locationOf(element), top: element.scrollTop, left: element.scrollLeft }));
  const fragment = document.createDocumentFragment();
  if (!records.length) fragment.append(node("p", "chat-empty", t("This conversation is empty. Send a message to begin.")));
  else for (const group of groupConversation(records)) fragment.append(renderGroup(group));
  container.replaceChildren(fragment);
  for (const detail of container.querySelectorAll("details[data-view-key]")) {
    if (open.has(detail.dataset.viewKey)) detail.open = open.get(detail.dataset.viewKey);
  }
  for (const scroll of scrolls) {
    const element = locate(container, scroll.location);
    if (element) { element.scrollTop = scroll.top; element.scrollLeft = scroll.left; }
  }
  locate(container, focus)?.focus({ preventScroll: true });
}
