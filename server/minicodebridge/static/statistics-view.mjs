import { bindText, getLocale, message, t } from "./i18n.mjs";

const validCount = value => Number.isSafeInteger(value) && value >= 0;
export const formatCount = value => validCount(value) ? value.toLocaleString(getLocale()) : t("Unavailable");
export function formatBytes(value) {
  if (!validCount(value)) return t("Unavailable");
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const index = value === 0 ? 0 : Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return (value / (1024 ** index)).toLocaleString(getLocale(), { maximumFractionDigits: index ? 2 : 0 }) + " " + units[index];
}
const downloaded = values => values.http_sent_bytes + values.ws_sent_bytes;
const uploaded = values => values.http_received_bytes + values.ws_received_bytes;
/** Stacked chart segments; the unclassified remainder is derived, not stored. */
const TRANSFER_SEGMENTS = [
  { key: "Web portal", className: "portal-segment", sent: "http_sent_bytes", received: "http_received_bytes" },
  { key: "Chat relay", className: "relay-segment", sent: "relay_sent_bytes", received: "relay_received_bytes" },
  { key: "Monitoring", className: "monitor-segment", sent: "monitor_sent_bytes", received: "monitor_received_bytes" },
  { key: "Connection", className: "link-segment", sent: "link_sent_bytes", received: "link_received_bytes" },
];
const unclassifiedBytes = (values, direction) => Math.max(0,
  (direction === "sent" ? values.ws_sent_bytes : values.ws_received_bytes)
  - TRANSFER_SEGMENTS.slice(1).reduce((sum, segment) => sum + values[segment[direction]], 0));
const dateTime = seconds => {
  const date = Number.isFinite(seconds) && seconds >= 0 ? new Date(seconds * 1000) : null;
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString(getLocale(), { timeZoneName: "short" }) : t("Unavailable");
};
const dayLabel = value => {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + "T00:00:00Z") : null;
  return date && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
    ? date.toLocaleDateString(getLocale(), { timeZone: "UTC", month: "short", day: "numeric" }) : t("Unavailable");
};

function element(document, tag, className = "", text = "") {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
}
function label(document, tag, key, params = {}, className = "") {
  const result = element(document, tag, className);
  bindText(result, key, params);
  return result;
}

/** Render aggregates only. Original transcripts never enter this view. */
export function renderStatistics(root, report) {
  const document = root.ownerDocument;
  const $ = id => root.querySelector("#" + id);
  const period = report.period, totals = report.totals, inventory = report.inventory;
  bindText($("statistics-since"), "Tracking since {time}", { time: dateTime(report.tracking_started_at) });
  bindText($("statistics-updated"), "Updated {time}", { time: dateTime(report.generated_at) });
  $("statistics-capture-warning").hidden = !report.capture?.degraded;
  bindText($("statistics-capture-warning"), "Some statistics could not be recorded. Totals may be incomplete ({count} capture failures).", { count: formatCount(report.capture?.failures || 0) });
  const cards = [
    { key: "Downloads", id: "statistics-downloads", value: formatBytes(downloaded(period)), total: formatBytes(downloaded(totals)), detail: "Server → browsers and computers" },
    { key: "Uploads", id: "statistics-uploads", value: formatBytes(uploaded(period)), total: formatBytes(uploaded(totals)), detail: "Browsers and computers → server" },
    { key: "Observed messages", id: "statistics-messages", value: formatCount(period.observed_messages), total: formatCount(totals.observed_messages), detail: message("{users} user · {assistants} assistant · {other} other", { users: formatCount(period.observed_user_messages), assistants: formatCount(period.observed_assistant_messages), other: formatCount(period.observed_other_messages) }) },
    { key: "JSON downloads started", id: "statistics-exports", value: formatCount(period.exports), total: formatCount(totals.exports), detail: message("{size} of browser-generated JSON", { size: formatBytes(period.export_bytes) }) },
  ];
  $("statistics-cards").replaceChildren(...cards.map(card => {
    const article = element(document, "article", "statistics-card");
    const list = element(document, "dl");
    const value = element(document, "dd", "", card.value);
    value.id = card.id;
    list.append(label(document, "dt", card.key), value);
    article.append(list, label(document, "p", card.detail), label(document, "p", "Since tracking began: {value}", { value: card.total }, "statistics-lifetime"));
    return article;
  }));
  const measure = (key, value, detail, id) => {
    const list = element(document, "dl", "statistics-measure");
    const number = element(document, "dd", "", value);
    if (id) number.id = id;
    list.append(label(document, "dt", key), number);
    if (detail) list.append(label(document, "dd", detail, {}, "statistics-measure-detail"));
    return list;
  };
  $("statistics-activity").replaceChildren(
    measure("Accepted web prompts", formatCount(period.prompts_accepted), "Accepted by local OpenCode", "statistics-prompts"),
    measure("OpenCode requests", formatCount(period.relay_requests), message("{success} successful · {failed} failed", { success: formatCount(period.relay_succeeded), failed: formatCount(period.relay_failed) })),
    measure("Observed conversations", formatCount(period.observed_sessions), "First seen during this period"),
    measure("HTTP requests", formatCount(period.http_requests), message("{count} error responses", { count: formatCount(period.http_errors) })),
  );
  $("statistics-inventory").replaceChildren(
    measure("Computers online", formatCount(inventory.devices_online), message("{count} usable with active owners", { count: formatCount(inventory.devices_active) }), "statistics-online"),
    measure("Paired computers", formatCount(inventory.devices_total), message("{count} revoked", { count: formatCount(inventory.devices_revoked) })),
    measure("Active accounts", formatCount(inventory.users_active), message("{count} accounts in total", { count: formatCount(inventory.users_total) })),
    measure("Administrator accounts", formatCount(inventory.users_admin)),
  );
  const byteCell = value => {
    const cell = element(document, "td", "", formatBytes(value));
    cell.title = t("{count} bytes", { count: formatCount(value) });
    return cell;
  };
  $("statistics-channels").replaceChildren(...[
    ["Web requests (HTTP / SSE)", period.http_sent_bytes, period.http_received_bytes],
    ["Connector messages (WebSocket)", period.ws_sent_bytes, period.ws_received_bytes],
  ].map(([key, sent, received]) => {
    const row = element(document, "tr");
    const heading = label(document, "th", key);
    heading.scope = "row";
    row.append(heading, byteCell(sent), byteCell(received));
    return row;
  }));
  $("statistics-daily").replaceChildren(...[...report.daily].reverse().map(day => {
    const row = element(document, "tr");
    const heading = element(document, "th", "", dayLabel(day.date));
    heading.scope = "row";
    heading.title = day.date + " UTC";
    row.append(heading, byteCell(downloaded(day)), byteCell(uploaded(day)), ...[day.observed_messages, day.prompts_accepted, day.exports].map(value => element(document, "td", "", formatCount(value))));
    return row;
  }));
  $("statistics-content").hidden = false;
  renderTransfers($("statistics-chart"), report.daily);
}

function renderTransfers(container, days) {
  const document = container.ownerDocument;
  const svg = (tag, attrs = {}, text = "") => {
    const result = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, value);
    result.textContent = text;
    return result;
  };
  const plotWidth = Math.max(260, Math.min(900, container.clientWidth || 900));
  const plot = svg("svg", { viewBox: `0 0 ${plotWidth} 215`, role: "img", "aria-labelledby": "statistics-chart-title statistics-chart-description" });
  plot.append(svg("title", { id: "statistics-chart-title" }, t("Daily transfers")), svg("desc", { id: "statistics-chart-description" }, t("Left bars are downloads, right bars are uploads, each stacked by function. Exact values are in Daily numbers.")));
  const peak = Math.max(1, ...days.flatMap(day => [downloaded(day), uploaded(day)]));
  const left = 68, width = plotWidth - 86, baseline = 175, height = 140;
  plot.append(svg("line", { x1: left, x2: left + width, y1: baseline, y2: baseline, class: "statistics-gridline" }), svg("line", { x1: left, x2: left + width, y1: baseline - height, y2: baseline - height, class: "statistics-gridline" }));
  plot.append(svg("text", { x: left - 12, y: baseline + 4, "text-anchor": "end" }, "0 B"), svg("text", { x: left - 12, y: baseline - height + 4, "text-anchor": "end" }, formatBytes(peak)));
  const step = width / Math.max(1, days.length);
  days.forEach((day, index) => {
    for (const [offset, direction, directionKey] of [[0, "sent", "Download"], [0.42, "received", "Upload"]]) {
      let filled = 0;
      for (const segment of [...TRANSFER_SEGMENTS, { key: "Unclassified", className: "other-segment" }]) {
        const value = segment.key === "Unclassified" ? unclassifiedBytes(day, direction) : day[segment[direction]];
        if (!validCount(value) || value <= 0) continue;
        const barHeight = value / peak * height;
        const rect = svg("rect", { x: left + (index + 0.1 + offset) * step, y: baseline - filled - barHeight, width: step * 0.36, height: barHeight, class: segment.className });
        rect.append(svg("title", {}, `${day.date} UTC · ${t(directionKey)} · ${t(segment.key)}: ${formatBytes(value)} (${formatCount(value)} B)`));
        plot.append(rect);
        filled += barHeight;
      }
    }
  });
  for (const index of new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])) {
    if (days[index]) plot.append(svg("text", { x: left + (index + 0.5) * step, y: 203, "text-anchor": index === 0 ? "start" : index === days.length - 1 ? "end" : "middle" }, dayLabel(days[index].date)));
  }
  container.replaceChildren(plot);
}

export function createStatisticsView({ api, document = globalThis.document }) {
  const root = document.getElementById("view-statistics");
  const select = document.getElementById("statistics-days");
  const refresh = document.getElementById("statistics-refresh");
  const notice = document.getElementById("statistics-notice");
  let report = null, pending = null, active = false, timer = null;
  const showNotice = (key = "", error = false) => {
    bindText(notice, key);
    notice.hidden = !key;
    notice.classList.toggle("notice-error", error);
  };
  const load = async () => {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    refresh.disabled = true;
    root.setAttribute("aria-busy", "true");
    if (report && report.days !== Number(select.value)) {
      report = null;
      document.getElementById("statistics-content").hidden = true;
      document.getElementById("statistics-updated").textContent = "";
    }
    showNotice("Loading statistics…");
    try {
      const response = await api("/api/admin/statistics?days=" + select.value, { signal: controller.signal });
      if (pending !== controller || controller.signal.aborted) return;
      report = response;
      renderStatistics(root, report);
      showNotice();
    } catch (error) {
      if (pending !== controller || error.name === "AbortError" || error.status === 401) return;
      showNotice(message("Could not load statistics: {error}", { error: error.translation || message(error.message || "Something went wrong.") }), true);
    } finally {
      if (pending === controller) {
        pending = null;
        refresh.disabled = false;
        root.removeAttribute("aria-busy");
      }
    }
  };
  const translate = () => { if (report) renderStatistics(root, report); };
  select.addEventListener("change", load);
  refresh.addEventListener("click", load);
  document.addEventListener("mcb:languagechange", translate);
  let chartWidth = 0;
  const observer = document.defaultView.ResizeObserver ? new document.defaultView.ResizeObserver(entries => {
    const width = Math.floor(entries[0].contentRect.width);
    if (width > 0 && width !== chartWidth) {
      chartWidth = width;
      if (report) renderTransfers(document.getElementById("statistics-chart"), report.daily);
    }
  }) : null;
  observer?.observe(document.getElementById("statistics-chart"));
  return {
    setActive(value) {
      active = value;
      clearInterval(timer);
      if (active) {
        load();
        timer = setInterval(() => { if (!document.hidden && !pending) load(); }, 30000);
      } else {
        pending?.abort();
      }
    },
    load,
    destroy() {
      clearInterval(timer);
      observer?.disconnect();
      pending?.abort();
      select.removeEventListener("change", load);
      refresh.removeEventListener("click", load);
      document.removeEventListener("mcb:languagechange", translate);
    },
  };
}
