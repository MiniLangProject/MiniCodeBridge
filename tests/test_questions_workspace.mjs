import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as opencode from "../server/minicodebridge/static/opencode.mjs";
import * as i18n from "../server/minicodebridge/static/i18n.mjs";
import * as activity from "../server/minicodebridge/static/session-activity.mjs";
import { DeviceRequestQueue } from "../server/minicodebridge/static/request-queue.mjs";

const source = await readFile(new URL("../server/minicodebridge/static/app.js", import.meta.url), "utf8");
const template = await readFile(new URL("../server/minicodebridge/templates/index.html", import.meta.url), "utf8");

test("pending questions guard Ctrl/Meta+Enter and direct submission without consuming the ordinary chat draft", async t => {
  const dom = new JSDOM(template, { url: "https://bridge.example.test", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const imports = { ...opencode, ...i18n, ...activity, DeviceRequestQueue, document: dom.window.document, window: dom.window, Option: dom.window.Option };
  const program = source.replace(/^import .*;\n/gm, "").replace(/\nstart\(\);\s*$/, `
    return { state, bindEvents, updateComposer, sendMessage,
      setQuestions(value) { questionsView = value; }, setRelay(value) { relay = value; } };
  `);
  const app = new Function(...Object.keys(imports), program)(...Object.values(imports));
  const document = dom.window.document, draft = "Keep this ordinary draft for after the question";
  app.state.device = { id: "device_original", online: true, version: "0.1.6" };
  app.state.project = { id: "project_original", directory: "/fixture" };
  app.state.session = { id: "ses_original", directory: "/fixture" };
  app.state.version = 2;
  app.state.drafts.set("device_original:ses_original", draft);
  const input = document.getElementById("prompt-input"); input.value = draft;
  let waiting = true;
  app.setQuestions({ waiting: () => waiting });
  const calls = [];
  app.setRelay(async command => { calls.push(command); return command.path.endsWith("/active") ? { data: {} } : command.method === "GET" ? { data: [] } : ""; });
  app.bindEvents(); app.updateComposer();
  assert.equal(document.getElementById("send-button").disabled, true);
  assert.match(document.getElementById("composer-hint").textContent, /pending question/);
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifiers }));
  }
  await app.sendMessage({ preventDefault() {} });
  assert.equal(calls.length, 0);
  assert.equal(input.value, draft);
  assert.equal(app.state.drafts.get("device_original:ses_original"), draft);
  assert.equal(app.state.retryCandidate, null);
  waiting = false; app.updateComposer();
  assert.equal(document.getElementById("send-button").disabled, false);
  await app.sendMessage({ preventDefault() {} });
  const writes = calls.filter(command => command.method === "POST");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, "/api/session/ses_original/prompt");
  assert.equal(JSON.parse(writes[0].body).text, draft);
  assert.equal(input.value, "");
});
