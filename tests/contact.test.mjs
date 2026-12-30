// Run with: node --test tests/contact.test.mjs
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import worker from "../worker/index.js";

const config = JSON.parse(await fs.readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const staging = JSON.parse(await fs.readFile(new URL("../wrangler.staging.jsonc", import.meta.url), "utf8"));
const originalFetch = globalThis.fetch;
const originalError = console.error;
let sent, verified, env, tokenValid, verificationHost, emailFails;

beforeEach(() => {
  sent = [];
  verified = [];
  tokenValid = true;
  verificationHost = null;
  emailFails = false;
  env = {
    ...config.vars,
    TURNSTILE_SECRET: "test-only-secret",
    EMAIL: {
      async send(message) {
        if (emailFails) throw Object.assign(new Error("send failed"), { code: "E_TEST" });
        sent.push(message);
        return { messageId: "test-message" };
      },
    },
    ASSETS: {
      async fetch(request) {
        return new Response("asset:" + new URL(request.url).pathname, { status: 404 });
      },
    },
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert.equal(options.method, "POST");
    const params = new URLSearchParams(options.body);
    verified.push(Object.fromEntries(params));
    return Response.json({
      success: tokenValid && params.get("response") === "valid-token",
      hostname: verificationHost || "bookyap.com",
    });
  };
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalError;
});

function fields(overrides = {}) {
  const base = {
    _return: "contact/",
    _back: "/contact/",
    name: "Jane Doe",
    email: "jane@example.com",
    subject: "Book recommendation",
    message: "Hello,\nI would like more information.",
    website_url: "",
    _wpcf7: "2018",
    _wpcf7_version: "6.1.7",
    _wpcf7_ak_hp_textarea: "",
    _wpcf7_ak_js: "96",
    "cf-turnstile-response": "valid-token",
  };
  const names = { name: "your-name", email: "your-email", subject: "your-subject", message: "your-message" };
  return Object.fromEntries(Object.entries({ ...base, ...overrides }).map(([k, v]) => [names[k] || k, v]));
}

function request(overrides = {}, options = {}) {
  const origin = options.site || "https://bookyap.com";
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  if (options.origin !== null) headers.Origin = options.origin || origin;
  let body;
  if (options.multipart || options.file) {
    body = new FormData();
    for (const [k, v] of Object.entries(fields(overrides))) body.append(k, v);
    if (options.file) body.append("attachment", options.file, options.file.name);
  } else {
    body = new URLSearchParams(fields(overrides));
  }
  return new Request(origin + "/api/contact", {
    method: options.method || "POST",
    headers,
    body: options.method === "GET" ? undefined : body,
  });
}

async function submit(overrides = {}, options = {}) {
  const response = await worker.fetch(request(overrides, options), env);
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* redirect or plain text */ }
  return { response, status: response.status, data };
}

test("sends a valid submission with all email details", async () => {
  const r = await submit({ _page: "https://bookyap.com/contact/?utm_source=test" }, { multipart: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, redirect: "/contact/?sent=1" });
  assert.equal(verified.length, 1);
  assert.equal(verified[0].secret, "test-only-secret");
  assert.equal(verified[0].response, "valid-token");
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.deepEqual(m.from, { name: "BookYap Website", email: "leads@bookyap.com" });
  assert.equal(m.to, "info@bookyap.com");
  assert.equal(m.replyTo, "jane@example.com");
  assert.equal(m.subject, "New lead from bookyap.com - Jane Doe - Book recommendation");
  assert.ok(!m.text.includes("_wpcf7"));
  assert.ok(!m.text.includes("your-name:"));
  for (const value of ["Jane Doe", "jane@example.com", "Book recommendation", "I would like more information.", "https://bookyap.com/contact/?utm_source=test"]) {
    assert.ok(m.text.includes(value), value);
    assert.ok(m.html.includes(value), value);
  }
  assert.match(m.text, /Time \(America\/Chicago\): .*(CST|CDT)/);
  assert.match(m.html, /Time \(America\/Chicago\)/);
  assert.ok(!m.text.includes("valid-token"));
  assert.equal(m.attachments, undefined);
});

test("accepts the original URL-encoded form and native browser fallback", async () => {
  const response = await worker.fetch(request({}, { headers: { Accept: "text/html" } }), env);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), "/contact/?sent=1");
  assert.equal(sent.length, 1);
});

test("supports multiple recipients, www, and staging", async () => {
  env.LEAD_TO = " one@example.com, two@example.com ,three@example.com, ";
  verificationHost = "www.bookyap.com";
  assert.equal((await submit({}, { site: "https://www.bookyap.com" })).status, 200);
  assert.deepEqual(sent[0].to, ["one@example.com", "two@example.com", "three@example.com"]);
  verificationHost = "bookyap-com-staging.sharegiver.workers.dev";
  assert.equal((await submit({}, { site: "https://bookyap-com-staging.sharegiver.workers.dev" })).status, 200);
  assert.equal(sent.length, 2);
});

test("escapes HTML and ignores untrusted page URLs", async () => {
  const r = await submit({
    message: '<script>alert("x")<\/script> & more',
    phone: "<b>555</b>",
    _page: "https://evil.example/",
    _back: "//evil.example/",
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.redirect, "/contact/?sent=1");
  assert.ok(!sent[0].html.includes("<script>"));
  assert.ok(sent[0].html.includes("&lt;script&gt;"));
  assert.ok(sent[0].html.includes("&lt;b&gt;555&lt;/b&gt;"));
  assert.ok(sent[0].text.includes("Page: https://bookyap.com/contact/"));
});

for (const key of ["name", "email"]) {
  test("rejects a missing " + key, async () => {
    const r = await submit({ [key]: "   " });
    assert.equal(r.status, 400);
    assert.equal(r.data.ok, false);
    assert.equal(sent.length, 0);
  });
}

test("rejects invalid email addresses and header injection", async () => {
  for (const email of ["not-an-email", "a@b", "a@example.com,b@example.com", "a@example.com\r\nBcc: b@example.com"]) {
    assert.equal((await submit({ email })).status, 400, email);
  }
  assert.equal((await submit({ name: "Jane\r\nBcc: b@example.com" })).status, 400);
  assert.equal(sent.length, 0);
});

test("allows an empty optional subject and message, as the BookYap form does", async () => {
  assert.equal((await submit({ subject: "" })).status, 200);
  assert.equal((await submit({ subject: "", message: "" })).status, 200);
  assert.ok(sent[1].text.includes("Message: (no message)"));
  assert.equal(sent[1].subject, "New lead from bookyap.com - Jane Doe");
});

test("preserves field length limits and rejects duplicate fields and added recipient fields", async () => {
  assert.equal((await submit({ name: "a".repeat(400) })).status, 200);
  assert.equal((await submit({ name: "a".repeat(401) })).status, 400);
  assert.equal((await submit({ message: "a".repeat(2001) })).status, 400);
  const body = new URLSearchParams(fields());
  body.append("your-name", "Another name");
  const duplicate = await worker.fetch(new Request("https://bookyap.com/api/contact", {
    method: "POST", headers: { Origin: "https://bookyap.com", Accept: "application/json" }, body,
  }), env);
  assert.equal(duplicate.status, 400);
  assert.equal(sent.length, 1);
  assert.equal((await submit({ LEAD_TO: "attacker@example.com", to: "attacker@example.com" })).status, 200);
  assert.equal(sent[1].to, "info@bookyap.com");
});

test("rejects bad or missing Turnstile tokens", async () => {
  assert.equal((await submit({ "cf-turnstile-response": "bad-token" })).status, 400);
  assert.equal((await submit({ "cf-turnstile-response": "" })).status, 400);
  tokenValid = false;
  assert.equal((await submit()).status, 400);
  tokenValid = true;
  verificationHost = "another-site.example";
  assert.equal((await submit()).status, 400);
  assert.equal(sent.length, 0);
});

test("fails closed when Turnstile is unavailable or not configured", async () => {
  delete env.TURNSTILE_SECRET;
  assert.equal((await submit()).status, 503);
  env.TURNSTILE_SECRET = "test-only-secret";
  globalThis.fetch = async () => { throw new Error("network"); };
  assert.equal((await submit()).status, 503);
  assert.equal(sent.length, 0);
});

test("silently drops honeypot submissions", async () => {
  const r = await submit({ website_url: "https://spam.example" });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(sent.length, 0);
  assert.equal(verified.length, 0);
});

test("silently drops the alternate honeypot", async () => {
  const r = await submit({ fx_hp: "spam" });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 0);
});

test("rejects foreign, null, and missing origins", async () => {
  for (const origin of ["https://evil.example", "https://bookyap.com.evil.example", "http://bookyap.com", "null"]) {
    const r = await submit({}, { origin });
    assert.equal(r.status, 403, origin);
  }
  assert.equal((await submit({}, { origin: null })).status, 403);
  assert.equal((await submit({}, { origin: null, headers: { Referer: "https://evil.example/page" } })).status, 403);
  // A foreign Origin must not be overridden by an approved Referer.
  assert.equal((await submit({}, { origin: "https://evil.example", headers: { Referer: "https://bookyap.com/contact/" } })).status, 403);
  assert.equal(sent.length, 0);
  assert.equal((await submit({}, { origin: null, headers: { Referer: "https://bookyap.com/contact/" } })).status, 200);
});

test("rejects unexpected file uploads and ignores an empty file input", async () => {
  const file = new File(["hello attachment"], "resume.txt", { type: "text/plain" });
  assert.equal((await submit({}, { file })).status, 400);
  assert.equal(sent.length, 0);

  const empty = new File([], "", { type: "application/octet-stream" });
  assert.equal((await submit({}, { file: empty })).status, 200);
  assert.equal(sent[0].attachments, undefined);
});

test("returns an error if email delivery fails", async () => {
  emailFails = true;
  const r = await submit();
  assert.equal(r.status, 502);
  assert.equal(r.data.ok, false);
  const native = await worker.fetch(request({}, { headers: { Accept: "text/html" } }), env);
  assert.equal(native.status, 303);
  assert.equal(native.headers.get("Location"), "/contact/?sent=0");
});

test("rejects unsupported methods and content types", async () => {
  const get = await submit({}, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.response.headers.get("Allow"), "POST");
  const response = await worker.fetch(new Request("https://bookyap.com/api/contact", {
    method: "POST",
    headers: { Origin: "https://bookyap.com", Accept: "application/json", "Content-Type": "application/json" },
    body: "{}",
  }), env);
  assert.equal(response.status, 415);
});

test("passes all other requests to static assets", async () => {
  for (const path of ["/", "/contact/", "/missing-page", "/api/other"]) {
    const response = await worker.fetch(new Request("https://bookyap.com" + path), env);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "asset:" + path);
  }
});

test("deployment configuration and form markup match", async () => {
  for (const c of [config, staging]) {
    assert.deepEqual(c.send_email, [{ name: "EMAIL" }]);
    assert.deepEqual(c.assets.run_worker_first, ["/api/contact"]);
    assert.equal(c.vars.LEAD_TO, "info@bookyap.com");
    assert.equal(c.vars.TURNSTILE_SECRET, undefined);
  }
  assert.equal(config.name, "bookyap-com");
  assert.equal(staging.name, "bookyap-com-staging");
  const html = await fs.readFile(new URL("../contact/index.html", import.meta.url), "utf8");
  assert.match(html, /<form action="\/api\/contact" method="post" class="wpcf7-form init"/);
  assert.ok(html.includes('class="cf-turnstile" data-sitekey="0x4AAAAAAF3nwn6YnOm37mYa"'));
  assert.ok(html.includes('<script src="/by-forms.js" defer>' + '</' + 'script>'));
  assert.ok(!html.includes("https://forms.bookyap.com/send.php"));
  for (const name of ["your-name", "your-email", "your-subject", "your-message", "website_url"]) {
    assert.ok(html.includes('name="' + name + '"'), name);
  }
});
