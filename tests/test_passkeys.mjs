/** The passkey module must decode server options and post browser assertions. */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const source = new URL("../server/minicodebridge/static/passkeys.mjs", import.meta.url);
let modules = 0;

const bytes = value => Uint8Array.from(Buffer.from(value, "utf8"));
const b64u = value => Buffer.from(value).toString("base64url");
const response = body => ({ ok: true, status: 200, json: async () => body });
const failure = (status, error) => ({ ok: false, status, json: async () => ({ error }) });
const settle = () => new Promise(resolve => setTimeout(resolve, 25));

function documentFor(body) {
  return new JSDOM(`<!doctype html><html lang="en"><body>${body}</body></html>`, {
    url: "https://bridge.example.test/login",
  }).window;
}

/** Install only the globals the module reads, and restore them afterwards. */
async function load(window, overrides = {}) {
  const previous = new Map();
  const define = (name, value) => {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  define("window", window);
  define("document", window.document);
  define("navigator", window.navigator);
  define("FormData", window.FormData);
  define("PublicKeyCredential", overrides.PublicKeyCredential);
  define("fetch", overrides.fetch);
  define("location", overrides.location ?? { assign() { throw new Error("unexpected navigation"); } });
  Object.defineProperty(window.navigator, "credentials", {
    value: overrides.credentials ?? {}, configurable: true,
  });
  modules += 1;
  await import(source.href + "?case=" + modules);
  return () => {
    for (const [name, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, descriptor);
    }
    window.close();
  };
}

function loginWindow() {
  return documentFor(`
    <form method="post" action="/login"><input type="hidden" name="csrf_token" value="csrf-login"></form>
    <div data-passkey-block hidden>
      <button type="button" data-passkey-login>Sign in with a passkey</button>
      <p data-passkey-status hidden></p>
    </div>`);
}

test("a click requests usernameless options and posts the assertion", async () => {
  const window = loginWindow();
  const calls = [];
  const navigations = [];
  let requested = null;
  const credential = {
    id: "credential-id",
    rawId: bytes("raw-credential"),
    type: "public-key",
    authenticatorAttachment: "platform",
    getClientExtensionResults: () => ({ credProps: { rk: true } }),
    response: {
      clientDataJSON: bytes("client-data"),
      authenticatorData: bytes("authenticator-data"),
      signature: bytes("signature"),
      userHandle: bytes("user-handle"),
    },
  };
  const restore = await load(window, {
    PublicKeyCredential: function PublicKeyCredential() {},
    credentials: {
      async get(options) {
        requested = options.publicKey;
        return credential;
      },
    },
    location: { assign: url => navigations.push(url) },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url === "/login/passkey/options") {
        return response({
          challenge: b64u(bytes("challenge-value-0123456789")),
          rpId: "bridge.example.test",
          allowCredentials: [{ type: "public-key", id: b64u(bytes("existing-credential")), transports: ["internal"] }],
          userVerification: "required",
          timeout: 60000,
        });
      }
      if (url === "/login/passkey/verify") return response({ ok: true, redirect: "/" });
      throw new Error("unexpected request " + url);
    },
  });
  try {
    const block = window.document.querySelector("[data-passkey-block]");
    assert.equal(block.hidden, false);
    window.document.querySelector("[data-passkey-login]").click();
    await settle();

    assert.equal(calls[0].url, "/login/passkey/options");
    assert.equal(calls[0].init.headers["X-CSRF-Token"], "csrf-login");
    assert.ok(requested.challenge instanceof Uint8Array);
    assert.equal(Buffer.from(requested.challenge).toString(), "challenge-value-0123456789");
    assert.equal(Buffer.from(requested.allowCredentials[0].id).toString(), "existing-credential");
    assert.equal(requested.userVerification, "required");

    assert.equal(calls[1].url, "/login/passkey/verify");
    const body = JSON.parse(calls[1].init.body);
    assert.equal(body.credential.rawId, b64u("raw-credential"));
    assert.equal(body.credential.response.signature, b64u("signature"));
    assert.equal(body.credential.response.userHandle, b64u("user-handle"));
    assert.equal(body.credential.response.attestationObject, undefined);
    assert.deepEqual(navigations, ["/"]);
  } finally {
    restore();
  }
});

test("cancelled and rejected ceremonies stay on the page and explain why", async () => {
  const window = loginWindow();
  const restore = await load(window, {
    PublicKeyCredential: function PublicKeyCredential() {},
    credentials: {
      async get() {
        throw Object.assign(new Error("cancelled"), { name: "NotAllowedError" });
      },
    },
    fetch: async url => {
      if (url === "/login/passkey/options") {
        return response({ challenge: b64u(bytes("another-challenge-012345")), allowCredentials: [] });
      }
      throw new Error("unexpected request " + url);
    },
  });
  try {
    const button = window.document.querySelector("[data-passkey-login]");
    const status = window.document.querySelector("[data-passkey-status]");
    button.click();
    await settle();
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /cancelled|timeout/i);
    assert.equal(button.disabled, false);
  } finally {
    restore();
  }
});

test("a server error message replaces the status text", async () => {
  const window = loginWindow();
  const restore = await load(window, {
    PublicKeyCredential: function PublicKeyCredential() {},
    credentials: { async get() { throw new Error("should not run"); } },
    fetch: async () => failure(401, "Your passkey request expired. Please try again."),
  });
  try {
    const status = window.document.querySelector("[data-passkey-status]");
    window.document.querySelector("[data-passkey-login]").click();
    await settle();
    assert.equal(status.textContent, "Your passkey request expired. Please try again.");
    assert.equal(status.hidden, false);
  } finally {
    restore();
  }
});

test("browsers without WebAuthn keep the passkey block hidden", async () => {
  const window = loginWindow();
  const restore = await load(window, {
    PublicKeyCredential: undefined,
    credentials: undefined,
    fetch: async () => { throw new Error("no request expected"); },
  });
  try {
    assert.equal(window.document.querySelector("[data-passkey-block]").hidden, true);
  } finally {
    restore();
  }
});

test("enrollment posts name, reauthentication and attestation", async () => {
  const window = documentFor(`
    <div data-passkey-block hidden>
      <form data-passkey-add>
        <input type="hidden" name="csrf_token" value="csrf-security">
        <input name="name" value="iPhone">
        <input name="password" type="password" value="secret-password">
        <input name="code" value="123456">
        <p data-passkey-status hidden></p>
        <button type="submit">Add</button>
      </form>
    </div>`);
  const calls = [];
  const reloads = [];
  const restore = await load(window, {
    PublicKeyCredential: function PublicKeyCredential() {},
    credentials: {
      async create(options) {
        assert.equal(Buffer.from(options.publicKey.user.id).toString(), "user-handle");
        assert.equal(Buffer.from(options.publicKey.excludeCredentials[0].id).toString(), "existing");
        return {
          id: "new-credential",
          rawId: bytes("new-credential"),
          type: "public-key",
          authenticatorAttachment: "platform",
          getClientExtensionResults: () => ({}),
          response: {
            clientDataJSON: bytes("client-data"),
            attestationObject: bytes("attestation"),
            getTransports: () => ["internal", "hybrid"],
          },
        };
      },
    },
    location: { assign() {}, reload: () => reloads.push(true) },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url === "/account/security/passkey/options") {
        return response({
          challenge: b64u(bytes("registration-challenge")),
          rp: { id: "bridge.example.test", name: "MiniCodeBridge" },
          user: { id: b64u(bytes("user-handle")), name: "alice", displayName: "alice" },
          pubKeyCredParams: [],
          excludeCredentials: [{ type: "public-key", id: b64u(bytes("existing")) }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          timeout: 60000,
        });
      }
      if (url === "/account/security/passkey/register") return response({ ok: true });
      throw new Error("unexpected request " + url);
    },
  });
  try {
    const form = window.document.querySelector("[data-passkey-add]");
    assert.equal(window.document.querySelector("[data-passkey-block]").hidden, false);
    form.dispatchEvent(new window.Event("submit", { cancelable: true, bubbles: true }));
    await settle();

    assert.equal(calls[0].url, "/account/security/passkey/options");
    assert.deepEqual(JSON.parse(calls[0].init.body), { password: "secret-password", code: "123456" });
    assert.equal(calls[0].init.headers["X-CSRF-Token"], "csrf-security");

    assert.equal(calls[1].url, "/account/security/passkey/register");
    const body = JSON.parse(calls[1].init.body);
    assert.equal(body.name, "iPhone");
    assert.equal(body.password, "secret-password");
    assert.equal(body.code, "123456");
    assert.equal(body.credential.rawId, b64u("new-credential"));

    assert.equal(body.credential.response.attestationObject, b64u("attestation"));
    assert.deepEqual(body.credential.response.transports, ["internal", "hybrid"]);
    assert.deepEqual(reloads, [true]);
  } finally {
    restore();
  }
});
