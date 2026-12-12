import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "../dist/errors.js";
import { HttpRouter } from "../dist/router.js";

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
