import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createStatisticsView, formatBytes, formatCount, renderStatistics } from "../server/minicodebridge/static/statistics-view.mjs";
import { setLanguage } from "../server/minicodebridge/static/i18n.mjs";

const counters = {
  http_requests: 20, http_errors: 2, http_received_bytes: 1024, http_sent_bytes: 2048,
  ws_received_messages: 4, ws_sent_messages: 5, ws_received_bytes: 512, ws_sent_bytes: 1024,
  relay_sent_bytes: 512, relay_received_bytes: 256,
  monitor_sent_bytes: 256, monitor_received_bytes: 128,
  link_sent_bytes: 256, link_received_bytes: 128,
  relay_requests: 6, relay_succeeded: 4, relay_failed: 2, prompts_accepted: 3,
  observed_sessions: 2, observed_messages: 10, observed_user_messages: 3,
  observed_assistant_messages: 6, observed_other_messages: 1,
  exports: 1, export_bytes: 16384, export_messages: 10, export_pages: 1,
};
const report = days => ({
  tracking_started_at: 1796633400, generated_at: 1796643600, days,
  timezone: "UTC", period: { ...counters },
  totals: Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value * 10])),
  daily: [{ date: "2026-12-07", ...counters }], capture: { degraded: false, failures: 0 },
  inventory: { devices_online: 2, devices_active: 3, devices_total: 4, devices_revoked: 1, users_active: 2, users_total: 3, users_admin: 1 },
});

function fixture() {
  const dom = new JSDOM(`<html lang="en"><body><section id="view-statistics">
    <select id="statistics-days"><option value="7">7</option><option value="30" selected>30</option><option value="90">90</option></select>
    <button id="statistics-refresh"></button><div id="statistics-notice" hidden></div>
    <div id="statistics-capture-warning" hidden></div><p id="statistics-since"></p><p id="statistics-updated"></p>
    <div id="statistics-content" hidden><div id="statistics-cards"></div><div id="statistics-activity"></div><div id="statistics-inventory"></div>
    <table><tbody id="statistics-channels"></tbody></table><table><tbody id="statistics-daily"></tbody></table><div id="statistics-chart"></div></div>
  </section></body></html>`, { url: "https://bridge.test/" });
  return { dom, document: dom.window.document, root: dom.window.document.querySelector("#view-statistics") };
}

test("statistics byte and count formatting preserves zero, rejects unknown values and follows the selected locale", () => {
  setLanguage("en", { persist: false });
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatCount(1234), "1,234");
  assert.equal(formatBytes(-1), "Unavailable");
  assert.equal(formatCount(null), "Unavailable");
  setLanguage("de", { persist: false });
  assert.equal(formatBytes(1536), "1,5 KiB");
  assert.equal(formatCount(1234), "1.234");
  setLanguage("en", { persist: false });
});

test("statistics keeps selected-period traffic separate from lifetime totals and browser-generated export sizes", () => {
  const { dom, root } = fixture();
  renderStatistics(root, report(30));
  assert.equal(root.querySelector("#statistics-downloads").textContent, "3 KiB");
  assert.equal(root.querySelector("#statistics-uploads").textContent, "1.5 KiB");
  assert.equal(root.querySelector("#statistics-messages").textContent, "10");
  assert.equal(root.querySelector("#statistics-exports").textContent, "1");
  assert.match(root.querySelector("#statistics-downloads").closest("article").textContent, /Since tracking began: 30 KiB/);
  assert.match(root.querySelector("#statistics-exports").closest("article").textContent, /16 KiB of browser-generated JSON/);
  assert.equal(root.querySelector("#statistics-online").textContent, "2");
  assert.equal(root.querySelectorAll("#statistics-channels tr").length, 2);
  assert.equal(root.querySelectorAll("#statistics-chart rect").length, 8);
  assert.equal(root.querySelector("#statistics-daily th").title, "2026-12-07 UTC");
  renderStatistics(root, { ...report(30), tracking_started_at: null, generated_at: "bad", daily: [{ ...counters, date: "2026-02-30" }] });
  assert.equal(root.querySelector("#statistics-since").textContent, "Tracking since Unavailable");
  assert.equal(root.querySelector("#statistics-updated").textContent, "Updated Unavailable");
  assert.equal(root.querySelector("#statistics-daily th").textContent, "Unavailable");
  dom.window.close();
});

test("the transfers chart stacks function segments and keeps pre-split WebSocket traffic unclassified", () => {
  setLanguage("en", { persist: false });
  const { dom, root } = fixture();
  renderStatistics(root, report(30));
  const classes = () => [...root.querySelectorAll("#statistics-chart rect")].map(rect => rect.getAttribute("class"));
  const titles = () => [...root.querySelectorAll("#statistics-chart rect title")].map(title => title.textContent);
  assert.deepEqual(classes(), [
    "portal-segment", "relay-segment", "monitor-segment", "link-segment",
    "portal-segment", "relay-segment", "monitor-segment", "link-segment",
  ]);
  assert.match(titles()[0], /^2026-12-07 UTC · Download · Web portal: /);
  assert.match(titles()[1], /Download · Chat relay: 512 B/);
  assert.match(titles()[4], /^2026-12-07 UTC · Upload · Web portal: /);
  renderStatistics(root, {
    ...report(30),
    daily: [{ date: "2026-12-01", ...counters, relay_sent_bytes: 0, relay_received_bytes: 0, monitor_sent_bytes: 0, monitor_received_bytes: 0, link_sent_bytes: 0, link_received_bytes: 0 }],
  });
  assert.deepEqual(classes(), ["portal-segment", "other-segment", "portal-segment", "other-segment"]);
  assert.match(titles()[1], /Download · Unclassified: 1 KiB/);
  dom.window.close();
});

test("capture failures are explicit and a language change reformats existing statistics", () => {
  const { dom, document, root } = fixture();
  const data = report(30);
  data.capture = { degraded: true, failures: 2 };
  renderStatistics(root, data);
  assert.equal(root.querySelector("#statistics-capture-warning").hidden, false);
  assert.match(root.querySelector("#statistics-capture-warning").textContent, /2 capture failures/);
  setLanguage("de", { document, persist: false });
  renderStatistics(root, data);
  assert.equal(root.querySelector("#statistics-uploads").textContent, "1,5 KiB");
  assert.match(root.querySelector("#statistics-since").textContent, /7\.12\.2026/);
  setLanguage("en", { document, persist: false });
  dom.window.close();
});

test("a slow previous range response cannot replace newer statistics", async () => {
  const { dom, document, root } = fixture();
  const requests = [];
  const view = createStatisticsView({ document, api: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })) });
  const first = view.load();
  document.querySelector("#statistics-days").value = "7";
  const second = view.load();
  assert.equal(requests[0].options.signal.aborted, true);
  requests[1].resolve({ ...report(7), period: { ...counters, observed_messages: 7 } });
  await second;
  requests[0].resolve({ ...report(30), period: { ...counters, observed_messages: 30 } });
  await first;
  assert.equal(root.querySelector("#statistics-messages").textContent, "7");
  assert.equal(root.querySelector("#statistics-notice").hidden, true);
  view.destroy(); dom.window.close();
});

test("a failed range change hides old numbers instead of labeling them with the new period", async () => {
  const { dom, document, root } = fixture();
  let fails = false;
  const view = createStatisticsView({ document, api: async () => {
    if (fails) throw new Error("Unavailable now");
    return report(30);
  } });
  await view.load();
  assert.equal(root.querySelector("#statistics-content").hidden, false);
  fails = true;
  document.querySelector("#statistics-days").value = "90";
  await view.load();
  assert.equal(root.querySelector("#statistics-content").hidden, true);
  assert.match(root.querySelector("#statistics-notice").textContent, /Could not load statistics: Unavailable now/);
  setLanguage("de", { document, persist: false });
  assert.equal(root.querySelector("#statistics-content").hidden, true);
  setLanguage("en", { document, persist: false });
  view.destroy(); dom.window.close();
});
