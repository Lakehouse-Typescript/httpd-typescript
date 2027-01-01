# HTTPD TypeScript

Build a Node.js web server with typed routes, static files and a reverse proxy. Virtual hosts let one application serve several sites.

Node.js 22.0+ · [`httpd-typescript` on npm](https://www.npmjs.com/package/httpd-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="create-a-server"></a>

## Quick start

```sh
npm install httpd-typescript
```

Save this as `server.mjs`. The `/health` route returns a status. The `/users/:userId` route reads an ID from the path and a filter from the query string.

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

Start the server with `node server.mjs`, then try both routes from a second terminal.

```sh
curl --fail http://127.0.0.1:8080/health
curl --fail 'http://127.0.0.1:8080/users/42?filter=active'
```

- `/health` returns `{"status":"ok"}`.
- `/users/42?filter=active` returns `{"userId":"42","filter":"active"}`.

The literal path `/users/:userId` lets TypeScript infer `context.params.userId`. The same context provides body readers and response helpers. Press Ctrl+C in the server terminal to finish.

## Command line

Use `npx httpd --help` for options and `npx httpd --version` to check the installed version.

To try static files, put an `index.html` in a dedicated `public` directory and run `npx httpd --root ./public --port 8081`. Use the second port to compare the page with your application routes.

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `httpd` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/httpd" --version
```

## Guides

[Serve files](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#serve-a-directory) · [Proxy requests](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#proxy-requests) · [Virtual hosts](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#run-virtual-hosts) · [Build from source](https://github.com/Lakehouse-Typescript/httpd-typescript/blob/main/GUIDE.md#build-from-source)
