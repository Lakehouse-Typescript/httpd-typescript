import { logHttpError } from "./error-log.js";
import { Buffer } from "node:buffer";
import { PassThrough, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { HttpError } from "./errors.js";
import type { HttpRequest, HttpResponse } from "./types.js";
import { compareNormalizedDecimalStrings, normalizeDecimalString } from "./validation.js";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const NO_BODY_STATUS_CODES = new Set([101, 204, 205, 304]);
const HTTP_METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function validateMaxBytes(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }
}

function decimalExceedsLimit(value: string, limit: number): boolean {
  return compareNormalizedDecimalStrings(normalizeDecimalString(value), String(limit)) > 0;
}

function contentLengthValidator(response: HttpResponse): Transform | undefined {
  const value = response.getHeader("content-length");
  if (value === undefined) {
    return undefined;
  }

  const values = Array.isArray(value) ? value : [value];
  const lengths = values.map((entry) => {
    const decimal = String(entry).replace(/^[\t ]+|[\t ]+$/g, "");
    if (!/^\d+$/.test(decimal)) {
      throw new TypeError("Content-Length must contain a non-negative integer");
    }
    return normalizeDecimalString(decimal);
  });
  const expectedLength = lengths[0];
  if (expectedLength === undefined || lengths.some((length) => length !== expectedLength)) {
    throw new TypeError("Content-Length values must agree");
  }
  if (values.length > 1 && !response.headersSent) {
    response.setHeader("content-length", expectedLength);
  }

  let receivedLength = 0n;
  return new Transform({
    transform(chunk: unknown, encoding, callback) {
      if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) {
        callback(new TypeError("Response streams must emit byte data"));
        return;
      }
      const chunkLength = typeof chunk === "string" ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
      receivedLength += BigInt(chunkLength);
      if (compareNormalizedDecimalStrings(receivedLength.toString(), expectedLength) > 0) {
        callback(new Error("Response stream exceeded Content-Length"));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (receivedLength.toString() !== expectedLength) {
        callback(new Error("Response stream did not match Content-Length"));
        return;
      }
      callback();
    },
  });
}

export class HttpContext<Params = Record<string, string>> {
  readonly request: HttpRequest;
  readonly response: HttpResponse;
  readonly url: URL;
  params: Readonly<Params>;
  readonly signal: AbortSignal;
  readonly isOptionsStar: boolean;

  #jsonBody: Promise<unknown> | undefined;
  #rawBody: Promise<Buffer> | undefined;
  #serverMethods: Set<string> | undefined;
  #resourceMethods: Map<string, Set<string>> | undefined;
  #reportError: (error: Error) => void;

  constructor(
    request: HttpRequest,
    response: HttpResponse,
    url: URL,
    params: Readonly<Params>,
    signal: AbortSignal,
    isOptionsStar = false,
    serverMethods: readonly string[] = [],
    reportError: (error: Error) => void = (error) => logHttpError("request failed", error),
  ) {
    this.request = request;
    this.response = response;
    this.url = url;
    this.params = params;
    this.signal = signal;
    this.isOptionsStar = isOptionsStar;
    this.#reportError = reportError;
    if (isOptionsStar) {
      this.#serverMethods = new Set(["OPTIONS"]);
      this.includeServerMethods(serverMethods);
    }
  }

  get method(): string {
    return this.request.method ?? "GET";
  }

  get headers(): HttpRequest["headers"] {
    return this.request.headers;
  }

  get sent(): boolean {
    return this.response.writableEnded || this.response.destroyed;
  }

  get serverAllowHeader(): string {
    return [...(this.#serverMethods ?? [])].sort().join(", ");
  }

  get resourceAllowMethods(): readonly string[] {
    return [...(this.#resourceMethods?.get(this.url.pathname) ?? [])].sort();
  }

  get resourceAllowHeader(): string {
    return this.resourceAllowMethods.join(", ");
  }

  includeServerMethods(methods: string | readonly string[]): this {
    const serverMethods = this.#serverMethods;
    if (serverMethods === undefined) {
      return this;
    }
    this.#addAllowedMethods(serverMethods, methods);
    return this;
  }

  includeResourceMethods(methods: string | readonly string[]): this {
    const pathname = this.url.pathname;
    this.#resourceMethods ??= new Map();
    let resourceMethods = this.#resourceMethods.get(pathname);
    if (resourceMethods === undefined) {
      resourceMethods = new Set();
      this.#resourceMethods.set(pathname, resourceMethods);
    }
    this.#addAllowedMethods(resourceMethods, methods);
    return this;
  }

  #addAllowedMethods(target: Set<string>, methods: string | readonly string[]): void {
    const values = typeof methods === "string" ? [methods] : methods;
    for (const value of values) {
      for (const method of value.split(",")) {
        const normalized = method.trim();
        if (HTTP_METHOD_TOKEN.test(normalized) && normalized !== "CONNECT") {
          target.add(normalized);
        }
      }
    }
  }

  status(statusCode: number): this {
    if (this.response.headersSent || this.response.writableEnded || this.response.destroyed) {
      return this;
    }
    if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599) {
      throw new RangeError(`Final response status code must be an integer between 200 and 599: ${statusCode}`);
    }
    this.response.statusCode = statusCode;
    return this;
  }

  header(name: string, value: number | string | readonly string[]): this {
    if (!this.response.headersSent && !this.response.writableEnded && !this.response.destroyed) {
      this.response.setHeader(name, Array.isArray(value) ? [...value] : value);
    }
    return this;
  }

  text(body: string, statusCode?: number): void {
    if (statusCode !== undefined) {
      this.status(statusCode);
    }
    if (!this.response.hasHeader("content-type")) {
      this.header("content-type", "text/plain; charset=utf-8");
    }
    this.send(body);
  }

  html(body: string, statusCode?: number): void {
    if (statusCode !== undefined) {
      this.status(statusCode);
    }
    this.header("content-type", "text/html; charset=utf-8");
    this.send(body);
  }

  json(value: unknown, statusCode?: number): void {
    if (statusCode !== undefined) {
      this.status(statusCode);
    }
    this.header("content-type", "application/json; charset=utf-8");
    const serialized = JSON.stringify(value);
    this.send(serialized ?? "null");
  }

  send(body: string | Uint8Array): void {
    if (this.response.writableEnded || this.response.destroyed) {
      return;
    }
    if (NO_BODY_STATUS_CODES.has(this.response.statusCode)) {
      this.end();
      return;
    }
    const bodyLength = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
    if (!this.response.headersSent) {
      this.response.removeHeader("trailer");
      this.response.removeHeader("transfer-encoding");
      this.response.setHeader("content-length", bodyLength);
    }
    if (this.method === "HEAD") {
      this.end();
      return;
    }
    this.response.end(body);
  }

  end(): void {
    if (!this.response.writableEnded && !this.response.destroyed) {
      if (!this.response.headersSent) {
        const statusCode = this.response.statusCode;
        const noBodyStatus = NO_BODY_STATUS_CODES.has(statusCode);
        this.response.removeHeader("trailer");
        this.response.removeHeader("transfer-encoding");
        if (noBodyStatus) {
          if (statusCode === 205) {
            this.response.setHeader("content-length", 0);
          } else {
            this.response.removeHeader("content-length");
          }
        } else if (this.method !== "HEAD") {
          this.response.setHeader("content-length", 0);
        }
      }
      this.response.end();
    }
  }

  async sendStream(stream: Readable): Promise<void> {
    if (this.response.writableEnded || this.response.destroyed) {
      this.#discardStream(stream);
      return;
    }
    if (NO_BODY_STATUS_CODES.has(this.response.statusCode) || this.method === "HEAD") {
      this.#discardStream(stream);
      this.end();
      return;
    }
    if (!this.response.headersSent) {
      if (this.response.hasHeader("content-length")) {
        this.response.removeHeader("transfer-encoding");
        this.response.removeHeader("trailer");
      }
    }
    let relay: PassThrough | undefined;
    try {
      const lengthValidator = contentLengthValidator(this.response);
      relay = new PassThrough();
      relay.pipe(this.response);
      if (lengthValidator === undefined) {
        await pipeline(stream, relay, { signal: this.signal });
      } else {
        await pipeline(stream, lengthValidator, relay, { signal: this.signal });
      }
      await finished(this.response, { signal: this.signal, readable: false });
    } catch (error) {
      relay?.unpipe(this.response);
      if (!stream.destroyed) {
        this.#discardStream(stream);
      }
      if (this.signal.aborted) {
        if (!this.response.writableEnded && !this.response.destroyed) {
          this.response.destroy();
        }
        throw error;
      }
      if (this.response.headersSent && !this.response.writableEnded && !this.response.destroyed) {
        this.response.destroy();
      }
      throw new HttpError(500, "Response stream failed", { cause: error });
    }
  }

  #discardStream(stream: Readable): void {
    const cleanup = (): void => {
      stream.removeListener("error", onError);
      stream.removeListener("close", cleanup);
    };
    const onError = (error: Error): void => {
      cleanup();
      this.#reportError(error);
    };
    stream.once("error", onError);
    stream.once("close", cleanup);
    stream.destroy();
  }

  redirect(location: string | URL, statusCode = 302): void {
    if (![300, 301, 302, 303, 307, 308].includes(statusCode)) {
      throw new RangeError("Redirect status code must be one of 300, 301, 302, 303, 307, or 308");
    }
    this.status(statusCode);
    this.header("location", location.toString());
    this.end();
  }

  async bodyBytes(maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Buffer> {
    validateMaxBytes(maxBytes);
    return Buffer.from(await this.#getBody(maxBytes));
  }

  async #getBody(maxBytes: number): Promise<Buffer> {
    this.#rawBody ??= this.#readBody(maxBytes);
    const body = await this.#rawBody;
    if (body.byteLength > maxBytes) {
      this.#closeRequestAfterResponse();
      throw new HttpError(413, `Request body exceeds ${maxBytes} bytes`);
    }
    return body;
  }

  async jsonBody<T = unknown>(maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<T> {
    validateMaxBytes(maxBytes);
    const contentType = this.request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (
      contentType !== "application/json"
      && !(contentType?.startsWith("application/") && contentType.endsWith("+json"))
    ) {
      this.#closeRequestAfterResponse();
      throw new HttpError(415, "Content-Type must be application/json");
    }
    const body = await this.#getBody(maxBytes);
    this.#jsonBody ??= Promise.resolve().then(() => {
      try {
        return JSON.parse(utf8Decoder.decode(body)) as unknown;
      } catch {
        throw new HttpError(400, "Request body contains invalid UTF-8 or JSON");
      }
    });
    return this.#jsonBody as Promise<T>;
  }

  async formBody(maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<URLSearchParams> {
    validateMaxBytes(maxBytes);
    const contentType = this.request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") {
      this.#closeRequestAfterResponse();
      throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
    }
    try {
      return new URLSearchParams(utf8Decoder.decode(await this.#getBody(maxBytes)));
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      throw new HttpError(400, "Request body contains invalid UTF-8");
    }
  }

  #readBody(maxBytes: number): Promise<Buffer> {
    return (async () => {
      const declaredLength = this.request.headers["content-length"];
      if (
        typeof declaredLength === "string"
        && /^\d+$/.test(declaredLength)
        && decimalExceedsLimit(declaredLength, maxBytes)
      ) {
        this.#closeRequestAfterResponse();
        throw new HttpError(413, `Request body exceeds ${maxBytes} bytes`);
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let exceededLimit = false;
      for await (const chunk of this.request.iterator({ destroyOnReturn: false })) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          exceededLimit = true;
          break;
        }
        chunks.push(bytes);
      }
      if (exceededLimit) {
        this.#closeRequestAfterResponse();
        throw new HttpError(413, `Request body exceeds ${maxBytes} bytes`);
      }
      return Buffer.concat(chunks, totalBytes);
    })();
  }

  #closeRequestAfterResponse(): void {
    if (this.request.httpVersion !== "2.0" && !this.response.headersSent) {
      this.response.setHeader("connection", "close");
    }
    const ignoreRequestError = (): void => {};
    const removeRequestErrorListener = (): void => {
      this.request.removeListener("error", ignoreRequestError);
      this.request.removeListener("close", removeRequestErrorListener);
    };
    const stopRequest = (): void => {
      this.response.removeListener("finish", stopRequest);
      this.response.removeListener("close", stopRequest);
      if (this.request.httpVersion === "2.0") {
        if (this.request.destroyed) {
          removeRequestErrorListener();
        } else {
          this.request.once("close", removeRequestErrorListener);
          this.request.resume();
        }
        return;
      }
      this.request.destroy();
      if (this.request.closed) {
        removeRequestErrorListener();
      } else {
        this.request.once("close", removeRequestErrorListener);
      }
    };
    this.request.on("error", ignoreRequestError);
    if (this.response.writableFinished || this.response.destroyed) {
      stopRequest();
      return;
    }
    this.response.once("finish", stopRequest);
    this.response.once("close", stopRequest);
    this.request.resume();
  }
}
