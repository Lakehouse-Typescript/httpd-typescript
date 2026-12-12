import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HttpApplication } from "../dist/index.js";
import { loadVirtualHostConfiguration, virtualHostMiddleware } from "../dist/cli-config.js";
import { closeApp, request, text } from "./helpers.mjs";

async function makeDirectory(t, prefix = "httpd-config-") {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function writeConfig(directory, value) {
  const file = join(directory, "sites.json");
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

async function writeSite(directory, name, body) {
  const root = join(directory, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "index.html"), body);
  return root;
}

test("virtual hosts select exact, one-label wildcard, and default static sites", async (t) => {
  const directory = await makeDirectory(t);
  await writeSite(directory, "default", "default");
  await writeSite(directory, "exact", "exact");
  await writeSite(directory, "wild", "wild");
  const file = await writeConfig(directory, {
    listen: { host: "127.0.0.1", port: 0 },
    default: { root: "default" },
    hosts: {
      "EXACT.example.test.": { root: "exact" },
      "*.example.test": { root: "wild" },
    },
  });
  const config = await loadVirtualHostConfiguration(file, { directoryListing: false });
  assert.equal(config.listenHost, "127.0.0.1");
  assert.equal(config.listenPort, 0);
  assert.equal(config.wildcardHosts[0].suffix, "example.test");

  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.use(virtualHostMiddleware(config));
  const server = await app.listen({ host: config.listenHost, port: config.listenPort });
  const port = server.address().port;

  assert.equal(text(await request(port)), "default");
  assert.equal((await request(port, { path: "/missing" })).status, 404);
  assert.equal(text(await request(port, { headers: { host: "exact.example.test" } })), "exact");
  assert.equal(text(await request(port, { headers: { host: "www.example.test:80" } })), "wild");
  assert.equal(text(await request(port, { headers: { host: "a.b.example.test" } })), "default");
  assert.equal(text(await request(port, { headers: { host: "example.test" } })), "default");
});

test("virtual hosts compose static roots with proxy fallback and return 404 without a default", async (t) => {
  const directory = await makeDirectory(t);
  await writeSite(directory, "root", "local");
  const upstream = createServer((_request, response) => response.end("upstream"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  });
  const file = await writeConfig(directory, {
    default: { root: "root", proxy: `http://127.0.0.1:${upstream.address().port}` },
    hosts: { "other.test": { proxy: `http://127.0.0.1:${upstream.address().port}` } },
  });
  const config = await loadVirtualHostConfiguration(file);
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.use(virtualHostMiddleware(config));
  const server = await app.listen({ host: "127.0.0.1", port: 0 });

  assert.equal(text(await request(server.address().port)), "local");
  assert.equal(text(await request(server.address().port, { path: "/not-local" })), "upstream");

  const noDefault = await loadVirtualHostConfiguration(await writeConfig(directory, {
    hosts: { "only.example": { proxy: `http://127.0.0.1:${upstream.address().port}` } },
  }));
  const noDefaultApp = new HttpApplication({ onError: () => {} });
  closeApp(t, noDefaultApp);
  noDefaultApp.use(virtualHostMiddleware(noDefault));
  const noDefaultServer = await noDefaultApp.listen({ host: "127.0.0.1", port: 0 });
  const missingHost = await request(noDefaultServer.address().port, { headers: { host: "missing.example" } });
  assert.equal(missingHost.status, 404);
  assert.equal(missingHost.headers["cache-control"], "no-store");
  const proxyHost = await request(noDefaultServer.address().port, { headers: { host: "only.example" } });
  assert.equal(text(proxyHost), "upstream");
});

test("virtual-host TLS contexts follow exact and wildcard SNI matches", async (t) => {
  const directory = await makeDirectory(t);
  await mkdir(join(directory, "keys"));
  await copyFile(new URL("./fixtures/test-key.pem", import.meta.url), join(directory, "keys", "key.pem"));
  await copyFile(new URL("./fixtures/test-cert.pem", import.meta.url), join(directory, "keys", "cert.pem"));
  await writeSite(directory, "default", "default");
  const tls = { key: "keys/key.pem", cert: "keys/cert.pem" };
  const config = await loadVirtualHostConfiguration(await writeConfig(directory, {
    default: { root: "default", tls },
    hosts: {
      "exact.example.test": { root: "default", tls },
      "*.example.test": { root: "default", tls },
    },
  }));
  assert.equal(typeof config.sniCallback, "function");

  const selected = await new Promise((resolve, reject) => {
    config.sniCallback("exact.example.test", (error, secureContext) => error ? reject(error) : resolve(secureContext));
  });
  const wildcard = await new Promise((resolve, reject) => {
    config.sniCallback("one.example.test", (error, secureContext) => error ? reject(error) : resolve(secureContext));
  });
  const fallback = await new Promise((resolve, reject) => {
    config.sniCallback("unknown.test", (error, secureContext) => error ? reject(error) : resolve(secureContext));
  });
  const absentName = await new Promise((resolve, reject) => {
    config.sniCallback("", (error, secureContext) => error ? reject(error) : resolve(secureContext));
  });
  assert.ok(selected);
  assert.ok(wildcard);
  assert.ok(fallback);
  assert.equal(absentName, fallback);

  const callbackResult = (sniCallback, servername) => new Promise((resolve, reject) => {
    sniCallback(servername, (error, secureContext) => error ? reject(error) : resolve(secureContext));
  });
  const noDefaultExact = await loadVirtualHostConfiguration(await writeConfig(directory, {
    hosts: { "exact.example.test": { root: "default", tls } },
  }));
  const noDefaultWildcard = await loadVirtualHostConfiguration(await writeConfig(directory, {
    hosts: {
      "exact.example.test": { root: "default" },
      "*.example.test": { root: "default", tls },
    },
  }));
  assert.equal(typeof noDefaultExact.sniCallback, "function");
  assert.equal(typeof noDefaultWildcard.sniCallback, "function");
  assert.equal(await callbackResult(noDefaultWildcard.sniCallback, "unknown.test"), undefined);
  assert.equal(await callbackResult(noDefaultWildcard.sniCallback, "exact.example.test/path"), undefined);
  assert.equal(await callbackResult(noDefaultWildcard.sniCallback, "["), undefined);
});

test("configuration loader rejects malformed documents and invalid listen/site fields", async (t) => {
  const directory = await makeDirectory(t);
  await writeSite(directory, "root", "ok");
  const goodSite = { root: "root" };
  const load = (value, options) => writeConfig(directory, value).then((file) => loadVirtualHostConfiguration(file, options));

  await assert.rejects(loadVirtualHostConfiguration(""), /file path/);
  await assert.rejects(load("{"), /Invalid JSON/);
  await assert.rejects(load([], undefined), /configuration must be an object/);
  await assert.rejects(load({ extra: true, default: goodSite }), /Unknown configuration option/);
  await assert.rejects(load({ listen: [] , default: goodSite }), /listen must be an object/);
  await assert.rejects(load({ listen: { host: "" }, default: goodSite }), /listen.host/);
  await assert.rejects(load({ listen: { port: 65_536 }, default: goodSite }), /listen.port/);
  await assert.rejects(load({ listen: { port: 1.5 }, default: goodSite }), /listen.port/);
  await assert.rejects(load({ default: goodSite }, null), /options must be an object/);
  await assert.rejects(load({ default: goodSite }, { directoryListing: "yes" }), /directoryListing must be a boolean/);
  await assert.rejects(load({}), /must define a default site or at least one host/);
  await assert.rejects(load({ default: [] }), /default must be an object/);
  await assert.rejects(load({ default: { ...goodSite, extra: true } }), /Unknown default option/);
  await assert.rejects(load({ default: { root: 1 } }), /root must be a non-empty string/);
  await assert.rejects(load({ default: {} }), /must define root, proxy, or both/);
  await assert.rejects(load({ default: { root: "missing" } }), /root cannot be resolved/);
  await writeFile(join(directory, "file.txt"), "file");
  await assert.rejects(load({ default: { root: "file.txt" } }), /root is not a directory/);
  await assert.rejects(load({ default: { proxy: "" } }), /proxy must be a non-empty string/);
  await assert.rejects(load({ default: { proxy: "ftp://example.test" } }), /HTTP or HTTPS/);
  await assert.rejects(load({ default: { directoryListing: 1, root: "root" } }), /directoryListing must be a boolean/);
  await assert.rejects(load({ default: { directoryListing: true, proxy: "http://example.test" } }), /requires root/);
  await assert.rejects(load({ default: { directoryListing: true, root: "root", extra: "x" } }), /Unknown default option/);
});

test("configuration loader validates TLS files, host patterns, and duplicate normalized names", async (t) => {
  const directory = await makeDirectory(t);
  await writeSite(directory, "root", "ok");
  await copyFile(new URL("./fixtures/test-key.pem", import.meta.url), join(directory, "key.pem"));
  await copyFile(new URL("./fixtures/test-cert.pem", import.meta.url), join(directory, "cert.pem"));
  const load = (value) => writeConfig(directory, value).then((file) => loadVirtualHostConfiguration(file));

  await assert.rejects(load({ hosts: { bad: [] } }), /hosts\.bad must be an object/);
  await assert.rejects(load({ hosts: { "bad:80": { root: "root" } } }), /without a port/);
  await assert.rejects(load({ hosts: { "bad.example/path": { root: "root" } } }), /without a port/);
  await assert.rejects(load({ hosts: { "bad*name": { root: "root" } } }), /without a port/);
  await assert.rejects(load({ hosts: { "bad@example.test": { root: "root" } } }), /without a port/);
  await assert.rejects(load({ hosts: { "bad name": { root: "root" } } }), /not a valid hostname/);
  await assert.rejects(load({ hosts: { "same.test": { root: "root" }, "SAME.TEST.": { root: "root" } } }), /Duplicate host pattern/);
  await assert.rejects(load({ hosts: { "*.same.test": { root: "root" }, "*.SAME.TEST.": { root: "root" } } }), /Duplicate host pattern/);
  await assert.rejects(load({ default: { root: "root", tls: [] } }), /tls must be an object/);
  await assert.rejects(load({ default: { root: "root", tls: { key: "key.pem", cert: "cert.pem", extra: true } } }), /Unknown default\.tls option/);
  await assert.rejects(load({ default: { root: "root", tls: { cert: "cert.pem" } } }), /tls.key/);
  await assert.rejects(load({ default: { root: "root", tls: { key: "key.pem" } } }), /tls.cert/);
  await assert.rejects(load({ default: { root: "root", tls: { key: "", cert: "cert.pem" } } }), /tls.key/);
  await assert.rejects(load({ default: { root: "root", tls: { key: "key.pem", cert: "cert.pem", passphrase: 1 } } }), /passphrase/);
  await assert.rejects(load({ default: { root: "root", tls: { key: "missing.pem", cert: "cert.pem" } } }), /could not be read/);
  await writeFile(join(directory, "invalid.pem"), "not a certificate");
  await assert.rejects(load({ default: { root: "root", tls: { key: "key.pem", cert: "invalid.pem" } } }), /could not be loaded/);
  await assert.rejects(load({ default: { root: "root" }, hosts: [] }), /hosts must be an object/);
});
