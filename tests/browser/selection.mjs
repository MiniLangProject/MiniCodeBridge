import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium as playwright } from "playwright-core";

const base = process.argv[2];
const screenshotDir = process.argv[3];
await mkdir(screenshotDir, { recursive: true });
const browser = await playwright.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-GB", timezoneId: "Europe/Berlin", colorScheme: "dark" });
const page = await context.newPage();
page.setDefaultTimeout(7000);
let checks = 0;
const check = (value, message) => { assert.ok(value, message); checks++; };
const wait = (selector) => page.waitForSelector(selector);
const waitDevices = () => page.waitForFunction(() => document.querySelectorAll("#device-select option").length >= 4);
const selection = () => page.evaluate(() => ({
  device: document.querySelector("#device-select")?.value,
  service: document.querySelector("#service-select")?.value,
  project: document.querySelector("#project-select")?.value,
  projectEnabled: !document.querySelector("#project-select")?.disabled,
  session: document.querySelector("#session-list .session-item.active")?.dataset.sessionId || "",
  title: document.querySelector("#conversation-title")?.textContent,
  composer: !document.querySelector("#composer-form")?.hidden,
  empty: !document.querySelector("#workspace-empty")?.hidden,
}));
const openDrawer = async () => {
  if (!await page.locator("#workspace-sidebar").isVisible()) await page.click("#sidebar-toggle");
};
const closeDrawer = async () => {
  if (await page.locator("#workspace-drawer").evaluate(el => el.open)) await page.click("#sidebar-close");
  await page.waitForFunction(() => !document.querySelector("#workspace-drawer").open);
};
const openNavigation = async () => {
  if (!await page.locator("#app-menu-dialog").evaluate(el => el.open)) await page.click("#app-menu-toggle");
};
const closeNavigation = async () => {
  if (await page.locator("#password-dialog").evaluate(el => el.open)) await page.click("#close-password");
  if (await page.locator("#app-menu-dialog").evaluate(el => el.open)) await page.click("#app-menu-close");
};
try {
  await page.goto(base + "/login");
  await page.fill("#username", "reviewer");
  await page.fill("#password", "browser-fixture-password");
  await page.click('form[method="post"] button[type="submit"]');
  await waitDevices();
  await openDrawer();
  await page.selectOption("#device-select", { label: "Windows workstation" });
  await wait("#session-list .session-item");
  const afterDevice = await selection();
  console.log("after device", afterDevice);
  check(afterDevice.project !== "", "single fixture project is selected automatically");
  await page.locator("#session-list .session-item").filter({ hasText: "MiniCodeBridge · Überblick" }).click();
  await wait("#composer-form:not([hidden])");
  const chosen = await selection();
  console.log("after session", chosen);
  check(chosen.session !== "", "opening a conversation marks it active");
  check(await page.title() === "MiniCodeBridge · Überblick · MiniCodeBridge", "the browser tab names the open conversation");

  // The chat palette is a browser preference that separates your own turns
  // from the answers without touching the conversation records.
  await wait("#message-list .chat-turn-user");
  await openNavigation();
  await page.selectOption("[data-chat-select]", "blue");
  await closeNavigation();
  const palette = await page.evaluate(() => ({
    attribute: document.documentElement.dataset.chatColors,
    stored: localStorage.getItem("mcb.chat-colors"),
    user: getComputedStyle(document.querySelector(".chat-turn-user .chat-turn-body")).backgroundColor,
    answer: getComputedStyle(document.querySelector(".chat-turn-assistant > .chat-turn-content")).borderLeftColor,
  }));
  console.log("palette", palette);
  check(palette.attribute === "blue" && palette.stored === "blue", "the chat palette is stored as a browser preference");
  check(palette.user === "rgb(18, 42, 65)", "your own turn uses the selected palette background");
  check(palette.answer === "rgb(60, 109, 146)", "the answer column keeps its own scheme-coloured rule");

  await openNavigation();
  await closeNavigation();
  const afterMenu = await selection();
  console.log("after menu open/close", afterMenu);
  check(afterMenu.device === chosen.device && afterMenu.project === chosen.project && afterMenu.session === chosen.session, "opening and closing the menu keeps the selection");

  await openNavigation();
  await page.click('[data-view="devices"]');
  await page.waitForFunction(() => !document.querySelector("#view-devices").hidden);
  await openNavigation();
  await page.click('[data-view="workspace"]');
  const afterViews = await selection();
  console.log("after views", afterViews);
  check(afterViews.device === chosen.device && afterViews.project === chosen.project && afterViews.session === chosen.session, "switching views keeps the selection");

  await page.reload();
  await waitDevices();
  await page.waitForTimeout(1500);
  const afterReload = await selection();
  console.log("after reload", afterReload);
  check(afterReload.device === chosen.device && afterReload.project === chosen.project && afterReload.session === chosen.session, "a reload restores the previous selection");
  check(await page.evaluate(() => document.documentElement.dataset.chatColors) === "blue", "the saved chat palette survives the reload");

  // Home page: selecting no computer lists the recently visited conversation
  // instead of repeating the pairing hint.
  await openDrawer();
  await page.selectOption("#device-select", "");
  await page.waitForFunction(() => !document.querySelector("#workspace-empty").hidden);
  await page.waitForFunction(() => !document.querySelector("#recent-conversations").hidden);
  const home = await page.evaluate(() => ({
    title: document.querySelector("#recent-title")?.textContent,
    entries: [...document.querySelectorAll("#recent-list .recent-title")].map(element => element.textContent),
    addHidden: document.querySelector("#empty-add-button")?.hidden,
    device: document.querySelector("#device-select")?.value,
    session: document.querySelector("#session-list .session-item.active")?.dataset.sessionId || "",
  }));
  console.log("home", home);
  check(home.entries.includes("MiniCodeBridge · Überblick"), "the start page lists the conversation that was just visited");
  check(home.addHidden === true, "computers exist, so the start page hides the add-a-computer hint");
  check(home.device === "" && home.session === "", "clearing the computer leaves the start page selected");
  check(await page.title() === "MiniCodeBridge", "the tab title returns to the app name when no conversation is open");

  // The count is a per-account setting stored on the server.
  await closeDrawer();
  await openNavigation();
  await page.click("#account-button");
  await page.waitForFunction(() => document.querySelector("#password-dialog").open);
  await page.selectOption("#recent-limit", "10");
  await page.click("#preferences-submit");
  await page.waitForFunction(() => document.querySelector("#preferences-notice")?.textContent === "Saved.");
  const settings = await (await context.request.get(base + "/api/me/recent")).json();
  check(settings.limit === 10, "the saved recent-conversation count is returned by the server");
  await closeNavigation();

  // A start-page entry reopens its original computer, project and conversation.
  await page.locator("#recent-list .recent-button").filter({ hasText: "MiniCodeBridge · Überblick" }).click();
  await wait("#composer-form:not([hidden])");
  const reopened = await selection();
  console.log("reopened", reopened);
  check(reopened.device === chosen.device && reopened.project === chosen.project && reopened.session === chosen.session, "a recently visited entry reopens the original conversation");

  await page.screenshot({ path: join(screenshotDir, "selection.png") });
  console.log(JSON.stringify({ scenario: "selection", checks, ok: true }));
} catch (error) {
  await page.screenshot({ path: join(screenshotDir, "selection-failure.png") }).catch(() => {});
  console.error(error);
  console.log(JSON.stringify({ scenario: "selection", checks, ok: false }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
