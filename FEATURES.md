# HTTPD TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Define routes

- Infer path parameters from literal routes and share request handling through middleware.
- Bound the JSON body size and pass validated, typed values to a handler with `routeJson`.

## Serve files and proxy requests

- Serve static directories with compression, ETags, cache controls and byte ranges.
- Stream requests to upstream services over reusable connections.

## Operate listeners

- Assign separate roots, proxies and TLS certificates to virtual hosts.
- Use HTTP/2 with HTTP/1.1 fallback, observe completed requests and shut listeners down gracefully.

[Create a server](README.md#create-a-server) · [Validate a bounded request body](GUIDE.md#validate-a-bounded-request-body) · [Proxy guide](docs/reverse-proxy.md)
