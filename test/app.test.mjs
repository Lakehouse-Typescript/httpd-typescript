import assert from "node:assert/strict";
import { Agent } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { HttpApplication, HttpError } from "../dist/index.js";
import { closeApp, listen, rawRequest, request, text } from "./helpers.mjs";

test("streams unbounded responses on a reusable connection", async (t) => {
  const app = new HttpApplication();
  closeApp(t, app);
  const sockets = new Set();
  app.get("/stream", async (context) => {
    sockets.add(context.request.socket);
    await context.sendStream(Readable.from(["first", "second"]));
  });
  const server = await listen(app);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  for (let index = 0; index < 2; index += 1) {
    const response = await request(server.address().port, { path: "/stream", agent });
    assert.equal(response.headers["transfer-encoding"], "chunked");
    assert.equal(text(response), "firstsecond");
  }
  assert.equal(sockets.size, 1);
});

test("route parameters, wildcards, middleware, and response helpers work together", async (t) => {
  const app = new HttpApplication();
  closeApp(t, app);
  app.use(async (context, next) => {
    context.header("x-before", "yes");
    context.header("x-after", "yes");
    await next();
  });
  app.get("/users/:userId", (context) => {
    context.json({ id: context.params.userId, filter: context.url.searchParams.get("filter") });
  });
  app.get("/files/*", (context) => context.text(context.params.wildcard));
  app.post("/users", (context) => context.status(201).json({ created: true }));
  const server = await listen(app);
  const port = server.address().port;

  const user = await request(port, { path: "/users/a%20b?filter=active" });
  assert.equal(user.status, 200);
  assert.deepEqual(JSON.parse(text(user)), { id: "a b", filter: "active" });
  assert.equal(user.headers["x-before"], "yes");
  assert.equal(user.headers["x-after"], "yes");

  const file = await request(port, { path: "/files/a/b%20c" });
  assert.equal(text(file), "a/b c");

  const created = await request(port, { path: "/users", method: "POST" });
  assert.equal(created.status, 201);
  assert.deepEqual(JSON.parse(text(created)), { created: true });
});

test("route methods and context helpers handle method lists and already-sent responses", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.get("/", (context) => context.text("root"));
  app.put("/items", (context) => context.text("put"));
  app.patch("/items", (context) => context.text("patch"));
  app.delete("/items", (context) => context.text("delete"));
  app.get("/trailing/", (context) => context.text("trailing"));
  app.get("/helpers", (context) => {
    context.includeServerMethods("PURGE, CONNECT, invalid value");
    context.includeResourceMethods(["GET, TRACE", "CONNECT", "bad method"]);
    context.header("x-list", ["one", "two"]);
    context.header("content-type", "text/custom");
    context.text(context.resourceAllowMethods.join("|"), 202);
  });
  app.get("/already-sent", (context) => {
    context.text("first");
    context.status(202).header("x-late", "ignored").text("second");
  });
  let destroyedAfterSend = false;
  app.get("/stream-after-send", async (context) => {
    const stream = Readable.from(["unused"]);
    stream.once("close", () => { destroyedAfterSend = true; });
    context.text("first");
    await context.sendStream(stream);
  });
  app.get("/head-stream", async (context) => context.sendStream(Readable.from(["unused"])));
  app.get("/no-content-stream", async (context) => {
    context.status(204);
    await context.sendStream(Readable.from(["unused"]));
  });
  app.use((context, next) => {
    if (context.url.pathname === "/options-middleware") {
      context.includeResourceMethods("GET, HEAD");
      return;
    }
    return next();
  });
  const server = await listen(app);
  const port = server.address().port;

  assert.equal(text(await request(port, { path: "/" })), "root");
  assert.equal(text(await request(port, { path: "/items", method: "PUT" })), "put");
  assert.equal(text(await request(port, { path: "/items", method: "PATCH" })), "patch");
  assert.equal(text(await request(port, { path: "/items", method: "DELETE" })), "delete");
  assert.equal(text(await request(port, { path: "/trailing" })), "trailing");
  const helpers = await request(port, { path: "/helpers" });
  assert.equal(helpers.status, 202);
  assert.equal(text(helpers), "GET|TRACE");
  assert.equal(helpers.headers["x-list"], "one, two");
  assert.equal(helpers.headers["content-type"], "text/custom");
  const alreadySent = await request(port, { path: "/already-sent" });
  assert.equal(text(alreadySent), "first");
  assert.equal(alreadySent.headers["x-late"], undefined);
  assert.equal(text(await request(port, { path: "/stream-after-send" })), "first");
  assert.equal((await request(port, { path: "/head-stream", method: "HEAD" })).body.length, 0);
  assert.equal((await request(port, { path: "/no-content-stream" })).status, 204);
  const middlewareOptions = await request(port, { path: "/options-middleware", method: "OPTIONS" });
  assert.equal(middlewareOptions.status, 204);
  assert.match(middlewareOptions.headers.allow, /HEAD/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(destroyedAfterSend, true);
});

test("stream responses normalize duplicate identical Content-Length values", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.get("/", async (context) => {
    context.header("content-length", ["02", "2"]);
    await context.sendStream(Readable.from(["ok"]));
  });
  const server = await listen(app);
  const response = await rawRequest(
    server.address().port,
    "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
  );

  assert.match(response, /^HTTP\/1\.1 200 /);
  assert.equal((response.match(/^content-length:/gim) ?? []).length, 1);
  assert.match(response, /\r\ncontent-length: 2\r\n/i);
  assert.ok(response.endsWith("\r\n\r\nok"));
});

test("handlers and middleware that return without a response report an error", async (t) => {
  const errors = [];
  const app = new HttpApplication({
    onError: (error, context) => errors.push({ message: error.message, path: context?.url.pathname }),
  });
  closeApp(t, app);
  app.use((context, next) => {
    if (context.url.pathname === "/middleware-empty") return;
    return next();
  });
  app.get("/handler-empty", () => {});
  app.get("/middleware-empty", (context) => context.text("unreachable"));
  app.get("/header-only", (context) => context.header("x-state", "configured"));
  app.options("/options-empty", () => {});
  app.post("/status-only", (context) => context.status(201));
  app.get("/no-content", (context) => context.status(204).end());
  const server = await listen(app);
  const port = server.address().port;

  for (const [path, method] of [
    ["/handler-empty", "GET"],
    ["/middleware-empty", "GET"],
    ["/header-only", "GET"],
    ["/options-empty", "OPTIONS"],
    ["/status-only", "POST"],
  ]) {
    const response = await request(port, { path, method });
    assert.equal(response.status, 500, path);
    assert.equal(response.headers["cache-control"], "no-store", path);
    assert.deepEqual(JSON.parse(text(response)), { error: "Internal Server Error" }, path);
  }

  assert.equal((await request(port, { path: "/no-content" })).status, 204);
  assert.deepEqual(errors.map(({ path }) => path), [
    "/handler-empty",
    "/middleware-empty",
    "/header-only",
    "/options-empty",
    "/status-only",
  ]);
  assert.ok(errors.every(({ message }) => message === "Request processing completed without sending a response"));
});

test("router defaults, method negotiation, HEAD fallback, and OPTIONS star", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.get("/items/:id", (context) => context.text(context.params.id));
  app.head("/explicit-head", (context) => context.text("head"));
  app.all("/explicit-head", (context) => context.text("all"));
  app.use((context, next) => {
    if (context.isOptionsStar) context.includeServerMethods("PURGE");
    return next();
  });
  const server = await listen(app);
  const port = server.address().port;

  const missing = await request(port, { path: "/missing" });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(text(missing)), { error: "Not Found" });

  const method = await request(port, { path: "/items/1", method: "POST" });
  assert.equal(method.status, 405);
  assert.equal(method.headers["cache-control"], "no-store");
  assert.match(method.headers.allow, /GET/);
  assert.match(method.headers.allow, /HEAD/);
  assert.match(method.headers.allow, /OPTIONS/);

  const options = await request(port, { path: "/items/1", method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.match(options.headers.allow, /GET/);

  const unknown = await request(port, { path: "/items/1", method: "PURGE" });
  assert.equal(unknown.status, 501);
  assert.deepEqual(JSON.parse(text(unknown)), { error: "Not Implemented" });

  const head = await request(port, { path: "/items/abc", method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-length"], "3");

  const explicitHead = await request(port, { path: "/explicit-head", method: "HEAD" });
  assert.equal(explicitHead.status, 200);
  assert.equal(explicitHead.headers["content-length"], "4");

  const optionsStar = await request(port, { path: "*", method: "OPTIONS" });
  assert.equal(optionsStar.status, 204);
  assert.match(optionsStar.headers.allow, /PURGE/);
});

test("response helpers preserve framing and support HEAD, empty statuses, streams, and redirects", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.get("/text", (context) => context.text("hello"));
  app.get("/html", (context) => context.html("<b>ok</b>"));
  app.get("/html-status", (context) => context.html("<i>created</i>", 201));
  app.get("/json", (context) => context.json({ ok: true }));
  app.get("/bytes", (context) => context.send(Buffer.from([0, 1, 2])));
  app.get("/stream", async (context) => {
    context.header("content-length", 4);
    await context.sendStream(Readable.from(["data"]));
  });
  app.get("/empty", (context) => {
    context.status(204).header("content-length", 4).header("transfer-encoding", "chunked").end();
  });
  app.get("/send-no-content", (context) => context.status(204).send("discarded"));
  app.get("/reset", (context) => context.status(205).end());
  app.get("/redirect", (context) => context.redirect("/text", 307));
  app.get("/not-redirect", (context) => context.redirect("/text", 200));
  const server = await listen(app);
  const port = server.address().port;

  const plain = await request(port, { path: "/text" });
  assert.equal(text(plain), "hello");
  assert.equal(plain.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(plain.headers["content-length"], "5");
  assert.equal(text(await request(port, { path: "/html" })), "<b>ok</b>");
  const htmlStatus = await request(port, { path: "/html-status" });
  assert.equal(htmlStatus.status, 201);
  assert.equal(htmlStatus.headers["content-type"], "text/html; charset=utf-8");
  assert.deepEqual(JSON.parse(text(await request(port, { path: "/json" }))), { ok: true });
  assert.deepEqual([...((await request(port, { path: "/bytes" })).body)], [0, 1, 2]);
  assert.equal(text(await request(port, { path: "/stream" })), "data");

  const head = await request(port, { path: "/text", method: "HEAD" });
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-length"], "5");
  const noContent = await request(port, { path: "/empty" });
  assert.equal(noContent.status, 204);
  assert.equal(noContent.headers["content-length"], undefined);
  assert.equal(noContent.headers["transfer-encoding"], undefined);
  assert.equal((await request(port, { path: "/send-no-content" })).status, 204);
  const reset = await request(port, { path: "/reset" });
  assert.equal(reset.status, 205);
  assert.equal(reset.headers["content-length"], "0");
  const redirected = await request(port, { path: "/redirect" });
  assert.equal(redirected.status, 307);
  assert.equal(redirected.headers.location, "/text");
  const invalidRedirect = await request(port, { path: "/not-redirect" });
  assert.equal(invalidRedirect.status, 500);
});

test("body readers parse JSON, forms, raw bytes, and body size failures", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.post("/json", async (context) => context.json(await context.jsonBody()));
  app.post("/form", async (context) => {
    const form = await context.formBody();
    context.json({ q: form.get("q") });
  });
  app.post("/raw", async (context) => context.send(await context.bodyBytes(8)));
  app.post("/small", async (context) => context.send(await context.bodyBytes(2)));
  app.post("/declared-small", async (context) => context.send(await context.bodyBytes(2)));
  app.post("/cached-json", async (context) => {
    const first = await context.jsonBody();
    const second = await context.jsonBody();
    context.json({ first, second });
  });
  app.post("/cached-bytes", async (context) => {
    const first = await context.bodyBytes();
    const second = await context.bodyBytes();
    context.json({ first: first.toString(), second: second.toString() });
  });
  app.post("/double-read-too-large", async (context) => {
    await context.bodyBytes(8);
    await context.bodyBytes(2);
    context.text("unreachable");
  });
  app.post("/stream-limit", async (context) => context.send(await context.bodyBytes(2)));
  app.post("/small-form", async (context) => context.json(await context.formBody(2)));
  app.post("/wrong-form-type", async (context) => context.json(await context.formBody()));
  app.post("/bad-limit", async (context) => context.send(await context.bodyBytes(-1)));
  app.post("/bad-json", async (context) => context.json(await context.jsonBody()));
  app.post("/bad-form", async (context) => context.json(await context.formBody()));
  const server = await listen(app);
  const port = server.address().port;

  const parsed = await request(port, {
    path: "/json",
    method: "POST",
    headers: { "content-type": "application/vnd.example+json" },
    body: "{\"x\":1}",
  });
  assert.deepEqual(JSON.parse(text(parsed)), { x: 1 });
  const cachedJson = await request(port, {
    path: "/cached-json",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{\"x\":2}",
  });
  assert.deepEqual(JSON.parse(text(cachedJson)), { first: { x: 2 }, second: { x: 2 } });
  const cachedBytes = await request(port, { path: "/cached-bytes", method: "POST", body: "again" });
  assert.deepEqual(JSON.parse(text(cachedBytes)), { first: "again", second: "again" });
  const form = await request(port, {
    path: "/form",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "q=hello+world",
  });
  assert.deepEqual(JSON.parse(text(form)), { q: "hello world" });
  const doubleReadTooLarge = await request(port, {
    path: "/double-read-too-large",
    method: "POST",
    headers: { "transfer-encoding": "chunked" },
    body: "large",
  });
  assert.equal(doubleReadTooLarge.status, 413);
  const streamedTooLarge = await request(port, {
    path: "/stream-limit",
    method: "POST",
    headers: { "transfer-encoding": "chunked" },
    body: "large",
  });
  assert.equal(streamedTooLarge.status, 413);
  const smallForm = await request(port, {
    path: "/small-form",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "abc",
  });
  assert.equal(smallForm.status, 413);
  const wrongFormType = await request(port, {
    path: "/wrong-form-type",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(wrongFormType.status, 415);
  assert.equal(text(await request(port, { path: "/raw", method: "POST", body: "bytes" })), "bytes");

  const unsupported = await request(port, { path: "/json", method: "POST", body: "{}" });
  assert.equal(unsupported.status, 415);
  const invalidJson = await request(port, {
    path: "/bad-json",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(invalidJson.status, 400);
  const invalidForm = await request(port, {
    path: "/bad-form",
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: Buffer.from([0xff]),
  });
  assert.equal(invalidForm.status, 400);
  const tooLarge = await request(port, { path: "/small", method: "POST", body: "large" });
  assert.equal(tooLarge.status, 413);
  const badLimit = await request(port, { path: "/bad-limit", method: "POST" });
  assert.equal(badLimit.status, 500);
  const declaredTooLarge = await request(port, {
    path: "/declared-small",
    method: "POST",
    headers: { "content-length": "3" },
    body: "abc",
  });
  assert.equal(declaredTooLarge.status, 413);
  const invalidUtf8Json = await request(port, {
    path: "/bad-json",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: Buffer.from([0xff]),
  });
  assert.equal(invalidUtf8Json.status, 400);
});

test("HTTP errors, application errors, and request completion callbacks are observable", async (t) => {
  const errors = [];
  const completed = [];
  const app = new HttpApplication({
    onError: (error, context) => errors.push({ error, status: context?.response.statusCode }),
    onRequestComplete: async (entry) => completed.push(entry),
  });
  closeApp(t, app);
  app.get("/client-error", () => { throw new HttpError(418, "teapot"); });
  app.get("/server-error", () => { throw new HttpError(503, "unavailable", { cause: new Error("upstream") }); });
  app.get("/throw", () => { throw new Error("boom"); });
  app.get("/invalid-status", (context) => context.status(199));
  app.use(async (context, next) => {
    if (context.url.pathname === "/next-twice") {
      await next();
      await next();
      return;
    }
    await next();
  });
  app.get("/next-twice", (context) => context.text("never reached"));
  const server = await listen(app);
  const port = server.address().port;

  assert.equal((await request(port, { path: "/client-error" })).status, 418);
  assert.equal((await request(port, { path: "/server-error" })).status, 503);
  assert.equal((await request(port, { path: "/throw" })).status, 500);
  assert.equal((await request(port, { path: "/invalid-status" })).status, 500);
  assert.equal((await request(port, { path: "/next-twice" })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 4);
  assert.ok(completed.some((entry) => entry.path === "/client-error" && entry.statusCode === 418));
  assert.equal(errors.find(({ error }) => error.message === "upstream")?.status, 503);
});

test("completion and error callback failures are reported after response failures", async (t) => {
  const reports = [];
  const consoleErrors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => consoleErrors.push(args);
  const app = new HttpApplication({
    onError: (error) => {
      reports.push(error.message);
      if (error.message === "async-handler") return Promise.reject(new Error("async error callback rejected"));
      throw new Error("sync error callback threw");
    },
    onRequestComplete: (entry) => {
      if (entry.path === "/completion-reject") return Promise.reject(new Error("completion rejected"));
      if (entry.path === "/completion-throw") throw new Error("completion threw");
    },
  });
  t.after(async () => {
    console.error = originalConsoleError;
    await app.close();
  });
  app.get("/after-end", (context) => {
    context.text("done");
    throw new Error("after end");
  });
  app.get("/partial", (context) => {
    context.response.write("partial");
    throw new Error("after headers");
  });
  app.get("/destroyed", (context) => {
    context.response.destroy();
    throw new Error("after destroy");
  });
  app.get("/async-error", () => { throw new Error("async-handler"); });
  app.get("/completion-reject", (context) => context.text("ok"));
  app.get("/completion-throw", (context) => context.text("ok"));
  const server = await listen(app);
  const port = server.address().port;

  assert.equal(text(await request(port, { path: "/after-end" })), "done");
  assert.match(await rawRequest(port, "GET /partial HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 200/);
  await rawRequest(port, "GET /destroyed HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
  assert.equal((await request(port, { path: "/async-error" })).status, 500);
  assert.equal((await request(port, { path: "/completion-reject" })).status, 200);
  assert.equal((await request(port, { path: "/completion-throw" })).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(reports.includes("after end"));
  assert.ok(reports.includes("after headers"));
  assert.ok(reports.includes("after destroy"));
  assert.ok(consoleErrors.some((entry) => entry[0] === "[httpd]" && entry[1] === "error handler failed"));
});

test("listen options validate values and listener shutdown is repeatable", async (t) => {
  const app = new HttpApplication();
  await assert.rejects(app.listen(null), /listen options must be an object/);
  await assert.rejects(app.listen({ host: "" }), /host must be a non-empty string/);
  await assert.rejects(app.listen({ port: 65_536 }), /port must be an integer/);
  await assert.rejects(app.listen({ backlog: 0 }), /backlog must be a positive/);
  await assert.rejects(app.listen({ maxHeaderSize: 0 }), /maxHeaderSize must be a positive/);
  await assert.rejects(app.listen({ maxHeadersCount: -1 }), /header and per-socket/);
  await assert.rejects(app.listen({ requestTimeoutMs: 2_147_483_648 }), /requestTimeoutMs/);
  const first = await listen(app);
  const second = await listen(app);
  app.closeAllConnections();
  await app.close();
  await app.close();
  assert.equal(first.listening, false);
  assert.equal(second.listening, false);
  t.after(async () => app.closeAllConnections());
});

test("registration validates handlers, paths, methods, and application callbacks", async () => {
  assert.throws(() => new HttpApplication(null), /application options must be an object/);
  assert.throws(() => new HttpApplication({ onError: 1 }), /onError must be a function/);
  assert.throws(() => new HttpApplication({ onRequestComplete: 1 }), /onRequestComplete must be a function/);
  const app = new HttpApplication();
  assert.throws(() => app.use(null), /middleware must be a function/);
  assert.throws(() => app.route("BAD METHOD", "/", () => {}), /valid HTTP token/);
  assert.throws(() => app.route("CONNECT", "/", () => {}), /handled by the listener/);
  assert.throws(() => app.route("GET", "/", null), /handler must be a function/);
  assert.throws(() => app.get("relative", () => {}), /must start with \/ /);
  assert.throws(() => app.get("/a//b", () => {}), /repeated slash/);
  assert.throws(() => app.get("/a?b", () => {}), /query, or fragment/);
  assert.throws(() => app.get("/:/", () => {}), /Invalid route parameter/);
  assert.throws(() => app.get("/:id/:id", () => {}), /Duplicate route parameter/);
  assert.throws(() => app.get("/*/tail", () => {}), /wildcard route segment must be the final/);
  assert.throws(() => app.get("/*/*", () => {}), /wildcard route segment must be the final/);
  assert.throws(() => app.get("/%zz", () => {}), /Invalid percent escape/);
  assert.throws(() => app.get(null, () => {}), /route path must be a string/);
  assert.throws(() => new HttpError(399, "too low"), /statusCode must be between 400 and 599/);
  assert.throws(() => new HttpError(600, "too high"), /statusCode must be between 400 and 599/);
});

test("middleware next stops once a response has been sent", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  let laterMiddlewareCalled = false;
  let routeCalled = false;
  app.use((context, next) => {
    context.text("sent by middleware");
    return next();
  });
  app.use((_context, next) => {
    laterMiddlewareCalled = true;
    return next();
  });
  app.get("/", (context) => {
    routeCalled = true;
    context.text("route");
  });
  const server = await listen(app);
  t.after(() => app.close());

  const response = await request(server.address().port);
  assert.equal(text(response), "sent by middleware");
  assert.equal(laterMiddlewareCalled, false);
  assert.equal(routeCalled, false);
});

test("routeJson decodes bounded inputs before calling the typed handler", async (t) => {
  const app = new HttpApplication();
  closeApp(t, app);
  let handled = 0;
  app.routeJson("POST", "/users/:id", {
    maxBytes: 16,
    async decode(value) {
      if (typeof value !== "string") throw new HttpError(400, "Expected a name");
      return value.trim();
    },
  }, (context, name) => {
    handled++;
    context.json({ id: context.params.id, name });
  });
  const server = await listen(app);
  const post = (body, type = "application/json") => request(server.address().port, {
    path: "/users/7", method: "POST", headers: { "content-type": type }, body,
  });
  assert.deepEqual(JSON.parse(text(await post('" Ada "'))), { id: "7", name: "Ada" });
  assert.equal((await post("42")).status, 400);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("x".repeat(17))).status, 413);
  assert.equal((await post("42", "text/plain")).status, 415);
  assert.equal(handled, 1);
});

test("middleware registration only affects subsequent requests", async (t) => {
  const app = new HttpApplication();
  closeApp(t, app);
  let first = true;
  app.use(async (_context, next) => {
    if (first) {
      first = false;
      app.use((context) => context.text("installed"));
    }
    await next();
  });
  const server = await listen(app);
  const port = server.address().port;
  assert.equal((await request(port, { path: "/later" })).status, 404);
  assert.equal(text(await request(port, { path: "/later" })), "installed");
});
