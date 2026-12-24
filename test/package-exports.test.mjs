import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { HttpApplication, HttpError, proxyTo, serveStatic } from "../dist/index.js";

test("CommonJS callers can load the ESM exports when supported", { skip: !process.features.require_module }, () => {
  const require = createRequire(import.meta.url);
  assert.equal(require("httpd-typescript").HttpApplication, HttpApplication);
  assert.equal(require("httpd-typescript/errors").HttpError, HttpError);
  assert.equal(require("httpd-typescript/static").serveStatic, serveStatic);
  assert.equal(require("httpd-typescript/proxy").proxyTo, proxyTo);
});
