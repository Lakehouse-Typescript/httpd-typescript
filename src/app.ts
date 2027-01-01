import { logHttpError } from "./error-log.js";
import { createServer, Server, STATUS_CODES } from "node:http";
import type { ServerOptions } from "node:http";
import { createServer as createHttpsServer, Server as HttpsServer } from "node:https";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import { constants as http2Constants, createSecureServer as createHttp2SecureServer } from "node:http2";
import type {
  Http2SecureServer,
  Http2ServerResponse,
  SecureServerOptions as Http2SecureServerOptions,
  ServerHttp2Session,
} from "node:http2";
import type { ListenOptions } from "node:net";
import type { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import { HttpContext } from "./context.js";
import { HttpError } from "./errors.js";
import { HttpRouter, RouteMiddlewareGroup, wasRouteHandlerInvoked } from "./router.js";
import { hasForbiddenHostnameCharacters, validateTimeoutMs } from "./validation.js";
import type {
  HttpApplicationOptions,
  HttpHandler,
  Http2TlsListenOptions,
  HttpListenOptions,
  HttpMethod,
  HttpMiddleware,
  HttpRequest,
  HttpRequestLogEntry,
  HttpResponse,
  HttpServer,
  HttpTlsListenOptions,
  RouteParams,
} from "./types.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8080;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 60_000;
const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const URI_PATH_CHARACTERS = /^[A-Za-z0-9._~!$&'()*+,;=:@%\/-]*$/;
const URI_QUERY_CHARACTERS = /^[A-Za-z0-9._~!$&'()*+,;=:@%\/?-]*$/;

export interface JsonRouteOptions<Body> {
  decode: (value: unknown) => Body | Promise<Body>;
  maxBytes?: number;
}

export class HttpApplication {
  #router = new HttpRouter();
  #middleware: HttpMiddleware[] = [];
  #middlewareSnapshot: readonly HttpMiddleware[] | undefined;
  #routeGroup: RouteMiddlewareGroup | undefined;
  #servers = new Set<HttpServer>();
  #startingListeners = new Set<Promise<void>>();
  #sockets = new Set<Duplex>();
  #http1Responses = new WeakMap<Duplex, Set<HttpResponse>>();
  #closePromises = new Map<HttpServer, Promise<void>>();
  #serverCloseEvents = new WeakMap<HttpServer, Promise<void>>();
  #closeCallsInProgress = 0;
  #http2Sessions = new Map<Http2SecureServer, Set<ServerHttp2Session>>();
  #onError: (error: Error, context?: HttpContext) => void | Promise<void>;
  #onRequestComplete: ((entry: HttpRequestLogEntry) => void | Promise<void>) | undefined;

  constructor(options: HttpApplicationOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("application options must be an object");
    }
    if (options.onError !== undefined && typeof options.onError !== "function") {
      throw new TypeError("onError must be a function");
    }
    if (options.onRequestComplete !== undefined && typeof options.onRequestComplete !== "function") {
      throw new TypeError("onRequestComplete must be a function");
    }
    this.#onError = options.onError ?? ((error) => logHttpError("request failed", error));
    this.#onRequestComplete = options.onRequestComplete;
  }

  use(middleware: HttpMiddleware): this {
    if (typeof middleware !== "function") {
      throw new TypeError("middleware must be a function");
    }
    this.#routeGroup = undefined;
    this.#middleware.push(middleware);
    this.#middlewareSnapshot = undefined;
    return this;
  }

  route<Path extends string>(method: HttpMethod, path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    const middleware = this.#router.add(method, path, handler);
    this.#middlewareSnapshot = undefined;
    if (this.#routeGroup === undefined) {
      this.#routeGroup = new RouteMiddlewareGroup();
      this.#routeGroup.add(middleware);
      this.#middleware.push(this.#routeGroup.snapshot());
    } else {
      this.#routeGroup.add(middleware);
      this.#middleware[this.#middleware.length - 1] = this.#routeGroup.snapshot();
    }
    return this;
  }

  get<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("GET", path, handler);
  }

  head<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("HEAD", path, handler);
  }

  /** Parse bounded JSON, then pass the decoded value and typed route context to the handler. */
  routeJson<Path extends string, Body>(
    method: HttpMethod,
    path: Path,
    options: JsonRouteOptions<Body>,
    handler: (context: HttpContext<RouteParams<Path>>, body: Body) => void | Promise<void>,
  ): this {
    return this.route(method, path, async (context) => {
      const value = await context.jsonBody<unknown>(options.maxBytes);
      const body = await options.decode(value);
      await handler(context, body);
    });
  }

  post<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("POST", path, handler);
  }

  put<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("PUT", path, handler);
  }

  patch<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("PATCH", path, handler);
  }

  delete<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("DELETE", path, handler);
  }

  options<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("OPTIONS", path, handler);
  }

  all<Path extends string>(path: Path, handler: HttpHandler<RouteParams<Path>>): this {
    return this.route("*", path, handler);
  }

  async listen(options: HttpListenOptions = {}): Promise<Server> {
    const { host, port } = normalizeListenOptions(options);
    const server = createServer(createHttpServerOptions(options), (request, response) => {
      void this.#handleRequest(request, response);
    });
    return this.#startServer(server, options, host, port);
  }

  async listenTls(options: HttpTlsListenOptions): Promise<HttpsServer> {
    const { host, port } = normalizeListenOptions(options);
    const serverOptions: HttpsServerOptions = {
      ...createHttpServerOptions(options),
      key: options.key,
      cert: options.cert,
      minVersion: options.minVersion ?? "TLSv1.2",
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      ...(options.requestCert === undefined ? {} : { requestCert: options.requestCert }),
      ...(options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized }),
      ...(options.passphrase === undefined ? {} : { passphrase: options.passphrase }),
      ...(options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion }),
      ...(options.SNICallback === undefined ? {} : { SNICallback: options.SNICallback }),
    };
    const server = createHttpsServer(serverOptions, (request, response) => {
      void this.#handleRequest(request, response);
    });
    return this.#startServer(server, options, host, port);
  }

  async listenHttp2Tls(options: Http2TlsListenOptions): Promise<Http2SecureServer> {
    const { host, port } = normalizeListenOptions(options);
    if (
      options.maxHeaderListPairs !== undefined
      && (
        !Number.isSafeInteger(options.maxHeaderListPairs)
        || options.maxHeaderListPairs < 4
        || options.maxHeaderListPairs > 0xffff_ffff
      )
    ) {
      throw new RangeError("maxHeaderListPairs must be an integer between 4 and 4294967295");
    }
    if (
      options.maxConcurrentStreams !== undefined
      && (
        !Number.isInteger(options.maxConcurrentStreams)
        || options.maxConcurrentStreams < 0
        || options.maxConcurrentStreams > 0xffff_ffff
      )
    ) {
      throw new RangeError("maxConcurrentStreams must be an integer between 0 and 4294967295");
    }
    if (options.streamTimeoutMs !== undefined) {
      validateTimeoutMs("streamTimeoutMs", options.streamTimeoutMs);
    }
    const serverOptions: Http2SecureServerOptions = {
      key: options.key,
      cert: options.cert,
      allowHTTP1: true,
      minVersion: options.minVersion ?? "TLSv1.2",
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      ...(options.requestCert === undefined ? {} : { requestCert: options.requestCert }),
      ...(options.rejectUnauthorized === undefined ? {} : { rejectUnauthorized: options.rejectUnauthorized }),
      ...(options.passphrase === undefined ? {} : { passphrase: options.passphrase }),
      ...(options.maxVersion === undefined ? {} : { maxVersion: options.maxVersion }),
      ...(options.SNICallback === undefined ? {} : { SNICallback: options.SNICallback }),
      ...(options.maxHeaderListPairs === undefined ? {} : { maxHeaderListPairs: options.maxHeaderListPairs }),
      ...(options.maxConcurrentStreams === undefined
        ? {}
        : { settings: { maxConcurrentStreams: options.maxConcurrentStreams } }),
    };
    const streamTimeoutMs = options.streamTimeoutMs ?? 300_000;
    const server = createHttp2SecureServer(serverOptions, (request, response) => {
      void this.#handleRequest(
        request,
        response,
        request.httpVersion === "2.0" ? streamTimeoutMs : undefined,
      );
    });
    const sessions = new Set<ServerHttp2Session>();
    this.#http2Sessions.set(server, sessions);
    server.on("sessionError", (error) => this.#reportError(error));
    server.on("session", (session) => {
      sessions.add(session);
      session.once("close", () => sessions.delete(session));
      if (this.#closeCallsInProgress > 0) {
        session.close();
      }
    });
    return this.#startServer(server, options, host, port, true, streamTimeoutMs);
  }

  closeAllConnections(): void {
    for (const server of this.#servers) {
      if (server instanceof Server || server instanceof HttpsServer) {
        server.closeAllConnections();
      } else {
        for (const session of this.#http2Sessions.get(server) ?? []) {
          session.destroy();
        }
      }
    }
    for (const socket of this.#sockets) {
      socket.destroy();
    }
  }

  async #startServer<T extends HttpServer>(
    server: T,
    options: HttpListenOptions,
    host: string,
    port: number,
    http2 = false,
    streamTimeoutMs?: number,
  ): Promise<T> {
    if (this.#closeCallsInProgress > 0) {
      if (http2) {
        this.#http2Sessions.delete(server as Http2SecureServer);
      }
      throw new Error("Cannot start a listener while the application is closing");
    }
    server.on("error", (error) => this.#reportError(error));
    if (server instanceof HttpsServer || http2) {
      server.on("tlsClientError", (error: Error) => this.#reportError(error));
    }
    if (http2) {
      if (server instanceof Server || server instanceof HttpsServer) {
        throw new TypeError("Expected an HTTP/2 secure server");
      }
    } else {
      if (!(server instanceof Server) && !(server instanceof HttpsServer)) {
        throw new TypeError("Expected an HTTP server");
      }
      if (options.maxHeadersCount !== undefined) {
        server.maxHeadersCount = options.maxHeadersCount;
      }
      if (options.maxRequestsPerSocket !== undefined) {
        server.maxRequestsPerSocket = options.maxRequestsPerSocket;
      }
    }
    server.on("clientError", (error: Error, socket: Duplex) => this.#handleClientError(error, socket));
    server.on("connect", (request: HttpRequest, responseOrSocket: Duplex | HttpResponse) => {
      if (request.httpVersion === "2.0") {
        void this.#handleRequest(request, responseOrSocket as unknown as HttpResponse, streamTimeoutMs);
        return;
      }
      const socket = responseOrSocket as Duplex;
      const startedAt = this.#onRequestComplete ? performance.now() : 0;
      const remoteAddress = this.#onRequestComplete ? request.socket.remoteAddress : undefined;
      let statusCode = 501;
      try {
        const scheme = request.socket instanceof TLSSocket ? "https:" : "http:";
        validateHostHeader(request, scheme);
        if (
          request.headers.host !== undefined
          && normalizeAuthority(request.headers.host, scheme) !== normalizeAuthority(request.url, scheme)
        ) {
          throw new TypeError("CONNECT Host does not match request authority");
        }
        validateConnectAuthority(request.url, scheme);
      } catch {
        statusCode = 400;
      }
      let completionReported = false;
      const reportCompletion = (aborted: boolean): void => {
        if (completionReported) {
          return;
        }
        completionReported = true;
        socket.removeListener("finish", onFinish);
        socket.removeListener("close", onClose);
        this.#reportRequestCompleteStatus(request, statusCode, request.url ?? "/", startedAt, aborted, remoteAddress);
      };
      const onFinish = (): void => reportCompletion(false);
      const onClose = (): void => reportCompletion(!socket.writableFinished);
      socket.once("finish", onFinish);
      socket.once("close", onClose);
      if (socket.writable) {
        const reason = statusCode === 501 ? "Not Implemented" : "Bad Request";
        socket.end(`HTTP/${request.httpVersion} ${statusCode} ${reason}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`);
      } else {
        socket.destroy();
        reportCompletion(true);
      }
    });
    server.on("connection", (socket: Duplex) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
    let resolveServerClose!: () => void;
    this.#serverCloseEvents.set(server, new Promise<void>((resolve) => {
      resolveServerClose = resolve;
    }));
    server.once("close", () => {
      resolveServerClose();
      this.#servers.delete(server);
      this.#serverCloseEvents.delete(server);
      if (!(server instanceof Server) && !(server instanceof HttpsServer)) {
        this.#http2Sessions.delete(server);
      }
    });

    const address: ListenOptions = { host, port };
    if (options.backlog !== undefined) {
      Object.assign(address, { backlog: options.backlog });
    }

    const starting = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        this.#servers.add(server);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(address);
    });
    this.#startingListeners.add(starting);
    try {
      await starting;
    } catch (error) {
      if (http2) {
        this.#http2Sessions.delete(server as Http2SecureServer);
      }
      throw error;
    } finally {
      this.#startingListeners.delete(starting);
    }

    return server;
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async close(): Promise<void> {
    this.#closeCallsInProgress += 1;
    try {
      while (this.#startingListeners.size > 0) {
        await Promise.allSettled([...this.#startingListeners]);
      }
      let closeFailed = false;
      let firstCloseError: unknown;
      await Promise.all([...this.#servers].map(async (server) => {
        try {
          await this.#closeServer(server);
        } catch (error) {
          if (!closeFailed) {
            closeFailed = true;
            firstCloseError = error;
          }
        }
      }));
      if (closeFailed) {
        throw firstCloseError;
      }
    } finally {
      this.#closeCallsInProgress -= 1;
    }
  }

  async #closeServer(server: HttpServer): Promise<void> {
    const existing = this.#closePromises.get(server);
    if (existing !== undefined) {
      return existing;
    }
    if (!server.listening) {
      if (this.#servers.has(server)) {
        const closeEvent = this.#serverCloseEvents.get(server);
        if (closeEvent !== undefined) {
          if (!(server instanceof Server) && !(server instanceof HttpsServer)) {
            for (const session of this.#http2Sessions.get(server) ?? []) {
              session.close();
            }
          }
          await closeEvent;
        } else {
          this.#servers.delete(server);
        }
      }
      return;
    }
    const closing = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      if (!(server instanceof Server) && !(server instanceof HttpsServer)) {
        for (const session of this.#http2Sessions.get(server) ?? []) {
          session.close();
        }
      }
    }).finally(() => {
      this.#closePromises.delete(server);
      this.#servers.delete(server);
    });
    this.#closePromises.set(server, closing);
    return closing;
  }

  async #handleRequest(
    request: HttpRequest,
    response: HttpResponse,
    streamTimeoutMs?: number,
  ): Promise<void> {
    const startedAt = this.#onRequestComplete ? performance.now() : 0;
    const remoteAddress = this.#onRequestComplete ? request.socket.remoteAddress : undefined;
    const http1Socket = request.httpVersion === "2.0" ? undefined : request.socket as Duplex;
    if (http1Socket !== undefined) {
      let responses = this.#http1Responses.get(http1Socket);
      if (responses === undefined) {
        responses = new Set();
        this.#http1Responses.set(http1Socket, responses);
      }
      responses.add(response);
    }
    const method = request.method ?? "GET";
    const requestTarget = getRequestTarget(request, method);
    const controller = new AbortController();
    let requestAborted = false;
    let responseAborted = false;
    let timedOut = false;
    let requestPath: string | undefined;
    let completionReported = false;
    const onRequestAborted = (): void => {
      requestAborted ||= !timedOut;
      controller.abort();
    };
    const reportCompletion = (): void => {
      if (completionReported) {
        return;
      }
      completionReported = true;
      if (http1Socket !== undefined) {
        const responses = this.#http1Responses.get(http1Socket);
        responses?.delete(response);
        if (responses?.size === 0) {
          this.#http1Responses.delete(http1Socket);
        }
      }
      request.removeListener("aborted", onRequestAborted);
      response.removeListener("close", onResponseClose);
      response.removeListener("finish", onResponseFinish);
      if (!this.#onRequestComplete) return;
      this.#reportRequestComplete(
        request,
        response,
        requestPath ?? requestTarget.split("?", 1)[0] ?? "/",
        startedAt,
        requestAborted || responseAborted,
        remoteAddress,
      );
    };
    const onResponseClose = (): void => {
      if (!response.writableFinished) {
        responseAborted = true;
        controller.abort();
      }
      reportCompletion();
    };
    const onResponseFinish = (): void => reportCompletion();
    request.once("aborted", onRequestAborted);
    response.once("close", onResponseClose);
    response.once("finish", onResponseFinish);

    if (
      request.httpVersion === "2.0"
      && (typeof request.method !== "string" || !HTTP_TOKEN.test(request.method))
    ) {
      response.statusCode = 400;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-length", 0);
      closeRejectedHttp2Stream(request, response, streamTimeoutMs);
      response.end();
      return;
    }

    if (
      request.httpVersion === "2.0"
      && method !== "CONNECT"
      && request.headers[":protocol"] !== undefined
    ) {
      response.statusCode = 400;
      response.setHeader("cache-control", "no-store");
      response.setHeader("content-length", 0);
      closeRejectedHttp2Stream(request, response, streamTimeoutMs);
      response.end();
      return;
    }

    if (method === "CONNECT") {
      const transportScheme = request.socket instanceof TLSSocket ? "https:" : "http:";
      const protocol = request.headers[":protocol"];
      const requestScheme = request.headers[":scheme"];
      const normalizedRequestScheme = typeof requestScheme === "string"
        ? requestScheme.toLowerCase()
        : requestScheme;
      const scheme = protocol !== undefined
        && typeof normalizedRequestScheme === "string"
        && URI_SCHEME.test(normalizedRequestScheme)
        ? `${normalizedRequestScheme}:`
        : transportScheme;
      try {
        validateHostHeader(request, scheme);
        const path = request.headers[":path"];
        if (protocol === undefined && (requestScheme !== undefined || path !== undefined)) {
          throw new TypeError("Standard HTTP/2 CONNECT must omit :scheme and :path");
        }
        if (
          protocol !== undefined
          && (
            typeof protocol !== "string"
            || !HTTP_TOKEN.test(protocol)
            || typeof normalizedRequestScheme !== "string"
            || !URI_SCHEME.test(normalizedRequestScheme)
            || typeof path !== "string"
            || !path.startsWith("/")
          )
        ) {
          throw new TypeError("Invalid extended CONNECT request");
        }
        if (protocol === undefined) {
          validateConnectAuthority(request.headers[":authority"], scheme);
        } else {
          validateExtendedConnectPath(path as string);
          validateExtendedConnectAuthority(request.headers[":authority"], scheme);
        }
      } catch {
        response.statusCode = 400;
        response.setHeader("content-length", 0);
        closeRejectedHttp2Stream(request, response, streamTimeoutMs);
        response.end();
        return;
      }
      response.setHeader("cache-control", "no-store");
      response.statusCode = 501;
      response.setHeader("content-length", 0);
      if (request.httpVersion !== "2.0") {
        response.setHeader("connection", "close");
      } else {
        closeRejectedHttp2Stream(request, response, streamTimeoutMs);
      }
      response.end();
      return;
    }
    let url: URL;
    let serverOptions = false;
    try {
      const parsedTarget = parseRequestTarget(request, requestTarget, method);
      url = parsedTarget.url;
      serverOptions = parsedTarget.serverOptions;
      decodeURIComponent(url.pathname);
      requestPath = serverOptions ? "*" : url.pathname;
    } catch {
      response.statusCode = 400;
      response.setHeader("content-type", "application/json; charset=utf-8");
      if (request.httpVersion !== "2.0") {
        response.setHeader("connection", "close");
      } else {
        closeRejectedHttp2Stream(request, response, streamTimeoutMs);
      }
      response.end(JSON.stringify({ error: "Malformed request target" }));
      return;
    }

    if (
      request.httpVersion === "1.1"
      && request.headers.upgrade !== undefined
      && hasHeaderToken(request.headers.connection, "upgrade")
    ) {
      response.setHeader("cache-control", "no-store");
      response.statusCode = 501;
      response.setHeader("connection", "close");
      response.setHeader("content-length", 0);
      response.end();
      return;
    }

    if (streamTimeoutMs !== undefined && streamTimeoutMs > 0) {
      const onStreamTimeout = (): void => {
        if (response.writableEnded || response.destroyed) {
          if (request.httpVersion === "2.0" && !request.complete) {
            if (response.destroyed || response.writableFinished) {
              resetHttp2RequestStream(request, response);
            } else {
              closeRejectedHttp2Stream(request, response, streamTimeoutMs);
            }
          }
          return;
        }
        timedOut = true;
        controller.abort();
        if (response.headersSent) {
          response.destroy();
        } else {
          response.statusCode = 408;
          response.setHeader("cache-control", "no-store");
          response.setHeader("content-length", 0);
          if (request.httpVersion === "2.0") {
            closeRejectedHttp2Stream(request, response, streamTimeoutMs);
          }
          response.end();
        }
      };
      request.setTimeout(streamTimeoutMs, onStreamTimeout);
    }

    let context!: HttpContext;
    context = new HttpContext(
      request,
      response,
      url,
      Object.freeze(Object.create(null) as Record<string, string>),
      controller.signal,
      serverOptions,
      serverOptions ? this.#router.serverAllowMethods : [],
      (error) => this.#reportError(error, context),
    );

    try {
      // Registration invalidates the snapshot without changing an in-flight dispatch.
      const middleware = this.#middlewareSnapshot ??= this.#middleware.slice();
      const dispatch = async (index: number): Promise<void> => {
        if (context.sent || controller.signal.aborted) {
          return;
        }
        const current = middleware[index];
        if (current === undefined) {
          if (!context.isOptionsStar) {
            await this.#router.dispatch(context);
          }
          return;
        }
        let nextCalled = false;
        const next = (): Promise<void> => {
          if (nextCalled) {
            throw new Error("Middleware next() may only be called once");
          }
          nextCalled = true;
          return dispatch(index + 1);
        };
        await current(context, next);
      };

      await dispatch(0);
      if (!context.sent) {
        if (context.isOptionsStar && !response.headersSent) {
          context.header("allow", context.serverAllowHeader);
        } else if (context.method === "OPTIONS" && context.resourceAllowHeader !== "" && !response.headersSent) {
          context.header("allow", context.resourceAllowHeader);
        }
        const implicitOptionsResponse = context.isOptionsStar
          || (
            context.method === "OPTIONS"
            && context.resourceAllowHeader !== ""
            && !wasRouteHandlerInvoked(context)
          );
        if (implicitOptionsResponse && !response.headersSent) {
          context.status(204);
        } else {
          throw new Error("Request processing completed without sending a response");
        }
        context.end();
      }
    } catch (error) {
      if (requestAborted || (controller.signal.aborted && isAbortError(error))) {
        return;
      }
      if (response.destroyed) {
        this.#reportError(reportableError(error), context);
        return;
      }
      if (response.writableEnded) {
        this.#reportError(reportableError(error), context);
        return;
      }
      if (response.headersSent) {
        this.#reportError(reportableError(error), context);
        response.destroy();
        return;
      }
      for (const name of ["content-length", "content-range", "content-type", "content-encoding", "etag"]) {
        response.removeHeader(name);
      }
      if (error instanceof HttpError) {
        response.statusCode = error.statusCode;
        if (error.statusCode >= 500) {
          response.setHeader("cache-control", "no-store");
        }
        if (error.cause !== undefined) {
          this.#reportError(asError(error.cause), context);
        } else if (error.statusCode >= 500) {
          this.#reportError(error, context);
        }
        const message = error.exposeMessage
          ? error.message
          : STATUS_CODES[error.statusCode] ?? "Internal Server Error";
        context.json({ error: message }, error.statusCode);
        return;
      }
      response.statusCode = 500;
      response.setHeader("cache-control", "no-store");
      this.#reportError(reportableError(error), context);
      context.json({ error: "Internal Server Error" }, 500);
    } finally {
      if (response.writableFinished) {
        reportCompletion();
      } else if (response.destroyed) {
        controller.abort();
        reportCompletion();
      }
      if (
        response.writableEnded
        && !request.complete
        && !request.destroyed
        && !timedOut
      ) {
        request.resume();
      }
    }
  }

  #reportRequestComplete(
    request: HttpRequest,
    response: HttpResponse,
    path: string,
    startedAt: number,
    aborted: boolean,
    remoteAddress: string | undefined,
  ): void {
    this.#reportRequestCompleteStatus(request, response.statusCode, path, startedAt, aborted, remoteAddress);
  }

  #handleClientError(error: Error, socket: Duplex): void {
    const errorCode = "code" in error && typeof error.code === "string" ? error.code : undefined;
    const isParserError = errorCode?.startsWith("HPE_") ?? false;
    const statusCode = errorCode === "HPE_HEADER_OVERFLOW"
      ? 431
      : errorCode === "HPE_CHUNK_EXTENSIONS_OVERFLOW"
        ? 413
        : errorCode === "ERR_HTTP_REQUEST_TIMEOUT"
          ? 408
          : isParserError
            ? 400
            : undefined;
    if (statusCode !== undefined) {
      this.#reportError(error);
    }
    if (statusCode === undefined) {
      socket.destroy(error);
      return;
    }

    const activeResponses = this.#http1Responses.get(socket);
    const responseInProgress = activeResponses !== undefined
      && [...activeResponses].some((response) => !response.writableFinished);
    if (!socket.writable || responseInProgress) {
      socket.destroy(error);
      return;
    }
    const status = STATUS_CODES[statusCode] ?? "Bad Request";
    socket.end(`HTTP/1.1 ${statusCode} ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  #reportRequestCompleteStatus(
    request: HttpRequest,
    statusCode: number,
    path: string,
    startedAt: number,
    aborted: boolean,
    remoteAddress: string | undefined,
  ): void {
    if (!this.#onRequestComplete) return;
    try {
      const completion = this.#onRequestComplete(Object.freeze({
        method: request.method ?? "GET",
        path,
        statusCode,
        durationMs: Math.max(0, performance.now() - startedAt),
        remoteAddress,
        aborted,
      }));
      void Promise.resolve(completion).catch((error: unknown) => this.#reportError(asError(error)));
    } catch (error) {
      this.#reportError(asError(error));
    }
  }

  #reportError(error: Error, context?: HttpContext): void {
    try {
      const result = this.#onError(error, context);
      void Promise.resolve(result).catch((handlerError: unknown) => {
        logHttpError("error handler failed", handlerError);
      });
    } catch (handlerError) {
      logHttpError("error handler failed", handlerError);
    }
  }
}

function validateListenOptions(
  host: string,
  port: number,
  backlog: number | undefined,
  maxHeaderSize: number | undefined,
  maxHeadersCount: number | undefined,
  maxRequestsPerSocket: number | undefined,
  requestTimeoutMs: number | undefined,
  headersTimeoutMs: number | undefined,
  keepAliveTimeoutMs: number | undefined,
): void {
  if (typeof host !== "string" || host.length === 0) {
    throw new TypeError("host must be a non-empty string");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError("port must be an integer between 0 and 65535");
  }
  if (backlog !== undefined && (!Number.isSafeInteger(backlog) || backlog < 1)) {
    throw new RangeError("backlog must be a positive safe integer");
  }
  if (maxHeaderSize !== undefined && (!Number.isSafeInteger(maxHeaderSize) || maxHeaderSize < 1)) {
    throw new RangeError("maxHeaderSize must be a positive safe integer");
  }
  for (const limit of [maxHeadersCount, maxRequestsPerSocket]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError("header and per-socket request limits must be non-negative safe integers");
    }
  }
  for (const [name, timeout] of [
    ["requestTimeoutMs", requestTimeoutMs],
    ["headersTimeoutMs", headersTimeoutMs],
    ["keepAliveTimeoutMs", keepAliveTimeoutMs],
  ] as const) {
    if (timeout !== undefined) {
      validateTimeoutMs(name, timeout);
    }
  }
  resolveHttpTimeouts(requestTimeoutMs, headersTimeoutMs);
}

function normalizeListenOptions(options: HttpListenOptions): Readonly<{ host: string; port: number }> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("listen options must be an object");
  }
  const host = options.host === undefined ? DEFAULT_HOST : options.host;
  const port = options.port === undefined ? DEFAULT_PORT : options.port;
  validateListenOptions(
    host,
    port,
    options.backlog,
    options.maxHeaderSize,
    options.maxHeadersCount,
    options.maxRequestsPerSocket,
    options.requestTimeoutMs,
    options.headersTimeoutMs,
    options.keepAliveTimeoutMs,
  );
  return { host, port };
}

function createHttpServerOptions(options: HttpListenOptions): ServerOptions {
  const timeouts = resolveHttpTimeouts(options.requestTimeoutMs, options.headersTimeoutMs);
  return {
    requestTimeout: timeouts.requestTimeout,
    headersTimeout: timeouts.headersTimeout,
    keepAliveTimeout: options.keepAliveTimeoutMs ?? 5_000,
    ...(options.maxHeaderSize === undefined ? {} : { maxHeaderSize: options.maxHeaderSize }),
  };
}

function resolveHttpTimeouts(
  requestTimeoutMs: number | undefined,
  headersTimeoutMs: number | undefined,
): Readonly<{ requestTimeout: number; headersTimeout: number }> {
  const requestTimeout = requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const headersTimeout = headersTimeoutMs
    ?? (requestTimeout > 0 ? Math.min(DEFAULT_HEADERS_TIMEOUT_MS, requestTimeout) : DEFAULT_HEADERS_TIMEOUT_MS);
  if (requestTimeout > 0 && headersTimeout > requestTimeout) {
    throw new RangeError("headersTimeoutMs must not exceed a positive requestTimeoutMs");
  }
  return { requestTimeout, headersTimeout };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function reportableError(error: unknown): Error {
  return error instanceof HttpError && error.cause !== undefined
    ? asError(error.cause)
    : asError(error);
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

function parseRequestTarget(
  request: HttpRequest,
  requestTarget: string,
  method: string,
): Readonly<{ url: URL; serverOptions: boolean }> {
  validateRequestTargetSyntax(requestTarget);
  const secure = request.socket instanceof TLSSocket;
  let scheme = secure ? "https:" : "http:";
  if (request.httpVersion === "2.0") {
    const rawRequestScheme = request.headers[":scheme"];
    const requestScheme = typeof rawRequestScheme === "string"
      ? rawRequestScheme.toLowerCase()
      : rawRequestScheme;
    const requestPath = request.headers[":path"];
    if (
      typeof requestScheme !== "string"
      || !URI_SCHEME.test(requestScheme)
      || typeof requestPath !== "string"
      || requestPath.length === 0
    ) {
      throw new TypeError("HTTP/2 requests require valid :scheme and :path pseudo-headers");
    }
    scheme = `${requestScheme}:`;
  }
  validateHostHeader(
    request,
    scheme,
    request.httpVersion === "2.0" && method === "OPTIONS" && requestTarget === "*",
  );

  const rawAuthority = request.httpVersion === "2.0"
    ? request.headers[":authority"] ?? request.headers.host
    : request.headers.host;
  if (Array.isArray(rawAuthority) || rawAuthority === "") {
    throw new TypeError("Invalid request authority");
  }
  const authority = normalizeAuthority(rawAuthority, scheme);

  if (requestTarget === "*") {
    if (method !== "OPTIONS") {
      throw new TypeError("Asterisk-form is only valid for OPTIONS");
    }
    return {
      url: new URL(`${scheme}//${authority}/`),
      serverOptions: true,
    };
  }

  if (requestTarget.startsWith("/")) {
    const queryIndex = requestTarget.indexOf("?");
    validateUriPathAndQuery(
      queryIndex < 0 ? requestTarget : requestTarget.slice(0, queryIndex),
      queryIndex < 0 ? undefined : requestTarget.slice(queryIndex + 1),
    );
    return {
      // Build the URL against the parsed authority so a path beginning with // stays a path.
      url: new URL(`${scheme}//${authority}${requestTarget}`),
      serverOptions: false,
    };
  }

  const absoluteTarget = request.httpVersion === "2.0"
    ? null
    : /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(requestTarget);
  if (absoluteTarget !== null) {
    const [, rawScheme, rawAuthority, rawPath, rawQuery] = absoluteTarget;
    if (rawScheme === undefined || rawAuthority === undefined) {
      throw new TypeError("Invalid absolute-form request target");
    }
    const absoluteScheme = `${rawScheme.toLowerCase()}:`;
    validateUriPathAndQuery(rawPath ?? "", rawQuery?.slice(1));
    const authority = normalizeAuthority(rawAuthority, absoluteScheme);
    const url = new URL(`${absoluteScheme}//${authority}${rawPath ?? "/"}${rawQuery ?? ""}`);
    return { url, serverOptions: false };
  }

  throw new TypeError("Unsupported request target form");
}

function getRequestTarget(request: HttpRequest, method: string): string {
  if (request.url !== undefined && request.url.length > 0) {
    return request.url;
  }
  if (request.httpVersion === "2.0" && method === "CONNECT") {
    const authority = request.headers[":authority"] ?? request.headers.host;
    if (typeof authority === "string" && authority.length > 0) {
      return authority;
    }
  }
  return "/";
}

function validateRequestTargetSyntax(requestTarget: string): void {
  if (
    requestTarget.length === 0
    || requestTarget.includes("#")
    || requestTarget.includes("\\")
    || /[^\x21-\x7e]/.test(requestTarget)
    || /%(?![0-9a-fA-F]{2})/.test(requestTarget)
  ) {
    throw new TypeError("Invalid request target syntax");
  }
}

function validateExtendedConnectPath(path: string): void {
  validateRequestTargetSyntax(path);
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  const query = queryIndex < 0 ? undefined : path.slice(queryIndex + 1);
  if (!pathname.startsWith("/")) {
    throw new TypeError("Invalid extended CONNECT path");
  }
  validateUriPathAndQuery(pathname, query);
  decodeURIComponent(pathname);
}

function validateUriPathAndQuery(path: string, query: string | undefined): void {
  if (!URI_PATH_CHARACTERS.test(path) || (query !== undefined && !URI_QUERY_CHARACTERS.test(query))) {
    throw new TypeError("Invalid request-target path or query syntax");
  }
}

function hasHeaderToken(value: string | readonly string[] | undefined, token: string): boolean {
  const values: readonly string[] = typeof value === "string" ? [value] : value ?? [];
  return values.some((entry) => entry.split(",").some((item) => item.trim().toLowerCase() === token));
}

function closeRejectedHttp2Stream(
  request: HttpRequest,
  response: HttpResponse,
  streamTimeoutMs = 300_000,
): void {
  if (request.httpVersion !== "2.0") {
    return;
  }
  const stream = (response as Http2ServerResponse).stream;
  if (stream.closed || stream.destroyed) {
    return;
  }
  if (!request.complete && !request.destroyed) {
    request.resume();
    if (streamTimeoutMs > 0) {
      const armResetTimeout = (): void => {
        if (request.complete || request.destroyed || stream.closed || stream.destroyed) {
          return;
        }
        request.setTimeout(streamTimeoutMs, () => resetHttp2RequestStream(request, response));
      };
      if (response.writableFinished) {
        armResetTimeout();
      } else {
        response.once("finish", armResetTimeout);
      }
    }
  }
}

function resetHttp2RequestStream(request: HttpRequest, response: HttpResponse): void {
  if (request.httpVersion !== "2.0" || request.complete) {
    return;
  }
  const stream = (response as Http2ServerResponse).stream;
  if (!stream.closed && !stream.destroyed) {
    stream.close(http2Constants.NGHTTP2_CANCEL);
  }
}

function validateHostHeader(
  request: HttpRequest,
  scheme: string,
  allowMissingHttp2Authority = false,
): void {
  let hostCount = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === "host") {
      hostCount += 1;
    }
  }
  if (request.httpVersion === "2.0") {
    const authority = request.headers[":authority"];
    const host = request.headers.host;
    if (hostCount > 1 || (authority === undefined && host === undefined && !allowMissingHttp2Authority)) {
      throw new TypeError("HTTP/2 requires one request authority");
    }
    if (
      authority !== undefined
      && host !== undefined
      && normalizeAuthority(authority, scheme) !== normalizeAuthority(host, scheme)
    ) {
      throw new TypeError("HTTP/2 Host does not match :authority");
    }
    return;
  }
  if (hostCount > 1 || (request.httpVersion === "1.1" && hostCount !== 1)) {
    throw new TypeError("HTTP/1.1 requires exactly one Host header");
  }
}

function normalizeAuthority(rawAuthority: string | readonly string[] | undefined, scheme: string): string {
  if (rawAuthority === undefined) {
    return "localhost";
  }
  if (typeof rawAuthority !== "string") {
    throw new TypeError("Invalid request authority");
  }
  if (rawAuthority.includes("@")) {
    throw new TypeError("Request authorities must not contain user information");
  }
  if (hasForbiddenHostnameCharacters(rawAuthority)) {
    throw new TypeError("Invalid request authority");
  }
  const url = new URL(`${scheme}//${rawAuthority}/`);
  if (
    url.host.length === 0
    || url.username !== ""
    || url.password !== ""
    || url.pathname !== "/"
    || url.search !== ""
    || url.hash !== ""
  ) {
    throw new TypeError("Invalid request authority");
  }
  return url.host;
}

function validateConnectAuthority(
  rawAuthority: string | readonly string[] | undefined,
  scheme: string,
): void {
  if (typeof rawAuthority !== "string") {
    throw new TypeError("CONNECT requires a host and port");
  }
  normalizeAuthority(rawAuthority, scheme);
  const separator = rawAuthority.startsWith("[")
    ? rawAuthority.indexOf("]") + 1
    : rawAuthority.lastIndexOf(":");
  if (
    separator <= 0
    || rawAuthority[separator] !== ":"
    || !/^\d+$/.test(rawAuthority.slice(separator + 1))
  ) {
    throw new TypeError("CONNECT requires a host and port");
  }
}

function validateExtendedConnectAuthority(
  rawAuthority: string | readonly string[] | undefined,
  scheme: string,
): void {
  if (typeof rawAuthority !== "string") {
    throw new TypeError("Extended CONNECT requires an authority");
  }
  normalizeAuthority(rawAuthority, scheme);
}
