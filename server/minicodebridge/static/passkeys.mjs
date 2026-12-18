/** Passkey ceremonies for sign-in and enrollment.
 *
 * The server sends WebAuthn options as JSON with base64url strings, exactly
 * like `PublicKeyCredential.parseRequestOptionsFromJSON()` expects.  Browsers
 * without that helper get the same options decoded here, so the module also
 * works with Safari on iOS 16 and older Chromium builds.
 */
import { t } from "./i18n.mjs";

function fromBase64Url(value) {
  if (typeof value !== "string" || !value) return new Uint8Array();
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = globalThis.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function toBase64Url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function csrfToken() {
  return globalThis.document?.querySelector('input[name="csrf_token"]')?.value || "";
}

async function postJSON(url, body) {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken() },
    body: JSON.stringify(body),
  });
  let payload = {};
  try { payload = await response.json(); } catch { /* A proxy may answer without JSON. */ }
  if (!response.ok) {
    throw new Error(typeof payload.error === "string" ? payload.error : "The passkey request failed. Please try again.");
  }
  return payload;
}

function creationOptions(options) {
  return {
    ...options,
    challenge: fromBase64Url(options.challenge),
    user: { ...options.user, id: fromBase64Url(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map(item => ({ ...item, id: fromBase64Url(item.id) })),
  };
}

function requestOptions(options) {
  return {
    ...options,
    challenge: fromBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials || []).map(item => ({ ...item, id: fromBase64Url(item.id) })),
  };
}

function serialize(credential) {
  const response = credential.response;
  const result = {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults ? credential.getClientExtensionResults() : {},
    response: { clientDataJSON: toBase64Url(response.clientDataJSON) },
  };
  if (credential.authenticatorAttachment) result.authenticatorAttachment = credential.authenticatorAttachment;
  if (response.attestationObject) {
    result.response.attestationObject = toBase64Url(response.attestationObject);
    if (typeof response.getTransports === "function") result.response.transports = response.getTransports();
  } else {
    result.response.authenticatorData = toBase64Url(response.authenticatorData);
    result.response.signature = toBase64Url(response.signature);
    if (response.userHandle) result.response.userHandle = toBase64Url(response.userHandle);
  }
  return result;
}

function showStatus(element, text) {
  if (!element) return;
  element.textContent = text || "";
  element.hidden = !text;
}

function failureText(error) {
  if (error && error.name === "NotAllowedError") return t("Passkey cancellation or timeout. Please try again.");
  if (error && error.name === "NotSupportedError") return t("This browser cannot use passkeys.");
  if (error && error.name === "SecurityError") return t("Passkeys are not available for this host name.");
  return t(error?.message || "The passkey request failed. Please try again.");
}

function initializeLogin(document) {
  const block = document.querySelector("[data-passkey-block]");
  const button = document.querySelector("[data-passkey-login]");
  if (!block || !button) return;
  block.hidden = false;
  const status = document.querySelector("[data-passkey-status]");
  button.addEventListener("click", async () => {
    button.disabled = true;
    showStatus(status, "");
    try {
      const options = await postJSON("/login/passkey/options", {});
      const assertion = await navigator.credentials.get({ publicKey: requestOptions(options) });
      if (!assertion) throw new Error(t("The passkey request failed. Please try again."));
      const result = await postJSON("/login/passkey/verify", { credential: serialize(assertion) });
      globalThis.location.assign(typeof result.redirect === "string" ? result.redirect : "/");
    } catch (error) {
      showStatus(status, failureText(error));
      button.disabled = false;
    }
  });
}

function initializeEnrollment(document) {
  const form = document.querySelector("[data-passkey-add]");
  const block = form?.closest("[data-passkey-block]") || document.querySelector("[data-passkey-block]");
  if (!form) return;
  if (block) block.hidden = false;
  const status = document.querySelector("[data-passkey-status]");
  const button = form.querySelector('button[type="submit"]');
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button) button.disabled = true;
    showStatus(status, "");
    try {
      const data = new FormData(form);
      const name = String(data.get("name") || "").trim().slice(0, 80);
      const password = String(data.get("password") || "");
      const code = String(data.get("code") || "");
      const options = await postJSON("/account/security/passkey/options", { password, code });
      const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
      if (!credential) throw new Error(t("The passkey request failed. Please try again."));
      await postJSON("/account/security/passkey/register", {
        credential: serialize(credential), name, password, code,
      });
      globalThis.location.reload();
    } catch (error) {
      showStatus(status, failureText(error));
      if (button) button.disabled = false;
    }
  });
}

if (globalThis.document && globalThis.PublicKeyCredential && globalThis.navigator?.credentials) {
  initializeLogin(globalThis.document);
  initializeEnrollment(globalThis.document);
}
