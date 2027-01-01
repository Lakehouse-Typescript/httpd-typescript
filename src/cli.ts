#!/usr/bin/env node
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { HttpApplication } from "./app.js";
import { loadVirtualHostConfiguration, virtualHostMiddleware } from "./cli-config.js";
import type { VirtualHostConfiguration } from "./cli-config.js";
import { proxyTo } from "./proxy.js";
import { serveStatic } from "./static.js";
import type { ETagMode } from "./static.js";

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
const cliName = invokedName === "httpd-ts" || invokedName === "httpd-typescript"
  ? invokedName
  : "httpd";

type CliOptions = Readonly<{
  config?: string;
  root?: string;
  proxy?: string;
  host?: string;
  port?: number;
  directoryListing: boolean;
  etagMode: ETagMode;
  etagModeSpecified: boolean;
  cacheStrongEtags?: boolean;
  http2: boolean;
  tlsKey?: string;
  tlsCert?: string;
  tlsClientCa?: string;
  requestClientCert: boolean;
}>;

const HELP = `${cliName}: serve a directory or proxy HTTP requests

Usage:
  ${cliName} [options]

Options:
  --config <file>     JSON configuration for virtual hosts
  --root <directory>  Document root (default: current directory without --proxy or --config)
  --proxy <url>       Forward requests to an HTTP or HTTPS upstream
  --list-directories  List files for directories without an index file
  --etag-mode <mode>  Static ETags: sha256 or weak (default: sha256)
  --cache-strong-etags Reuse digests in SHA-256 mode (default)
  --no-cache-strong-etags Recompute SHA-256 digests for each request
  --host <address>    Bind address (default: 127.0.0.1; overrides --config)
  --port <number>     Port from 0 to 65535 (default: 8080; overrides --config)
  --tls-key <file>    TLS private key in PEM format
  --tls-cert <file>   TLS certificate in PEM format
  --tls-client-ca <file> Client CA bundle (selects trusted issuers)
  --request-client-cert Require a trusted client certificate
  --http2             Enable HTTP/2 with HTTP/1.1 fallback (requires TLS)
  -v, --version       Print the installed version
  -h, --help          Show this help

Example:
  ${cliName} --root ./public --port 8080
`;
const VALUE_OPTIONS = new Set([
  "--config",
  "--root",
  "--proxy",
  "--host",
  "--port",
  "--etag-mode",
  "--tls-key",
  "--tls-cert",
  "--tls-client-ca",
]);
const FILE_PATH_OPTIONS = new Set([
  "--config",
  "--root",
  "--tls-key",
  "--tls-cert",
  "--tls-client-ca",
]);

function getInformationOption(args: readonly string[]): "help" | "version" | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") {
      return "help";
    }
    if (argument === "--version" || argument === "-v") {
      return "version";
    }
    if (argument !== undefined && VALUE_OPTIONS.has(argument)) {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) {
        index += 1;
      }
    }
  }
  return undefined;
}

export async function runCli(args: readonly string[]): Promise<void> {
  const informationOption = getInformationOption(args);
  if (informationOption === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (informationOption === "version") {
    const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    process.stdout.write(`${metadata.version}\n`);
    return;
  }
  const options = parseArguments(args);

  const clientCa = options.tlsClientCa === undefined ? undefined : await readFile(options.tlsClientCa);
  const configuration = options.config === undefined
    ? undefined
    : await loadVirtualHostConfiguration(options.config, {
      directoryListing: options.directoryListing,
      etagMode: options.etagMode,
      ...(options.cacheStrongEtags === undefined ? {} : { cacheStrongEtags: options.cacheStrongEtags }),
      ...(clientCa === undefined ? {} : { clientCa }),
    });
  if (configuration?.sniCallback !== undefined && (options.tlsKey === undefined || options.tlsCert === undefined)) {
    throw new TypeError("Virtual-host TLS certificates require --tls-key and --tls-cert for the default certificate");
  }
  if (configuration !== undefined && (options.root !== undefined || options.proxy !== undefined)) {
    throw new TypeError("--config cannot be combined with --root or --proxy");
  }
  const root = options.root === undefined ? undefined : await realpath(options.root);
  if (root !== undefined && !(await stat(root)).isDirectory()) {
    throw new TypeError(`Document root is not a directory: ${root}`);
  }
  if (root === undefined && !hasStaticSite(configuration)) {
    if (options.etagModeSpecified) {
      throw new TypeError("--etag-mode requires --root or a virtual-host configuration with a static root");
    }
    if (options.directoryListing) {
      throw new TypeError("--list-directories requires --root or a virtual-host configuration with a static root");
    }
    if (options.cacheStrongEtags) {
      throw new TypeError("--cache-strong-etags requires --root or a virtual-host configuration with a static root");
    }
  }
  if (configuration === undefined && root !== undefined && options.cacheStrongEtags && options.etagMode !== "sha256") {
    throw new TypeError("--cache-strong-etags requires --etag-mode sha256");
  }
  const app = new HttpApplication({
    onRequestComplete: (entry) => {
      const aborted = entry.aborted ? " aborted" : "";
      process.stdout.write(
        `${entry.method} ${entry.path} ${entry.statusCode} ${entry.durationMs.toFixed(1)}ms${aborted}\n`,
      );
    },
  });
  if (configuration !== undefined) {
    app.use(virtualHostMiddleware(configuration));
  } else if (root !== undefined) {
    app.use(serveStatic(root, {
      directoryListing: options.directoryListing,
      etagMode: options.etagMode,
      ...(options.cacheStrongEtags === undefined ? {} : { cacheStrongEtags: options.cacheStrongEtags }),
    }));
  }
  if (configuration === undefined && options.proxy !== undefined) {
    app.use(proxyTo(options.proxy));
  }
  const host = options.host ?? configuration?.listenHost ?? "127.0.0.1";
  const port = options.port ?? configuration?.listenPort ?? 8080;
  let server;
  if (options.tlsKey !== undefined && options.tlsCert !== undefined) {
    const tlsOptions = {
      host,
      port,
      key: await readFile(options.tlsKey),
      cert: await readFile(options.tlsCert),
      ...(clientCa === undefined ? {} : { ca: clientCa }),
      ...(options.requestClientCert ? { requestCert: true } : {}),
      ...(configuration?.sniCallback === undefined ? {} : { SNICallback: configuration.sniCallback }),
    };
    server = options.http2
      ? await app.listenHttp2Tls(tlsOptions)
      : await app.listenTls(tlsOptions);
  } else {
    server = await app.listen({ host, port });
  }
  const address = server.address();
  const listeningPort = typeof address === "object" && address !== null ? (address as AddressInfo).port : port;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  const protocol = options.tlsKey === undefined ? "http" : "https";
  const transport = options.http2 ? " using HTTP/2 with HTTP/1.1 fallback" : "";
  const mode = configuration !== undefined
    ? `Serving virtual hosts from ${options.config}`
    : root === undefined
      ? `Proxying to ${options.proxy}`
      : options.proxy === undefined
        ? `Serving ${root}`
        : `Serving ${root} with proxy fallback to ${options.proxy}`;
  process.stdout.write(`${mode} at ${protocol}://${displayHost}:${listeningPort}/${transport}\n`);

  let shuttingDown = false;
  let handleSignal: () => void;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      app.closeAllConnections();
      return;
    }
    shuttingDown = true;
    const forceClose = setTimeout(() => app.closeAllConnections(), 10_000);
    forceClose.unref();
    try {
      await app.close();
    } finally {
      clearTimeout(forceClose);
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
    }
  };
  handleSignal = (): void => {
    void shutdown().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${cliName}: shutdown failed: ${message}\n`);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
}

function parseArguments(args: readonly string[]): CliOptions {
  let config: string | undefined;
  let root: string | undefined;
  let proxy: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let directoryListing = false;
  let etagMode: ETagMode = "sha256";
  let etagModeSpecified = false;
  let cacheStrongEtags: boolean | undefined;
  let http2 = false;
  let tlsKey: string | undefined;
  let tlsCert: string | undefined;
  let tlsClientCa: string | undefined;
  let requestClientCert = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--http2") {
      http2 = true;
      continue;
    }
    if (argument === "--request-client-cert") {
      requestClientCert = true;
      continue;
    }
    if (argument === "--list-directories") {
      directoryListing = true;
      continue;
    }
    if (argument === "--cache-strong-etags") {
      cacheStrongEtags = true;
      continue;
    }
    if (argument === "--no-cache-strong-etags") {
      cacheStrongEtags = false;
      continue;
    }
    if (argument !== undefined && VALUE_OPTIONS.has(argument)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new TypeError(`${argument} requires a value`);
      }
      if (FILE_PATH_OPTIONS.has(argument) && value.length === 0) {
        throw new TypeError(`${argument} requires a non-empty path`);
      }
      index += 1;
      if (argument === "--config") {
        config = resolve(value);
      } else if (argument === "--root") {
        root = resolve(value);
      } else if (argument === "--proxy") {
        proxy = value;
      } else if (argument === "--host") {
        host = value;
      } else if (argument === "--tls-key") {
        tlsKey = resolve(value);
      } else if (argument === "--tls-cert") {
        tlsCert = resolve(value);
      } else if (argument === "--tls-client-ca") {
        tlsClientCa = resolve(value);
      } else if (argument === "--etag-mode") {
        if (value !== "weak" && value !== "sha256") {
          throw new TypeError("--etag-mode must be weak or sha256");
        }
        etagMode = value;
        etagModeSpecified = true;
      } else {
        if (!/^\d+$/.test(value)) {
          throw new TypeError("--port must be an integer between 0 and 65535");
        }
        port = Number(value);
        if (!Number.isInteger(port) || port < 0 || port > 65_535) {
          throw new RangeError("--port must be an integer between 0 and 65535");
        }
      }
      continue;
    }
    throw new TypeError(`Unknown option: ${argument}`);
  }

  if ((tlsKey === undefined) !== (tlsCert === undefined)) {
    throw new TypeError("--tls-key and --tls-cert must be provided together");
  }
  if (http2 && (tlsKey === undefined || tlsCert === undefined)) {
    throw new TypeError("--http2 requires --tls-key and --tls-cert");
  }
  if (requestClientCert && (tlsKey === undefined || tlsCert === undefined)) {
    throw new TypeError("--request-client-cert requires --tls-key and --tls-cert");
  }
  if (tlsClientCa !== undefined && !requestClientCert) {
    throw new TypeError("--tls-client-ca requires --request-client-cert");
  }
  if (config !== undefined && (root !== undefined || proxy !== undefined)) {
    throw new TypeError("--config cannot be combined with --root or --proxy");
  }
  if (config === undefined && root === undefined && proxy === undefined) {
    root = process.cwd();
  }
  return {
    http2,
    directoryListing,
    etagMode,
    etagModeSpecified,
    ...(cacheStrongEtags === undefined ? {} : { cacheStrongEtags }),
    ...(config === undefined ? {} : { config }),
    ...(root === undefined ? {} : { root }),
    ...(proxy === undefined ? {} : { proxy }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(tlsKey === undefined ? {} : { tlsKey }),
    ...(tlsCert === undefined ? {} : { tlsCert }),
    ...(tlsClientCa === undefined ? {} : { tlsClientCa }),
    requestClientCert,
  };
}

function hasStaticSite(configuration: VirtualHostConfiguration | undefined): boolean {
  if (configuration === undefined) {
    return false;
  }
  if (configuration.defaultSite?.staticMiddleware !== undefined) {
    return true;
  }
  if ([...configuration.exactHosts.values()].some((site) => site.staticMiddleware !== undefined)) {
    return true;
  }
  return configuration.wildcardHosts.some(({ site }) => site.staticMiddleware !== undefined);
}

if (process.argv[1] !== undefined) {
  const invokedFile = await realpath(process.argv[1]).catch(() => undefined);
  if (invokedFile !== undefined && import.meta.url === pathToFileURL(invokedFile).href) {
    runCli(process.argv.slice(2)).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`${cliName}: ${message}\n`);
      process.stderr.write(`Run ${cliName} --help for usage.\n`);
      process.exitCode = 1;
    });
  }
}
