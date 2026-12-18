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
const waitDevices = () => page.waitForFunction(() => document.querySelectorAll("#device-select option").length >= 4);
const fixture = async () => (await context.request.get(base + "/_fixture")).json();
const detailReads = async () => (await fixture()).records.filter(entry => /\/message\/msg_/.test(entry.path));
const openDrawer = async () => {
  if (!await page.locator("#workspace-sidebar").isVisible()) await page.click("#sidebar-toggle");
};
try {
  await page.goto(base + "/login");
  await page.fill("#username", "reviewer");
  await page.fill("#password", "browser-fixture-password");
  await page.click('form[method="post"] button[type="submit"]');
  await waitDevices();
  await openDrawer();
  await page.selectOption("#device-select", { label: "Windows workstation" });
  await page.waitForSelector("#session-list .session-item");
  await page.locator("#session-list .session-item").filter({ hasText: "Image fixture" }).click();
  await page.waitForSelector("#composer-form:not([hidden])");
  await page.waitForFunction(() => document.querySelector(".chat-image-badge"));

  // A stripped payload is announced, never downloaded automatically.
  const badge = await page.evaluate(() => ({
    text: document.querySelector(".chat-image-badge")?.textContent,
    summary: document.querySelector(".chat-activity-summary")?.textContent,
    images: document.querySelectorAll("#message-list img").length,
  }));
  console.log("stripped marker", badge);
  check(badge.text === "Image attachment", "the reader sees that the message carries an image");
  check(badge.summary.includes("1 image"), "the collapsed activity announces the attachment without fetching it");
  check(badge.images === 0, "no image is fetched or rendered before an explicit request");
  check((await detailReads()).length === 0, "the original message is not requested while reading the history");

  // Opening the tool record reveals the original message's own attachments.
  await page.locator(".chat-activity > summary").first().click();
  await page.locator(".chat-detail:has(.chat-image-badge) > summary").click();
  await page.locator("#message-list button").filter({ hasText: "Show images" }).click();
  await page.waitForFunction(() => {
    const image = document.querySelector("#message-list img.chat-image-content");
    return image && image.complete && image.naturalWidth > 0;
  });
  const rendered = await page.evaluate(() => {
    const image = document.querySelector("#message-list img.chat-image-content");
    const link = document.querySelector(".chat-image-save");
    return {
      src: image?.getAttribute("src")?.slice(0, 24),
      payload: image?.getAttribute("src")?.length || 0,
      alt: image?.getAttribute("alt"),
      width: image?.naturalWidth,
      caption: document.querySelector(".chat-image-caption")?.textContent,
      download: link?.getAttribute("download"),
      badge: Boolean(document.querySelector(".chat-image-badge")),
      open: image?.closest(".chat-detail")?.open,
    };
  });
  console.log("rendered", rendered);
  check(rendered.src === "data:image/png;base64,iV", "the original attachment payload is shown inline");
  check(rendered.payload > 60, "the rendered payload is the original, not the stripped marker");
  check(rendered.width === 1 && rendered.alt === "village.png", "the browser decodes the original image with its recorded name");
  check(rendered.caption.includes("village.png") && rendered.download === "village.png", "the caption and save link keep the original file name");

  const reads = await detailReads();
  console.log("detail reads", reads.map(entry => entry.method + " " + entry.path));
  check(reads.length === 1, "one explicit click reads exactly one original message");
  check(reads[0].method === "GET" && reads[0].path === "/api/session/ses_media/message/msg_media_answer", "only the visible message's original route is used");
  check(rendered.badge === false, "the loaded image replaces the stripped-payload hint");
  check(rendered.open === true, "the opened record stays open across the in-place update");

  // The legacy API needs the original directory in the query string; the same
  // explicit flow must read exactly one message there as well.
  await openDrawer();
  await page.selectOption("#device-select", { label: "Linux legacy API" });
  await page.waitForSelector("#session-list .session-item");
  await page.locator("#session-list .session-item").filter({ hasText: "Image fixture" }).click();
  await page.waitForSelector("#composer-form:not([hidden])");
  await page.waitForFunction(() => document.querySelector(".chat-image-badge"));
  const beforeLegacy = (await detailReads()).length;
  await page.locator(".chat-activity > summary").first().click();
  await page.locator(".chat-detail:has(.chat-image-badge) > summary").click();
  await page.locator("#message-list button").filter({ hasText: "Show images" }).click();
  await page.waitForFunction(() => {
    const image = document.querySelector("#message-list img.chat-image-content");
    return image && image.complete && image.naturalWidth > 0;
  });
  const legacyReads = (await detailReads()).slice(beforeLegacy);
  console.log("legacy reads", legacyReads.map(entry => entry.method + " " + entry.path));
  check(legacyReads.length === 1, "the legacy API also reads exactly one original message per click");
  check(legacyReads[0].method === "GET" && legacyReads[0].path.startsWith("/session/ses_media/message/msg_media_answer?"), "the legacy route keeps its original address and query");
  check(new URL("http://local" + legacyReads[0].path).searchParams.get("directory") === "K:\\Projects\\MiniCodeBridge", "the legacy route carries the conversation's original directory");
  check(await page.evaluate(() => document.querySelector("#message-list img.chat-image-content")?.naturalWidth === 1), "the legacy original is decoded and shown");

  await page.screenshot({ path: join(screenshotDir, "media.png"), fullPage: true });
  console.log(JSON.stringify({ scenario: "media", checks, ok: true }));
} catch (error) {
  await page.screenshot({ path: join(screenshotDir, "media-failure.png") }).catch(() => {});
  console.error(error);
  console.log(JSON.stringify({ scenario: "media", checks, ok: false }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
