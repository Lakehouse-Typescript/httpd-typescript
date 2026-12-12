import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as http2Connect } from "node:http2";
import { createConnection } from "node:net";

export function listen(app) {
  return app.listen({ host: "127.0.0.1", port: 0 });
}

export function address(server) {
  const value = server.address();
  if (value === null || typeof value === "string") {
    throw new TypeError("Expected an internet socket address");
  }
  return { host: "127.0.0.1", port: value.port };
}

export function request(port, options = {}) {
  return collectResponse(httpRequest, port, options);
}

export function tlsRequest(port, options = {}) {
  return collectResponse(httpsRequest, port, {
    ...options,
    hostname: options.hostname ?? "localhost",
    rejectUnauthorized: false,
    ALPNProtocols: ["http/1.1"],
  });
}

function collectResponse(requestImpl, port, options) {
  return new Promise((resolve, reject) => {
    const req = requestImpl({
      hostname: options.hostname ?? "127.0.0.1",
      port,
      method: options.method ?? "GET",
      path: options.path ?? "/",
      headers: options.headers,
      agent: options.agent,
      rejectUnauthorized: options.rejectUnauthorized,
      ALPNProtocols: options.ALPNProtocols,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.once("error", reject);
    if (options.body === undefined) req.end();
    else req.end(options.body);
  });
}

export function openHttp2(port, options = {}) {
  return http2Connect(`https://${options.servername ?? "localhost"}:${port}`, {
    rejectUnauthorized: false,
    ...(options.servername === undefined ? {} : { servername: options.servername }),
  });
}

export function h2Request(session, headers, body) {
  return new Promise((resolve, reject) => {
    const stream = session.request(headers);
    let responseHeaders = {};
    const chunks = [];
    stream.once("response", (value) => { responseHeaders = value; });
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.once("error", reject);
    stream.once("end", () => resolve({
      status: responseHeaders[":status"],
      headers: responseHeaders,
      body: Buffer.concat(chunks),
    }));
    if (body === undefined) stream.end();
    else stream.end(body);
  });
}

export function rawRequest(port, input) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("latin1"));
      }
    };
    socket.once("connect", () => socket.write(input));
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.once("error", (error) => {
      if (chunks.length === 0) reject(error);
      else finish();
    });
    socket.once("end", finish);
    socket.once("close", finish);
    socket.setTimeout(2_000, () => socket.destroy(new Error("raw request timed out")));
  });
}

export function closeApp(t, app) {
  t.after(async () => {
    await app.close();
  });
}

export function text(response) {
  return response.body.toString("utf8");
}
