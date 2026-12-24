import assert from "node:assert/strict";
import test from "node:test";
import { logHttpError } from "../dist/error-log.js";

test("default error logs omit messages, stacks and unknown codes", (t) => {
  const output = t.mock.method(console, "error", () => {});
  logHttpError("request failed", Object.assign(new TypeError("private-token"), { code: "ECONNRESET" }));
  logHttpError("request failed", Object.assign(new Error("private-token"), { code: "EPRIVATE_TOKEN" }));
  assert.deepEqual(output.mock.calls[0].arguments, ["[httpd]", "request failed", "TypeError", "ECONNRESET"]);
  assert.deepEqual(output.mock.calls[1].arguments, ["[httpd]", "request failed", "Error"]);
});
