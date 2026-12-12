import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { h2Request, openHttp2, request, text, tlsRequest } from "./helpers.mjs";
import { runCli } from "../dist/cli.js";
import { HttpApplication } from "../dist/index.js";

async function makeDirectory(t, prefix = "httpd-cli-") {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function withCliServer(args, operation) {
  const priorSignalListeners = process.listeners("SIGTERM");
  const originalWrite = process.stdout.write;
  let output = "";
  let signalHandler;
  process.stdout.write = (chunk) => {
    output += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
    return true;
  };
  try {
    await runCli(args);
    signalHandler = process.listeners("SIGTERM").find((listener) => !priorSignalListeners.includes(listener));
    assert.ok(signalHandler, "CLI installs a SIGTERM shutdown handler");
    const port = Number(/:(\d+)\//.exec(output)?.[1]);
    assert.ok(Number.isInteger(port) && port > 0, `CLI prints an assigned port: ${output}`);
    await operation({ port, output: () => output });
    await new Promise((resolve) => setImmediate(resolve));
    signalHandler();
    signalHandler();
    for (let index = 0; index < 50 && process.listeners("SIGTERM").includes(signalHandler); index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(process.listeners("SIGTERM").includes(signalHandler), false);
    return output;
  } finally {
    if (signalHandler !== undefined && process.listeners("SIGTERM").includes(signalHandler)) {
      signalHandler();
    }
    process.stdout.write = originalWrite;
  }
}

test("CLI help and argument validation are available through runCli", async () => {
  const originalWrite = process.stdout.write;
  let help = "";
  process.stdout.write = (chunk) => { help += String(chunk); return true; };
  try {
    await runCli(["--help"]);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.match(help, /Usage:/);
  assert.match(help, /--config <file>/);
  assert.match(help, /--http2/);

  await assert.rejects(runCli(["--unknown"]), /Unknown option/);
  await assert.rejects(runCli(["--root"]), /requires a value/);
  await assert.rejects(runCli(["--port", "1.5"]), /port must be an integer/);
  await assert.rejects(runCli(["--port", "65536"]), /port must be an integer/);
  await assert.rejects(runCli(["--tls-key", "key.pem"]), /must be provided together/);
  await assert.rejects(runCli(["--http2"]), /requires --tls-key and --tls-cert/);
  await assert.rejects(runCli(["--config", "sites.json", "--proxy", "http://example.test"]), /cannot be combined/);
  await assert.rejects(runCli(["--proxy", "http://example.test", "--list-directories"]), /requires --root or a virtual-host configuration/);
});

test("CLI reports shutdown failures and sets a failing exit code", async () => {
  const originalClose = HttpApplication.prototype.close;
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalExitCode = process.exitCode;
  const priorListeners = process.listeners("SIGTERM");
  let output = "";
  let errorOutput = "";
  let handler;

  process.stdout.write = (chunk) => { output += String(chunk); return true; };
  process.stderr.write = (chunk) => { errorOutput += String(chunk); return true; };
  HttpApplication.prototype.close = async function closeWithFailure() {
    await originalClose.call(this);
    throw new Error("simulated close failure");
  };

  try {
    await runCli(["--proxy", "http://127.0.0.1:9", "--host", "127.0.0.1", "--port", "0"]);
    handler = process.listeners("SIGTERM").find((listener) => !priorListeners.includes(listener));
    assert.ok(handler);
    handler();
    for (let index = 0; index < 50 && process.exitCode !== 1; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.match(output, /Proxying to/);
    assert.match(errorOutput, /shutdown failed: simulated close failure/);
    assert.equal(process.exitCode, 1);
  } finally {
    if (handler !== undefined) process.removeListener("SIGTERM", handler);
    HttpApplication.prototype.close = originalClose;
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
    process.exitCode = originalExitCode;
  }
});

test("CLI serves a root with proxy fallback and logs completed requests", async (t) => {
  const directory = await makeDirectory(t);
  await writeFile(join(directory, "local.txt"), "local");
  await mkdir(join(directory, "folder"));
  await writeFile(join(directory, "folder", "entry.txt"), "entry");
  const upstream = createServer((_request, response) => response.end("upstream"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  });

  const output = await withCliServer([
    "--root", directory,
    "--proxy", `http://127.0.0.1:${upstream.address().port}`,
    "--list-directories",
    "--host", "127.0.0.1",
    "--port", "0",
  ], async ({ port }) => {
    assert.equal(text(await request(port, { path: "/local.txt" })), "local");
    assert.equal(text(await request(port, { path: "/fallback" })), "upstream");
    assert.match(text(await request(port, { path: "/folder/" })), /entry\.txt/);
  });
  assert.match(output, new RegExp(`Serving ${directory} with proxy fallback`));
  assert.match(output, /GET \/local\.txt 200/);
  assert.match(output, /GET \/fallback 200/);

  const proxyOnlyOutput = await withCliServer([
    "--proxy", `http://127.0.0.1:${upstream.address().port}`,
    "--host", "127.0.0.1", "--port", "0",
  ], async ({ port }) => assert.equal(text(await request(port)), "upstream"));
  assert.match(proxyOnlyOutput, /Proxying to http:\/\/127\.0\.0\.1/);
});

test("CLI loads virtual-host configuration and reports validation errors", async (t) => {
  const directory = await makeDirectory(t);
  await mkdir(join(directory, "site"));
  await writeFile(join(directory, "site", "index.html"), "configured");
  const config = join(directory, "sites.json");
  await writeFile(config, JSON.stringify({ listen: { host: "127.0.0.1", port: 0 }, default: { root: "site" } }));
  const output = await withCliServer(["--config", config], async ({ port }) => {
    assert.equal(text(await request(port)), "configured");
  });
  assert.match(output, new RegExp(`Serving virtual hosts from ${config}`));

  await assert.rejects(runCli(["--root", directory, "--tls-key", "missing-key.pem", "--tls-cert", "missing-cert.pem"]), /ENOENT/);
  await assert.rejects(runCli(["--root", join(directory, "absent")]), /ENOENT/);
  await writeFile(join(directory, "file.txt"), "file");
  await assert.rejects(runCli(["--root", join(directory, "file.txt")]), /not a directory/);
  await copyFile(new URL("./fixtures/test-key.pem", import.meta.url), join(directory, "key.pem"));
  await copyFile(new URL("./fixtures/test-cert.pem", import.meta.url), join(directory, "cert.pem"));
  const tlsConfig = join(directory, "tls-sites.json");
  await writeFile(tlsConfig, JSON.stringify({
    default: { root: "site", tls: { key: "key.pem", cert: "cert.pem" } },
  }));
  await assert.rejects(runCli(["--config", tlsConfig]), /require --tls-key and --tls-cert/);
  const tlsOutput = await withCliServer([
    "--config", tlsConfig,
    "--tls-key", join(directory, "key.pem"),
    "--tls-cert", join(directory, "cert.pem"),
    "--host", "127.0.0.1", "--port", "0",
  ], async ({ port }) => assert.equal(text(await tlsRequest(port)), "configured"));
  assert.match(tlsOutput, /Serving virtual hosts from/);
});

test("CLI starts TLS and HTTP/2 TLS listeners from command-line options", async (t) => {
  const directory = await makeDirectory(t);
  await writeFile(join(directory, "index.html"), "encrypted");
  const keyPath = new URL("./fixtures/test-key.pem", import.meta.url).pathname;
  const certPath = new URL("./fixtures/test-cert.pem", import.meta.url).pathname;

  const tlsOutput = await withCliServer([
    "--root", directory,
    "--tls-key", keyPath,
    "--tls-cert", certPath,
    "--host", "127.0.0.1", "--port", "0",
  ], async ({ port }) => assert.equal(text(await tlsRequest(port)), "encrypted"));
  assert.match(tlsOutput, /https:\/\/127\.0\.0\.1:/);

  await withCliServer([
    "--root", directory,
    "--tls-key", keyPath,
    "--tls-cert", certPath,
    "--http2",
    "--host", "127.0.0.1", "--port", "0",
  ], async ({ port }) => {
    const session = openHttp2(port);
    try {
      await once(session, "connect");
      const response = await h2Request(session, { ":method": "GET", ":path": "/", ":authority": "localhost" });
      assert.equal(response.status, 200);
      assert.equal(text(response), "encrypted");
    } finally {
      session.destroy();
    }
  });
});
