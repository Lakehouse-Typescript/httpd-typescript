import assert from "node:assert/strict";
import { Agent } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { HttpApplication } from "../dist/index.js";
import { openHttp2, request } from "./helpers.mjs";

const key = await readFile(new URL("./fixtures/test-key.pem", import.meta.url));
const cert = await readFile(new URL("./fixtures/test-cert.pem", import.meta.url));

test("listener startup failures are reported and concurrent close waits for startup", async () => {
  const reported = [];
  const app = new HttpApplication({ onError: (error) => reported.push(error) });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  await assert.rejects(app.listen({ host: "127.0.0.1", port: server.address().port }), { code: "EADDRINUSE" });
  await assert.rejects(app.listenHttp2Tls({
    host: "127.0.0.1",
    port: server.address().port,
    key,
    cert,
  }), { code: "EADDRINUSE" });
  assert.ok(reported.some((error) => error.code === "EADDRINUSE"));
  await app.close();
  assert.equal(server.listening, false);

  const concurrent = new HttpApplication();
  const starting = concurrent.listen({ host: "127.0.0.1", port: 0 });
  const closing = concurrent.close();
  const started = await starting;
  await closing;
  assert.equal(started.listening, false);
});

test("closeAllConnections destroys tracked keep-alive sockets", async () => {
  const app = new HttpApplication({ onError: () => {} });
  app.get("/", (context) => context.text("ok"));
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  const agent = new Agent({ keepAlive: true });
  try {
    assert.equal((await request(server.address().port, { agent })).status, 200);
    const sockets = Object.values(agent.freeSockets).flat();
    assert.ok(sockets.length > 0);
    app.closeAllConnections();
    await app.close();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(sockets.length > 0);
  } finally {
    agent.destroy();
    await app.close();
  }
});

test("close reports listener failures and cleans up listeners already stopped", async () => {
  const failingApp = new HttpApplication();
  const failingServer = await failingApp.listen({ host: "127.0.0.1", port: 0 });
  const closeServer = failingServer.close.bind(failingServer);
  failingServer.close = (callback) => closeServer((error) => callback?.(error ?? new Error("close failed")));
  await assert.rejects(failingApp.close(), /close failed/);
  assert.equal(failingServer.listening, false);

  const stoppedApp = new HttpApplication();
  const stoppedServer = await stoppedApp.listen({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve, reject) => stoppedServer.close((error) => error ? reject(error) : resolve()));
  await stoppedApp.close();
  assert.equal(stoppedServer.listening, false);
});

test("concurrent close calls share the in-flight listener close", async () => {
  const app = new HttpApplication();
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  const closeServer = server.close.bind(server);
  server.close = (callback) => {
    setTimeout(() => closeServer(callback), 20);
    return server;
  };
  await Promise.all([app.close(), app.close()]);
  assert.equal(server.listening, false);
});

test("close waits for an externally initiated HTTP/1 listener close", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  const stream = new PassThrough();
  let handlerStartedResolve;
  const handlerStarted = new Promise((resolve) => { handlerStartedResolve = resolve; });
  app.get("/active", async (context) => {
    handlerStartedResolve();
    await context.sendStream(stream);
  });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  const responsePromise = request(server.address().port, { path: "/active" });
  let externalClose = Promise.resolve();
  let appClose = Promise.resolve();
  t.after(async () => {
    stream.end("cleanup");
    await Promise.allSettled([responsePromise, externalClose, appClose, app.close()]);
  });

  await handlerStarted;
  let externalCloseDone = false;
  externalClose = new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      externalCloseDone = true;
      resolve();
    });
  });
  let appCloseDone = false;
  appClose = app.close().then(() => { appCloseDone = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.listening, false);
  assert.equal(appCloseDone, false);

  stream.end("finished");
  const response = await responsePromise;
  assert.equal(response.status, 200);
  await Promise.all([externalClose, appClose]);
  assert.equal(externalCloseDone, true);
  assert.equal(appCloseDone, true);
});

test("close gracefully ends sessions after an external HTTP/2 listener close", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  const server = await app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert });
  const session = openHttp2(server.address().port);
  const sessionClosed = new Promise((resolve) => session.once("close", resolve));
  let externalClose = Promise.resolve();
  let appClose = Promise.resolve();
  t.after(async () => {
    session.destroy();
    await Promise.allSettled([externalClose, appClose, app.close()]);
  });
  await new Promise((resolve, reject) => {
    session.once("connect", resolve);
    session.once("error", reject);
  });
  const goaway = once(session, "goaway");

  let externalCloseDone = false;
  externalClose = new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      externalCloseDone = true;
      resolve();
    });
  });
  let appCloseDone = false;
  appClose = app.close().then(() => { appCloseDone = true; });
  await Promise.all([goaway, appClose, externalClose, sessionClosed]);
  assert.equal(externalCloseDone, true);
  assert.equal(appCloseDone, true);
  assert.equal(session.closed, true);
});

test("close gracefully ends HTTP/2 sessions that complete during shutdown", async (t) => {
  const app = new HttpApplication({ onError: () => {} });
  const server = await app.listenHttp2Tls({ host: "127.0.0.1", port: 0, key, cert });
  const originalEmit = server.emit;
  let releaseSessionEvent;
  let notifySessionEvent;
  const sessionEventQueued = new Promise((resolve) => { notifySessionEvent = resolve; });
  server.emit = function emitWithDelayedSession(event, ...args) {
    if (event === "session" && releaseSessionEvent === undefined) {
      releaseSessionEvent = () => originalEmit.call(this, event, ...args);
      notifySessionEvent();
      return true;
    }
    return originalEmit.call(this, event, ...args);
  };

  const session = openHttp2(server.address().port);
  const sessionClosed = new Promise((resolve) => session.once("close", resolve));
  let appClose = Promise.resolve();
  t.after(async () => {
    releaseSessionEvent?.();
    session.destroy();
    await Promise.allSettled([appClose, app.close()]);
  });
  await new Promise((resolve, reject) => {
    session.once("connect", resolve);
    session.once("error", reject);
  });
  await sessionEventQueued;

  const goaway = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("HTTP/2 session did not receive GOAWAY")), 1_000);
    session.once("goaway", (...args) => {
      clearTimeout(timeout);
      resolve(args);
    });
  });
  appClose = app.close();
  releaseSessionEvent();

  await goaway;
  await Promise.all([appClose, sessionClosed]);
  assert.equal(session.closed, true);
});

test("listener handlers close unwritable parser and CONNECT sockets once", async () => {
  const completions = [];
  const app = new HttpApplication({ onRequestComplete: (entry) => completions.push(entry) });
  const server = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    let destroyedParserSocket = false;
    server.emit("clientError", new Error("parser failed"), {
      writable: false,
      destroy() { destroyedParserSocket = true; },
      end() { throw new Error("unwritable sockets must not be written"); },
    });
    assert.equal(destroyedParserSocket, true);

    const socketListeners = new Map();
    let destroyedConnectSocket = false;
    const socket = {
      writable: false,
      writableFinished: false,
      once(name, listener) { socketListeners.set(name, listener); return this; },
      removeListener() { return this; },
      destroy() { destroyedConnectSocket = true; return this; },
    };
    server.emit("connect", {
      method: "CONNECT",
      url: "example.test:443",
      httpVersion: "1.1",
      headers: { host: "example.test:443" },
      rawHeaders: ["Host", "example.test:443"],
      socket: {},
    }, socket);
    assert.equal(destroyedConnectSocket, true);
    assert.equal(completions.length, 1);
    assert.equal(completions[0].statusCode, 501);
    assert.equal(completions[0].aborted, true);

    socketListeners.get("finish")?.();
    socketListeners.get("close")?.();
    assert.equal(completions.length, 1);
  } finally {
    await app.close();
  }
});
