import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const base = process.argv[2], screenshots = process.argv[3];
await mkdir(screenshots, {recursive: true});
const browser = await chromium.launch({
  executablePath: process.env.MCB_BROWSER_EXECUTABLE || undefined,
  args: JSON.parse(process.env.MCB_BROWSER_ARGS || "[]"), headless: true,
});
const context = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: "de-DE", timezoneId: "Europe/Berlin", colorScheme: "dark"});
const page = await context.newPage();
page.setDefaultTimeout(10000);
const errors = [], external = [], measurements = [];
page.on("pageerror", error => errors.push(error.message));
page.on("request", request => { if (!request.url().startsWith(base)) external.push(request.url()); });
await context.route("**/*", route => route.request().url().startsWith(base) ? route.continue() : route.abort());
let checks = 0;
const check = (condition, message) => { assert.ok(condition, message); checks++; };
const fixture = async () => (await context.request.get(base + "/_fixture")).json();
const change = async value => { const response = await context.request.post(base + "/_fixture", {data: value}); assert.equal(response.status(), 200); };
const card = (id, sid = "ses_primary") => page.locator(`.question-card[data-question-id="${sid}:${id}"]`);
const field = (id, key, sid) => card(id, sid).locator(`[data-field-key="${key}"]`);
const submit = (id, sid) => card(id, sid).locator('.question-actions button[type="submit"]');
const records = async (id, method = "POST") => (await fixture()).records.filter(record => record.method === method && record.path.split("?")[0].includes("/" + id));
const ready = async id => { await card(id).waitFor({state: "visible"}); await submit(id).waitFor({state: "visible"}); await page.waitForFunction(id => !document.querySelector(`[data-question-id="ses_primary:${id}"] button[type="submit"]`)?.disabled, id); };
const refresh = async () => { await page.locator("#refresh-chat-button").click(); };
const openSidebar = async () => { if (!await page.locator("#workspace-sidebar").isVisible()) await page.locator("#sidebar-toggle").click(); };
const openDevice = async label => {
  await openSidebar();
  await page.selectOption("#device-select", {label});
  await page.locator("#session-list .session-item").filter({hasText: "MiniCodeBridge · Überblick"}).waitFor();
  await page.locator("#session-list .session-item").filter({hasText: "MiniCodeBridge · Überblick"}).click();
  await page.locator("#composer-form:not([hidden])").waitFor();
};
const publishForm = id => ({
  id, sessionID: "ses_primary", title: "Öffentliches Repository anlegen",
  fields: [{key: "target", type: "string", required: true, custom: true,
    title: "Soll ich MiniAstroProcessor im angegebenen Projekt veröffentlichen?",
    description: "Beispielrückfrage: Bitte bestätige das Ziel oder gib eine eigene Antwort ein.",
    options: [
      {value: "publish-original", label: "Ja, MiniAstroProcessor korrekt (Recommended)", description: "Das angegebene Repository verwenden."},
      {value: "different-project", label: "Nein, anderes Projekt oder Ziel", description: "Eine andere Zuordnung ist erforderlich."},
    ]}],
});
const seed = async forms => { await change({forms}); await refresh(); };
const noPageOverflow = async label => {
  const value = await page.evaluate(() => ({width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
    panel: document.querySelector("#questions-panel").getBoundingClientRect().toJSON()}));
  measurements.push({label, ...value});
  check(value.scrollWidth <= value.width + 1, label + ": no horizontal page overflow");
};
const reachableSubmit = async (id, label) => {
  const button = submit(id); await button.scrollIntoViewIfNeeded();
  const value = await button.evaluate(element => {
    const r = element.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return {x:r.x, y:r.y, right:r.right, bottom:r.bottom, width:r.width, height:r.height,
      visible: r.x >= 0 && r.y >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
      reachable: element === hit || element.contains(hit)};
  });
  measurements.push({label, submit:value});
  check(value.visible && value.reachable && value.width >= 44 && value.height >= 32, label + ": submit stays visible and reachable");
};

try {
  await change({forms:[publishForm("frm_publish")]});
  await page.goto(base + "/login");
  await page.selectOption("[data-language-select]", "de");
  await page.waitForFunction(() => document.documentElement.lang === "de");
  await page.selectOption("[data-theme-select]", "dark");
  await page.fill("#username", "reviewer");
  await page.fill("#password", "browser-fixture-password");
  await page.click('form[method="post"] button[type="submit"]');
  await page.waitForSelector("#device-select option:nth-child(4)", {state:"attached"});
  await openDevice("Windows workstation");
  await ready("frm_publish");
  check(await page.locator("html").getAttribute("lang") === "de", "German preference reaches the production workspace");
  check((await page.locator("#questions-status-text").textContent()).includes("wartet auf deine Antwort"), "waiting state is explicit and German");
  check(await card("frm_publish").locator("input:checked").count() === 0, "recommended label never selects a response automatically");
  check((await records("frm_publish")).length === 0, "displaying a form never submits it");
  await page.fill("#prompt-input", "Unsent chat draft remains local");
  check(await page.locator("#send-button").isDisabled(), "ordinary send is disabled while an answer is pending");
  await page.locator("#questions-jump").click();
  check(await card("frm_publish").locator("h3").evaluate(el => el === document.activeElement), "waiting banner jumps keyboard focus to the question");
  await noPageOverflow("desktop-de");
  await reachableSubmit("frm_publish", "desktop-de");
  await page.screenshot({path:join(screenshots,"questions-desktop-de.png")});
  await submit("frm_publish").click();
  check(await card("frm_publish").locator(".question-error").isVisible(), "empty required answer produces an inline validation error");
  check((await records("frm_publish")).length === 0, "invalid empty response never reaches OpenCode");
  await field("frm_publish", "target").locator('input[value="publish-original"]').check();
  await submit("frm_publish").click();
  await card("frm_publish").waitFor({state:"detached"});
  let writes = await records("frm_publish");
  check(writes.length === 1 && writes[0].path === "/api/session/ses_primary/form/frm_publish/reply", "V2 reply uses the original form and session once");
  check(JSON.stringify(writes[0].body) === JSON.stringify({answer:{target:"publish-original"}}), "V2 sends option values rather than display labels");
  check(await page.locator("#prompt-input").inputValue() === "Unsent chat draft remains local", "answering retains the unrelated composer draft");

  await seed([publishForm("frm_custom")]); await ready("frm_custom");
  await field("frm_custom", "target").locator('input[value="__custom"]').check();
  const customText = "Anderes Ziel: Beispielprojekt\nBitte vorher den Namen prüfen. ✓";
  await field("frm_custom", "target").locator("textarea.question-custom").fill(customText);
  await page.locator("#questions-refresh").click(); await ready("frm_custom");
  check(await field("frm_custom", "target").locator("textarea.question-custom").inputValue() === customText, "manual refresh retains an unfinished custom response");
  await submit("frm_custom").click(); await card("frm_custom").waitFor({state:"detached"});
  check((await records("frm_custom"))[0].body.answer.target === customText, "free text reaches the original field unchanged");

  const multi = {id:"frm_multi",sessionID:"ses_primary",title:"Mehrere Angaben",fields:[
    {key:"targets",type:"multiselect",title:"Welche Komponenten?",required:true,custom:true,options:[
      {value:"web",label:"Weboberfläche"},{value:"bridge",label:"Connector"}]},
    {key:"note",type:"string",title:"Zusätzlicher Hinweis",required:true},
    {key:"fraction",type:"number",title:"Anteil",minimum:0,maximum:1},
  ]};
  await seed([multi]); await ready("frm_multi");
  await field("frm_multi","targets").locator('input[value="web"]').check();
  await field("frm_multi","targets").locator('input[value="bridge"]').check();
  await field("frm_multi","targets").locator('input[value="__custom"]').check();
  await field("frm_multi","targets").locator("textarea").fill("Dokumentation");
  await field("frm_multi","note").locator("textarea").fill("Zwei Fragen, ein ursprüngliches Formular.");
  await field("frm_multi","fraction").locator('input[type="number"]').fill("0.125");
  await submit("frm_multi").click(); await card("frm_multi").waitFor({state:"detached"});
  const multiAnswer = (await records("frm_multi"))[0].body.answer;
  check(JSON.stringify(multiAnswer.targets) === JSON.stringify(["web","bridge","Dokumentation"]), "multiselect keeps selected values and explicit custom choice");
  check(multiAnswer.note === "Zwei Fragen, ein ursprüngliches Formular." && multiAnswer.fraction === 0.125, "multiple fields and decimal values retain their types");

  await seed([publishForm("frm_elsewhere")]); await ready("frm_elsewhere");
  await field("frm_elsewhere", "target").locator('input[value="publish-original"]').check();
  await change({settleForm:"frm_elsewhere"});
  await submit("frm_elsewhere").click(); await card("frm_elsewhere").waitFor({state:"detached"});
  check((await records("frm_elsewhere")).length === 0, "preflight detects an answer from another client and does not send stale input");

  await seed([publishForm("frm_uncertain")]); await ready("frm_uncertain");
  await change({questionMode:"accepted-timeout"});
  await field("frm_uncertain", "target").locator('input[value="publish-original"]').check();
  await submit("frm_uncertain").click(); await card("frm_uncertain").waitFor({state:"detached"});
  check((await records("frm_uncertain")).length === 1, "timed-out accepted reply is reconciled without a retry");
  await refresh(); await page.waitForTimeout(500);
  check((await records("frm_uncertain")).length === 1, "later manual refresh does not replay the resolved reply");

  await seed([publishForm("frm_pending")]); await ready("frm_pending");
  await change({questionMode:"drop-pending"});
  await field("frm_pending", "target").locator('input[value="publish-original"]').check();
  await submit("frm_pending").click();
  await page.waitForFunction(() => {
    const form = document.querySelector('[data-question-id="ses_primary:frm_pending"]');
    return form && !form.querySelector('button[type="submit"]').disabled && Boolean(form.querySelector('.question-error')?.textContent);
  });
  check((await records("frm_pending")).length === 1, "uncertain pending reply is not automatically retried after timeout");
  await refresh(); await ready("frm_pending");
  check((await records("frm_pending")).length === 1, "refresh of an uncertain pending question stays read-only");
  check(await field("frm_pending", "target").locator('input[value="publish-original"]').isChecked(), "uncertain delivery retains the user's explicit answer for review");
  await change({settleForm:"frm_pending"}); await refresh(); await card("frm_pending").waitFor({state:"detached"});

  const fixtureState = await fixture(), directory = fixtureState.devices["Windows workstation"].sessions.ses_primary.directory;
  const child = {...publishForm("frm_child"),sessionID:"ses_question_child",title:"Rückfrage einer Unteraufgabe"};
  const unrelated = {...publishForm("frm_unrelated"),sessionID:"ses_unrelated",title:"Nicht zu dieser Unterhaltung"};
  await change({questionSessions:[
    {id:"ses_question_child",parentID:"ses_primary",title:"Verborgene Unteraufgabe",directory,location:{directory}},
    {id:"ses_unrelated",title:"Andere Wurzel",directory,location:{directory}},
  ],forms:[child,unrelated]});
  await refresh(); await card("frm_child","ses_question_child").waitFor();
  check(await card("frm_unrelated","ses_unrelated").count() === 0, "unrelated session forms are not attributed to the selected chat");
  check(await page.locator("#session-list .session-item").filter({hasText:"Verborgene Unteraufgabe"}).count() === 0, "child question is reachable without adding child chats to the sidebar");
  check(await card("frm_child","ses_question_child").locator(".question-origin").isVisible(), "child request has a visible origin label");
  await field("frm_child","target","ses_question_child").locator('input[value="publish-original"]').check();
  await submit("frm_child","ses_question_child").click();
  await card("frm_child","ses_question_child").waitFor({state:"detached"});
  check((await records("frm_child"))[0].path === "/api/session/ses_question_child/form/frm_child/reply", "child answer stays attached to its original child session");

  const externalForm = {id:"frm_external",sessionID:"ses_primary",title:"Externer Schritt",fields:[{
    key:"visit",type:"external",title:"Eine externe Bestätigung",url:"https://example.test/never-load",
  }]};
  await seed([externalForm]); await ready("frm_external");
  check(await card("frm_external").locator('input[type="checkbox"]:checked').count() === 0, "external action is never automatically acknowledged");
  check(external.length === 0, "displaying an external URL causes no external request");
  await submit("frm_external").click();
  check((await records("frm_external")).length === 0, "unacknowledged external action cannot be submitted");
  await card("frm_external").locator('input[type="checkbox"]').check();
  await submit("frm_external").click(); await card("frm_external").waitFor({state:"detached"});
  check((await records("frm_external"))[0].body.answer.visit === true, "explicit external acknowledgement sends boolean true");

  await seed([publishForm("frm_cancel")]); await ready("frm_cancel");
  await card("frm_cancel").locator('[data-question-control="cancel"]').click();
  await page.locator("#confirm-dialog[open]").waitFor();
  check((await records("frm_cancel","DELETE")).length === 0, "cancel waits for the user's confirmation");
  await page.locator("#confirm-accept").click(); await card("frm_cancel").waitFor({state:"detached"});
  check((await records("frm_cancel","DELETE")).length === 1, "confirmed cancellation uses one DELETE on the original form");

  const legacy = {id:"que_multi",sessionID:"ses_primary",questions:[
    {header:"Ziel",question:"Welche Zuordnung soll verwendet werden?",options:[{label:"Original (Recommended)",description:"Originale Auswahl"},{label:"Alternative",description:"Andere Auswahl"}]},
    {header:"Umfang",question:"Welche Teile gehören dazu?",multiple:true,options:[{label:"Frontend",description:"Oberfläche"},{label:"Connector",description:"Lokale Verbindung"}]},
  ]};
  await change({device:"Linux legacy API",questions:[legacy]});
  await openDevice("Linux legacy API"); await ready("que_multi");
  const legacyFields = card("que_multi").locator("fieldset.question-field");
  check(await legacyFields.count() === 2, "V1 displays every question in one original request");
  check(await card("que_multi").locator("input:checked").count() === 0, "V1 recommended choice is not automatically selected");
  await legacyFields.nth(0).locator('input[value="__custom"]').check();
  await legacyFields.nth(0).locator("textarea").fill("Eigenes V1-Ziel ✓");
  await legacyFields.nth(1).locator('input[value="Frontend"]').check();
  await legacyFields.nth(1).locator('input[value="Connector"]').check();
  await submit("que_multi").click(); await card("que_multi").waitFor({state:"detached"});
  writes = await records("que_multi");
  check(writes.length === 1 && writes[0].path.startsWith("/question/que_multi/reply?directory="), "V1 reply preserves request ID and original directory scope");
  check(JSON.stringify(writes[0].body) === JSON.stringify({answers:[["Eigenes V1-Ziel ✓"],["Frontend","Connector"]]}), "V1 answer arrays preserve question order, custom text and selected labels");

  await change({forms:[publishForm("frm_phone")]}); await openDevice("Windows workstation"); await ready("frm_phone");
  await page.fill("#prompt-input", "Unveränderter Entwurf");
  for (const [width,height] of [[390,844],[320,568]]) {
    await page.setViewportSize({width,height});
    await page.waitForFunction(() => document.body.dataset.layout === "compact");
    await page.locator("#questions-jump").click();
    await noPageOverflow("phone-de-" + width);
    await reachableSubmit("frm_phone", "phone-de-" + width);
    check(await page.locator("#questions-status").isVisible(), width + ": waiting banner stays visible");
    check(await page.locator("#prompt-input").inputValue() === "Unveränderter Entwurf", width + ": resizing retains the existing composer draft");
    await page.screenshot({path:join(screenshots,"questions-phone-de-" + width + ".png")});
  }
  check((await records("frm_phone")).length === 0, "layout changes never submit or cancel a question");
  check(errors.length === 0, "production browser modules report no uncaught errors: " + errors.join("; "));
  check(external.length === 0, "all requests remain on the local fixture: " + external.join("; "));
  const report = {scenario:"questions",checks,errors,external,measurements,source:"Production Flask and browser modules; controlled OpenCode connector fixtures; Chromium viewport emulation."};
  await writeFile(join(screenshots,"questions-browser-result.json"),JSON.stringify(report,null,2)+"\n");
  console.log(JSON.stringify({scenario:"questions",checks,passed:true,screenshots}));
} catch (error) {
  await page.screenshot({path:join(screenshots,"questions-failure.png")}).catch(() => {});
  await writeFile(join(screenshots,"questions-browser-failure.json"),JSON.stringify({checks,error:String(error),errors,external,measurements},null,2)+"\n");
  throw error;
} finally {
  await context.close();
  await browser.close();
}
