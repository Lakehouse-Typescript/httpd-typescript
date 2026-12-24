import assert from "node:assert/strict";
import { Agent, createServer, request as createClientRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpsServer } from "node:https";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { HttpApplication, HttpError, proxyTo } from "../dist/index.js";
import { closeApp, h2Request, listen, openHttp2, rawRequest, request, text } from "./helpers.mjs";

async function startUpstream(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  return { server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}` };
}

async function startProxy(t, target, options = {}, setup) {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  if (setup !== undefined) setup(app);
  app.use(proxyTo(target, options));
  const server = await listen(app);
  return { app, port: server.address().port };
}

test("keeps streamed proxy responses reusable and stays within the target path", async (t) => {
  const received = [];
  const upstream = await startUpstream(t, (req, res) => {
    received.push(req.url);
    res.write("first");
    res.end("second");
  });
  const { port } = await startProxy(t, `${upstream.url}/prefix`);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  for (let index = 0; index < 2; index += 1) {
    const response = await request(port, { path: "/items?q=1", agent });
    assert.equal(response.headers["transfer-encoding"], "chunked");
    assert.equal(text(response), "firstsecond");
  }
  const outside = await request(port, { path: "/../other", agent });
  assert.equal(outside.status, 400);
  const encodedOutside = await request(port, { path: "/%2e%2e/other", agent });
  assert.equal(encodedOutside.status, 400);
  const normalized = await request(port, { path: "/items/../other?q=2", agent });
  assert.equal(normalized.status, 200);
  assert.deepEqual(received, ["/prefix/items?q=1", "/prefix/items?q=1", "/prefix/other?q=2"]);
});

test("proxy forwards paths, request bodies, and sanitized forwarding headers", async (t) => {
  let captured;
  const upstream = await startUpstream(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      captured = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      res.writeHead(201, "Created", {
        connection: "x-private",
        "x-private": "remove-me",
        "x-visible": "keep-me",
        via: "1.0 upstream",
      });
      res.end("proxied");
    });
  });
  const { port } = await startProxy(t, `${upstream.url}/prefix/`, { viaPseudonym: "edge" });

  const response = await request(port, {
    path: "/api?q=1",
    method: "POST",
    headers: {
      connection: "x-remove, keep-alive",
      "x-remove": "remove-me",
      "x-forwarded-for": "spoofed",
      "x-forwarded-host": "spoofed.example",
      "x-forwarded-proto": "ftp",
      forwarded: "for=spoofed",
      via: "1.0 client",
    },
    body: "request body",
  });

  assert.equal(response.status, 201);
  assert.equal(text(response), "proxied");
  assert.equal(response.headers["x-visible"], "keep-me");
  assert.equal(response.headers["x-private"], undefined);
  assert.match(response.headers.via, /1\.0 upstream, 1\.1 edge/);
  assert.equal(captured.url, "/prefix/api?q=1");
  assert.equal(captured.method, "POST");
  assert.equal(captured.body, "request body");
  assert.equal(captured.headers["x-remove"], undefined);
  assert.equal(captured.headers.forwarded, undefined);
  assert.equal(captured.headers["x-forwarded-for"], "127.0.0.1");
  assert.equal(captured.headers["x-forwarded-host"], `127.0.0.1:${port}`);
  assert.equal(captured.headers["x-forwarded-proto"], "http");
  assert.match(captured.headers.via, /1\.0 client, 1\.1 edge/);
});

test("proxy frames streamed request bodies for every method", async (t) => {
  const received = [];
  const upstream = await startUpstream(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      received.push({
        method: req.method,
        body: Buffer.concat(chunks).toString(),
        transferEncoding: req.headers["transfer-encoding"],
        contentLength: req.headers["content-length"],
      });
      res.end("ok");
    });
  });
  const { port } = await startProxy(t, upstream.url);

  for (const method of ["GET", "HEAD", "DELETE", "OPTIONS", "POST"]) {
    const response = await request(port, {
      method,
      headers: { "transfer-encoding": "chunked" },
      body: "streamed body",
    });
    assert.equal(response.status, 200);
  }
  const nominatedLength = await request(port, {
    method: "GET",
    headers: { connection: "content-length", "content-length": "4" },
    body: "body",
  });
  assert.equal(nominatedLength.status, 200);
  assert.deepEqual(received, [
    ...["GET", "HEAD", "DELETE", "OPTIONS", "POST"].map((method) => ({
      method, body: "streamed body", transferEncoding: "chunked", contentLength: undefined,
    })),
    { method: "GET", body: "body", transferEncoding: "chunked", contentLength: undefined },
  ]);
});

test("proxy rejects unsupported request transfer codings", async (t) => {
  let forwarded = false;
  const upstream = await startUpstream(t, (_req, res) => {
    forwarded = true;
    res.end();
  });
  const { port } = await startProxy(t, upstream.url);
  const response = await request(port, {
    method: "POST",
    headers: { "transfer-encoding": "gzip, chunked" },
    body: gzipSync("body"),
  });
  assert.equal(response.status, 501);
  assert.equal(forwarded, false);
});

test("HTTP/2 request bodies retain valid upstream framing", async (t) => {
  const received = [];
  const upstream = await startUpstream(t, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      received.push({
        body: Buffer.concat(chunks).toString(),
        transferEncoding: req.headers["transfer-encoding"],
        contentLength: req.headers["content-length"],
      });
      res.end("ok");
    });
  });
  const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
  const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));
  const app = new HttpApplication({ onError: () => {} });
  app.use(proxyTo(upstream.url));
  const server = await app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert });
  const session = openHttp2(server.address().port);
  t.after(async () => { session.destroy(); await app.close(); });
  await once(session, "connect");

  for (const contentLength of [undefined, "5"]) {
    const status = await new Promise((resolve, reject) => {
      const stream = session.request({
        ":method": "POST",
        ":path": "/",
        ...(contentLength === undefined ? {} : { "content-length": contentLength }),
      }, { endStream: false });
      let responseStatus;
      stream.once("response", (headers) => { responseStatus = headers[":status"]; });
      stream.on("data", () => {});
      stream.once("end", () => resolve(responseStatus));
      stream.once("error", reject);
      stream.end("hello");
    });
    assert.equal(status, 200);
  }
  const empty = await h2Request(session, { ":method": "GET", ":path": "/" });
  assert.equal(empty.status, 200);
  assert.deepEqual(received, [
    { body: "hello", transferEncoding: "chunked", contentLength: undefined },
    { body: "hello", transferEncoding: undefined, contentLength: "5" },
    { body: "", transferEncoding: undefined, contentLength: undefined },
  ]);
});

test("preserveHost, forwardedHeaders, URL targets, and connection-nominated headers", async (t) => {
  let captured;
  const upstream = await startUpstream(t, (req, res) => {
    captured = req.headers;
    res.end("ok");
  });
  const { port } = await startProxy(t, new URL(`${upstream.url}/base`), {
    preserveHost: true,
    forwardedHeaders: false,
    viaPseudonym: "gateway",
  });
  const response = await request(port, {
    path: "/path",
    headers: { host: "client.example", connection: "x-secret", "x-secret": "hidden" },
  });
  assert.equal(text(response), "ok");
  assert.equal(captured.host, "client.example");
  assert.equal(captured["x-secret"], undefined);
  assert.equal(captured["x-forwarded-for"], undefined);
  assert.equal(captured["x-forwarded-host"], undefined);
  assert.equal(captured["x-forwarded-proto"], undefined);
  assert.match(captured.via, /1\.1 gateway/);

  const expectUpstream = await rawRequest(port, "POST /expect HTTP/1.1\r\nHost: client.example\r\nExpect: 100-continue\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  assert.match(expectUpstream, /HTTP\/1\.1 200/);
  assert.equal(captured.expect, undefined);
});

test("proxy forwards HTTP/1 informational responses with Via headers", async (t) => {
  const upstream = await startUpstream(t, (_req, res) => {
    res.writeContinue();
    res.writeProcessing();
    res.writeEarlyHints({ link: "</styles.css>; rel=preload" });
    res.end("ok");
  });
  const { port } = await startProxy(t, upstream.url);
  const information = [];
  const finalResponse = await new Promise((resolve, reject) => {
    const request = createClientRequest({ host: "127.0.0.1", port, path: "/" }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    request.on("information", (response) => information.push(response));
    request.once("error", reject);
    request.end();
  });

  assert.deepEqual(information.map(({ statusCode }) => statusCode), [100, 102, 103]);
  assert.ok(information.every(({ headers }) => headers.via === "1.1 httpd"));
  assert.equal(information[2].headers.link, "</styles.css>; rel=preload");
  assert.deepEqual(finalResponse, { status: 200, body: "ok" });
});

test("HTTP/2 proxy forwards one Continue response and the request body", async (t) => {
  const upstream = await startUpstream(t, (_req, res) => res.end("unused"));
  let upstreamExpectation;
  upstream.server.on("checkContinue", (request, response) => {
    upstreamExpectation = request.headers.expect;
    response.writeContinue();
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => response.end(Buffer.concat(chunks).toString()));
  });

  const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
  const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));
  const app = new HttpApplication({ onError: () => {} });
  app.use(proxyTo(upstream.url));
  const server = await app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert });
  const session = openHttp2(server.address().port);
  t.after(async () => {
    session.destroy();
    await app.close();
  });
  await once(session, "connect");

  const response = await new Promise((resolve, reject) => {
    const stream = session.request({
      ":method": "POST",
      ":path": "/expect",
      ":authority": "localhost",
      expect: "100-continue",
      "content-length": "5",
    }, { endStream: false });
    const information = [];
    const chunks = [];
    let responseHeaders = {};
    let bodySent = false;
    const timer = setTimeout(() => reject(new Error("HTTP/2 proxy request timed out")), 2_000);
    stream.on("headers", (headers) => {
      const status = headers[":status"];
      if (status >= 100 && status < 200) {
        information.push(status);
        if (status === 100 && !bodySent) {
          bodySent = true;
          stream.end("hello");
        }
      }
    });
    stream.once("response", (headers) => { responseHeaders = headers; });
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    stream.once("end", () => {
      clearTimeout(timer);
      resolve({ information, status: responseHeaders[":status"], body: Buffer.concat(chunks).toString() });
    });
  });

  assert.equal(upstreamExpectation, "100-continue");
  assert.deepEqual(response, { information: [100], status: 200, body: "hello" });
});

test("Max-Forwards is validated, decremented, and zero continues through local routes", async (t) => {
  let captured;
  const upstream = await startUpstream(t, (req, res) => {
    captured = { method: req.method, value: req.headers["max-forwards"], url: req.url };
    res.setHeader("allow", "GET, OPTIONS, FROB");
    res.end("upstream");
  });
  const { port } = await startProxy(t, upstream.url, {}, (app) => {
    app.options("/local", (context) => context.text("local"));
  });

  const forwarded = await request(port, { path: "/trace", method: "TRACE", headers: { "max-forwards": "2" } });
  assert.equal(text(forwarded), "upstream");
  assert.deepEqual(captured, { method: "TRACE", value: "1", url: "/trace" });
  const zero = await request(port, { path: "/local", method: "OPTIONS", headers: { "max-forwards": "0" } });
  assert.equal(text(zero), "local");
  const invalid = await request(port, { path: "/trace", method: "TRACE", headers: { "max-forwards": "-1" } });
  assert.equal(invalid.status, 400);
  const huge = await request(port, { path: "/trace", method: "OPTIONS", headers: { "max-forwards": "999999999999999999999999" } });
  assert.equal(huge.status, 200);
  assert.equal(captured.value, "999999999999999999999998");
});

test("OPTIONS star proxies upstream Allow methods and combines local server methods", async (t) => {
  let captured;
  const upstream = await startUpstream(t, (req, res) => {
    captured = { method: req.method, url: req.url };
    res.setHeader("allow", "GET, FROB");
    res.end();
  });
  const { port } = await startProxy(t, upstream.url, {}, (app) => {
    app.post("/path", (context) => context.text("post"));
  });
  const response = await request(port, { path: "*", method: "OPTIONS" });
  assert.equal(response.status, 200);
  assert.deepEqual(captured, { method: "OPTIONS", url: "*" });
  assert.match(response.headers.allow, /GET/);
  assert.match(response.headers.allow, /POST/);
  assert.match(response.headers.allow, /FROB/);
});

test("proxy preserves no-body response semantics and handles upstream failures", async (t) => {
  const upstream = await startUpstream(t, (req, res) => {
    if (req.url === "/head") {
      res.setHeader("content-length", "3");
      res.end();
    } else if (req.url === "/no-content") {
      res.writeHead(204);
      res.end();
    } else if (req.url === "/reset-content") {
      res.writeHead(205);
      res.end();
    } else {
      res.writeHead(304, { etag: '"x"' });
      res.end();
    }
  });
  const { port } = await startProxy(t, upstream.url);
  const head = await request(port, { path: "/head", method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-length"], "3");
  assert.equal((await request(port, { path: "/no-content" })).status, 204);
  assert.equal((await request(port, { path: "/reset-content" })).status, 205);
  assert.equal((await request(port, { path: "/not-modified" })).status, 304);

  const unused = await startUpstream(t, (_req, res) => res.end("unused"));
  await new Promise((resolve) => unused.server.close(resolve));
  const failing = await startProxy(t, unused.url);
  const badGateway = await request(failing.port, { path: "/" });
  assert.equal(badGateway.status, 502);
  assert.equal(badGateway.headers["cache-control"], "no-store");
});

test("proxy inactivity timeout returns 504 and zero disables it", async (t) => {
  const delayed = await startUpstream(t, (_req, res) => {
    setTimeout(() => {
      if (!res.destroyed) res.end("late");
    }, 120);
  });
  const timed = await startProxy(t, delayed.url, { timeoutMs: 20 });
  const timeoutResponse = await request(timed.port, { path: "/" });
  assert.equal(timeoutResponse.status, 504);

  const noTimeout = await startProxy(t, delayed.url, { timeoutMs: 0 });
  const response = await request(noTimeout.port, { path: "/" });
  assert.equal(response.status, 200);
  assert.equal(text(response), "late");
});

test("proxy construction validates targets and options", () => {
  assert.throws(() => proxyTo("ftp://example.com"), /HTTP or HTTPS/);
  assert.throws(() => proxyTo("http://user:pass@example.com"), /credentials/);
  assert.throws(() => proxyTo("http://example.com/path?q=1"), /query, or a fragment/);
  assert.throws(() => proxyTo("http://example.com/#hash"), /query, or a fragment/);
  assert.throws(() => proxyTo("http://example.com", null), /options must be an object/);
  assert.throws(() => proxyTo("http://example.com", { timeoutMs: -1 }), /timeoutMs/);
  assert.throws(() => proxyTo("http://example.com", { preserveHost: 1 }), /preserveHost/);
  assert.throws(() => proxyTo("http://example.com", { forwardedHeaders: 1 }), /forwardedHeaders/);
  assert.throws(() => proxyTo("http://example.com", { viaPseudonym: "invalid value" }), /HTTP token/);
});

test("proxy rejects protocol upgrades with 501", async (t) => {
  const upstream = await startUpstream(t, (_req, res) => res.end());
  const { port } = await startProxy(t, upstream.url);
  const response = await request(port, {
    path: "/socket",
    headers: { connection: "Upgrade", upgrade: "websocket" },
  });
  assert.equal(response.status, 501);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("proxy rejects an unsolicited protocol upgrade from the upstream", async (t) => {
  const upstream = createNetServer((socket) => {
    socket.once("data", () => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  });
  const proxy = await startProxy(t, `http://127.0.0.1:${upstream.address().port}`);

  const response = await request(proxy.port);
  assert.equal(response.status, 502);
});

test("proxy preserves absolute-form authorities and forwards HTTP/2 requests", async (t) => {
  let captured;
  const upstream = await startUpstream(t, (req, res) => {
    captured = { url: req.url, host: req.headers.host, proto: req.headers["x-forwarded-proto"], forwardedHost: req.headers["x-forwarded-host"], via: req.headers.via };
    res.writeHead(202, "Accepted");
    res.end("proxied");
  });
  const proxy = await startProxy(t, upstream.url, { preserveHost: true });

  const absolute = await rawRequest(proxy.port, "GET http://client.example/absolute?q=1 HTTP/1.1\r\nHost: proxy.example\r\nConnection: close\r\n\r\n");
  assert.match(absolute, /^HTTP\/1\.1 202 Accepted/);
  assert.deepEqual(captured, {
    url: "/absolute?q=1",
    host: "client.example",
    proto: "http",
    forwardedHost: "client.example",
    via: "1.1 httpd",
  });

  const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
  const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));
  const app = new HttpApplication({ onError: () => {} });
  app.use(proxyTo(upstream.url, { preserveHost: true }));
  const server = await app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert });
  const session = openHttp2(server.address().port);
  t.after(async () => {
    session.destroy();
    await app.close();
  });
  await once(session, "connect");
  const response = await h2Request(session, {
    ":method": "GET",
    ":path": "/from-http2?x=1",
    ":authority": "client.example:443",
    host: "client.example",
  });
  assert.equal(response.status, 202);
  assert.equal(text(response), "proxied");
  assert.deepEqual(captured, {
    url: "/from-http2?x=1",
    host: "client.example:443",
    proto: "https",
    forwardedHost: "client.example:443",
    via: "2.0 httpd",
  });
});

test("proxy rejects upgrades directly and quietly stops when the request is already aborted", async () => {
  const middleware = proxyTo("http://127.0.0.1:0");
  const upgrade = {
    request: { httpVersion: "1.1" },
    headers: { connection: "keep-alive, Upgrade", upgrade: "websocket" },
  };
  await assert.rejects(middleware(upgrade, async () => {}), (error) => error instanceof HttpError && error.statusCode === 501);

  let nextCalls = 0;
  await middleware({
    request: { httpVersion: "1.1" },
    headers: { "max-forwards": "0" },
    method: "TRACE",
  }, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);

  const controller = new AbortController();
  controller.abort();
  const aborted = {
    request: {
      httpVersion: "1.1",
      url: "/",
      socket: { remoteAddress: "127.0.0.1" },
      pipe() { throw new Error("an aborted request must not be piped"); },
    },
    response: {},
    headers: { host: "client.example" },
    method: "GET",
    url: { pathname: "/", search: "" },
    signal: controller.signal,
    isOptionsStar: false,
  };
  await middleware(aborted, async () => {});
});

test("HTTPS upstreams are selected and connection failures become 502", async (t) => {
  const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
  const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));
  const upstream = createHttpsServer({ key, cert }, (_req, res) => res.end("never trusted"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  });
  const proxy = await startProxy(t, `https://127.0.0.1:${upstream.address().port}`);
  const response = await request(proxy.port);
  assert.equal(response.status, 502);
});

test("proxy pipelines stop cleanly when the downstream client disconnects", async (t) => {
  const upstream = await startUpstream(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("start");
  });
  let markCompleted;
  const completed = new Promise((resolve) => { markCompleted = resolve; });
  const errors = [];
  const app = new HttpApplication({
    onError: (error) => errors.push(error),
    onRequestComplete: (entry) => { if (entry.path === "/stream") markCompleted(entry); },
  });
  app.use(proxyTo(upstream.url));
  const server = await listen(app);
  t.after(() => app.close());

  const client = createClientRequest({ host: "127.0.0.1", port: server.address().port, path: "/stream" }, (response) => {
    response.once("data", () => client.destroy());
    response.on("error", () => {});
  });
  client.on("error", () => {});
  client.end();
  const entry = await Promise.race([
    completed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("aborted proxy response was not reported")), 1_000)),
  ]);
  assert.equal(entry.aborted, true);
  assert.deepEqual(errors, []);
});
