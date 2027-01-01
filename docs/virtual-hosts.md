# Virtual hosts and TLS

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use a JSON configuration file to serve different sites by host name. Each site can serve files, proxy requests, or combine both.

```json
{
  "listen": { "host": "0.0.0.0", "port": 8080 },
  "default": { "root": "./public" },
  "hosts": {
    "example.com": {
      "root": "./sites/example",
      "directoryListing": true,
      "etagMode": "weak",
      "tls": {
        "key": "./certs/example.key",
        "cert": "./certs/example.crt"
      }
    },
    "*.api.example.com": {
      "proxy": "http://127.0.0.1:3000"
    }
  }
}
```

Start the server with:

```sh
npx httpd --config ./httpd.json
```

The configuration file's directory is the base for document roots and TLS files. Use a final `default` site to serve requests whose host or authority falls outside the configured sites.

## Host matching

Host matching ignores the port and compares names case-insensitively. A single final DNS dot matches the same site as the undotted name. Exact names take priority over wildcards; the most specific wildcard wins. A pattern such as `*.example.com` matches one subdomain label.

## HTTPS and HTTP/2

Pass `--tls-cert` and `--tls-key` to serve all configured host names over HTTPS. A matched site's `tls` pair selects its certificate through SNI. For unmatched names, httpd selects the default site's certificate when configured; otherwise it uses the listener certificate. Matched sites inherit the listener certificate by default and can supply their own TLS pair.

Add `--http2` to negotiate HTTP/2 with HTTP/1.1 fallback:

```sh
npx httpd --config ./httpd.json --tls-cert ./certs/default.crt \
  --tls-key ./certs/default.key --http2
```

These listener-wide options apply to HTTP/2 and SNI hosts. Command-line `--host` and `--port` override the values in `listen`.

## Mutual TLS

Use `--request-client-cert` to request a client certificate. By default, the listener uses Node's configured default CA set, backed by its bundled Mozilla CA store. Use `--tls-client-ca` to define a private trusted CA set. Combine Node's default roots and private CAs in the supplied bundle when both are needed.

The programmatic TLS listener options also accept `requestCert`, `rejectUnauthorized`, and `ca`. Setting `ca` defines the complete trusted issuer set. With `requestCert: true` and the default `rejectUnauthorized: true`, Node verifies presented certificates against that set.
