import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpApplication } from "../dist/index.js";
import { HttpError } from "../dist/errors.js";
import { HttpRouter, RouteMiddlewareGroup } from "../dist/router.js";
import { closeApp, listen, request, text } from "./helpers.mjs";

function context(method, pathname, additionalMethods = []) {
  const result = { method, url: new URL(`http://example.test${pathname}`), params: {}, statusCode: 200, headers: {}, body: undefined };
  result.resourceAllowMethods = additionalMethods;
  result.includeResourceMethods = (methods) => {
    const values = typeof methods === "string" ? methods.split(",") : methods.flatMap((value) => value.split(","));
    result.resourceAllowMethods = [...new Set([...result.resourceAllowMethods, ...values.map((value) => value.trim())])];
  };
  result.header = (name, value) => { result.headers[name] = value; return result; };
  result.status = (statusCode) => { result.statusCode = statusCode; return result; };
  result.end = () => { result.ended = true; return result; };
  result.json = (body, statusCode) => { result.body = body; result.statusCode = statusCode ?? result.statusCode; return result; };
  return result;
}

test("router direct dispatch handles explicit, HEAD, OPTIONS, wildcard, and invalid methods", async () => {
  const router = new HttpRouter();
  router.add("GET", "/items/:id", (ctx) => { ctx.body = { id: ctx.params.id }; });
  router.add("POST", "/items/:id", (ctx) => { ctx.body = { posted: ctx.params.id }; });
  router.add("*", "/wild", (ctx) => { ctx.body = "wild"; });

  const explicit = context("GET", "/items/42");
  await router.dispatch(explicit);
  assert.deepEqual(explicit.body, { id: "42" });
  const head = context("HEAD", "/items/42");
  await router.dispatch(head);
  assert.deepEqual(head.body, { id: "42" });
  const options = context("OPTIONS", "/items/42", ["PURGE", "CONNECT"]);
  await router.dispatch(options);
  assert.equal(options.statusCode, 204);
  assert.equal(options.ended, true);
  assert.match(options.headers.allow, /GET/);
  assert.match(options.headers.allow, /PURGE/);
  assert.doesNotMatch(options.headers.allow, /CONNECT/);
  const wildcard = context("TRACE", "/wild");
  await router.dispatch(wildcard);
  assert.equal(wildcard.body, "wild");
  const wildcardOptions = context("OPTIONS", "/wild");
  await router.dispatch(wildcardOptions);
  assert.equal(wildcardOptions.body, "wild");
  assert.ok(router.serverAllowMethods.includes("TRACE"));
  const missingMethod = context("POST", "/absent");
  await router.dispatch(missingMethod);
  assert.equal(missingMethod.statusCode, 404);
  const unknownMethod = context("FROB", "/items/42");
  await router.dispatch(unknownMethod);
  assert.equal(unknownMethod.statusCode, 501);
  assert.ok(unknownMethod.body instanceof Object);
});

test("router validates paths and turns malformed request paths into HTTP errors", async () => {
  const router = new HttpRouter();
  assert.throws(() => router.add("GET", null, () => {}), /route path must be a string/);
  router.add("GET", "/", (ctx) => { ctx.body = "root"; });
  const root = context("GET", "/");
  await router.dispatch(root);
  assert.equal(root.body, "root");
  const malformed = context("GET", "/bad%path");
  await assert.rejects(router.dispatch(malformed), (error) => error instanceof HttpError && error.statusCode === 400);
});

test("indexed routes preserve order, middleware boundaries, and method negotiation", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  const events = [];
  app.use(async (context, next) => {
    events.push("before");
    if (context.url.pathname === "/alias") context.url.pathname = "/users/special";
    await next();
    events.push("after");
  });
  app.get("/users/:id", (context) => context.text(`parameter ${context.params.id}`));
  app.get("/users/special", (context) => context.text("literal"));
  app.get("/caf%C3%A9/", (context) => context.text("café"));
  app.all("/head", (context) => context.text("all"));
  app.head("/head", (context) => context.header("x-route", "head").end());
  app.use(async (_context, next) => { events.push("middle"); await next(); });
  app.post("/users/special", (context) => context.text("posted"));
  app.get("/files/*", (context) => context.text(context.params.wildcard));
  const server = await listen(app);
  const port = server.address().port;

  assert.equal(text(await request(port, { path: "/alias" })), "parameter special");
  assert.deepEqual(events.splice(0), ["before", "after"]);
  assert.equal(text(await request(port, { path: "/caf%C3%A9" })), "café");
  assert.deepEqual(events.splice(0), ["before", "after"]);
  assert.equal(text(await request(port, { path: "/users/special", method: "POST" })), "posted");
  assert.deepEqual(events.splice(0), ["before", "middle", "after"]);
  assert.equal(text(await request(port, { path: "/files/a/b" })), "a/b");
  assert.deepEqual(events.splice(0), ["before", "middle", "after"]);
  const head = await request(port, { path: "/head", method: "HEAD" });
  assert.equal(head.headers["x-route"], "head");
  const options = await request(port, { path: "/users/special", method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.match(options.headers.allow, /GET/);
  assert.match(options.headers.allow, /POST/);
});

test("route group snapshots keep their registration boundary", async () => {
  const group = new RouteMiddlewareGroup();
  const calls = [];
  const middleware = (literalPath, name) => Object.assign(async (_context, next) => {
    calls.push(name);
    await next();
  }, { literalPath });
  group.add(middleware("/path", "first"));
  const snapshot = group.snapshot();
  group.add(middleware("/path", "later"));
  const context = { url: new URL("http://example.test/path"), isOptionsStar: false };
  await snapshot(context, async () => { calls.push("next"); });
  assert.deepEqual(calls, ["first", "next"]);
});
