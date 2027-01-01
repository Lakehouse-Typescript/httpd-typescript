# HTTPD server configuration and TypeScript examples

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

- [Requirements](#requirements)
- [Serve a directory](#serve-a-directory)
- [Proxy requests](#proxy-requests)
- [Run virtual hosts](#run-virtual-hosts)
- [Features](#features)
- [Guides](#guides)
- [Resource cleanup](#resource-cleanup)
- [Validate a bounded request body](#validate-a-bounded-request-body)
- [Narrow caught errors](#narrow-caught-errors)
- [Build from source](#build-from-source)

## Requirements

- Node.js 22 or newer. Use an Active or Maintenance LTS release for production.
- The package uses ESM.
- TypeScript projects need `@types/node` 22.20.8 or newer. npm installs the declared peer dependency automatically from version 7 onward.

CommonJS callers can use `require()` with Node.js 22.12 or newer. Earlier Node.js 22 releases can load the package with `import()`. See [Node.js module interoperability](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require).

For TypeScript with `NodeNext`, set `"type": "module"` in your `package.json` and use `"module": "NodeNext"` with `"moduleResolution": "NodeNext"`.

The installed command is `httpd`. Its aliases are `httpd-ts` and `httpd-typescript`.

## Serve a directory

```sh
npx httpd --root ./public --host 127.0.0.1 --port 8080
```

The CLI serves the current directory on port 8080 by default. Add `--list-directories` to show a browser listing when `index.html` is absent. Use `npx httpd --help` to see every option and `npx httpd --version` to print the installed version.

## Proxy requests

Forward requests to an HTTP or HTTPS service:

```sh
npx httpd --proxy https://api.example.com --port 8080
```

To serve local files and forward remaining requests, combine `--root` and `--proxy`:

```sh
npx httpd --root ./public --proxy https://api.example.com --port 8080
```

## Run virtual hosts

Use a JSON configuration to select a document root or upstream by host name:

```json
{
  "listen": { "host": "0.0.0.0", "port": 8080 },
  "default": { "root": "./public" },
  "hosts": {
    "example.com": { "root": "./sites/example" },
    "*.api.example.com": { "proxy": "http://127.0.0.1:3000" }
  }
}
```

Start the configuration with `npx httpd --config ./httpd.json`. See the [virtual hosts guide](docs/virtual-hosts.md) for TLS and host matching.

## Features

- Typed routes, request contexts, and middleware
- Static files with compression sidecars, ETags, conditional requests, byte ranges, and cache controls
- Streaming reverse proxy with forwarded headers and reusable upstream connections
- Virtual hosts with per-site roots, proxies, and TLS certificates
- HTTPS, mutual TLS, and HTTP/2 with HTTP/1.1 fallback
- Graceful listener shutdown and request-completion hooks

## Guides

- [Routes and server lifecycle](docs/routes-and-lifecycle.md)
- [Static files](docs/static-files.md)
- [Reverse proxy](docs/reverse-proxy.md)
- [Virtual hosts and TLS](docs/virtual-hosts.md)

## Resource cleanup

Use `await using` with `HttpApplication` to call `close()` on scope exit.

Keep the application in scope for as long as the listeners should serve requests.
Cleanup waits for pending listener startup.

## Validate a bounded request body

```ts
import { HttpApplication, HttpError } from "httpd-typescript";

const app = new HttpApplication();
app.routeJson("POST", "/users/:userId", {
  maxBytes: 4096,
  decode(value) {
    if (typeof value !== "object" || value === null ||
        !("name" in value) || typeof value.name !== "string") {
      throw new HttpError(400, "Expected a name string");
    }
    return { name: value.name.trim() };
  },
}, (context, user) => {
  context.json({ id: context.params.userId, name: user.name });
});
```

The literal path gives `context.params.userId` its type. The handler infers
`user` from the decoder. Throw `HttpError` for validation failures. A body over 4,096 bytes triggers HTTP 413.
Set `maxHeaderSize` on the listener to budget request headers separately.

## Narrow caught errors

Import `isHttpError` from `httpd-typescript` or `httpd-typescript/errors`.
`isHttpError(error, 404)` narrows `error.statusCode` to `404`. Pass several
values to match any of them, or just `error` to match the class.

## Build from source

```sh
npm ci
npm run build
npm run typecheck
npm test
```

### Check a conditional request

The static file fixtures compare a normal response with HEAD metadata and
conditional requests. They also exercise directory redirects and a document
root that appears after startup.

```sh
npm run build
node --test test/static.test.mjs
```
