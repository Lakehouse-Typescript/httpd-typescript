import { request as httpRequest } from "node:http";
import type {
  ClientRequest,
  InformationEvent,
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";
import type { Http2ServerResponse } from "node:http2";
import { request as httpsRequest } from "node:https";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TLSSocket } from "node:tls";
import type { HttpContext } from "./context.js";
import { HttpError } from "./errors.js";
import type { HttpMiddleware } from "./types.js";
import { validateTimeoutMs } from "./validation.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_VIA_PSEUDONYM = "httpd";
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const exhaustedMaxForwardsContexts = new WeakSet<HttpContext>();
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export type ProxyOptions = Readonly<{
  timeoutMs?: number;
  preserveHost?: boolean;
  forwardedHeaders?: boolean;
  viaPseudonym?: string;
}>;

export function proxyTo(target: string | URL, options: ProxyOptions = {}): HttpMiddleware {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options must be an object");
  }
  const baseUrl = target instanceof URL ? new URL(target.href) : new URL(target);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new TypeError("Proxy target must use HTTP or HTTPS");
  }
  if (baseUrl.username !== "" || baseUrl.password !== "" || baseUrl.search !== "" || baseUrl.hash !== "") {
    throw new TypeError("Proxy target must not contain credentials, a query, or a fragment");
  }
  if (options.timeoutMs !== undefined) {
    validateTimeoutMs("timeoutMs", options.timeoutMs);
  }
  if (options.preserveHost !== undefined && typeof options.preserveHost !== "boolean") {
    throw new TypeError("preserveHost must be a boolean");
  }
  if (options.forwardedHeaders !== undefined && typeof options.forwardedHeaders !== "boolean") {
    throw new TypeError("forwardedHeaders must be a boolean");
  }
  if (options.viaPseudonym !== undefined && (typeof options.viaPseudonym !== "string" || !HTTP_TOKEN.test(options.viaPseudonym))) {
    throw new TypeError("viaPseudonym must be a valid HTTP token");
  }

  const basePath = baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const preserveHost = options.preserveHost ?? false;
  const forwardedHeaders = options.forwardedHeaders ?? true;
  const viaPseudonym = options.viaPseudonym ?? DEFAULT_VIA_PSEUDONYM;

  return async (context, next) => {
    if (exhaustedMaxForwardsContexts.has(context)) {
      await next();
      return;
    }
    if (
      context.request.httpVersion === "1.1"
      && context.headers.upgrade !== undefined
      && getConnectionTokens(context.headers).has("upgrade")
    ) {
      throw new HttpError(501, "Protocol upgrades are not supported by this proxy", { exposeMessage: true });
    }

    const connectionTokens = getConnectionTokens(context.headers);
    const maxForwards = getMaxForwardsForForwarding(context.method, context.headers["max-forwards"]);
    if (maxForwards?.stopForwarding) {
      exhaustedMaxForwardsContexts.add(context);
      await next();
      return;
    }

    const headers = requestHeaders(context, preserveHost, viaPseudonym, connectionTokens);
    const contentLength = setRequestFraming(context, headers, connectionTokens);
    if (maxForwards !== undefined && !connectionTokens.has("max-forwards")) {
      headers["max-forwards"] = maxForwards.value;
    }
    if (forwardedHeaders) {
      const remoteAddress = context.request.socket.remoteAddress;
      if (remoteAddress !== undefined) {
        headers["x-forwarded-for"] = remoteAddress;
      }
      const forwardedHost = getForwardedHost(context);
      if (forwardedHost !== undefined) {
        headers["x-forwarded-host"] = forwardedHost;
      }
      headers["x-forwarded-proto"] = context.request.httpVersion === "2.0"
        || context.request.socket instanceof TLSSocket
        ? "https"
        : "http";
    }

    const upstreamRequestOptions = {
      method: context.method,
      headers,
      path: context.isOptionsStar || isAbsoluteFormOptionsStar(context)
        ? "*"
        : proxyRequestPath(basePath, getRequestPathAndSearch(context)),
    };
    const upstreamRequest = baseUrl.protocol === "https:"
      ? httpsRequest(baseUrl, upstreamRequestOptions)
      : httpRequest(baseUrl, upstreamRequestOptions);
    let bodyTransform: Transform | undefined;
    if (context.request.httpVersion === "2.0") {
      if (contentLength !== undefined) {
        bodyTransform = guardRequestLength(contentLength);
      } else if (headers["transfer-encoding"] === undefined) {
        bodyTransform = frameUnknownRequestLength(upstreamRequest);
      }
    }
    let invalidRequestLength = false;
    bodyTransform?.once("error", (error: Error) => {
      invalidRequestLength = contentLength !== undefined;
      upstreamRequest.destroy(error);
    });
    let timedOut = false;
    let responseCompleted = false;
    let upstreamResponseReceived = false;
    const onAbort = (): void => {
      upstreamRequest.destroy();
    };
    const onTimeout = (): void => {
      timedOut = true;
      upstreamRequest.destroy();
    };
    let connectTimeout: ReturnType<typeof setTimeout> | undefined;
    const clearConnectTimeout = (): void => {
      if (connectTimeout !== undefined) {
        clearTimeout(connectTimeout);
        connectTimeout = undefined;
      }
    };
    const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
      upstreamRequest.once("response", resolve);
      upstreamRequest.on("error", reject);
      upstreamRequest.on("information", (information) => {
        try {
          forwardInformation(context, information, viaPseudonym);
        } catch (error) {
          upstreamRequest.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      });
      upstreamRequest.once("upgrade", (_response, stream) => {
        stream.destroy();
        reject(new Error("Upstream returned an unsupported protocol upgrade"));
      });
    });

    if (timeoutMs > 0) {
      connectTimeout = setTimeout(onTimeout, timeoutMs);
      upstreamRequest.once("socket", (socket) => {
        if (socket.connecting) {
          if (socket instanceof TLSSocket) {
            socket.once("secureConnect", clearConnectTimeout);
          } else {
            socket.once("connect", clearConnectTimeout);
          }
        } else {
          clearConnectTimeout();
        }
      });
      upstreamRequest.setTimeout(timeoutMs, onTimeout);
    }
    context.signal.addEventListener("abort", onAbort, { once: true });
    if (context.signal.aborted) {
      onAbort();
    } else if (bodyTransform !== undefined) {
      context.request.pipe(bodyTransform).pipe(upstreamRequest);
    } else {
      context.request.pipe(upstreamRequest);
    }

    try {
      const upstreamResponse = await responsePromise;
      upstreamResponseReceived = true;
      const statusCode = upstreamResponse.statusCode ?? 502;
      context.status(statusCode);
      if (upstreamResponse.statusMessage !== undefined && context.request.httpVersion !== "2.0") {
        (context.response as ServerResponse).statusMessage = upstreamResponse.statusMessage;
      }
      const responseConnectionTokens = getConnectionTokens(upstreamResponse.headers);
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (value === undefined || shouldStripHeader(name, responseConnectionTokens)) {
          continue;
        }
        if (context.isOptionsStar && name.toLowerCase() === "allow") {
          context.includeServerMethods(value);
        } else {
          context.header(name, value);
        }
      }
      context.header(
        "via",
        appendViaHeader(
          context.response.getHeader("via"),
          upstreamResponse.httpVersion,
          viaPseudonym,
        ),
      );
      if (context.isOptionsStar) {
        context.header("allow", context.serverAllowHeader);
      }

      if (context.method === "HEAD" || statusCode === 204 || statusCode === 205 || statusCode === 304) {
        await pipeline(
          upstreamResponse,
          new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
          { signal: context.signal },
        );
        context.end();
        responseCompleted = true;
        return;
      }
      await context.sendStream(upstreamResponse);
      responseCompleted = true;
    } catch (error) {
      if (context.signal.aborted && (!upstreamResponseReceived || isAbortError(error))) {
        return;
      }
      if (invalidRequestLength) {
        throw new HttpError(400, "Request body length does not match Content-Length", { exposeMessage: true });
      }
      throw new HttpError(
        timedOut ? 504 : 502,
        timedOut ? "Upstream request timed out" : "Upstream request failed",
        { cause: error, exposeMessage: true },
      );
    } finally {
      clearConnectTimeout();
      context.signal.removeEventListener("abort", onAbort);
      if (bodyTransform !== undefined) {
        context.request.unpipe(bodyTransform);
        bodyTransform.unpipe(upstreamRequest);
        bodyTransform.destroy();
      }
      if (!responseCompleted || !upstreamRequest.writableFinished || timedOut || context.signal.aborted) {
        upstreamRequest.destroy();
      }
    }
  };
}

function setRequestFraming(
  context: HttpContext,
  headers: OutgoingHttpHeaders,
  connectionTokens: ReadonlySet<string>,
): bigint | undefined {
  const transferEncoding = context.headers["transfer-encoding"];
  const contentLength = context.headers["content-length"];
  // The upstream hop gets framing for the decoded request stream.
  delete headers["content-length"];

  if (transferEncoding !== undefined) {
    if (contentLength !== undefined || context.request.httpVersion === "2.0") {
      throw new HttpError(400, "Invalid request framing", { exposeMessage: true });
    }
    if (transferEncoding.trim().toLowerCase() !== "chunked") {
      throw new HttpError(501, "Unsupported request transfer coding", { exposeMessage: true });
    }
    headers["transfer-encoding"] = "chunked";
    return undefined;
  }

  if (contentLength !== undefined) {
    if (typeof contentLength !== "string" || !/^\d+$/.test(contentLength)) {
      throw new HttpError(400, "Invalid Content-Length", { exposeMessage: true });
    }
    if (connectionTokens.has("content-length")) {
      headers["transfer-encoding"] = "chunked";
      return undefined;
    }
    const length = BigInt(contentLength);
    headers["content-length"] = length.toString();
    return length;
  }

  if (context.request.httpVersion === "2.0" && headers.expect !== undefined) {
    headers["transfer-encoding"] = "chunked";
  }
  return undefined;
}

function frameUnknownRequestLength(request: ClientRequest): Transform {
  // Empty HTTP/2 requests can remain bodyless on the upstream connection.
  let framed = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (!framed) {
        try {
          request.setHeader("transfer-encoding", "chunked");
          framed = true;
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
          return;
        }
      }
      callback(null, chunk);
    },
  });
}

function guardRequestLength(expected: bigint): Transform {
  let received = 0n;
  const mismatch = (): Error => new Error("Request body length does not match Content-Length");
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += BigInt(chunk.length);
      if (received > expected) {
        callback(mismatch());
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback(received === expected ? undefined : mismatch());
    },
  });
}

function requestHeaders(
  context: HttpContext,
  preserveHost: boolean,
  viaPseudonym: string,
  connectionTokens: ReadonlySet<string>,
): OutgoingHttpHeaders {
  const headers = copyHeaders(context.headers, preserveHost, connectionTokens);
  if (context.request.httpVersion !== "2.0" && isContinueExpectation(context.headers.expect)) {
    delete headers.expect;
  }
  if (preserveHost && !connectionTokens.has("host")) {
    const originalHost = getAbsoluteTargetAuthority(context) ?? getOriginalHost(context);
    if (originalHost !== undefined) {
      headers.host = originalHost;
    }
  }
  headers.via = appendViaHeader(headers.via, context.request.httpVersion, viaPseudonym);
  return headers;
}

function appendViaHeader(
  value: string | number | readonly string[] | undefined,
  protocolVersion: string,
  pseudonym: string,
): string {
  const values = Array.isArray(value)
    ? value.map(String)
    : value === undefined ? [] : [String(value)];
  return [...values, `${protocolVersion} ${pseudonym}`].join(", ");
}

function forwardInformation(
  context: HttpContext,
  information: InformationEvent,
  viaPseudonym: string,
): void {
  if (
    information.statusCode === 101
    || (
      information.statusCode === 100
      && context.request.httpVersion === "2.0"
      && isContinueExpectation(context.headers.expect)
    )
    || information.statusCode < 100
    || information.statusCode > 199
    ||
    context.request.httpVersion === "1.0"
    || context.response.headersSent
    || context.response.writableEnded
    || context.response.destroyed
  ) {
    return;
  }

  const headers = Object.create(null) as Record<string, string | string[]>;
  const connectionTokens = getConnectionTokens(information.headers);
  for (const [name, value] of Object.entries(information.headers)) {
    const key = name.toLowerCase();
    if (
      value === undefined
      || key.startsWith(":")
      || key === "content-length"
      || shouldStripHeader(key, connectionTokens)
    ) {
      continue;
    }
    headers[key] = value;
  }
  headers.via = appendViaHeader(headers.via, information.httpVersion, viaPseudonym);
  if (context.request.httpVersion === "2.0") {
    const response = context.response as Http2ServerResponse;
    const stream = response.stream;
    if (stream && !stream.destroyed && !stream.closed) {
      stream.additionalHeaders({ ":status": information.statusCode, ...headers });
    }
    return;
  }

  const response = context.response as ServerResponse & {
    writeInformation?: (statusCode: number, headers: OutgoingHttpHeaders) => void;
    _writeRaw?: (data: string, encoding?: BufferEncoding) => boolean;
  };
  if (response.writeInformation !== undefined) {
    response.writeInformation(information.statusCode, headers);
    return;
  }
  if (information.statusCode === 103) {
    response.writeEarlyHints(headers);
    return;
  }
  if (response._writeRaw !== undefined) {
    const headerLines = Object.entries(headers).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map((entry) => `${name}: ${entry}\r\n`),
    );
    response._writeRaw(
      `HTTP/1.1 ${information.statusCode} ${information.statusMessage ?? ""}\r\n${headerLines.join("")}\r\n`,
      "latin1",
    );
    return;
  }
  if (information.statusCode === 100) {
    response.writeContinue();
  } else if (information.statusCode === 102) {
    response.writeProcessing();
  }
}

function getMaxForwardsForForwarding(
  method: string,
  value: string | readonly string[] | undefined,
): Readonly<{ stopForwarding: boolean; value?: string }> | undefined {
  if ((method !== "OPTIONS" && method !== "TRACE") || value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new HttpError(400, "Max-Forwards must be a non-negative decimal integer");
  }
  const firstNonZeroIndex = value.search(/[1-9]/);
  if (firstNonZeroIndex === -1) {
    return { stopForwarding: true };
  }

  const digits = value.slice(firstNonZeroIndex).split("");
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const digit = digits[index] ?? "0";
    if (digit !== "0") {
      digits[index] = String.fromCharCode(digit.charCodeAt(0) - 1);
      break;
    }
    digits[index] = "9";
  }
  return { stopForwarding: false, value: digits.join("") };
}

function isContinueExpectation(value: string | readonly string[] | undefined): boolean {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return values.length > 0 && values.every((entry) => entry.trim().toLowerCase() === "100-continue");
}

function copyHeaders(
  headers: IncomingHttpHeaders,
  preserveHost: boolean,
  connectionTokens: ReadonlySet<string>,
): OutgoingHttpHeaders {
  const output = Object.create(null) as OutgoingHttpHeaders;
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (
      value === undefined
      || HOP_BY_HOP_HEADERS.has(key)
      || connectionTokens.has(key)
      || key.startsWith(":")
      || key === "forwarded"
      || key.startsWith("x-forwarded-")
      || (key === "host" && !preserveHost)
    ) {
      continue;
    }
    output[key] = value;
  }
  return output;
}

function shouldStripHeader(name: string, connectionTokens: ReadonlySet<string>): boolean {
  const key = name.toLowerCase();
  return HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key);
}

function getConnectionTokens(headers: IncomingHttpHeaders): ReadonlySet<string> {
  const tokens = new Set<string>();
  const connection = headers.connection;
  if (connection !== undefined) {
    for (const token of connection.split(",")) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0) {
        tokens.add(normalized);
      }
    }
  }
  return tokens;
}

function getOriginalHost(context: HttpContext): string | undefined {
  if (context.request.httpVersion === "2.0") {
    const authority = context.headers[":authority"];
    if (typeof authority === "string" && authority.length > 0) {
      return authority;
    }
  }
  const host = context.headers.host;
  if (typeof host === "string" && host.length > 0) {
    return host;
  }
  const authority = context.headers[":authority"];
  return typeof authority === "string" ? authority : undefined;
}

function getForwardedHost(context: HttpContext): string | undefined {
  return getAbsoluteTargetAuthority(context) ?? getOriginalHost(context);
}

function getAbsoluteTargetAuthority(context: HttpContext): string | undefined {
  if (context.request.httpVersion === "2.0") {
    return undefined;
  }
  const requestTarget = context.request.url ?? "";
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]+)/.exec(requestTarget)?.[1];
}

function isAbsoluteFormOptionsStar(context: HttpContext): boolean {
  if (context.method !== "OPTIONS" || context.request.httpVersion === "2.0") {
    return false;
  }
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]+$/.test(context.request.url ?? "");
}

function getRequestPathAndSearch(context: HttpContext): string {
  const requestTarget = context.request.url ?? "/";
  if (context.request.httpVersion === "2.0" || requestTarget.startsWith("/")) {
    return requestTarget;
  }

  const absoluteTarget = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)?(\?[^#]*)?$/.exec(requestTarget);
  if (absoluteTarget !== null) {
    return `${absoluteTarget[1] ?? "/"}${absoluteTarget[2] ?? ""}`;
  }
  return `${context.url.pathname}${context.url.search}`;
}

function proxyRequestPath(basePath: string, requestPath: string): string {
  if (basePath === "") return requestPath;
  const url = new URL(`http://proxy.invalid${basePath}${requestPath}`);
  if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
    throw new HttpError(400, "Request path is outside the proxy target", { exposeMessage: true });
  }
  return `${url.pathname}${url.search}`;
}

function isAbortError(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && (
      ("name" in error && error.name === "AbortError")
      || (
        "code" in error
        && typeof error.code === "string"
        && [
          "ABORT_ERR",
          "ERR_STREAM_PREMATURE_CLOSE",
          "ERR_HTTP2_STREAM_ABORTED",
          "ERR_HTTP2_STREAM_ERROR",
        ].includes(error.code)
      )
    );
}
