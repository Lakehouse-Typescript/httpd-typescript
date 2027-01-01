# Reverse proxy

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use `proxyTo()` to stream requests to an HTTP or HTTPS upstream.

```ts
import { HttpApplication } from "httpd-typescript";
import { proxyTo } from "httpd-typescript/proxy";

const app = new HttpApplication();
app.use(proxyTo("https://api.example.com/v1", { timeoutMs: 15_000 }));
await app.listen({ host: "127.0.0.1", port: 8080 });
```

The configured target path remains a prefix. httpd appends the incoming path, applies URL dot-segment normalization, and forwards the query. Requests that resolve outside the prefix receive `400 Bad Request`. Request and response bodies stream between servers, completed upstream connections are reused, and hop-by-hop headers are removed.

For upstream applications that perform additional path decoding, apply the same prefix boundary after decoding there as well.

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `timeoutMs` | `30000` | Connection setup and inactivity timeout |
| `preserveHost` | `false` | Keep the incoming Host or HTTP/2 authority |
| `forwardedHeaders` | `true` | Add generated `X-Forwarded-*` fields |
| `viaPseudonym` | `"httpd"` | Identifier added to the `Via` header |

Set `timeoutMs: 0` to disable both timeouts. Values range from 0 through 2147483647 milliseconds.

The proxy sets `X-Forwarded-*` values from the incoming connection. With `preserveHost: true`, it retains the HTTP/1 `Host` or HTTP/2 `:authority`. When translating HTTP/2 to HTTP/1, `:authority` supplies the upstream `Host` and `X-Forwarded-Host`. HTTP/1 absolute-form requests use the request-target's authority for those forwarded host values.

When an HTTP/1.0 origin-form request omits `Host`, httpd uses the upstream URL’s host and leaves `X-Forwarded-Host` unset. Set `forwardedHeaders: false` to keep the `Via` entry and skip generation of `X-Forwarded-*` fields.

## CLI

Forward requests to an upstream:

```sh
npx httpd --proxy https://api.example.com --port 8080
```

Serve local files and forward the remaining requests:

```sh
npx httpd --root ./public --proxy https://api.example.com --port 8080
```

## HTTP behavior

The proxy frames streamed request bodies for the upstream connection. It supports `chunked` transfer coding and forwards known content lengths. Other transfer codings receive `501 Not Implemented`.

The proxy appends its `Via` entry to forwarded requests and responses. It forwards upstream `102 Processing` and `103 Early Hints` responses when the downstream protocol supports them, and relays upstream `100 Continue` responses for HTTP/1 requests.

For forwarded TRACE and OPTIONS requests, httpd decrements `Max-Forwards`. At 0, later proxy layers skip forwarding so local middleware and routes can provide the response. HTTP/1 absolute-form `OPTIONS` requests with both path and query empty are forwarded as `OPTIONS *`.

HTTP/1 `100-continue` expectations are accepted by the listener and removed before the body streams upstream. For HTTP/2, the listener sends `100 Continue` immediately while forwarding the expectation header upstream. Upstream `101 Switching Protocols` responses return `502 Bad Gateway` and reach `onError`.
