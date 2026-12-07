import test from "node:test";
import assert from "node:assert/strict";
import { collectConversationExport, conversationExportFilename, downloadConversationExport } from "../server/minicodebridge/static/export.mjs";

const session = { id: "ses_original", title: "Analyse 🌍", location: { directory: "K:\\Worktree" }, model: { id: "model", providerID: "provider" } };
const options = {
  version: 2, sessionID: session.id, directory: "/project",
  project: { id: "project_original", canonical: "/project" },
  device: { id: "device_original", name: "My computer", platform: "windows", version: "0.1.1", token: "never-export", csrf_token: "never-export" },
  now: () => new Date("2026-12-07T12:00:00Z"),
};
const message = (id, index) => ({ id, type: "assistant", time: { created: 1000 }, tokens: { input: 20, output: index, reasoning: 3 }, content: [{ type: "text", text: "**Original** " + index }, { type: "tool", state: { content: [{ type: "text", text: "line\n\t🔭" }] } }], future_field: { retained: true } });

test("export reads every V2 page and retains raw records, original IDs and chronological source order", async () => {
  const commands = [], progress = [];
  const all = Array.from({ length: 105 }, (_, index) => message("msg_" + index, index));
  const pages = [all.slice(55).reverse(), all.slice(5, 55).reverse(), all.slice(0, 5).reverse()];
  let next = 0;
  const result = await collectConversationExport({ ...options, onProgress: item => progress.push(item), read: async command => {
    commands.push(command);
    if (!command.path.includes("/message")) return { data: session };
    const data = pages[next++];
    return { data, cursor: { next: next < pages.length ? "opaque+cursor/" + next : null } };
  } });
  assert.deepEqual(result.messages, all);
  assert.deepEqual(progress.map(p => p.messages), [0, 50, 100, 105]);
  assert.equal(result.snapshot.all_message_pages_collected, true);
  assert.equal(result.snapshot.page_count, 3);
  assert.equal(result.snapshot.message_count, 105);
  assert.equal(result.snapshot.consistency, "best-effort");
  assert.equal(result.snapshot.session_metadata_changed, false);
  assert.equal(commands.length, 5);
  assert.ok(commands.every(c => c.method === "GET" && c.body === null));
  assert.equal(new URL("https://local" + commands[2].path).searchParams.get("cursor"), "opaque+cursor/1");
  assert.equal(new URL("https://local" + commands[2].path).searchParams.has("order"), false);
  assert.equal(JSON.stringify(result).includes("never-export"), false);
  assert.equal(result.session.id, "ses_original");
});

test("legacy export uses session directory and preserves info/parts without reordering equal timestamps", async () => {
  const raw = [{ info: { id: "b", role: "assistant", time: { created: 1000 } }, parts: [{ type: "text", text: "first" }] }, { info: { id: "a", role: "user", time: { created: 1000 } }, parts: [{ type: "text", text: "second" }] }];
  const commands = [];
  const result = await collectConversationExport({ ...options, version: 1, read: async command => {
    commands.push(command);
    return command.path.includes("/message") ? raw : session;
  } });
  assert.deepEqual(result.messages, raw);
  assert.equal(new URL("https://local" + commands[1].path).searchParams.get("directory"), "K:\\Worktree");
  assert.equal(new URL("https://local" + commands[1].path).searchParams.has("limit"), false);
});

test("overlap is deduplicated by actual ID and records without IDs are still retained", async () => {
  let page = 0;
  const newest = message("new", 2), oldest = message("old", 1), anonymous = { type: "event", data: "keep" };
  const result = await collectConversationExport({ ...options, read: async command => {
    if (!command.path.includes("/message")) return session;
    return page++ === 0 ? { data: [newest, oldest], cursor: { next: "next" } } : { data: [oldest, anonymous], cursor: { next: null } };
  } });
  assert.deepEqual(result.messages, [anonymous, oldest, newest]);
  assert.equal(result.snapshot.overlapping_records_removed, 1);
});

test("export records concurrent metadata changes honestly and snapshots its source context", async () => {
  let calls = 0;
  const project = { id: "initial" };
  const result = await collectConversationExport({ ...options, project, read: async command => {
    project.id = "another-project";
    if (command.path.includes("/message")) return { data: [] };
    return calls++ === 0 ? session : { ...session, title: "Changed elsewhere" };
  } });
  assert.equal(result.source.project.id, "initial");
  assert.equal(result.session_at_start.title, session.title);
  assert.equal(result.session.title, "Changed elsewhere");
  assert.equal(result.snapshot.session_metadata_changed, true);
});

test("repeated or invalid cursors fail rather than producing a partial export", async () => {
  for (const cursor of ["loop", 12, {}]) {
    await assert.rejects(collectConversationExport({ ...options, read: async command => command.path.includes("/message") ? { data: [message("msg", 1)], cursor: { next: cursor } } : session }), /cursor/);
  }
});

test("legacy unexpected pagination is not silently discarded", async () => {
  await assert.rejects(collectConversationExport({ ...options, version: 1, read: async command => command.path.includes("/message") ? { data: [], cursor: { next: "more" } } : session }), /cannot be exported completely/);
});

test("an endless sequence of different empty page cursors is bounded without a partial result", async () => {
  let pages = 0;
  await assert.rejects(collectConversationExport({ ...options, maxPages: 3, read: async command => {
    if (!command.path.includes("/message")) return session;
    return { data: [], cursor: { next: "empty-" + ++pages } };
  } }), /too large/);
  assert.equal(pages, 3);
});

test("an unavailable page or deleted/mismatched session aborts the whole operation", async () => {
  let pages = 0;
  await assert.rejects(collectConversationExport({ ...options, read: async command => {
    if (!command.path.includes("/message")) return session;
    if (pages++ > 0) throw new Error("Computer offline");
    return { data: [message("msg", 1)], cursor: { next: "more" } };
  } }), /Computer offline/);
  await assert.rejects(collectConversationExport({ ...options, read: async () => ({ ...session, id: "another" }) }), /invalid session/);
  let metadataCalls = 0;
  await assert.rejects(collectConversationExport({ ...options, read: async command => {
    if (command.path.includes("/message")) return { data: [] };
    if (++metadataCalls === 2) throw new Error("Session deleted");
    return session;
  } }), /Session deleted/);
});

test("cancellation prevents subsequent reads even if an in-flight reply arrives late", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(collectConversationExport({ ...options, signal: controller.signal, read: async () => {
    calls += 1;
    controller.abort();
    return session;
  } }), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("size limits fail explicitly without truncating records", async () => {
  await assert.rejects(collectConversationExport({ ...options, maxBytes: 1500, read: async command => command.path.includes("/message") ? { data: [{ id: "large", content: [{ type: "text", text: "x".repeat(2000) }] }] } : session }), /too large/);
});

test("download filenames are safe and independent of conversation text or locale", () => {
  const filename = conversationExportFilename({ session: { id: "../ses:demo", title: "CON/..\\<script>" }, snapshot: { completed_at: "2026-12-07T12:00:00.000Z" } });
  assert.equal(filename, "minicodebridge-___ses_demo-20261207T120000000Z.json");
  assert.doesNotMatch(filename, /[<>:"/\\|?*]/);
});

test("the final formatted UTF-8 download also respects the size bound before creating a URL", () => {
  let created = false;
  const document = { nested: [{ unicode: "🌍".repeat(10), fields: { a: 1, b: 2 } }] };
  const compact = new TextEncoder().encode(JSON.stringify(document)).length;
  assert.throws(() => downloadConversationExport(document, {
    maxBytes: compact,
    urls: { createObjectURL() { created = true; } },
  }), /too large/);
  assert.equal(created, false);
});
