/// <reference types="node" preserve="true" />

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Http2SecureServer, Http2ServerRequest, Http2ServerResponse } from "node:http2";
import type { Server as HttpsServer, ServerOptions as HttpsServerOptions } from "node:https";
import type { HttpContext } from "./context.js";

export type HttpHandler<Params = Record<string, string>> = (context: HttpContext<Params>) => void | Promise<void>;

export type RouteParameterNames<Path extends string> = Path extends `${infer Head}/${infer Tail}`
  ? RouteSegmentParameter<Head> | RouteParameterNames<Tail>
  : RouteSegmentParameter<Path>;

type RouteSegmentParameter<Segment extends string> = Segment extends `:${infer Name}`
  ? Name
  : Segment extends "*"
    ? "wildcard"
    : never;

export type RouteParams<Path extends string> = {
  readonly [Name in RouteParameterNames<Path>]: string;
};

export type Next = () => Promise<void>;

export type HttpMiddleware = (context: HttpContext, next: Next) => void | Promise<void>;

export type HttpMethod =
  | "GET"
  | "HEAD"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "OPTIONS"
  | "TRACE"
  | (string & {});

export type HttpListenOptions = Readonly<{
  host?: string;
  port?: number;
  backlog?: number;
  maxHeaderSize?: number;
  maxHeadersCount?: number;
  maxRequestsPerSocket?: number;
  requestTimeoutMs?: number;
  headersTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
}>;

export type HttpTlsListenOptions = HttpListenOptions & Readonly<{
  key: NonNullable<HttpsServerOptions["key"]>;
  cert: NonNullable<HttpsServerOptions["cert"]>;
  ca?: HttpsServerOptions["ca"];
  requestCert?: HttpsServerOptions["requestCert"];
  rejectUnauthorized?: HttpsServerOptions["rejectUnauthorized"];
  passphrase?: HttpsServerOptions["passphrase"];
  minVersion?: HttpsServerOptions["minVersion"];
  maxVersion?: HttpsServerOptions["maxVersion"];
  SNICallback?: HttpsServerOptions["SNICallback"];
}>;

export type Http2TlsListenOptions = Omit<
  HttpTlsListenOptions,
  | "maxHeaderSize"
  | "maxHeadersCount"
  | "maxRequestsPerSocket"
  | "headersTimeoutMs"
  | "requestTimeoutMs"
  | "keepAliveTimeoutMs"
> & Readonly<{
  maxHeaderListPairs?: number;
  maxConcurrentStreams?: number;
  streamTimeoutMs?: number;
}>;

export type HttpApplicationOptions = Readonly<{
  onError?: (error: Error, context?: HttpContext) => void | Promise<void>;
  onRequestComplete?: (entry: HttpRequestLogEntry) => void | Promise<void>;
}>;

export type HttpRequestLogEntry = Readonly<{
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  remoteAddress: string | undefined;
  aborted: boolean;
}>;

export type HttpRequest = IncomingMessage | Http2ServerRequest;

export type HttpResponse = ServerResponse | Http2ServerResponse;

export type HttpServer = Server | HttpsServer | Http2SecureServer;
