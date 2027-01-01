# Routes and server lifecycle

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

This guide covers route matching, middleware, request and response handling, listener options, and graceful shutdown.

## Define routes

Register handlers with an HTTP method and path. Named path segments become typed properties on `context.params`; a final `*` segment is available as `context.params.wildcard`.

```ts
app.get("/users/:userId", (context) => {
  const userId = context.params.userId;
  const filter = context.url.searchParams.get("filter");
  context.json({ userId, filter });
});

app.post("/users", async (context) => {
  const user = await context.jsonBody<{ name: string }>();
  context.status(201).json({ id: "u-1", ...user });
});

app.post("/search", async (context) => {
  const fields = await context.formBody();
  context.json({ query: fields.get("q") });
});
```

Request body readers accept up to 1 MiB by default. Pass a byte limit to change it. Each `bodyBytes()` call returns its own `Buffer`. For `413 Payload Too Large`, check the upload size against the configured limit. For `415 Unsupported Media Type`, match the request’s `Content-Type` to the reader.

## Add middleware

Middleware runs in registration order. Await `next()` to keep downstream work in the request lifecycle, and catch its errors when a middleware layer should choose a fallback response.

```ts
app.use(async (context, next) => {
  const startedAt = Date.now();
  await next();
  console.info(
    context.method,
    context.url.pathname,
    context.response.statusCode,
    Date.now() - startedAt,
  );
});
```

Register middleware before the routes it should wrap. A handler can send a response or call `next()`. If processing ends before a handler sends a response, httpd reports an application error through `onError` and sends `500 Internal Server Error`. Use `context.status(204).end()` for an intentional empty response.

## Send responses

- `context.status()` accepts final response codes from 200 through 599.
- `context.json()`, `context.text()`, `context.send()`, and `context.sendStream()` send common response types.
- `context.redirect()` supports 300, 301, 302, 303, 307, and 308.
- `context.send()` sets `Content-Length` from its payload.
- `context.sendStream()` checks a declared content length against the streamed byte count. Set a length with `context.header()`, `response.setHeader()`, or `response.writeHead()`.
- For 204 and 304 responses, the helpers omit `Content-Length`; for 205, they send `Content-Length: 0`. For HEAD, they preserve the representation length when allowed.

Before sending headers, the helpers keep only `Trailer` and `Transfer-Encoding` values compatible with the response framing. Source-stream errors and length mismatches reach `onError`. While headers are pending, httpd sends 500 for a local response or 502 for a proxied response. Once headers have gone out, it closes the response stream.

Once headers are sent, `context.status()` and `context.header()` preserve the transmitted response.

## Route methods and protocol behavior

Registered route methods match their exact case; standard HTTP methods use uppercase names. The router uses GET as a HEAD fallback and gives explicit HEAD routes priority over matching `app.all()` routes.

Register `route()` handlers for standard methods or extension tokens. `app.route("PURGE", "/cache", handler)` registers an exact extension-method route. Middleware and matching `app.all()` routes can handle extension methods. For a recognized method outside the path’s allowed set, the router returns `405 Method Not Allowed` and lists the available methods in `Allow`. Static representations contribute GET, HEAD, and OPTIONS to path negotiation. Use `context.includeResourceMethods()` to add methods for a path.

`OPTIONS *` bypasses path matching, runs middleware and sets `context.isOptionsStar`. The default 204 response combines registered methods, static GET/HEAD support, and upstream `Allow` methods when a proxy handles the request. Use `context.includeServerMethods()` to add server-wide methods.

Standard CONNECT requests are checked against their authority form. A valid CONNECT request receives `501 Not Implemented`; malformed requests receive `400 Bad Request`. HTTP/1.1 protocol-upgrade requests receive `501 Not Implemented`.

## Request targets and headers

HTTP/1.1 requests require exactly one valid `Host` header. HTTP/2 requests require `:method`, `:scheme`, and `:path`; the scheme uses valid URI syntax. Origin-form targets use an authority from `:authority` or `Host` and an absolute path. `OPTIONS *` uses the asterisk form and can omit its authority. Standard CONNECT uses `:authority` and omits `:scheme` and `:path`.

When HTTP/2 supplies both `:authority` and `Host`, httpd checks that they identify the same authority and uses `:authority` for the target. HTTP/1 absolute-form targets use the URI scheme and authority. Raw paths and queries use RFC 3986 characters; percent-encode other characters. Paths beginning with `//` remain paths, and static redirects and listing links stay on the same origin.

HTTP/1 parser handling applies to plain HTTP, TLS, and HTTP/1.1 fallback connections on HTTP/2 TLS listeners. Responses include:

| Condition | Response |
| --- | --- |
| Malformed request | 400 Bad Request |
| Request timeout | 408 Request Timeout |
| Oversized chunk extension | 413 Payload Too Large |
| Header overflow | 431 Request Header Fields Too Large |

When a parser error arrives while an earlier response is in progress, httpd closes the connection to preserve response order.

## Start and stop listeners

`listen()` resolves with the Node.js server instance. `app.close()` gracefully closes listeners created by the application, including listeners that are still starting. Await `close()` before starting another listener. Call `app.closeAllConnections()` to force-close accepted sockets and HTTP/2 sessions.

```ts
const server = await app.listen({ port: 8080 });
console.log(server.address());

await app.close();
```

`HttpListenOptions` accepts `host`, `port`, `backlog`, `maxHeaderSize`, `maxHeadersCount`, `maxRequestsPerSocket`, `requestTimeoutMs`, `headersTimeoutMs`, and `keepAliveTimeoutMs`.

Defaults are `127.0.0.1:8080`, Node.js's 16 KiB header-size limit, 300 seconds for receiving a request, up to 60 seconds for header parsing, and 5 seconds for keep-alive. The default header timeout is capped at a positive request timeout; when request timeout is 0, the 60-second header timeout remains enabled. For a positive request timeout, set an explicit header timeout at or below its value. Timeout values range from 0 to 2147483647 milliseconds.

Requests that exceed the header-size limit receive `431 Request Header Fields Too Large`.

## HTTPS, HTTP/2, and client certificates

For HTTPS, call `app.listenTls({ port, key, cert })` with PEM contents. TLS uses version 1.2 or later by default. Call `app.listenHttp2Tls({ port, key, cert })` for HTTP/2 with HTTP/1.1 fallback.

`Http2TlsListenOptions` also accepts `maxHeaderListPairs` (4–4294967295), `maxConcurrentStreams` (0–4294967295) and `streamTimeoutMs`. The idle timeout defaults to 300 seconds. Set it to 0 to disable it.

When a request stalls, httpd sends 408 before response headers. It resets the stream after a response or if a rejected request still has outstanding data. After a response ends, httpd drains unread request data so persistent connections can be reused. `app.close()` sends GOAWAY, lets open streams finish and stops new streams from starting.

Both TLS listener option types accept `requestCert`, `rejectUnauthorized`, and `ca` for mutual TLS. By default, Node uses its configured CA set, backed by the bundled Mozilla CA store. Setting `ca` defines the trusted issuer set; concatenate Node's default roots with private CAs when both are needed. Set `requestCert: true` to request client certificates. The default `rejectUnauthorized: true` verifies presented certificates against that set. Set it to false when the application applies its own policy using the TLS socket.

## Errors and request completion

Provide `onError` to send application, listener, proxy, HTTP parser, request timeout, and TLS handshake errors to your logging system. Thrown 5xx `HttpError` responses also reach this callback. A 4xx `HttpError` returns its message by default; a 5xx response uses standard status text unless `exposeMessage: true` supplies a public message. Framework-generated 5xx responses and HTTP/2 idle-timeout 408 responses use `Cache-Control: no-store`.

Set `onRequestComplete` in `HttpApplicationOptions` to collect each request's method, path, status, duration, remote address, and abort state. Standard CONNECT requests record their authority as the path; extended CONNECT requests record `:path`. Completion is reported when the response is handed off for transmission. `aborted` records a request abort before handoff or a response that closes before finishing. Both callbacks can return promises. Completion hooks run in the background; hook failures reach `onError`, and rejected `onError` promises are reported to the console.

The directory-serving CLI writes a concise access line with status, duration, and abort state.
