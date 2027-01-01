# Static files

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use `serveStatic()` to serve a directory from an application. The CLI offers the same options for a standalone site.

```ts
import { HttpApplication } from "httpd-typescript";
import { serveStatic } from "httpd-typescript/static";

const app = new HttpApplication();
app.use(serveStatic("./public"));
await app.listen({ host: "127.0.0.1", port: 8080 });
```

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `indexFile` | `"index.html"` | File served for a directory request |
| `maxAgeSeconds` | `0` | Freshness period for static responses |
| `cacheControl` | `"public, max-age=0, must-revalidate"` | Complete cache policy |
| `etagMode` | `"sha256"` | Strong SHA-256 or weak metadata validators |
| `cacheStrongEtags` | `true` for SHA-256 | Reuse recent SHA-256 digests in a bounded per-middleware cache |
| `dotfiles` | `"ignore"` | Choose whether to serve dotfiles |
| `precompressed` | `true` | Negotiate adjacent Brotli and gzip files |
| `directoryListing` | `false` | Show a browser listing when the index file is absent |

Set cache behavior per directory:

```ts
app.use(serveStatic("./private", {
  cacheControl: "private, no-store",
  directoryListing: true,
}));
```

Set `precompressed: false` to serve original files directly.

## Compression, validators, and ranges

With `precompressed: true`, httpd negotiates adjacent `.br` and `.gz` files when the client accepts those encodings. The original file determines the content type. Validators and byte ranges use the selected representation. Single byte ranges are supported.

SHA-256 ETags are the default. They provide strong validators and support range resumption through `If-Range`. Recently unchanged files reuse digests from a 256-entry cache per middleware instance. Parallel requests for the same file snapshot and encoding share one digest calculation, including the first group of range and HEAD requests. Each reader can cancel independently. If the request computing the digest stops, a waiting reader takes over with its own file handle.

Set `cacheStrongEtags: false` to recompute each digest per request. Atomic file replacement works well with this cache. Strong ETags verify the opened file snapshot before each streamed chunk.

Set `etagMode: "weak"` for validators based on file identity, size, and nanosecond timestamps. This mode reads only file metadata to create validators. `ETagMode` is exported from `httpd-typescript` and `httpd-typescript/static`.

For GET and HEAD, static files evaluate `If-Match` and `If-Unmodified-Since` before `If-None-Match` and `If-Modified-Since`. Responses to `412 Precondition Failed` and `416 Range Not Satisfiable` use `Cache-Control: no-store`. The default cache policy is `public, max-age=0, must-revalidate`; use `maxAgeSeconds` or `cacheControl` to choose another policy.

Publish updated files with atomic replacement. In-flight responses then finish with the file version they opened, while new responses read the replacement.

## CLI options

Serve a directory:

```sh
npx httpd --root ./public --list-directories
```

Select weak validators:

```sh
npx httpd --root ./public --etag-mode weak
```

Recompute SHA-256 digests for each request:

```sh
npx httpd --root ./public --no-cache-strong-etags
```

When using `--config`, `--etag-mode` sets the default for static sites. Each site can override it with `etagMode`; `cacheStrongEtags` works the same way for digest caching. A site using `etagMode: "weak"` uses metadata validators.
