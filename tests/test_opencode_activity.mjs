import assert from "node:assert/strict";
import test from "node:test";
import { operation, sessionActivitySnapshot } from "../server/minicodebridge/static/opencode.mjs";

test("activity requests use the directory-scoped V1 map and the unfiltered global V2 map", () => {
  const directory = "C:\\Worktrees\\demo & more";
  const legacy = operation(1, "activity", { directory });
  const url = new URL(legacy.path, "http://local");
  assert.equal(legacy.method, "GET");
  assert.equal(legacy.body, null);
  assert.equal(url.pathname, "/session/status");
  assert.deepEqual([...url.searchParams], [["directory", directory]]);
  assert.throws(() => operation(1, "activity"), /directory/);
  assert.deepEqual(operation(2, "activity", { directory, projectID: "project_a", cursor: "ignored" }), {
    method: "GET", path: "/api/session/active", body: null,
  });
});

test("V1 status maps retain IDs and normalize only explicit states without changing source records", () => {
  const source = {
    ses_busy: { type: "busy" },
    ses_retry: { type: "retry", attempt: 2, message: "Private provider error", next: 1780000000000 },
    ses_idle: { type: "idle" },
  };
  const before = structuredClone(source);
  assert.deepEqual([...sessionActivitySnapshot(1, source)], [
    ["ses_busy", { type: "busy" }], ["ses_retry", { type: "retry" }], ["ses_idle", { type: "idle" }],
  ]);
  assert.deepEqual(source, before);
  assert.equal(sessionActivitySnapshot(1, {}).size, 0);
});

test("V2 requires its complete data envelope and maps running to busy", () => {
  const source = { data: { ses_original: { type: "running" } } };
  const before = structuredClone(source);
  assert.deepEqual([...sessionActivitySnapshot(2, source)], [["ses_original", { type: "busy" }]]);
  assert.deepEqual(source, before);
  assert.equal(sessionActivitySnapshot(2, { data: {} }).size, 0);
  assert.deepEqual([...sessionActivitySnapshot(2, { data: { sesOriginal: { type: "running" } } })], [["sesOriginal", { type: "busy" }]], "the upstream ID schema requires the ses prefix but no underscore");
});

test("invalid or partial activity responses cannot imply idle for omitted conversations", () => {
  for (const version of [1, 2]) {
    for (const payload of [null, [], "", 1, { error: "Unavailable" }]) {
      assert.throws(() => sessionActivitySnapshot(version, payload));
    }
    const wrap = value => version === 1 ? value : { data: value };
    for (const value of [
      [], null, { invalid_id: { type: "busy" } }, { ses_a: null },
      { ses_a: [] }, { ses_a: { type: "unknown" } },
      { ses_a: { type: version === 1 ? "busy" : "running", surprise: true } },
      { ses_ok: { type: version === 1 ? "busy" : "running" }, ses_bad: { type: "failed" } },
    ]) assert.throws(() => sessionActivitySnapshot(version, wrap(value)));
  }
  for (const payload of [{}, { ses_a: { type: "running" } }, { data: {}, cursor: { next: "more" } }, { data: { ses_a: { type: "idle" } } }]) {
    assert.throws(() => sessionActivitySnapshot(2, payload));
  }
  for (const extra of [{ attempt: -1 }, { attempt: 0.5 }, { message: {} }, { next: Infinity }, { next: -1 }]) {
    assert.throws(() => sessionActivitySnapshot(1, { ses_a: { type: "retry", ...extra } }));
  }
  assert.throws(() => sessionActivitySnapshot(0, {}));
});
