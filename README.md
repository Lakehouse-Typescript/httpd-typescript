# HTTPD TypeScript — Node.js web server and reverse proxy

Build HTTP routes with typed path parameters, serve static directories and proxy requests to upstream services. Use virtual hosts to serve multiple sites from one application.

Node.js 22.0+ · [`httpd-typescript` on npm](https://www.npmjs.com/package/httpd-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="create-a-server"></a>

## Quick start

```sh
npm install httpd-typescript
```

Save the example as `server.mjs` and run `node server.mjs`. The server listens on
`127.0.0.1:8080`. Leave it running while you check the routes in a second terminal.

```js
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

## Guides

[Serve files](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#serve-a-directory) · [Proxy requests](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#proxy-requests) · [Virtual hosts](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#run-virtual-hosts) · [Build from source](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#build-from-source)
