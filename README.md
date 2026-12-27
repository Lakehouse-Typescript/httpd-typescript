# HTTPD TypeScript — Web server and reverse proxy

Serve static files, route HTTP requests, and run virtual hosts in Node.js with a TypeScript web server. Use the same API to define application routes and proxy requests to upstream services.

Node.js 22.0.0+ · [`httpd-typescript` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#create-a-server) · [Serve a directory](#serve-a-directory) · [Proxy requests](#proxy-requests) · [Features](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/FEATURES.md) · [Guides](#guides) · [Development](#build-from-source) · [License](LICENSE)

## Requirements

- Node.js 22 or newer. Use an Active or Maintenance LTS release for production.
- The package uses ESM.
- TypeScript projects need `@types/node` 22.20.8 or newer. npm installs the declared peer dependency automatically from version 7 onward.

CommonJS callers can use `require()` with Node.js 22.12 or newer. Earlier Node.js 22 releases can load the package with `import()`. See [Node.js module interoperability](https://nodejs.org/api/modules.html#loading-ecmascript-modules-using-require).

For TypeScript with `NodeNext`, set `"type": "module"` in your `package.json` and use `"module": "NodeNext"` with `"moduleResolution": "NodeNext"`.

## Install

The installed command is `httpd`. Its aliases are `httpd-ts` and `httpd-typescript`.

```sh
npm install httpd-typescript
```

## Create a server

Save the example as `server.mjs` and run `node server.mjs`. The server listens on
`127.0.0.1:8080`. Leave it running while you check the routes in a second terminal.

```ts
import { HttpApplication } from "httpd-typescript";

const app = new HttpApplication();

app.get("/health", (context) => {
  context.json({ status: "ok" });
});

app.get("/users/:userId", (context) => {
  context.json({
    userId: context.params.userId,
    filter: context.url.searchParams.get("filter"),
  });
});

await app.listen({ host: "127.0.0.1", port: 8080 });

function shutdown() {
  app.close().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
```

Check the health endpoint, then pass a user ID in the path and a filter in the query string.

```sh
curl --fail http://127.0.0.1:8080/health
curl --fail 'http://127.0.0.1:8080/users/42?filter=active'
```

The first request returns `{"status":"ok"}`. The second returns
`{"userId":"42","filter":"active"}`. Press Ctrl+C before starting another
server on the same port.

Route parameters are inferred from literal paths. Request contexts include typed parameters, query strings, body readers, and response helpers.

## Serve a directory

```sh
npx httpd --root ./public --host 127.0.0.1 --port 8080
```

The CLI serves the current directory on port 8080 by default. Add `--list-directories` to show a browser index for folders without an `index.html` file. Use `npx httpd --help` to see every option and `npx httpd --version` to print the installed version.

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

[lh-pkg]: https://www.npmjs.com/package/httpd-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs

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
