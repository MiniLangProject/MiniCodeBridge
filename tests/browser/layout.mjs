import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium as playwright } from "playwright-core";

// The header carries language, appearance and chat palette next to the
// navigation. This scenario measures that the bar still fits its window at the
// desktop widths used in the repository's checks and stays reachable through the
// compact menu on phones and tablets.
const base = process.argv[2];
const screenshotDir = process.argv[3];
await mkdir(screenshotDir, { recursive: true });
const browser = await playwright.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-GB", timezoneId: "Europe/Berlin", colorScheme: "dark" });
const page = await context.newPage();
page.setDefaultTimeout(10000);
let checks = 0;
const check = (value, message) => { assert.ok(value, message); checks++; };

const overflow = () => page.evaluate(() => {
  const topbar = document.querySelector(".topbar");
  const controls = [...document.querySelectorAll(".account-actions .preference-control")];
  const rects = controls.map(control => control.getBoundingClientRect());
  return {
    page: document.documentElement.scrollWidth - window.innerWidth,
    topbar: topbar.scrollWidth - topbar.clientWidth,
    controls: rects.length,
    offscreen: rects.filter(rect => rect.right > window.innerWidth + 0.5 || rect.left < -0.5).length,
    visible: controls.filter(control => control.getBoundingClientRect().width > 0).length,
  };
});

try {
  await page.goto(base + "/login");
  await page.fill("#username", "reviewer");
  await page.fill("#password", "browser-fixture-password");
  await page.click('form[method="post"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelectorAll("#device-select option").length >= 4);

  for (const width of [1280, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(250);
    const state = await overflow();
    console.log(width, state);
    check(state.page <= 0, "the page does not scroll sideways at " + width + "px");
    check(state.topbar <= 1, "the header fits its window at " + width + "px");
    check(state.controls === 3 && state.offscreen === 0, "all three preferences stay on screen at " + width + "px");
    await page.screenshot({ path: join(screenshotDir, "header-" + width + ".png") });
  }

  // Chat appearance at desktop width: your own turn is a coloured bubble, while
  // the answer stays a plain column with its own rule.
  await page.selectOption("#device-select", { label: "Windows workstation" });
  await page.waitForSelector("#session-list .session-item");
  await page.click("#session-list .session-item");
  await page.waitForSelector("#message-list .chat-turn-user");
  await page.locator(".chat-turn-user").first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, "chat-standard-1280.png") });
  await page.selectOption("[data-chat-select]", "amber");
  await page.waitForTimeout(150);
  const chat = await page.evaluate(() => {
    const user = getComputedStyle(document.querySelector(".chat-turn-user .chat-turn-body"));
    const answer = getComputedStyle(document.querySelector(".chat-turn-assistant > .chat-turn-content"));
    return {
      scheme: document.documentElement.dataset.chatColors,
      userBackground: user.backgroundColor,
      userBorder: user.borderLeftWidth,
      answerRule: answer.borderLeftWidth + " " + answer.borderLeftColor,
    };
  });
  console.log("chat", chat);
  check(chat.scheme === "amber", "the chosen palette applies to the reading view");
  check(chat.userBackground === "rgb(47, 36, 15)", "your own turn uses the amber bubble");
  check(chat.userBorder === "3px", "your own turn keeps its accent edge");
  check(chat.answerRule === "3px rgb(109, 90, 46)", "the answer column keeps a matching but quieter rule");
  await page.locator(".chat-turn-user").first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(screenshotDir, "chat-1280.png") });
  // The same palette must stay readable in the light appearance.
  await page.selectOption("[data-theme-select]", "light");
  await page.waitForTimeout(150);
  const light = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    userBackground: getComputedStyle(document.querySelector(".chat-turn-user .chat-turn-body")).backgroundColor,
  }));
  console.log("light", light);
  check(light.theme === "light" && light.userBackground === "rgb(253, 243, 222)", "the light appearance uses the light palette tint");
  await page.screenshot({ path: join(screenshotDir, "chat-light-1280.png") });
  await page.selectOption("[data-theme-select]", "system");
  // Compact layouts keep the same controls inside the menu dialog.
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForTimeout(250);
    await page.click("#app-menu-toggle");
    await page.waitForFunction(() => document.querySelector("#app-menu-dialog").open);
    const state = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - window.innerWidth,
      controls: [...document.querySelectorAll("#app-menu-dialog .preference-control")].filter(control => control.getBoundingClientRect().width > 0).length,
      labels: [...document.querySelectorAll("#app-menu-dialog .preference-control > span")].map(span => span.textContent.trim()),
    }));
    console.log(width, state);
    check(state.page <= 0, "the menu does not scroll sideways at " + width + "px");
    check(state.controls === 3, "the menu keeps language, appearance and chat palette at " + width + "px");
    check(state.labels.some(label => label === "Chat colors" || label === "Chatfarben"), "the chat palette is named in the menu at " + width + "px");
    await page.screenshot({ path: join(screenshotDir, "menu-" + width + ".png") });
    await page.click("#app-menu-close");
  }
  console.log(JSON.stringify({ scenario: "layout", checks, ok: true }));
} catch (error) {
  await page.screenshot({ path: join(screenshotDir, "layout-failure.png") }).catch(() => {});
  console.error(error);
  console.log(JSON.stringify({ scenario: "layout", checks, ok: false }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
