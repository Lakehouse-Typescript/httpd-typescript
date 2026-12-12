import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { createConnection } from "node:net";
import { Readable } from "node:stream";
import { createSecureContext } from "node:tls";
import { test } from "node:test";
import { HttpApplication } from "../dist/index.js";
import { h2Request, openHttp2, rawRequest, request, tlsRequest, text } from "./helpers.mjs";

const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));

test("HTTPS listener handles requests and invokes its SNI callback", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  app.get("/secure", (context) => context.text("secure"));
  const names = [];
  const context = createSecureContext({ key, cert });
  const server = await app.listenTls({
    host: "127.0.0.1",
    port: 0,
    key,
    cert,
    ca: cert,
    maxVersion: "TLSv1.3",
    maxHeaderSize: 16_384,
    maxHeadersCount: 32,
    maxRequestsPerSocket: 10,
    requestTimeoutMs: 10_000,
    headersTimeoutMs: 5_000,
    keepAliveTimeoutMs: 2_000,
    backlog: 32,
    SNICallback: (servername, callback) => {
      names.push(servername);
      callback(null, context);
    },
  });
  t.after(() => app.close());

  const response = await tlsRequest(server.address().port, { path: "/secure" });
  assert.equal(response.status, 200);
  assert.equal(text(response), "secure");
  assert.deepEqual(names, ["localhost"]);
});

test("HTTP/2 TLS serves HTTP/2 and HTTP/1.1 fallback requests", async (t) => {
  const completions = [];
  const app = new HttpApplication({
    onError: () => {},
    onRequestComplete: (entry) => completions.push(entry),
  });
  app.get("/hello", (context) => context.json({ protocol: context.request.httpVersion }));
  app.get("/framing", async (context) => {
    context.header("content-length", ["02", "2"]);
    await context.sendStream(Readable.from(["ok"]));
  });
  const server = await app.listenHttp2Tls({
    host: "127.0.0.1",
    port: 0,
    key,
    cert,
    ca: cert,
    maxVersion: "TLSv1.3",
    maxHeaderListPairs: 64,
    maxConcurrentStreams: 4,
    streamTimeoutMs: 1_000,
  });
  const session = openHttp2(server.address().port);
  t.after(async () => {
    session.destroy();
    await app.close();
  });

  await once(session, "connect");
  const h2 = await h2Request(session, { ":method": "GET", ":path": "/hello", ":authority": "localhost" });
  assert.equal(h2.status, 200);
  assert.deepEqual(JSON.parse(text(h2)), { protocol: "2.0" });
  const completedH2Request = completions.find((entry) => entry.method === "GET" && entry.path === "/hello");
  assert.equal(completedH2Request?.remoteAddress, "127.0.0.1");
  const normalizedLength = await h2Request(session, {
    ":method": "GET",
    ":path": "/framing",
    ":authority": "localhost",
  });
  assert.equal(normalizedLength.status, 200);
  assert.equal(normalizedLength.headers["content-length"], "2");
  assert.equal(text(normalizedLength), "ok");
  const badAuthority = await h2Request(session, {
    ":method": "GET",
    ":path": "/hello",
    ":authority": "localhost",
    host: "other.example",
  });
  assert.equal(badAuthority.status, 400);
  const fallback = await tlsRequest(server.address().port, { path: "/hello" });
  assert.equal(fallback.status, 200);
  assert.deepEqual(JSON.parse(text(fallback)), { protocol: "1.1" });
});

test("HTTP/2 validation, standard CONNECT, and forced session close are handled", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  await assert.rejects(app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert, maxHeaderListPairs: 3 }), /maxHeaderListPairs/);
  await assert.rejects(app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert, maxConcurrentStreams: -1 }), /maxConcurrentStreams/);
  await assert.rejects(app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert, streamTimeoutMs: -1 }), /streamTimeoutMs/);

  const server = await app.listenHttp2Tls({
    host: "127.0.0.1",
    port: 0,
    key,
    cert,
    maxConcurrentStreams: 2,
    streamTimeoutMs: 40,
  });
  const session = openHttp2(server.address().port);
  await once(session, "connect");
  t.after(async () => {
    session.destroy();
    await app.close();
  });
  const tunnel = await h2Request(session, {
    ":method": "CONNECT",
    ":authority": "example.test:443",
  });
  assert.equal(tunnel.status, 501);
  assert.equal(tunnel.headers["cache-control"], "no-store");
  const missingPort = await h2Request(session, {
    ":method": "CONNECT",
    ":authority": "example.test",
  });
  assert.equal(missingPort.status, 400);

  const incompleteBodyStatus = await new Promise((resolve, reject) => {
    const stream = session.request({
      ":method": "CONNECT",
      ":authority": "example.test",
    }, { endStream: false });
    let status;
    const timeout = setTimeout(() => {
      stream.destroy();
      reject(new Error("HTTP/2 CONNECT rejection response was not received"));
    }, 1_000);
    stream.once("response", (headers) => {
      status = headers[":status"];
      clearTimeout(timeout);
      resolve(status);
      stream.destroy();
    });
    stream.once("error", (error) => {
      if (status !== undefined) return;
      clearTimeout(timeout);
      reject(error);
    });
    stream.write("partial request body");
  });
  assert.equal(incompleteBodyStatus, 400);
  app.closeAllConnections();
});

test("HTTP/2 request body inactivity returns a no-store timeout response", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  app.post("/wait", async (context) => {
    await context.bodyBytes();
    context.text("received");
  });
  const server = await app.listenHttp2Tls({
    host: "127.0.0.1",
    port: 0,
    key,
    cert,
    streamTimeoutMs: 40,
  });
  const session = openHttp2(server.address().port);
  t.after(async () => {
    session.destroy();
    await app.close();
  });
  await once(session, "connect");

  const response = await new Promise((resolve, reject) => {
    const stream = session.request({
      ":method": "POST",
      ":path": "/wait",
      ":authority": "localhost",
      "content-type": "application/octet-stream",
    });
    let headers = {};
    const chunks = [];
    const timeout = setTimeout(() => {
      stream.destroy();
      reject(new Error("HTTP/2 timeout response was not received"));
    }, 1_000);
    stream.once("response", (value) => { headers = value; });
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once("end", () => {
      clearTimeout(timeout);
      resolve({ status: headers[":status"], headers, body: Buffer.concat(chunks) });
    });
    stream.once("error", (error) => {
      clearTimeout(timeout);
      if (headers[":status"] !== undefined) resolve({ status: headers[":status"], headers, body: Buffer.concat(chunks) });
      else reject(error);
    });
  });
  assert.equal(response.status, 408);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("HTTP/2 stream timeouts reset open requests and destroy already-started responses", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  app.get("/early", (context) => context.text("early"));
  app.get("/partial", async (context) => {
    context.response.writeHead(200, { "content-type": "text/plain" });
    context.response.write("partial");
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  const server = await app.listenHttp2Tls({
    host: "127.0.0.1",
    port: 0,
    key,
    cert,
    streamTimeoutMs: 40,
  });
  const session = openHttp2(server.address().port);
  t.after(async () => {
    session.destroy();
    await app.close();
  });
  await once(session, "connect");

  const openRequest = (path) => new Promise((resolve, reject) => {
    const stream = session.request({ ":method": "GET", ":path": path, ":authority": "localhost" }, { endStream: false });
    const chunks = [];
    let status;
    let settled = false;
    const timeout = setTimeout(() => {
      stream.destroy();
      reject(new Error(`HTTP/2 stream ${path} was not closed`));
    }, 1_000);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ status, body: Buffer.concat(chunks).toString() });
    };
    stream.once("response", (headers) => { status = headers[":status"]; });
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once("close", finish);
    stream.once("error", () => { if (status !== undefined) finish(); });
    stream.write("body");
  });

  const early = await openRequest("/early");
  assert.equal(early.status, 200);
  assert.equal(early.body, "early");
  const partial = await openRequest("/partial");
  assert.equal(partial.status, 200);
  assert.equal(partial.body, "partial");
});

test("aborted uploads stop body processing and report an aborted request", async (t) => {
  const completed = [];
  const app = new HttpApplication({
    onError: () => {},
    onRequestComplete: (entry) => completed.push(entry),
  });
  app.post("/upload", async (context) => {
    await context.bodyBytes(100);
    context.text("complete");
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const socket = createConnection({ host: "127.0.0.1", port: server.address().port });
  await once(socket, "connect");
  socket.write("POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\nx");
  await new Promise((resolve) => setTimeout(resolve, 15));
  socket.destroy();
  for (let index = 0; index < 50 && !completed.some((entry) => entry.path === "/upload"); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(completed.some((entry) => entry.path === "/upload" && entry.aborted));
});

test("HTTP/1 parser rejects malformed targets and oversized headers", async (t) => {
  const completed = [];
  const app = new HttpApplication({
    onError: () => {},
    onRequestComplete: (entry) => completed.push(entry),
  });
  app.get("/target", (context) => context.text(context.url.href));
  const server = await app.listen({ host: "127.0.0.1", port: 0, maxHeaderSize: 256 });
  t.after(() => app.close());
  const port = server.address().port;

  for (const target of ["/bad%", "/bad%2", "/bad#fragment", "/bad\\path"]) {
    const raw = await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.match(raw, /Malformed request target/);
  }

  const oversized = await rawRequest(port, `GET /target HTTP/1.1\r\nHost: localhost\r\nX-Large: ${"x".repeat(500)}\r\n\r\n`);
  assert.match(oversized, /^HTTP\/1\.1 431 Request Header Fields Too Large/);

  const absolute = await rawRequest(port, "GET http://example.test:80/target?q=1 HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
  assert.match(absolute, /http:\/\/example\.test\/target\?q=1/);
  const http10 = await rawRequest(port, "GET /target HTTP/1.0\r\nConnection: close\r\n\r\n");
  assert.match(http10, /http:\/\/localhost\/target/);
  const unsupported = await rawRequest(port, "GET relative-target HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  assert.match(unsupported, /^HTTP\/1\.1 400/);
  const invalidAbsoluteAuthority = await rawRequest(port, "GET http://user@example.test/target HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
  assert.match(invalidAbsoluteAuthority, /Malformed request target/);
  const invalidPathCharacter = await rawRequest(port, "GET /bad|path HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  assert.match(invalidPathCharacter, /Malformed request target/);
  const duplicateHost = await rawRequest(port, "GET /target HTTP/1.1\r\nHost: localhost\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  assert.match(duplicateHost, /^HTTP\/1\.1 400/);

  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(completed.some((entry) => entry.statusCode === 400));
  assert.ok(completed.some((entry) => entry.path === "/target" && entry.statusCode === 200));
});

test("CONNECT and HTTP upgrade receive explicit unsupported responses", async (t) => {
  const completed = [];
  const app = new HttpApplication({ onRequestComplete: (entry) => completed.push(entry) });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const port = server.address().port;

  const connect = await rawRequest(port, "CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n");
  assert.match(connect, /^HTTP\/1\.1 501 Not Implemented/);
  assert.match(connect, /Cache-Control: no-store/i);
  const mismatch = await rawRequest(port, "CONNECT example.test:443 HTTP/1.1\r\nHost: other.test:443\r\n\r\n");
  assert.match(mismatch, /^HTTP\/1\.1 400 Bad Request/);
  const upgrade = await rawRequest(port, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  assert.match(upgrade, /^HTTP\/1\.1 501 /);

  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(completed.some((entry) => entry.method === "CONNECT" && entry.statusCode === 501));
  assert.ok(completed.some((entry) => entry.method === "CONNECT" && entry.statusCode === 400));
});

test("aborted responses cancel middleware work without reporting an application error", async (t) => {
  let markStarted;
  let markCompleted;
  const routeStarted = new Promise((resolve) => { markStarted = resolve; });
  const completed = new Promise((resolve) => { markCompleted = resolve; });
  const errors = [];
  const app = new HttpApplication({
    onError: (error) => errors.push(error),
    onRequestComplete: (entry) => { if (entry.path === "/wait") markCompleted(entry); },
  });
  app.get("/wait", async (context) => {
    markStarted();
    await new Promise((_resolve, reject) => {
      context.signal.addEventListener("abort", () => {
        const error = new Error("request was cancelled");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    });
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());

  const socket = createConnection({ host: "127.0.0.1", port: server.address().port });
  await once(socket, "connect");
  socket.write("GET /wait HTTP/1.1\r\nHost: localhost\r\n\r\n");
  await routeStarted;
  socket.destroy();
  const entry = await Promise.race([
    completed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("aborted response was not reported")), 1_000)),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entry.aborted, true);
  assert.deepEqual(errors, []);
});
