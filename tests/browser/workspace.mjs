import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium as playwright } from "playwright-core";

const base = process.argv[2];
const screenshotDir = process.argv[3];
await mkdir(screenshotDir, {recursive: true});
const browser = await playwright.launch({
  args: JSON.parse(process.env.MCB_BROWSER_ARGS || "[]"),
  executablePath: process.env.MCB_BROWSER_EXECUTABLE || undefined,
  headless: true,
});
const context = await browser.newContext({viewport: {width: 1440, height: 1100}, locale: "en-GB", timezoneId: "Europe/Berlin", colorScheme: "dark", acceptDownloads: true, permissions: ["clipboard-read", "clipboard-write"]});
const page = await context.newPage();
page.setDefaultTimeout(7000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const external = [];
page.on("request", (request) => {if (!request.url().startsWith(base) && !request.url().startsWith("blob:" + base)) external.push(request.url());});
const downloads = [];
page.on("download", (download) => downloads.push(download));
let adminPage;
let touchPage;
const layoutMeasurements = [];
let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; }
const fixture = async () => (await context.request.get(base + "/_fixture")).json();
const mutateFixture = (value) => context.request.post(base + "/_fixture", {data: value});
const waitFixtureFlag = async (device, flag) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if ((await fixture()).devices[device][flag] === true) return;
    await page.waitForTimeout(50);
  }
  throw new Error("Fixture did not reach " + device + ": " + flag);
};
const isRelayResponse = (response, deviceID, method, path) => {
  try {const payload = response.request().postDataJSON(); return response.url().includes("/api/devices/" + deviceID + "/") && payload?.method === method && payload?.path?.split("?")[0] === path;} catch {return false;}
};
const waitText = (selector, text, tab = page) => tab.waitForFunction(({selector, text}) => document.querySelector(selector)?.textContent.includes(text), {selector, text});
const waitEnabled = (selector, tab = page) => tab.waitForFunction((selector) => !document.querySelector(selector)?.disabled, selector);
const waitTheme = (theme, tab = page) => tab.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
const waitLanguage = (language, tab = page) => tab.waitForFunction(language => document.documentElement.lang === language, language);
const isCompact = (tab = page) => tab.locator("body").getAttribute("data-layout").then(value => value === "compact");
const openNavigation = async (tab = page) => {
  if (await isCompact(tab) && !await tab.locator("#app-menu-dialog").evaluate(el => el.open)) await tab.click("#app-menu-toggle");
};
const closeNavigation = async (tab = page) => {
  if (await tab.locator("#app-menu-dialog").evaluate(el => el.open)) await tab.click("#app-menu-close");
};
const openConversations = async (tab = page) => {
  if (!await tab.locator("#workspace-sidebar").isVisible()) await tab.click("#sidebar-toggle");
};
const selectDevice = async (label, tab = page) => {
  await openConversations(tab);
  await tab.selectOption("#device-select", {label});
  await tab.waitForSelector("#session-list .session-item");
};
const openSession = async (label = "MiniCodeBridge · Überblick", tab = page) => {
  await openConversations(tab);
  await tab.locator("#session-list .session-item").filter({hasText: label}).click();
  await tab.waitForSelector("#composer-form:not([hidden])");
  await waitText("#model-status", "model", tab);
};
const clickAction = async (selector, tab = page) => {
  if (!await tab.locator("#conversation-actions-menu").evaluate(el => el.open)) await tab.click("#conversation-actions-toggle");
  await tab.click(selector);
};
const setPreference = async (selector, value, tab = page) => {
  const opened = !await tab.locator(selector).isVisible();
  if (opened) await openNavigation(tab);
  await tab.selectOption(selector, value);
  if (opened) await closeNavigation(tab);
};
const measureLayout = async (tab, label) => {
  const value = await tab.evaluate(() => {
    const box = selector => {
      const el = document.querySelector(selector), rect = el.getBoundingClientRect();
      return {x: rect.x, y: rect.y, width: rect.width, height: rect.height, bottom: rect.bottom, visible: Boolean(rect.width && rect.height)};
    };
    return {viewport: [innerWidth, innerHeight], coarse: matchMedia("(pointer: coarse)").matches, layout: document.body.dataset.layout, overflow: document.documentElement.scrollWidth > innerWidth, topbar: box(".topbar"), header: box(".conversation-header"), chat: box("#conversation-scroll"), messages: box("#message-list"), composer: box("#composer-form"), prompt: box("#prompt-input"), send: box("#send-button")};
  });
  layoutMeasurements.push({label, ...value});
  return value;
};
const clickBackdrop = async (selector, tab = page) => {
  const box = await tab.locator(selector).boundingBox(), viewport = tab.viewportSize();
  if (box.x > 2) await tab.mouse.click(1, Math.min(viewport.height - 1, box.y + 20));
  else if (box.x + box.width < viewport.width - 2) await tab.mouse.click(viewport.width - 1, Math.min(viewport.height - 1, box.y + 20));
  else if (box.y > 2) await tab.mouse.click(viewport.width - 1, 1);
  else throw new Error("This fixture viewport leaves no dialog backdrop to click");
};
const resizeViewport = async (tab, width, height) => {
  await tab.setViewportSize({width, height});
  await tab.waitForFunction(() => document.body.dataset.layout === (matchMedia("(max-width: 1024px), (max-width: 1366px) and (pointer: coarse)").matches ? "compact" : "wide"));
  await tab.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
};
try {
  await page.goto(base + "/login");
  check(await page.locator("html").getAttribute("data-theme") === "dark" && await page.locator("[data-theme-select]").inputValue() === "system", "initial system theme follows the browser colour scheme");
  const darkLoginBackground = await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor);
  await page.selectOption("[data-theme-select]", "light");
  await waitTheme("light");
  check(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor) !== darkLoginBackground, "light mode changes the rendered login background");
  await page.selectOption("[data-language-select]", "de");
  await waitLanguage("de");
  check(await page.locator("#signin-title").textContent() === "Anmelden", "login labels switch to German");
  await page.reload();
  check(await page.locator("[data-language-select]").inputValue() === "de" && await page.locator("html").getAttribute("lang") === "de", "German preference persists on login reload");
  check(await page.locator("[data-theme-select]").inputValue() === "light" && await page.locator("html").getAttribute("data-theme") === "light", "light preference persists on login reload");
  await page.screenshot({path: join(screenshotDir, "login-light-de.png")});
  await page.fill("#username", "reviewer");
  await page.fill("#password", "browser-fixture-password");
  await page.click('form[method="post"] button[type="submit"]');
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  check(await page.locator("[data-language-select]").inputValue() === "de" && await page.locator("[data-theme-select]").inputValue() === "light", "login preferences carry into the workspace");
  await page.reload();
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  check(await page.locator("html").getAttribute("lang") === "de" && await page.locator("html").getAttribute("data-theme") === "light", "workspace reload retains appearance and language");
  await page.selectOption("[data-language-select]", "en");
  await waitLanguage("en");
  await page.selectOption("[data-theme-select]", "dark");
  await waitTheme("dark");
  await page.selectOption("#device-select", {label: "Windows workstation"});
  await page.waitForSelector("#session-list .session-item");
  check(await page.locator("#session-list .session-item").count() === 2 && await page.locator("#session-count").textContent() === "2" && await page.locator("#session-list .session-item").filter({hasText: "Unteraufgabe"}).count() === 0, "only main conversations appear in the sidebar and count");
  check(Boolean((await fixture()).devices["Windows workstation"].sessions.ses_child), "hiding a child conversation preserves its original OpenCode record");
  await openSession();
  await waitEnabled("#model-select");
  const expandedChatWidth = (await page.locator("#conversation-scroll").boundingBox()).width;
  await page.click("#sidebar-toggle");
  check(await page.locator("#workspace-sidebar").isHidden() && (await page.locator("#conversation-scroll").boundingBox()).width > expandedChatWidth + 150, "desktop sidebar can collapse to give the conversation more width");
  await page.reload();
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  check(await page.locator("body").evaluate(el => el.classList.contains("sidebar-collapsed")) && await page.locator("#workspace-sidebar").isHidden(), "desktop sidebar preference survives a workspace reload");
  await selectDevice("Windows workstation");
  await openSession();
  await waitEnabled("#model-select");
  check(await page.locator(".markdown-body h2").filter({hasText: "Aktueller Stand"}).count() === 1, "Markdown headings render");
  check(await page.locator(".markdown-body strong").count() >= 3, "emphasis renders");
  check(await page.locator(".markdown-table-wrap table").count() === 1, "table renders");
  check(await page.locator(".chat-turn-assistant").count() === 1, "assistant records grouped");
  check(await page.locator(".chat-activity").count() >= 1, "activity summary present");
  check(await page.locator(".chat-activity[open]").count() === 0, "activity collapsed initially");
  check(await page.locator("#model-select").inputValue() === '["local-provider","chat-fast",""]', "current model selected");
  check((await page.locator(".chat-model").allTextContents()).some(t => t.includes("chat-fast")), "historical model visible");
  const metricValues = () => page.locator(".chat-metrics > .chat-metric").allTextContents();
  check(JSON.stringify(await metricValues()) === JSON.stringify(["92 output tokens", "38 reasoning tokens", "21.7 tokens/s"]), "grouped usage and duration-weighted provider speed are exact");
  await page.locator(".chat-metrics-steps > summary").click();
  check((await page.locator('.chat-metrics-step[data-message-id="msg_think"]').textContent()).includes("12 output tokens") && (await page.locator('.chat-metrics-step[data-message-id="msg_think"]').textContent()).includes("15 tokens/s"), "first actual model response retains original ID and reported measurements");
  check((await page.locator('.chat-metrics-step[data-message-id="msg_answer"]').textContent()).includes("80 output tokens") && (await page.locator('.chat-metrics-step[data-message-id="msg_answer"]').textContent()).includes("25 tokens/s"), "final actual model response has its own token count and speed");
  check((await page.locator(".chat-metrics > .chat-metric").last().getAttribute("title")).includes("excludes first-token waiting and tool execution"), "rate explains the actual measured provider interval");
  await page.locator(".chat-turn-body > .markdown-body .markdown-copy").click();
  check((await page.evaluate(() => navigator.clipboard.readText())).includes("minicodebridge-agent.exe connect"), "code copy works in real browser");
  await page.locator("#conversation-scroll").evaluate(el => {el.scrollTop = 0;});
  await page.screenshot({path: join(screenshotDir, "workspace-desktop.png")});
  await page.screenshot({path: join(screenshotDir, "workspace-dark-en-desktop.png")});
  await page.locator(".chat-metrics").scrollIntoViewIfNeeded();
  await page.screenshot({path: join(screenshotDir, "workspace-dark-en-metrics.png")});
  await page.locator(".chat-activity-summary").first().click();
  await page.locator(".chat-detail-summary").first().click();
  await mutateFixture({revision: true});
  await page.click("#refresh-chat-button");
  await page.waitForTimeout(300);
  check(await page.locator(".chat-activity[open]").count() === 1, "poll retains activity open");
  check(await page.locator(".chat-detail[open]").count() === 1, "poll retains nested detail open");
  await page.fill("#prompt-input", "Mein Entwurf bleibt bestehen.");
  await page.selectOption("#model-select", '["local-provider","chat-deep",""]');
  await waitText("#model-status", "Session model · Reasoning model");
  await waitEnabled("#model-select");
  let state = await fixture();
  check(state.devices["Windows workstation"].sessions.ses_primary.model.id === "chat-deep", "model saved upstream");
  check(state.records.filter(r => r.method === "POST" && r.path.endsWith("/model")).length === 1, "exactly one model mutation");
  check(await page.inputValue("#prompt-input") === "Mein Entwurf bleibt bestehen.", "model change preserves draft");
  await clickAction("#rename-session-button");
  check(await page.inputValue("#rename-input") === "MiniCodeBridge · Überblick", "rename prefilled");
  await page.click("#rename-cancel");
  check((await fixture()).records.filter(r => r.method === "PATCH").length === 0, "cancel rename makes no mutation");
  await clickAction("#rename-session-button");
  await page.fill("#rename-input", "Umbenannt <svg onload=alert(1)> ✓");
  await page.click("#rename-submit");
  await page.waitForSelector("#rename-dialog:not([open])", {state: "attached"});
  await waitText("#conversation-title", "Umbenannt");
  check(await page.locator("#conversation-title svg").count() === 0, "session title remains literal text");
  check((await fixture()).devices["Windows workstation"].sessions.ses_primary.title === "Umbenannt <svg onload=alert(1)> ✓", "rename persisted exact Unicode");
  await clickAction("#delete-session-button");
  check((await page.locator("#confirm-description").textContent()).includes("child conversations"), "delete confirms recursive impact");
  await page.click("#confirm-cancel");
  check((await fixture()).records.filter(r => r.method === "DELETE").length === 0, "cancel delete makes no mutation");
  await mutateFixture({fail: "POST"});
  await page.selectOption("#model-select", '["local-provider","chat-fast",""]');
  await waitText("#model-status", "Session model · Reasoning model");
  await waitEnabled("#model-select");
  check(await page.inputValue("#model-select") === '["local-provider","chat-deep",""]', "unknown model result restores confirmed choice");
  check((await fixture()).records.filter(r => r.method === "POST" && r.path.endsWith("/model")).length === 2, "unknown mutation not replayed");
  await mutateFixture({postMode: "accepted"});
  await page.selectOption("#model-select", '["local-provider","chat-fast",""]');
  await waitEnabled("#model-select");
  await waitText("#model-status", "Session model · Fast model");
  check(await page.inputValue("#model-select") === '["local-provider","chat-fast",""]', "lost accepted response reconciles actual model");
  check((await fixture()).records.filter(r => r.method === "POST" && r.path.endsWith("/model")).length === 3, "accepted mutation not replayed");
  await mutateFixture({postMode: "unconfirmed"});
  await page.selectOption("#model-select", '["local-provider","chat-deep",""]');
  await waitText("#model-status", "could not be confirmed");
  check(await page.locator("#send-button").isDisabled(), "unresolved model outcome blocks next prompt");
  check(await page.locator("#model-status").isVisible(), "an unresolved model warning remains visible in the compact composer");
  check(await page.locator("#model-select option:checked").textContent() === "Model not confirmed", "unknown outcome does not display stale model");
  check((await fixture()).records.filter(r => r.method === "POST" && r.path.endsWith("/model")).length === 4, "failed reconciliation still no replay");
  await mutateFixture({failDetail: false});
  await page.click("#refresh-chat-button");
  await waitText("#model-status", "Session model · Reasoning model");
  check(!await page.locator("#send-button").isDisabled(), "authoritative refresh unblocks sending");
  await mutateFixture({failCatalog: true});
  await page.locator("#session-list .session-item").filter({hasText: "Zweite Unterhaltung"}).click();
  await waitText("#model-status", "Could not load models");
  check(await page.locator("#model-select").isDisabled(), "failed other-worktree catalog cannot reuse old choices");
  check(await page.locator('#model-select option[value*=chat-deep]').count() === 0, "previous worktree models not offered");
  await mutateFixture({failCatalog: false});
  await page.click("#model-refresh");
  await waitEnabled("#model-select");
  check(await page.locator('#model-select option[value*=worktree-model]').count() === 1, "catalog follows session worktree");
  check((await fixture()).records.some(r => r.path.startsWith("/api/model?") && decodeURIComponent(r.path).includes("-worktree")), "catalog request uses session directory");
  await openSession("Umbenannt");
  await waitText("#model-status", "Session model · Reasoning model");
  check(await page.inputValue("#prompt-input") === "Mein Entwurf bleibt bestehen.", "session switch retains draft");
  await page.click("#model-refresh");
  await waitEnabled("#model-select");

  // Preferences update the live conversation without resetting its local UI.
  if (!await page.locator(".chat-activity").first().evaluate(el => el.open)) await page.locator(".chat-activity-summary").first().click();
  if (!await page.locator(".chat-detail").first().evaluate(el => el.open)) await page.locator(".chat-detail-summary").first().click();
  if (!await page.locator(".chat-metrics-steps").evaluate(el => el.open)) await page.locator(".chat-metrics-steps > summary").click();
  const rawChatSelector = ".markdown-body h2, .markdown-body p, .markdown-body li, .markdown-body table, .markdown-code pre";
  const rawChatBeforeLanguage = await page.locator(rawChatSelector).allTextContents();
  const englishSessionDate = await page.locator(".session-item.active [data-date-value]").textContent();
  const selectedModelBeforeLanguage = await page.inputValue("#model-select");
  const darkPanelBackground = await page.locator(".conversation-panel").evaluate(el => getComputedStyle(el).backgroundColor);
  await page.selectOption("[data-theme-select]", "system");
  await page.emulateMedia({colorScheme: "light"});
  await waitTheme("light");
  check(await page.locator("[data-theme-select]").inputValue() === "system", "system appearance follows light media without changing the saved choice");
  await page.emulateMedia({colorScheme: "dark"});
  await waitTheme("dark");
  check(await page.locator("html").getAttribute("data-theme") === "dark", "system appearance follows live dark media changes");
  await page.selectOption("[data-theme-select]", "light");
  await waitTheme("light");
  check(await page.locator(".conversation-panel").evaluate(el => getComputedStyle(el).backgroundColor) !== darkPanelBackground, "light theme changes rendered conversation colours");
  await page.selectOption("[data-language-select]", "de");
  await waitLanguage("de");
  check((await page.locator("#send-button").textContent()).includes("Nachricht senden") && await page.locator("#rename-session-button").textContent() === "Umbenennen", "workspace actions switch to German");
  check(JSON.stringify(await metricValues()) === JSON.stringify(["92 Ausgabetokens", "38 Reasoning-Tokens", "21,7 Tokens/s"]), "German metrics localize labels and decimal separators");
  check(await page.locator(".chat-metrics-steps > summary").textContent() === "2 Modellantworten", "model response details are localized");
  check(await page.locator(".chat-turn-body > .markdown-body .markdown-copy").getAttribute("aria-label") === "Code kopieren", "Markdown controls are localized accessibly");
  const germanDate = await page.locator(".session-item.active [data-date-value]").textContent();
  const expectedGermanDate = await page.evaluate(() => new Date(1796633400000).toLocaleDateString("de-DE", {month: "short", day: "numeric"}));
  check(germanDate === expectedGermanDate && germanDate !== englishSessionDate, "session dates reformat for the selected language");
  check(JSON.stringify(await page.locator(rawChatSelector).allTextContents()) === JSON.stringify(rawChatBeforeLanguage), "language switching preserves untranslated original chat and code");
  check(await page.inputValue("#model-select") === selectedModelBeforeLanguage && (await page.locator("#model-status").textContent()).includes("Reasoning model"), "language switching preserves model identifiers and the original model name");
  check(await page.inputValue("#prompt-input") === "Mein Entwurf bleibt bestehen." && (await page.locator(".session-item.active .session-title").textContent()).startsWith("Umbenannt <svg"), "language switching preserves draft and selected conversation");
  check(await page.locator(".chat-activity[open]").count() === 1 && await page.locator(".chat-detail[open]").count() === 1 && await page.locator(".chat-metrics-steps[open]").count() === 1, "language switching preserves nested activity and measurement disclosures");
  await page.locator("#conversation-scroll").evaluate(el => {el.scrollTop = 0;});
  await page.screenshot({path: join(screenshotDir, "workspace-light-de-desktop.png")});
  await page.locator(".chat-metrics").scrollIntoViewIfNeeded();
  await page.screenshot({path: join(screenshotDir, "workspace-light-de-metrics.png")});
  for (const width of [390, 320]) {
    await page.setViewportSize({width, height: 844});
    await page.locator(".chat-metrics").scrollIntoViewIfNeeded();
    await page.screenshot({path: join(screenshotDir, "workspace-light-de-mobile-" + width + ".png")});
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "German light-mode document fits the " + width + "px viewport");
    const composerButton = await page.locator("#send-button").boundingBox();
    check(composerButton && composerButton.x >= 0 && composerButton.x + composerButton.width <= width && composerButton.y + composerButton.height <= 844, "German send button remains reachable at " + width + "px");
    await openNavigation();
    check(await page.locator("[data-language-select]").isVisible() && await page.locator("[data-theme-select]").isVisible(), "display preferences remain available from the menu at " + width + "px");
    await closeNavigation();
  }
  await page.setViewportSize({width: 1440, height: 1100});
  await page.selectOption("[data-language-select]", "en");
  await waitLanguage("en");
  await page.selectOption("[data-theme-select]", "dark");
  await waitTheme("dark");
  check((await metricValues()).includes("21.7 tokens/s") && await page.locator(".session-item.active [data-date-value]").textContent() === englishSessionDate, "English number and date formatting are restored");

  // The download must read all authoritative pages, not serialize visible rows.
  check(await page.locator('[data-message-id^="msg_archive_"]').count() === 0, "older export history is not present in the cached visible transcript");
  await mutateFixture({long_history: true});
  const recordsBeforeExport = (await fixture()).records.length;
  const downloadEvent = page.waitForEvent("download");
  await clickAction("#export-session-button");
  const download = await downloadEvent;
  const exportedText = await readFile(await download.path(), "utf8");
  const exported = JSON.parse(exportedText);
  await waitText("#workspace-notice", "Conversation exported: 60 messages.");
  check(download.suggestedFilename().startsWith("minicodebridge-ses_primary-") && download.suggestedFilename().endsWith(".json"), "completed chat downloads as an identified JSON file");
  check(exported.format === "minicodebridge.conversation" && exported.schema_version === 1, "JSON export has an explicit versioned format");
  const expectedMessageIDs = [...Array.from({length: 56}, (_, index) => "msg_archive_" + String(index).padStart(3, "0")), "msg_user", "msg_think", "msg_answer", "msg_idle"];
  check(JSON.stringify(exported.messages.map(item => item.id)) === JSON.stringify(expectedMessageIDs), "JSON contains every original message ID in chronological order across pages");
  check(exported.snapshot.all_message_pages_collected === true && exported.snapshot.message_count === 60 && exported.snapshot.page_count === 2, "download metadata confirms all sixty records and both pages");
  check(exported.snapshot.scope === "selected-session" && exported.snapshot.descendant_sessions_included === false && exported.snapshot.consistency === "best-effort", "download states its session and live-snapshot scope");
  check(exported.source.project.id === "project-demo" && exported.source.project.canonical === "K:\\Projects\\MiniCodeBridge" && exported.source.device.name === "Windows workstation", "download includes original project and selected computer metadata");
  check(exported.session.id === "ses_primary" && exported.session.title === "Umbenannt <svg onload=alert(1)> ✓" && exported.session.model.id === "chat-deep" && exported.session_at_start.id === "ses_primary", "download retains exact original session metadata at both read boundaries");
  const exportedThink = exported.messages.find(item => item.id === "msg_think");
  const exportedAnswer = exported.messages.find(item => item.id === "msg_answer");
  check(exportedThink.content.find(part => part.id === "part_think").text === "Ich prüfe die Änderungen **Schritt für Schritt**." && exportedThink.content.find(part => part.id === "part_tool").state.input.command === "git status", "download retains raw reasoning and complete tool data");
  check(exportedThink.tokens.output === 12 && exportedThink.tokens.reasoning === 18 && exportedThink.tokens.cache.read === 400 && exportedThink.time.streamed - exportedThink.time.firstToken === 2000 && exportedAnswer.tokens.output === 80 && exportedAnswer.time.streamed - exportedAnswer.time.firstToken === 4000, "download retains exact token, cache and provider timing fields");
  check(exported.messages[0].content[0].text === "Unveränderter Archivtext 0: äöü ✓" && exportedAnswer.content[0].text.includes("```powershell"), "download retains Unicode and source Markdown instead of rendered HTML");
  check(Object.keys(exported.source.device).sort().join(",") === "connector_version,id,name,platform" && !/"(?:csrf_token|token_hash|password_hash|agent_token|device_token|authorization)"/i.test(exportedText), "export metadata adds no browser or connector credential fields");
  state = await fixture();
  const exportReads = state.records.slice(recordsBeforeExport);
  check(exportReads.every(record => record.method === "GET") && exportReads.some(record => record.path.includes("cursor=history-50")) && exportReads.filter(record => record.path === "/api/session/ses_primary").length >= 2, "complete export uses scoped source reads and follows the pagination cursor");
  check(await page.inputValue("#prompt-input") === "Mein Entwurf bleibt bestehen.", "JSON download preserves the unsent draft");

  await mutateFixture({failHistoryPage: true});
  await clickAction("#export-session-button");
  await waitText("#workspace-notice", "History page unavailable");
  await waitText("#export-session-button", "Export JSON");
  check(downloads.length === 1 && await page.locator("#workspace-notice").evaluate(el => el.classList.contains("notice-error")), "a failed second page never downloads a partial conversation");
  await mutateFixture({failHistoryPage: false, holdHistoryPage: true});
  const pendingHistory = page.waitForRequest(request => request.url().startsWith(base + "/api/devices/") && request.postDataJSON()?.path?.includes("cursor=history-50"));
  await clickAction("#export-session-button");
  await pendingHistory;
  await waitText("#export-session-button", "Cancel export");
  await clickAction("#export-session-button");
  await mutateFixture({holdHistoryPage: false});
  await waitText("#workspace-notice", "Export cancelled.");
  await waitText("#export-session-button", "Export JSON");
  check(downloads.length === 1, "cancelling while an older page is pending produces no partial download");
  check(await page.inputValue("#prompt-input") === "Mein Entwurf bleibt bestehen.", "failed and cancelled downloads preserve the unsent draft");
  await mutateFixture({long_history: false});
  await page.click("#refresh-chat-button");
  await page.waitForFunction(() => document.querySelectorAll(".chat-turn-assistant").length === 1);

  await page.setViewportSize({width: 390, height: 844});
  await page.locator("#conversation-scroll").evaluate(el => {el.scrollTop = 0;});
  await page.screenshot({path: join(screenshotDir, "workspace-mobile.png")});
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "mobile document has no horizontal overflow");
  const send = await page.locator("#send-button").boundingBox();
  check(send.x >= 0 && send.x + send.width <= 390 && send.y + send.height <= 844, "mobile send button within viewport");
  await page.setViewportSize({width: 1440, height: 1100});
  await clickAction("#delete-session-button");
  await page.click("#confirm-accept");
  await waitText("#empty-title", "Conversation deleted");
  state = await fixture();
  check(!state.devices["Windows workstation"].sessions.ses_primary && !state.devices["Windows workstation"].sessions.ses_child, "confirmed deletion removes session and child");
  check(Boolean(state.devices["Windows workstation"].sessions.ses_other), "unrelated session remains");
  check(state.records.filter(r => r.method === "DELETE").length === 1, "exactly one delete mutation");
  check(await page.locator("#session-list .session-item").count() === 1, "sidebar reflects deletion");
  await page.selectOption("#device-select", {label: "Older connector"});
  await page.waitForSelector("#session-list .session-item");
  await openSession();
  await waitText("#model-status", "Update this computer");
  check(await page.locator("#model-select").isDisabled() && await page.locator("#delete-session-button").isDisabled(), "legacy connector actions disabled with update hint");
  await page.waitForSelector(".markdown-body h2");
  check(await page.locator(".markdown-body h2").count() > 0, "legacy connector can read Markdown");
  await page.selectOption("#device-select", {label: "Linux legacy API"});
  await page.waitForSelector("#session-list .session-item");
  await openSession();
  await waitEnabled("#model-select");
  check((await metricValues()).includes("92 output tokens") && (await metricValues()).includes("Avg 21.7 tokens/s"), "legacy info usage renders with an explicitly averaged full-response rate");
  check((await page.locator(".chat-metrics > .chat-metric").last().getAttribute("title")).includes("includes waiting and tool execution"), "legacy speed explains the limits of completed-minus-created timing");
  await page.selectOption("#model-select", '["local-provider","chat-deep",""]');
  await waitText("#model-status", "Selected for your next message");
  await page.fill("#prompt-input", "Test prompt");
  await page.click("#send-button");
  await page.waitForFunction(() => document.querySelector("#prompt-input").value === "");
  state = await fixture();
  const v1prompt = state.records.find(r => r.path.includes("/prompt_async"));
  check(v1prompt?.body.model.providerID === "local-provider" && v1prompt.body.model.modelID === "chat-deep", "v1 selected model included in next prompt");
  check(v1prompt.path.includes("directory="), "v1 mutation directory scoped");

  // Statistics use aggregates from these real bridge requests, never user chats.
  check(await page.locator("#statistics-nav").isVisible() && await page.locator("#server-statistics").isHidden(), "ordinary users can open their computer statistics while administrator aggregates stay hidden");
  check((await context.request.get(base + "/api/admin/statistics?days=30")).status() === 403, "ordinary users cannot access the statistics API directly");
  const adminContext = await browser.newContext({viewport: {width: 1440, height: 1100}, locale: "en-GB", timezoneId: "Europe/Berlin", colorScheme: "light"});
  adminPage = await adminContext.newPage();
  adminPage.setDefaultTimeout(7000);
  adminPage.on("pageerror", error => errors.push("statistics: " + error.message));
  adminPage.on("request", request => {if (!request.url().startsWith(base)) external.push(request.url());});
  await adminPage.goto(base + "/login");
  await adminPage.fill("#username", "administrator");
  await adminPage.fill("#password", "browser-fixture-admin-password");
  await adminPage.click('form[method="post"] button[type="submit"]');
  await adminPage.waitForSelector("#statistics-nav:not([hidden])");
  const firstStatisticsResponse = adminPage.waitForResponse(response => response.url().endsWith("/api/admin/statistics?days=30"));
  await adminPage.click("#statistics-nav");
  const firstStatistics = await firstStatisticsResponse;
  check(firstStatistics.status() === 200, "an authenticated administrator can read server statistics");
  const statistics = await firstStatistics.json();
  await adminPage.waitForSelector("#view-statistics:not([hidden]) #statistics-content:not([hidden])");
  check(await adminPage.evaluate(() => {
    const server = document.getElementById("server-statistics"), history = document.getElementById("monitoring-history");
    const a = server.getBoundingClientRect(), b = history.getBoundingClientRect();
    return server.parentElement === history.parentElement && a.bottom <= b.top + 1
      && Math.abs(a.x - b.x) <= 1 && Math.abs(a.width - b.width) <= 1 && b.width <= 1201;
  }), "computer history follows administrator statistics at the same bounded content width");
  check(statistics.inventory.users_total === 2 && statistics.inventory.users_admin === 1 && statistics.inventory.devices_total === 3 && statistics.inventory.devices_online === 3, "statistics report the real account and connected-device inventory");
  check(statistics.period.http_requests > 0 && statistics.period.relay_requests > 0 && statistics.period.http_received_bytes > 0 && statistics.period.http_sent_bytes > 0, "statistics contain observed HTTP and relay activity with actual payload volume");
  check(statistics.period.observed_messages >= 60 && statistics.period.observed_assistant_messages >= 2 && statistics.period.prompts_accepted === 1, "statistics include observed source identities and the accepted web prompt");
  check(statistics.period.exports === 1 && statistics.period.export_messages === 60 && statistics.period.export_pages === 2 && statistics.period.export_bytes === Buffer.byteLength(exportedText, "utf8"), "only the successful complete JSON download is counted with its exact byte and record totals");
  check(statistics.timezone === "UTC" && statistics.daily.length === 30 && statistics.capture.degraded === false, "statistics identify UTC daily boundaries and healthy capture");
  check(!JSON.stringify(statistics).includes("msg_think") && !JSON.stringify(statistics).includes("Unveränderter Archivtext") && !JSON.stringify(statistics).includes("browser-fixture-password"), "statistics expose aggregates without source chat, original message identifiers or credentials");
  check(await adminPage.locator("#statistics-messages").textContent() === statistics.period.observed_messages.toLocaleString("en-GB") && await adminPage.locator("#statistics-exports").textContent() === "1", "statistic cards display the server's measured totals");
  check((await adminPage.locator("#statistics-downloads, #statistics-uploads").allTextContents()).every(value => /^\d[\d,. ]* (?:B|KiB|MiB|GiB)$/.test(value) && !value.startsWith("0 ")), "transfer cards render measured volume with explicit byte units");
  check(await adminPage.locator("#statistics-online").textContent() === "3" && await adminPage.locator("#statistics-prompts").textContent() === "1", "statistics display connected computers and accepted prompts");
  const portalSegments = statistics.daily.filter(day => day.http_sent_bytes > 0).length + statistics.daily.filter(day => day.http_received_bytes > 0).length;
  check(await adminPage.locator('#statistics-chart svg[role="img"]').count() === 1 && portalSegments >= 2 && await adminPage.locator("#statistics-chart rect.portal-segment").count() === portalSegments, "daily transfer chart renders accessible function-stacked transfer bars");
  check(await adminPage.locator("#statistics-channels tr").count() === 2 && await adminPage.locator("#statistics-daily tr").count() === 30, "exact channel and daily tables accompany the chart");
  await adminPage.selectOption("[data-theme-select]", "dark");
  await adminPage.locator("#statistics-title").scrollIntoViewIfNeeded();
  await adminPage.screenshot({path: join(screenshotDir, "statistics-dark-en-desktop.png")});
  for (const days of [7, 90]) {
    const changedPeriodResponse = adminPage.waitForResponse(response => response.url().endsWith("/api/admin/statistics?days=" + days));
    await adminPage.selectOption("#statistics-days", String(days));
    const changedPeriod = await (await changedPeriodResponse).json();
    await adminPage.waitForFunction(days => document.querySelectorAll("#statistics-daily tr").length === days, days);
    const portalSegments = changedPeriod.daily.filter(day => day.http_sent_bytes > 0).length + changedPeriod.daily.filter(day => day.http_received_bytes > 0).length;
    check(changedPeriod.days === days && changedPeriod.daily.length === days && await adminPage.locator("#statistics-chart rect.portal-segment").count() === portalSegments, "statistics filter loads and renders the selected " + days + "-day period");
  }
  const refreshedStatistics = adminPage.waitForResponse(response => response.url().endsWith("/api/admin/statistics?days=90"));
  await adminPage.click("#statistics-refresh");
  check((await refreshedStatistics).status() === 200, "statistics can refresh the current period explicitly");
  await adminPage.waitForSelector('#view-statistics:not([aria-busy="true"])');
  await adminPage.locator(".statistics-daily > summary").click();
  const originalCount = await adminPage.locator("#statistics-messages").textContent();
  await adminPage.selectOption("[data-language-select]", "de");
  await adminPage.waitForFunction(() => document.documentElement.lang === "de");
  await adminPage.selectOption("[data-theme-select]", "light");
  check(await adminPage.locator("#statistics-title").textContent() === "Statistik" && await adminPage.locator("#statistics-days").inputValue() === "90", "statistics translate live while retaining the selected period");
  check(await adminPage.locator(".statistics-daily[open]").count() === 1 && await adminPage.locator("#statistics-messages").textContent() === originalCount, "statistics retain disclosure state and data when changing language");
  await adminPage.screenshot({path: join(screenshotDir, "statistics-light-de-details.png")});
  await adminPage.locator("#statistics-title").scrollIntoViewIfNeeded();
  await adminPage.screenshot({path: join(screenshotDir, "statistics-light-de-desktop.png")});
  await adminPage.setViewportSize({width: 320, height: 844});
  check(await adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "administrator navigation and statistics fit a 320px document");
  await adminPage.locator("#statistics-refresh").scrollIntoViewIfNeeded();
  const statsRefresh = await adminPage.locator("#statistics-refresh").boundingBox();
  check(statsRefresh && statsRefresh.x >= 0 && statsRefresh.x + statsRefresh.width <= 320, "narrow statistics filters and refresh remain reachable");
  await adminPage.screenshot({path: join(screenshotDir, "statistics-light-de-mobile-320.png")});
  await adminPage.locator("#statistics-chart").scrollIntoViewIfNeeded();
  check(await adminPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "responsive statistics chart and internally scrolling tables do not overflow the document");
  await adminPage.screenshot({path: join(screenshotDir, "statistics-light-de-chart-320.png")});

  // Rich activity is added after the exact export/statistics assertions above.
  // All source text below is invented fixture data, including the native shapes.
  await page.bringToFront();
  await page.setViewportSize({width: 1440, height: 1100});
  await mutateFixture({rich_activity: true});
  const rich = (await fixture()).rich_fixture;
  await page.selectOption("#device-select", {label: "Windows workstation"});
  await openSession("Rich activity fixture");
  const background = page.locator('.chat-background[data-message-id="rich_background"]');
  await background.waitFor({state: "attached"});
  check(await background.evaluate(el => !el.open && !el.closest(".chat-turn-user")), "native synthetic background results are collapsed activity, never authored user messages");
  const backgroundSummary = background.locator(":scope > summary");
  check((await backgroundSummary.textContent()).includes("Process finished") && (await backgroundSummary.textContent()).includes("Exit code 0") && (await backgroundSummary.textContent()).includes("5 compilations reported as failed"), "exit zero and five reported compile failures are distinguished in the visible summary");
  check(await page.locator(".chat-turn-automation").count() === 1 && await page.locator(".chat-turn-automation .chat-turn-role").textContent() === "Automated task", "automation metadata marks the task as automated");
  check(await page.locator(".chat-automation-instructions[open]").count() === 0 && await page.locator(".chat-context-detail").count() === 3 && await page.locator(".chat-context-detail[open]").count() === 0, "automation instructions and compaction/system/idle context begin collapsed");
  const openRichDetail = async detail => {
    const activity = detail.locator('xpath=ancestor::details[contains(@class,"chat-activity")][1]');
    if (!await activity.evaluate(el => el.open)) await activity.locator(":scope > summary").click();
    if (!await detail.evaluate(el => el.open)) await detail.locator(":scope > summary").click();
  };
  const launch = page.locator('.chat-detail[data-message-id="rich_launch"]');
  await openRichDetail(launch);
  check((await launch.locator(":scope > summary").textContent()).includes("Background result received"), "launch acknowledgement reports its correlated completion without claiming it is still running");
  await launch.getByRole("button", {name: "Show result", exact: true}).click();
  check(await background.evaluate(el => el.open), "the native launch link opens its exact later background result");
  check(await background.locator(".chat-result-table tbody tr").count() === 5 && await background.locator('.chat-result-table td[title="COMPILE_FAIL"]').count() === 5, "reported compilation failures form a five-row result table");
  const backgroundCommand = background.locator(":scope > .chat-background-content > [data-code-block]");
  await backgroundCommand.locator("[data-code-copy]").click();
  check(await page.evaluate(() => navigator.clipboard.readText()) === rich.command, "quoted multiline background commands copy exactly from original native input");
  const backgroundLogDetails = background.locator(".chat-background-log");
  await backgroundLogDetails.locator(":scope > summary").click();
  const backgroundLog = backgroundLogDetails.locator(":scope > .tool-log > [data-code-block]");
  const cleanOutput = rich.output.replace(/\u001b\[[0-9;]*m/g, "").replace(/\r\n?/g, "\n");
  check(await backgroundLog.locator("[data-code-scroll] code").textContent() === cleanOutput, "the full output survives terminal cleanup with every line and caret indentation");
  await backgroundLog.locator("[data-code-copy]").click();
  check(await page.evaluate(() => navigator.clipboard.readText()) === rich.output, "formatted log copying retains the full original ANSI and CRLF source");
  check(await page.locator("#message-list img, #message-list iframe, #message-list script, #message-list [onerror]").count() === 0, "HTML-like tool and background output remains inert without fetching assets");
  await backgroundCommand.locator("[data-code-wrap]").click();
  await backgroundLog.locator("[data-code-scroll]").evaluate(el => {el.scrollLeft = 96;});
  check(await backgroundLog.locator("[data-code-scroll]").evaluate(el => el.scrollLeft > 0), "long log lines use the code block's own horizontal scrolling");
  await backgroundCommand.locator("[data-code-wrap]").focus();
  const focusedCodeKey = await backgroundCommand.locator("[data-code-wrap]").getAttribute("data-view-key");
  const revision = (await fixture()).devices["Windows workstation"].revision + 1;
  await mutateFixture({revision: true});
  await page.evaluate(() => document.getElementById("refresh-chat-button").click());
  await page.waitForFunction(revision => document.querySelector('.chat-context-detail[data-message-id="rich_idle"]')?.textContent.includes('"revision": ' + revision), revision);
  check(await backgroundCommand.evaluate(el => el.classList.contains("code-wrap")) && await backgroundLogDetails.evaluate(el => el.open) && await background.evaluate(el => el.open), "polling retains code wrapping and nested background disclosures");
  check(await backgroundLog.locator("[data-code-scroll]").evaluate(el => el.scrollLeft > 0) && await page.evaluate(() => document.activeElement?.dataset.viewKey) === focusedCodeKey, "polling retains code scroll position and keyboard focus");
  const terminal = page.locator('.chat-detail[data-view-key*="rich_terminal"]');
  await openRichDetail(terminal);
  const terminalBlocks = terminal.locator('[data-tool-section="output"] .tool-output-block');
  check(await terminalBlocks.count() === 2 && await terminalBlocks.first().locator(".tool-log > [data-code-block] [data-code-scroll] code").textContent() === "example error\n    problem\n    ^\n", "native typed output blocks render ordered text with terminal whitespace");
  const jsonOutput = terminalBlocks.nth(1).locator(".tool-log > [data-code-block]");
  const jsonShown = await jsonOutput.locator("[data-code-scroll] code").textContent();
  check(jsonShown.includes("900719925474099312345") && (jsonShown.match(/"same"/g) || []).length === 2, "formatted JSON preserves large numeric tokens and duplicate source keys");
  check(await terminal.locator(".tool-notice-warning").count() === 1, "upstream output truncation stays explicit inside tool details");
  const write = page.locator('.chat-detail[data-view-key*="rich_write"]');
  await openRichDetail(write);
  await page.waitForFunction(() => document.querySelectorAll('.chat-detail[data-view-key*="rich_write"] [data-tool-section="content"] .token').length > 0);
  check(await write.locator('[data-tool-section="content"] [data-code-scroll] code').textContent() === 'print("fixture")\n', "file content receives local syntax highlighting without changing source text");
  const patch = page.locator('.chat-detail[data-view-key*="rich_patch"]');
  await openRichDetail(patch);
  check(await patch.locator(".tool-diff [data-code-scroll] code").textContent() === rich.patch, "supplied native file patches display their exact original diff");
  await patch.locator(".tool-diff [data-code-copy]").click();
  check(await page.evaluate(() => navigator.clipboard.readText()) === rich.patch, "the displayed diff copies exactly without reconstructing a patch");
  const execute = page.locator('.chat-detail[data-view-key*="rich_execute"]');
  await openRichDetail(execute);
  check(await execute.locator(".tool-table tbody tr").count() === 1, "nested native tool calls have an inspectable structured table");
  const unpaired = page.locator('.chat-background[data-message-id="rich_unpaired"]');
  await unpaired.locator(":scope > summary").click();
  check((await unpaired.textContent()).includes("could not be split reliably") && (await unpaired.locator(".tool-log > [data-code-block] [data-code-scroll] code").textContent()).startsWith('<background-result kind="shell"'), "an unpaired wrapper falls back to its complete literal original text");
  check((await page.locator('.chat-detail[data-message-id="rich_unknown"]').textContent()).includes("retained future field"), "unrecognized future parts remain inspectable");
  await backgroundSummary.scrollIntoViewIfNeeded();
  await page.screenshot({path: join(screenshotDir, "rich-activity-dark-en-desktop.png")});
  await page.selectOption("[data-language-select]", "de");
  await waitLanguage("de");
  await page.selectOption("[data-theme-select]", "light");
  await waitTheme("light");
  check(await backgroundCommand.evaluate(el => el.classList.contains("code-wrap")) && await backgroundLogDetails.evaluate(el => el.open) && await backgroundLog.locator("[data-code-scroll]").evaluate(el => el.scrollLeft > 0), "language changes retain wrapping, log scroll and disclosure state");
  check(await backgroundLog.locator("[data-code-scroll] code").textContent() === cleanOutput && (await backgroundSummary.textContent()).includes("5"), "localization preserves the complete source output and measured failure count");
  await backgroundSummary.scrollIntoViewIfNeeded();
  await page.screenshot({path: join(screenshotDir, "rich-activity-light-de-desktop.png")});
  await background.locator(":scope > .chat-background-content > .tool-raw > summary").click();
  await page.setViewportSize({width: 320, height: 844});
  await background.locator(".chat-result-table").scrollIntoViewIfNeeded();
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "expanded background tables, original records and code fit a 320px document");
  await page.screenshot({path: join(screenshotDir, "rich-activity-light-de-mobile-320.png")});
  await patch.locator(".tool-diff").scrollIntoViewIfNeeded();
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "expanded supplied diffs remain internally scrollable at 320px");
  await page.screenshot({path: join(screenshotDir, "rich-diff-light-de-mobile-320.png")});

  // Responsive checks use the same source records after exact usage assertions.
  const responsiveDraft = "Layout draft ✓";
  const responsiveModel = await page.inputValue("#model-select");
  const mutationsBeforeResponsive = (await fixture()).records.filter(record => record.method !== "GET").length;
  await page.click("#model-details-toggle");
  check(await page.locator("#model-status").isVisible() && await page.inputValue("#model-select") === responsiveModel, "model details can be shown without changing the selected model");
  await page.click("#model-details-toggle");
  check(await page.locator("#model-status").isHidden(), "routine model details collapse to release composer space");
  await page.fill("#prompt-input", responsiveDraft);
  await page.evaluate(() => {
    window.fixtureLayoutNodes = Object.fromEntries(["app-navigation", "workspace-sidebar", "device-select", "project-select", "session-list", "model-select", "prompt-input"].map(id => [id, document.getElementById(id)]));
  });
  for (const [width, height] of [[1366, 768], [1280, 720], [1366, 600]]) {
    await resizeViewport(page, width, height);
    await setPreference("[data-language-select]", width === 1280 ? "de" : "en");
    await setPreference("[data-theme-select]", width === 1280 ? "light" : "dark");
    const layout = await measureLayout(page, "laptop-" + width + "x" + height);
    check(layout.layout === "wide" && !layout.coarse && !layout.overflow, "fine-pointer laptop uses the wide layout without overflow at " + width + "x" + height);
    check(layout.topbar.height <= 60 && layout.header.height <= 64 && layout.composer.height <= 140 && layout.chat.height >= height * 0.58, "compact laptop chrome leaves most height to chat at " + width + "x" + height);
    check(layout.send.bottom <= height && layout.send.x >= 0 && layout.send.x + layout.send.width <= width, "laptop send control remains inside the available viewport at " + width + "x" + height);
    await backgroundSummary.scrollIntoViewIfNeeded();
    await page.screenshot({path: join(screenshotDir, "layout-laptop-" + width + "x" + height + ".png")});
  }
  check(await page.evaluate(() => Object.entries(window.fixtureLayoutNodes).every(([id, node]) => document.getElementById(id) === node && document.querySelectorAll("#" + id).length === 1)), "breakpoints move original controls without replacing or duplicating them");
  check(await page.inputValue("#prompt-input") === responsiveDraft && await page.inputValue("#model-select") === responsiveModel && await backgroundLog.locator("[data-code-scroll] code").textContent() === cleanOutput && await background.evaluate(el => el.open), "laptop resizes retain draft, model, full log source and disclosure state");

  const touchContext = await browser.newContext({storageState: await context.storageState(), viewport: {width: 390, height: 844}, hasTouch: true, locale: "en-GB", timezoneId: "Europe/Berlin", colorScheme: "light"});
  touchPage = await touchContext.newPage();
  touchPage.setDefaultTimeout(7000);
  touchPage.on("pageerror", error => errors.push("responsive: " + error.message));
  touchPage.on("request", request => {if (!request.url().startsWith(base) && !request.url().startsWith("blob:" + base)) external.push(request.url());});
  await touchPage.goto(base + "/");
  await touchPage.bringToFront();
  await touchPage.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  await selectDevice("Windows workstation", touchPage);
  await openSession("Rich activity fixture", touchPage);
  await setPreference("[data-language-select]", "de", touchPage);
  await setPreference("[data-theme-select]", "light", touchPage);
  await touchPage.fill("#prompt-input", responsiveDraft);
  const touchBackground = touchPage.locator('.chat-background[data-message-id="rich_background"]');
  await touchBackground.locator(":scope > summary").click();
  await touchBackground.locator(".chat-background-log > summary").click();
  await touchBackground.locator(":scope > .chat-background-content > .tool-raw > summary").click();
  const touchLog = touchBackground.locator(".chat-background-log > .tool-log > [data-code-block]");
  const touchPatch = touchPage.locator('.chat-detail[data-view-key*="rich_patch"]');
  await openRichDetail(touchPatch);
  for (const [width, height] of [[320, 568], [390, 844], [844, 390], [768, 1024], [1024, 768], [1280, 800]]) {
    await resizeViewport(touchPage, width, height);
    const layout = await measureLayout(touchPage, "touch-" + width + "x" + height);
    check(layout.coarse && layout.layout === "compact" && !layout.overflow && layout.chat.width >= width - 2, "touch device gives chat the full width without overflow at " + width + "x" + height);
    check(layout.topbar.height <= 52 && layout.header.height <= 60 && layout.composer.height <= 140 && layout.chat.height >= height * (height < 450 ? 0.4 : 0.5), "compact bars preserve useful chat height at " + width + "x" + height);
    check(layout.send.height >= 44 && layout.send.width >= 44 && layout.send.bottom <= height && layout.send.x >= 0 && layout.send.x + layout.send.width <= width, "send remains a reachable touch target at " + width + "x" + height);
    await touchBackground.locator(":scope > summary").scrollIntoViewIfNeeded();
    await touchPage.screenshot({path: join(screenshotDir, "layout-touch-" + width + "x" + height + ".png")});
  }
  check(await touchPage.inputValue("#prompt-input") === responsiveDraft && await touchPage.inputValue("#model-select") === responsiveModel && await touchLog.locator("[data-code-scroll] code").textContent() === cleanOutput && await touchPatch.locator(".tool-diff [data-code-scroll] code").textContent() === rich.patch, "phone, landscape and tablet changes preserve draft, model and complete log/diff content");

  await resizeViewport(touchPage, 390, 844);
  await openNavigation(touchPage);
  check(await touchPage.locator('#app-menu-dialog #app-navigation').count() === 1 && await touchPage.locator("[data-language-select]").isVisible() && await touchPage.locator("[data-theme-select]").isVisible() && await touchPage.locator("#account-button").isVisible() && await touchPage.locator("#logout-button").isVisible(), "compact navigation exposes the same preferences, account and sign-out controls");
  const focusState = () => touchPage.evaluate(() => ({tag: document.activeElement?.tagName, id: document.activeElement?.id, contained: document.getElementById("app-menu-dialog").contains(document.activeElement), focused: document.hasFocus()}));
  const focusTrace = [await focusState()];
  for (let index = 0; index < 12; index++) {
    await touchPage.keyboard.press("Tab");
    focusTrace.push(await focusState());
  }
  check(focusTrace.every(item => item.contained || (item.tag === "BODY" && !item.focused)), "native tab navigation never focuses an actionable background element: " + JSON.stringify(focusTrace));
  check(await touchPage.evaluate(() => {const prior = document.activeElement; document.getElementById("send-button").focus(); return document.activeElement === prior && document.getElementById("app-menu-dialog").matches(":modal");}), "native modality blocks direct focus on the background send control");
  await touchPage.keyboard.press("Escape");
  check(!await touchPage.locator("#app-menu-dialog").evaluate(el => el.open) && await touchPage.evaluate(() => document.activeElement?.id) === "app-menu-toggle", "Escape closes navigation and returns focus to its visible trigger");
  await openNavigation(touchPage);
  await clickBackdrop("#app-menu-dialog", touchPage);
  check(!await touchPage.locator("#app-menu-dialog").evaluate(el => el.open), "navigation closes when its native backdrop is clicked");
  await openNavigation(touchPage);
  await touchPage.click("#account-button");
  check(await touchPage.locator("#password-dialog").evaluate(el => el.open) && !await touchPage.locator("#app-menu-dialog").evaluate(el => el.open) && await touchPage.locator("dialog:modal").count() === 1, "opening account settings replaces the navigation modal without stacking dialogs");
  await touchPage.click("#password-cancel");
  check(await touchPage.evaluate(() => document.activeElement?.id) === "app-menu-toggle", "closing account settings restores a visible compact navigation control");

  await openConversations(touchPage);
  check(await touchPage.locator('#workspace-drawer #workspace-sidebar').count() === 1 && await touchPage.locator("#device-select").isVisible() && await touchPage.locator("#project-select").isVisible() && await touchPage.locator("#session-search").isVisible(), "conversation drawer contains the actual computer, project and session controls");
  await touchPage.screenshot({path: join(screenshotDir, "layout-conversation-drawer.png")});
  await clickBackdrop("#workspace-drawer", touchPage);
  check(!await touchPage.locator("#workspace-drawer").evaluate(el => el.open) && await touchPage.evaluate(() => document.activeElement?.id) === "sidebar-toggle", "conversation backdrop closes the drawer and restores its trigger");
  await openConversations(touchPage);
  await touchPage.locator("#session-list .session-item").filter({hasText: "Zweite Unterhaltung"}).click();
  await waitText("#conversation-title", "Zweite Unterhaltung", touchPage);
  check(!await touchPage.locator("#workspace-drawer").evaluate(el => el.open) && await touchPage.inputValue("#prompt-input") === "", "choosing another conversation closes the drawer and restores that conversation's draft");
  await openSession("Rich activity fixture", touchPage);
  check(!await touchPage.locator("#workspace-drawer").evaluate(el => el.open) && await touchPage.inputValue("#prompt-input") === responsiveDraft, "returning through the drawer preserves the original conversation draft");

  await clickAction("#rename-session-button", touchPage);
  check(await touchPage.locator("#rename-dialog").evaluate(el => el.open) && !await touchPage.locator("#conversation-actions-menu").evaluate(el => el.open), "compact conversation actions open the existing rename dialog and close their popover");
  await touchPage.click("#rename-cancel");
  check(await touchPage.evaluate(() => document.activeElement?.id) === "conversation-actions-toggle", "cancelling a conversation action restores the visible actions trigger");
  await touchPage.click("#conversation-actions-toggle");
  check(await touchPage.locator("#export-session-button").isVisible() && await touchPage.locator("#rename-session-button").isVisible() && await touchPage.locator("#delete-session-button").isVisible(), "export, rename and delete remain reachable in the compact actions menu");
  await touchPage.keyboard.press("Escape");
  check(!await touchPage.locator("#conversation-actions-menu").evaluate(el => el.open), "Escape closes the conversation actions menu");

  await openNavigation(touchPage);
  await resizeViewport(touchPage, 1440, 900);
  check(!await touchPage.locator("#app-menu-dialog").evaluate(el => el.open) && await touchPage.locator(".topbar #app-navigation").count() === 1 && await touchPage.locator("dialog:modal").count() === 0, "resizing an open navigation drawer to wide restores controls and clears modal state");
  await resizeViewport(touchPage, 390, 844);
  await openConversations(touchPage);
  await resizeViewport(touchPage, 1440, 900);
  check(!await touchPage.locator("#workspace-drawer").evaluate(el => el.open) && await touchPage.locator("#view-workspace #workspace-sidebar").count() === 1 && await touchPage.locator("dialog:modal").count() === 0, "resizing an open conversation drawer restores the sidebar without leaving the page inert");
  await resizeViewport(touchPage, 390, 844);
  const shortPromptHeight = (await touchPage.locator("#prompt-input").boundingBox()).height;
  await touchPage.fill("#prompt-input", Array.from({length: 20}, (_, index) => "Fixture draft line " + index).join("\n"));
  await touchPage.waitForFunction(height => document.getElementById("prompt-input").getBoundingClientRect().height > height + 20, shortPromptHeight);
  const longLayout = await measureLayout(touchPage, "touch-long-draft-390x844");
  check(longLayout.chat.height > 200 && longLayout.send.bottom <= 844 && await touchPage.locator("#prompt-input").evaluate(el => el.scrollHeight > el.clientHeight), "multiline drafts grow to a bounded editor with internal scrolling and a visible send button");
  await openConversations(touchPage);
  await touchPage.locator("#session-list .session-item").filter({hasText: "Zweite Unterhaltung"}).click();
  await waitText("#conversation-title", "Zweite Unterhaltung", touchPage);
  check(await touchPage.inputValue("#prompt-input") === "" && (await touchPage.locator("#prompt-input").boundingBox()).height <= shortPromptHeight + 2, "switching to an empty conversation resets the previous draft's enlarged editor");
  await openSession("Rich activity fixture", touchPage);
  await touchPage.waitForFunction(height => document.getElementById("prompt-input").getBoundingClientRect().height > height + 20, shortPromptHeight);
  check((await touchPage.inputValue("#prompt-input")).split("\n").length === 20, "restoring a multiline conversation draft also restores its bounded editor height");
  await touchPage.fill("#prompt-input", responsiveDraft);
  await touchPage.waitForFunction(height => document.getElementById("prompt-input").getBoundingClientRect().height <= height + 2, shortPromptHeight);
  check((await touchPage.locator("#prompt-input").boundingBox()).height <= shortPromptHeight + 2, "shortening a draft releases the textarea's extra height");
  await touchPage.locator("#prompt-input").focus();
  await resizeViewport(touchPage, 390, 420);
  const reducedLayout = await measureLayout(touchPage, "touch-reduced-height-390x420");
  check(reducedLayout.chat.height >= 100 && reducedLayout.send.bottom <= 420 && await touchPage.inputValue("#prompt-input") === responsiveDraft, "reducing the available viewport keeps focused input, draft and send control usable");
  check(await touchPage.locator("#prompt-input").evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16) && !/user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1(?:\D|$)/i.test(await touchPage.locator('meta[name="viewport"]').getAttribute("content")), "touch input uses readable type and the viewport does not disable browser zoom");
  check(await touchPage.locator("#send-button").evaluate(el => {const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));}), "the send target is not covered at a reduced available height");
  await touchPage.screenshot({path: join(screenshotDir, "layout-reduced-height-390x420.png")});

  // Isolated CSS measurement: these invented display strings are not API/source
  // records and are restored immediately after checking bounded error regions.
  const noticeStyle = await touchPage.evaluate(() => {
    const model = document.getElementById("model-status"), notice = document.getElementById("workspace-notice");
    const save = element => ({text: element.textContent, hidden: element.hidden, className: element.className, important: element.getAttribute("data-status-important")});
    const previous = {model: save(model), notice: save(notice)};
    const longModel = "Model fixture diagnostic: the selected provider could not be reached. ".repeat(80);
    const longNotice = "Bridge fixture diagnostic: retry only after reviewing the recorded outcome. ".repeat(80);
    model.textContent = longModel;
    model.classList.add("model-error");
    model.dataset.statusImportant = "true";
    model.hidden = false;
    notice.textContent = longNotice;
    notice.classList.add("notice-error");
    notice.hidden = false;
    const inspect = element => {element.focus(); element.scrollTop = 90; return {height: element.getBoundingClientRect().height, scrolls: element.scrollHeight > element.clientHeight && element.scrollTop > 0, focusable: document.activeElement === element, overflowY: getComputedStyle(element).overflowY};};
    return {previous, model: inspect(model), notice: inspect(notice), fullModel: model.textContent === longModel, fullNotice: notice.textContent === longNotice, sendBottom: document.getElementById("send-button").getBoundingClientRect().bottom, chatHeight: document.getElementById("conversation-scroll").getBoundingClientRect().height};
  });
  check(noticeStyle.fullModel && noticeStyle.fullNotice && noticeStyle.model.scrolls && noticeStyle.notice.scrolls && noticeStyle.model.focusable && noticeStyle.notice.focusable && noticeStyle.model.overflowY === "auto" && noticeStyle.notice.overflowY === "auto", "long model and workspace diagnostics retain all text in independently scrollable, focusable regions");
  check(noticeStyle.sendBottom <= 420 && noticeStyle.chatHeight > 0 && await touchPage.inputValue("#prompt-input") === responsiveDraft && await touchPage.inputValue("#model-select") === responsiveModel && await touchLog.locator("[data-code-scroll] code").textContent() === cleanOutput, "long diagnostic display leaves chat and send usable without changing draft, model or source content");
  await touchPage.screenshot({path: join(screenshotDir, "layout-long-notices-390x420.png")});
  await touchPage.evaluate(previous => {
    for (const [id, saved] of [["model-status", previous.model], ["workspace-notice", previous.notice]]) {
      const element = document.getElementById(id);
      element.textContent = saved.text;
      element.hidden = saved.hidden;
      element.className = saved.className;
      if (saved.important === null) element.removeAttribute("data-status-important"); else element.setAttribute("data-status-important", saved.important);
      element.scrollTop = 0;
    }
    document.getElementById("prompt-input").focus();
  }, noticeStyle.previous);

  await adminPage.bringToFront();
  await resizeViewport(adminPage, 320, 568);
  await openNavigation(adminPage);
  check(await adminPage.locator("#statistics-nav").isVisible() && await adminPage.locator("#admin-nav").isVisible() && await adminPage.locator("[data-theme-select]").isVisible(), "administrator statistics, user management and preferences are reachable in the phone menu");
  await adminPage.screenshot({path: join(screenshotDir, "layout-admin-menu-320x568.png")});
  await adminPage.click("#admin-nav");
  await adminPage.waitForSelector("#view-admin:not([hidden])");
  check(!await adminPage.locator("#app-menu-dialog").evaluate(el => el.open), "selecting user management closes the navigation drawer");
  await openNavigation(adminPage);
  await adminPage.click("#statistics-nav");
  await adminPage.waitForSelector("#view-statistics:not([hidden])");
  check(!await adminPage.locator("#app-menu-dialog").evaluate(el => el.open) && await adminPage.locator("dialog:modal").count() === 0, "statistics remain directly accessible after returning from another management view");
  check((await fixture()).records.filter(record => record.method !== "GET").length === mutationsBeforeResponsive, "responsive navigation and layout checks do not send prompts or mutate source conversations");

  // Rename/send identity regression runs after exact export and statistics
  // totals. This source fixture really appends accepted prompts to that session.
  // The earlier independent touch/admin contexts have completed their checks;
  // close them so a deliberate device-event gate tests one browser's ordering,
  // not competing requests from unrelated browser windows.
  await touchContext.close();
  touchPage = null;
  await adminPage.context().close();
  adminPage = null;
  await page.bringToFront();
  await resizeViewport(page, 1366, 768);
  await setPreference("[data-language-select]", "en");
  await mutateFixture({rename_regression: true});
  await selectDevice("Windows workstation");
  await openSession("Rename lifecycle fixture");
  await waitEnabled("#model-select");
  const lifecycleBefore = await fixture();
  const lifecycleDeviceID = lifecycleBefore.devices["Windows workstation"].id;
  const lifecycleIDs = Object.keys(lifecycleBefore.devices["Windows workstation"].sessions).sort();
  const lifecycleHistory = structuredClone(lifecycleBefore.devices["Windows workstation"].histories.ses_rename);
  const lifecycleRecordStart = lifecycleBefore.records.length;
  const lifecycleTitle = "Renamed lifecycle fixture ✓";
  const lifecyclePrompt = "Continue the renamed fixture in this same session.";
  await clickAction("#rename-session-button");
  await page.fill("#rename-input", lifecycleTitle);
  await page.click("#rename-submit");
  await page.waitForSelector("#rename-dialog:not([open])", {state: "attached"});
  await waitEnabled("#rename-session-button");
  check((await fixture()).devices["Windows workstation"].sessions.ses_rename.title === lifecycleTitle && await page.locator("#conversation-title").textContent() === lifecycleTitle, "renaming an existing conversation updates its original source identity and displayed title");
  await page.fill("#prompt-input", lifecyclePrompt);
  await page.click("#send-button");
  await page.waitForFunction(() => document.getElementById("prompt-input").value === "");
  await waitEnabled("#rename-session-button");
  const lifecycleSent = await fixture();
  const lifecycleWrites = lifecycleSent.records.slice(lifecycleRecordStart).filter(record => record.method !== "GET");
  check(lifecycleWrites.length === 2 && lifecycleWrites[0].method === "PATCH" && lifecycleWrites[0].path === "/api/session/ses_rename" && lifecycleWrites[1].method === "POST" && lifecycleWrites[1].path === "/api/session/ses_rename/prompt", "rename followed by send issues one PATCH and one prompt to the same original session ID");
  const lifecycleMessageID = lifecycleWrites[1].body.id;
  check(lifecycleSent.devices["Windows workstation"].histories.ses_rename.some(message => message.id === lifecycleMessageID && message.sessionID === "ses_rename" && message.text === lifecyclePrompt), "the source history retains the accepted prompt's exact message ID, text and renamed session ID");
  const verifyLifecycle = async stage => {
    const snapshot = await fixture();
    const device = snapshot.devices["Windows workstation"];
    const titles = await page.locator("#session-list .session-title").allTextContents();
    const visibleIDs = await page.locator("#message-list [data-message-id]").evaluateAll(items => [...new Set(items.map(item => item.dataset.messageId))]);
    check(Object.keys(device.sessions).sort().join("\n") === lifecycleIDs.join("\n") && titles.filter(title => title === lifecycleTitle).length === 1 && !titles.includes("Rename lifecycle fixture") && await page.locator("#conversation-title").textContent() === lifecycleTitle, stage + ": one renamed source session remains, with no parallel old-title row");
    check(JSON.stringify(device.histories.ses_rename.slice(0, lifecycleHistory.length)) === JSON.stringify(lifecycleHistory) && lifecycleHistory.every(message => visibleIDs.includes(message.id)) && visibleIDs.includes(lifecycleMessageID), stage + ": original history and the accepted prompt remain in the same visible conversation");
  };
  await verifyLifecycle("After send");
  const lifecycleResponse = (response, method, path) => {
    try {const payload = response.request().postDataJSON(); return response.url().includes("/api/devices/" + lifecycleDeviceID + "/") && payload?.method === method && payload?.path?.split("?")[0] === path;} catch {return false;}
  };
  const forcedLifecycleDetail = page.waitForResponse(response => lifecycleResponse(response, "GET", "/api/session/ses_rename"));
  await page.click("#refresh-chat-button");
  await forcedLifecycleDetail;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await verifyLifecycle("After explicit refresh");
  // Exercise the real periodic list/detail path, without manually replacing
  // any response, title, source identifier or browser application state.
  await Promise.all([
    page.waitForResponse(response => lifecycleResponse(response, "GET", "/api/session"), {timeout: 20000}),
    page.waitForResponse(response => lifecycleResponse(response, "GET", "/api/session/ses_rename"), {timeout: 20000}),
  ]);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await verifyLifecycle("After background list/detail refresh");
  await page.reload();
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  await selectDevice("Windows workstation");
  await openSession(lifecycleTitle);
  await waitEnabled("#model-select");
  await verifyLifecycle("After browser reload");
  const lifecycleFinalWrites = (await fixture()).records.slice(lifecycleRecordStart).filter(record => record.method !== "GET");
  check(lifecycleFinalWrites.length === 2 && lifecycleFinalWrites.every(record => record.device === lifecycleDeviceID && record.path.startsWith("/api/session/ses_rename")) && !lifecycleFinalWrites.some(record => record.method === "POST" && record.path.split("?")[0] === "/api/session"), "all refreshes preserve the original identity without creating a conversation or replaying rename/send");

  // A real SSE-driven paginated read captures the old title on page one. The
  // queued rename then succeeds while the remaining source pages are read.
  await mutateFixture({session_pages: true});
  await page.reload();
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  await selectDevice("Windows workstation");
  await page.click("#more-sessions");
  await page.waitForFunction(() => document.querySelectorAll("#session-list .session-item").length === 100);
  await page.click("#more-sessions");
  await page.waitForFunction(() => document.querySelectorAll("#session-list .session-item").length === 105);
  await openSession(lifecycleTitle);
  await waitEnabled("#model-select");
  check(await page.locator("#session-list .session-title").filter({hasText: /^Identical fixture title$/}).count() === 2, "distinct original session IDs with identical titles both remain visible");
  const raceStart = (await fixture()).records.length;
  const raceTitle = "Renamed during paginated refresh ✓";
  await mutateFixture({holdSessionFirstPage: true, session_event: true});
  await waitFixtureFlag("Windows workstation", "holdingSessionFirstPage");
  await clickAction("#rename-session-button");
  await page.fill("#rename-input", raceTitle);
  await page.click("#rename-submit");
  check(!(await fixture()).records.slice(raceStart).some(record => record.method === "PATCH"), "the metadata write queues behind the held first source page");
  await mutateFixture({holdSessionFirstPage: false});
  await page.waitForSelector("#rename-dialog:not([open])", {state: "attached"});
  await waitEnabled("#rename-session-button");
  await waitEnabled("#more-sessions");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const raceSource = await fixture();
  const raceTrace = raceSource.records.slice(raceStart).map(record => ({method: record.method, path: record.path}));
  check(await page.locator("#conversation-title").textContent() === raceTitle && await page.locator("#session-list .session-title").filter({hasText: new RegExp("^" + raceTitle + "$")}).count() === 1 && !((await page.locator("#session-list .session-title").allTextContents()).includes(lifecycleTitle)), "a pre-rename paginated snapshot cannot overwrite the confirmed title: " + JSON.stringify(raceTrace));
  check(raceSource.devices["Windows workstation"].sessions.ses_rename.title === raceTitle && await page.locator("#session-list .session-item").count() === 105 && await page.locator("#session-list .session-title").filter({hasText: /^Identical fixture title$/}).count() === 2, "discarding an obsolete snapshot retains all original sessions, including equal-title identities");
  check(raceTrace.filter(record => record.method === "PATCH").length === 1 && !raceTrace.some(record => record.method === "POST" && record.path.split("?")[0] === "/api/session"), "the paginated rename race neither replays the write nor creates a session");

  // This is an explicitly malformed detail response, not a claimed native API
  // behavior: the route asks for ses_rename while the record identifies another.
  await mutateFixture({malformedDetailID: "ses_same_a"});
  const malformedResponse = page.waitForResponse(response => isRelayResponse(response, lifecycleDeviceID, "GET", "/api/session/ses_rename"));
  await page.click("#refresh-chat-button");
  await malformedResponse;
  await page.waitForSelector("#workspace-notice.notice-error:not([hidden])");
  check(await page.locator("#conversation-title").textContent() === raceTitle && await page.locator("#session-list .session-title").filter({hasText: /^Identical fixture title$/}).count() === 2 && await page.locator("#session-list .session-item").count() === 105, "a mismatched detail ID is rejected without replacing the selected session or duplicating another row");
  const malformedWriteStart = (await fixture()).records.length;
  await page.fill("#prompt-input", "Identity guard continuation fixture.");
  await page.click("#send-button");
  await page.waitForFunction(() => document.getElementById("prompt-input").value === "");
  await waitEnabled("#rename-session-button");
  const malformedWrites = (await fixture()).records.slice(malformedWriteStart).filter(record => record.method !== "GET");
  check(malformedWrites.length === 1 && malformedWrites[0].method === "POST" && malformedWrites[0].path === "/api/session/ses_rename/prompt", "sending after a rejected detail response still targets the originally selected source session");
  await mutateFixture({malformedDetailID: null});

  // The legacy adapter must retain the same identity and directory as well.
  await mutateFixture({device: "Linux legacy API", rename_regression: true});
  await selectDevice("Linux legacy API");
  await openSession("Rename lifecycle fixture");
  await waitEnabled("#model-select");
  const legacyBefore = await fixture();
  const legacyDeviceID = legacyBefore.devices["Linux legacy API"].id;
  const legacySessionIDs = Object.keys(legacyBefore.devices["Linux legacy API"].sessions).sort();
  const legacyHistory = structuredClone(legacyBefore.devices["Linux legacy API"].histories.ses_rename);
  const legacyWriteStart = legacyBefore.records.length;
  const legacyTitle = "Renamed legacy fixture ✓";
  const legacyText = "Continue the same legacy fixture session.";
  await clickAction("#rename-session-button");
  await page.fill("#rename-input", legacyTitle);
  await page.click("#rename-submit");
  await page.waitForSelector("#rename-dialog:not([open])", {state: "attached"});
  await waitEnabled("#rename-session-button");
  await page.fill("#prompt-input", legacyText);
  await page.click("#send-button");
  await page.waitForFunction(() => document.getElementById("prompt-input").value === "");
  await waitEnabled("#rename-session-button");
  const legacySent = await fixture();
  const legacyWrites = legacySent.records.slice(legacyWriteStart).filter(record => record.method !== "GET");
  check(legacyWrites.length === 2 && legacyWrites[0].method === "PATCH" && legacyWrites[0].path.split("?")[0] === "/session/ses_rename" && legacyWrites[1].method === "POST" && legacyWrites[1].path.split("?")[0] === "/session/ses_rename/prompt_async" && legacyWrites.every(record => record.device === legacyDeviceID && new URL("http://fixture" + record.path).searchParams.get("directory") === "K:\\Projects\\MiniCodeBridge"), "legacy rename and send target one original session with the same original directory");
  const legacyPrompt = legacySent.devices["Linux legacy API"].histories.ses_rename.find(message => message.text === legacyText);
  check(legacyPrompt?.sessionID === "ses_rename" && legacyWrites[1].body.parts[0].text === legacyText, "legacy source history appends the accepted message under the renamed session ID");
  const legacyDetail = page.waitForResponse(response => isRelayResponse(response, legacyDeviceID, "GET", "/session/ses_rename"));
  await page.click("#refresh-chat-button");
  await legacyDetail;
  await page.reload();
  await page.waitForSelector("#device-select option:nth-child(4)", {state: "attached"});
  await selectDevice("Linux legacy API");
  await openSession(legacyTitle);
  await waitEnabled("#model-select");
  const legacyReloaded = await fixture();
  const legacyVisibleIDs = await page.locator("#message-list [data-message-id]").evaluateAll(items => [...new Set(items.map(item => item.dataset.messageId))]);
  check(Object.keys(legacyReloaded.devices["Linux legacy API"].sessions).sort().join("\n") === legacySessionIDs.join("\n") && await page.locator("#session-list .session-title").filter({hasText: new RegExp("^" + legacyTitle + "$")}).count() === 1 && await page.locator("#conversation-title").textContent() === legacyTitle, "legacy refresh and reload retain the renamed identity once without creating a parallel session");
  check(JSON.stringify(legacyReloaded.devices["Linux legacy API"].histories.ses_rename.slice(0, legacyHistory.length)) === JSON.stringify(legacyHistory) && legacyHistory.every(message => legacyVisibleIDs.includes(message.id)) && legacyVisibleIDs.includes(legacyPrompt.id), "legacy reload preserves both original history and the accepted continuation");
  check(legacyReloaded.records.slice(legacyWriteStart).filter(record => record.method !== "GET").length === 2, "legacy refresh/reload never repeats rename, prompt or session creation");

  // A delayed metadata write for computer A must not invalidate computer B's
  // first list while the user changes computers through the ordinary controls.
  await selectDevice("Windows workstation");
  await openSession(raceTitle);
  await waitEnabled("#model-select");
  await mutateFixture({holdModelWrite: true});
  await mutateFixture({device: "Older connector", holdSessionFirstPage: true});
  await page.selectOption("#model-select", '["local-provider","chat-deep",""]');
  await waitFixtureFlag("Windows workstation", "holdingModelWrite");
  await page.selectOption("#device-select", {label: "Older connector"});
  await waitFixtureFlag("Older connector", "holdingSessionFirstPage");
  const completedOldModel = page.waitForResponse(response => isRelayResponse(response, lifecycleDeviceID, "POST", "/api/session/ses_rename/model"));
  await mutateFixture({holdModelWrite: false});
  await completedOldModel;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  const otherDeviceID = (await fixture()).devices["Older connector"].id;
  const completedNewList = page.waitForResponse(response => isRelayResponse(response, otherDeviceID, "GET", "/api/session"));
  await mutateFixture({device: "Older connector", holdSessionFirstPage: false});
  await completedNewList;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  check(await page.locator("#device-select option:checked").textContent() === "Older connector" && await page.locator("#session-list .session-item").count() === 2 && (await page.locator("#session-list .session-title").allTextContents()).includes("MiniCodeBridge · Überblick"), "finishing a metadata write for the previous computer does not discard the new computer's first main-conversation list");

  // dev12 compact computer cards and removal run after exact inventory and
  // source-identity assertions, since this deliberately revokes one fixture.
  await resizeViewport(page, 1440, 1100);
  await setPreference("[data-language-select]", "en");
  await mutateFixture({monitoring: true});
  const monitoredDeviceID = (await fixture()).devices["Windows workstation"].id;
  let readingComputerCards = true;
  const cardDetailRequests = [];
  const recordCardDetail = request => {
    if (readingComputerCards && new URL(request.url()).pathname.match(/^\/api\/devices\/[^/]+\/monitoring$/)) cardDetailRequests.push(request.url());
  };
  page.on("request", recordCardDetail);
  await openNavigation();
  await page.click('[data-view="devices"]');
  await page.waitForSelector("#view-devices:not([hidden]) .device-card");
  const monitoredCard = page.locator(`.device-card[data-device-id="${monitoredDeviceID}"]`);
  await waitText(`.device-card[data-device-id="${monitoredDeviceID}"] .monitor-summary`, "12 GiB");
  check(await page.locator(".device-card").count() === 3 && await monitoredCard.locator(".monitor-summary-metrics > div").count() === 3, "each connected computer keeps its resource summary inside its own card");
  check((await monitoredCard.textContent()).includes("37 %"), "the compact CPU value comes from the seeded production monitoring summary");
  check(await page.locator("#monitoring-current, #monitoring-device").count() === 0 && await page.getByRole("button", {name: "Computer details", exact: true}).count() === 0, "Computers has no duplicate lower monitoring panel, selector or details action");
  for (const width of [1440, 390, 320]) {
    await resizeViewport(page, width, width === 1440 ? 1100 : 844);
    await setPreference("[data-language-select]", width === 1440 ? "en" : "de");
    check(await page.locator(".device-card").evaluateAll(cards => cards.every(card => {
      const bounds = card.getBoundingClientRect();
      return bounds.x >= -1 && bounds.right <= innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1
        && [...card.querySelectorAll(".device-card-actions button")].every(button => {
          const action = button.getBoundingClientRect();
          return action.x >= bounds.x && action.right <= bounds.right + 1;
        });
    })), "computer cards and their action buttons fit the " + width + "px layout");
    await page.screenshot({path: join(screenshotDir, "computers-compact-" + width + ".png")});
  }
  check(cardDetailRequests.length === 0, "computer cards do not request detailed monitoring history");
  readingComputerCards = false;
  await setPreference("[data-language-select]", "en");
  await openNavigation();
  await page.click("#statistics-nav");
  await page.selectOption("#monitoring-history-device", monitoredDeviceID);
  await page.waitForSelector("#monitoring-cpu-chart svg");
  check(await page.locator("#monitoring-history").isVisible() && await page.locator("#server-statistics").isHidden(), "ordinary users retain their own computer history outside the hidden administrator section");
  check(await page.locator(".monitor-chart svg").evaluateAll(charts => charts.every(chart => {
    const rect = chart.getBoundingClientRect();
    return rect.height <= 181 && rect.x >= -1 && rect.right <= innerWidth + 1;
  })), "computer history charts remain compact and fit the phone width");
  await page.screenshot({path: join(screenshotDir, "computer-history-compact-320.png")});
  const beforeRemoval = (await fixture()).devices["Older connector"];
  readingComputerCards = true;
  await openNavigation();
  await page.click('[data-view="devices"]');
  const removedCard = page.locator(`.device-card[data-device-id="${otherDeviceID}"]`);
  await removedCard.getByRole("button", {name: "Remove", exact: true}).click();
  check(await page.locator("#confirm-title").textContent() === "Remove computer?" && (await page.locator("#confirm-description").textContent()).includes("removed from this account"), "removal confirmation describes the account connection being removed");
  const removed = page.waitForResponse(response => response.url().endsWith("/api/devices/" + otherDeviceID + "/revoke") && response.request().method() === "POST");
  await page.click("#confirm-accept");
  check((await removed).status() === 200, "Remove uses the existing authenticated revocation endpoint");
  await removedCard.waitFor({state: "detached"});
  check(await page.locator("#device-count").textContent() === "2" && await page.locator(`#device-select option[value="${otherDeviceID}"], #automations-device option[value="${otherDeviceID}"], #monitoring-history-device option[value="${otherDeviceID}"]`).count() === 0, "removed computers leave the cards, count and every normal computer selector");
  const remaining = await (await context.request.get(base + "/api/devices")).json();
  check(remaining.devices.every(device => device.id !== otherDeviceID), "the production device listing excludes the revoked registration");
  const afterRemoval = (await fixture()).devices["Older connector"];
  check(JSON.stringify(afterRemoval.sessions) === JSON.stringify(beforeRemoval.sessions) && JSON.stringify(afterRemoval.histories) === JSON.stringify(beforeRemoval.histories), "removing the bridge registration preserves all fixture OpenCode sessions and history");
  check(cardDetailRequests.length === 0, "returning to computer cards keeps detailed-history polling suspended");
  page.off("request", recordCardDetail);

  await writeFile(join(screenshotDir, "workspace-layout-measurements.json"), JSON.stringify(layoutMeasurements, null, 2));
  check(errors.length === 0, "no browser JavaScript errors: " + errors.join("; "));
  check(external.length === 0, "no external runtime resources");
  console.log(JSON.stringify({browser: browser.version(), checks, screenshotDirectory: screenshotDir, layoutMeasurements: layoutMeasurements.length, errors}));
} catch (error) {
  console.error(error);
  console.error("Visible notices", await page.locator("#global-notice, #workspace-notice, #model-status").allTextContents());
  console.error("Device options", await page.locator("#device-select option").allTextContents());
  await page.screenshot({path: join(screenshotDir, "workspace-failure.png")});
  if (adminPage) {
    console.error("Statistics notices", await adminPage.locator("#statistics-notice").allTextContents());
    await adminPage.screenshot({path: join(screenshotDir, "statistics-failure.png")});
  }
  if (touchPage) {
    console.error("Responsive layout", await measureLayout(touchPage, "failure"));
    await touchPage.screenshot({path: join(screenshotDir, "layout-failure.png")});
  }
  await writeFile(join(screenshotDir, "workspace-layout-measurements.json"), JSON.stringify(layoutMeasurements, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
}
