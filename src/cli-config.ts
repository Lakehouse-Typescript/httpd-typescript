import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createSecureContext } from "node:tls";
import type { SecureContext } from "node:tls";
import type { HttpContext } from "./context.js";
import { hasForbiddenHostnameCharacters } from "./validation.js";
import { proxyTo } from "./proxy.js";
import { serveStatic } from "./static.js";
import type { ETagMode } from "./static.js";
import type { HttpMiddleware, HttpTlsListenOptions } from "./types.js";

type SniCallback = NonNullable<HttpTlsListenOptions["SNICallback"]>;

type RuntimeSite = Readonly<{
  staticMiddleware?: HttpMiddleware;
  proxyMiddleware?: HttpMiddleware;
  secureContext?: SecureContext;
}>;

type WildcardHost = Readonly<{
  suffix: string;
  site: RuntimeSite;
}>;

export type VirtualHostConfiguration = Readonly<{
  listenHost?: string;
  listenPort?: number;
  defaultSite?: RuntimeSite;
  exactHosts: ReadonlyMap<string, RuntimeSite>;
  wildcardHosts: readonly WildcardHost[];
  sniCallback?: SniCallback;
}>;

export async function loadVirtualHostConfiguration(
  filePath: string,
  options: Readonly<{
    directoryListing?: boolean;
    etagMode?: ETagMode;
    cacheStrongEtags?: boolean;
    clientCa?: Buffer;
  }> = {},
): Promise<VirtualHostConfiguration> {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("configuration file path must be a non-empty string");
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("configuration loader options must be an object");
  }
  if (options.directoryListing !== undefined && typeof options.directoryListing !== "boolean") {
    throw new TypeError("directoryListing must be a boolean");
  }
  if (options.etagMode !== undefined && options.etagMode !== "weak" && options.etagMode !== "sha256") {
    throw new TypeError('etagMode must be "weak" or "sha256"');
  }
  if (options.cacheStrongEtags !== undefined && typeof options.cacheStrongEtags !== "boolean") {
    throw new TypeError("cacheStrongEtags must be a boolean");
  }
  const absolutePath = resolve(filePath);
  const source = await readFile(absolutePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TypeError(`Invalid JSON in ${absolutePath}: ${reason}`);
  }

  const document = asObject(parsed, "configuration");
  assertOnlyKeys(document, ["listen", "default", "hosts"], "configuration");

  let listenHost: string | undefined;
  let listenPort: number | undefined;
  if (document.listen !== undefined) {
    const listen = asObject(document.listen, "listen");
    assertOnlyKeys(listen, ["host", "port"], "listen");
    if (listen.host !== undefined) {
      if (typeof listen.host !== "string" || listen.host.length === 0) {
        throw new TypeError("listen.host must be a non-empty string");
      }
      listenHost = listen.host;
    }
    if (listen.port !== undefined) {
      if (!Number.isInteger(listen.port) || (listen.port as number) < 0 || (listen.port as number) > 65_535) {
        throw new RangeError("listen.port must be an integer between 0 and 65535");
      }
      listenPort = listen.port as number;
    }
  }

  const baseDirectory = dirname(absolutePath);
  const defaultSite = document.default === undefined
    ? undefined
    : await createRuntimeSite(
      document.default,
      "default",
      baseDirectory,
      options.directoryListing ?? false,
      options.etagMode ?? "sha256",
      options.cacheStrongEtags ?? false,
      options.clientCa,
    );
  const hostDefinitions = document.hosts === undefined
    ? Object.create(null) as Record<string, unknown>
    : asObject(document.hosts, "hosts");
  const exactHosts = new Map<string, RuntimeSite>();
  const wildcardHosts: WildcardHost[] = [];

  for (const [pattern, definition] of Object.entries(hostDefinitions)) {
    const site = await createRuntimeSite(
      definition,
      `hosts.${pattern}`,
      baseDirectory,
      options.directoryListing ?? false,
      options.etagMode ?? "sha256",
      options.cacheStrongEtags ?? false,
      options.clientCa,
    );
    if (pattern.startsWith("*.")) {
      const suffix = normalizeConfiguredHostname(pattern.slice(2), `hosts.${pattern}`);
      if (wildcardHosts.some((entry) => entry.suffix === suffix)) {
        throw new TypeError(`Duplicate host pattern: ${pattern}`);
      }
      wildcardHosts.push({ suffix, site });
    } else {
      const hostname = normalizeConfiguredHostname(pattern, `hosts.${pattern}`);
      if (exactHosts.has(hostname)) {
        throw new TypeError(`Duplicate host pattern: ${pattern}`);
      }
      exactHosts.set(hostname, site);
    }
  }

  if (defaultSite === undefined && exactHosts.size === 0 && wildcardHosts.length === 0) {
    throw new TypeError("configuration must define a default site or at least one host");
  }
  wildcardHosts.sort((left, right) => right.suffix.length - left.suffix.length);
  const hasSniContexts = defaultSite?.secureContext !== undefined
    || [...exactHosts.values()].some((site) => site.secureContext !== undefined)
    || wildcardHosts.some((entry) => entry.site.secureContext !== undefined);
  const sniCallback: SniCallback | undefined = hasSniContexts
    ? (servername, callback) => {
      const hostname = normalizeRequestHostname(servername);
      const site = hostname === undefined
        ? undefined
        : findConfiguredSite(hostname, exactHosts, wildcardHosts);
      callback(null, (site ?? defaultSite)?.secureContext);
    }
    : undefined;

  return Object.freeze({
    ...(listenHost === undefined ? {} : { listenHost }),
    ...(listenPort === undefined ? {} : { listenPort }),
    ...(defaultSite === undefined ? {} : { defaultSite }),
    exactHosts,
    wildcardHosts: Object.freeze(wildcardHosts),
    ...(sniCallback === undefined ? {} : { sniCallback }),
  });
}

export function virtualHostMiddleware(configuration: VirtualHostConfiguration): HttpMiddleware {
  return async (context, next) => {
    const hostname = requestHostname(context);
    const site = hostname === undefined
      ? undefined
      : findConfiguredSite(hostname, configuration.exactHosts, configuration.wildcardHosts);
    const selectedSite = site ?? configuration.defaultSite;
    if (selectedSite === undefined) {
      context.header("cache-control", "no-store").text("Not Found", 404);
      return;
    }

    const continueToProxy = async (): Promise<void> => {
      if (selectedSite.proxyMiddleware !== undefined) {
        await selectedSite.proxyMiddleware(context, next);
      } else {
        await next();
      }
    };
    if (selectedSite.staticMiddleware !== undefined) {
      await selectedSite.staticMiddleware(context, continueToProxy);
      return;
    }
    await continueToProxy();
  };
}

function requestHostname(context: HttpContext): string | undefined {
  if (context.request.httpVersion === "2.0") {
    const authority = context.headers[":authority"] ?? context.headers.host;
    return normalizeRequestHostname(typeof authority === "string" ? authority : undefined);
  }

  const requestTarget = context.request.url ?? "";
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(requestTarget)) {
    return normalizeRequestHostname(context.url.host);
  }
  const host = context.headers.host;
  return normalizeRequestHostname(typeof host === "string" ? host : undefined);
}

async function createRuntimeSite(
  value: unknown,
  label: string,
  baseDirectory: string,
  defaultDirectoryListing: boolean,
  defaultEtagMode: ETagMode,
  defaultCacheStrongEtags: boolean,
  clientCa?: Buffer,
): Promise<RuntimeSite> {
  const definition = asObject(value, label);
  assertOnlyKeys(definition, ["root", "proxy", "tls", "directoryListing", "etagMode", "cacheStrongEtags"], label);
  let staticMiddleware: HttpMiddleware | undefined;
  let proxyMiddleware: HttpMiddleware | undefined;
  let secureContext: SecureContext | undefined;
  if (definition.directoryListing !== undefined && typeof definition.directoryListing !== "boolean") {
    throw new TypeError(`${label}.directoryListing must be a boolean`);
  }
  if (definition.etagMode !== undefined && definition.etagMode !== "weak" && definition.etagMode !== "sha256") {
    throw new TypeError(`${label}.etagMode must be "weak" or "sha256"`);
  }
  if (definition.cacheStrongEtags !== undefined && typeof definition.cacheStrongEtags !== "boolean") {
    throw new TypeError(`${label}.cacheStrongEtags must be a boolean`);
  }
  const directoryListing = definition.directoryListing ?? defaultDirectoryListing;
  const etagMode = definition.etagMode ?? defaultEtagMode;
  const cacheStrongEtags = definition.cacheStrongEtags
    ?? (etagMode === "sha256" && defaultCacheStrongEtags);

  if (definition.root !== undefined) {
    if (typeof definition.root !== "string" || definition.root.length === 0) {
      throw new TypeError(`${label}.root must be a non-empty string`);
    }
    const configuredRoot = resolve(baseDirectory, definition.root);
    let root: string;
    try {
      root = await realpath(configuredRoot);
    } catch (error) {
      throw new TypeError(`${label}.root cannot be resolved: ${configuredRoot}`, { cause: error });
    }
    if (!(await stat(root)).isDirectory()) {
      throw new TypeError(`${label}.root is not a directory: ${root}`);
    }
    staticMiddleware = serveStatic(root, { directoryListing, etagMode, cacheStrongEtags });
  }

  if (definition.proxy !== undefined) {
    if (typeof definition.proxy !== "string" || definition.proxy.length === 0) {
      throw new TypeError(`${label}.proxy must be a non-empty string`);
    }
    proxyMiddleware = proxyTo(definition.proxy);
  }
  if (definition.tls !== undefined) {
    const tls = asObject(definition.tls, `${label}.tls`);
    assertOnlyKeys(tls, ["key", "cert", "passphrase"], `${label}.tls`);
    if (typeof tls.key !== "string" || tls.key.length === 0) {
      throw new TypeError(`${label}.tls.key must be a non-empty file path`);
    }
    if (typeof tls.cert !== "string" || tls.cert.length === 0) {
      throw new TypeError(`${label}.tls.cert must be a non-empty file path`);
    }
    if (tls.passphrase !== undefined && typeof tls.passphrase !== "string") {
      throw new TypeError(`${label}.tls.passphrase must be a string`);
    }
    let key: Buffer;
    let cert: Buffer;
    try {
      [key, cert] = await Promise.all([
        readFile(resolve(baseDirectory, tls.key)),
        readFile(resolve(baseDirectory, tls.cert)),
      ]);
    } catch (error) {
      throw new TypeError(`${label}.tls key or certificate file could not be read`, { cause: error });
    }
    try {
      secureContext = createSecureContext({
        key,
        cert,
        ...(clientCa === undefined ? {} : { ca: clientCa }),
        ...(tls.passphrase === undefined ? {} : { passphrase: tls.passphrase }),
      });
    } catch (error) {
      throw new TypeError(`${label}.tls certificate could not be loaded`, { cause: error });
    }
  }
  if (staticMiddleware === undefined && proxyMiddleware === undefined) {
    throw new TypeError(`${label} must define root, proxy, or both`);
  }
  if (definition.directoryListing === true && staticMiddleware === undefined) {
    throw new TypeError(`${label}.directoryListing requires root`);
  }
  if (definition.etagMode !== undefined && staticMiddleware === undefined) {
    throw new TypeError(`${label}.etagMode requires root`);
  }
  if (definition.cacheStrongEtags !== undefined && staticMiddleware === undefined) {
    throw new TypeError(`${label}.cacheStrongEtags requires root`);
  }
  return Object.freeze({
    ...(staticMiddleware === undefined ? {} : { staticMiddleware }),
    ...(proxyMiddleware === undefined ? {} : { proxyMiddleware }),
    ...(secureContext === undefined ? {} : { secureContext }),
  });
}

function findConfiguredSite(
  hostname: string,
  exactHosts: ReadonlyMap<string, RuntimeSite>,
  wildcardHosts: readonly WildcardHost[],
): RuntimeSite | undefined {
  return exactHosts.get(hostname)
    ?? wildcardHosts.find((entry) => {
      if (hostname.length <= entry.suffix.length || !hostname.endsWith(`.${entry.suffix}`)) {
        return false;
      }
      const subdomain = hostname.slice(0, -(entry.suffix.length + 1));
      return subdomain.length > 0 && !subdomain.includes(".");
    })?.site;
}

function normalizeConfiguredHostname(value: string, label: string): string {
  if (value.length === 0 || value.trim() !== value || /[\u0000-\u0020\u007f]/.test(value)) {
    throw new TypeError(`${label} is not a valid hostname`);
  }
  if (
    hasForbiddenHostnameCharacters(value)
    || (value.includes(":") && !(value.startsWith("[") && value.endsWith("]")))
    || value.includes("*")
    || value.includes("@")
  ) {
    throw new TypeError(`${label} must be a hostname without a port or user information`);
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${value}`);
  } catch (error) {
    throw new TypeError(`${label} is not a valid hostname`, { cause: error });
  }
  if (
    parsed.username !== ""
    || parsed.password !== ""
    || parsed.pathname !== "/"
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new TypeError(`${label} must be a hostname without a port`);
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) {
    throw new TypeError(`${label} is not a valid hostname`);
  }
  return hostname;
}

function normalizeRequestHostname(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0 || hasForbiddenHostnameCharacters(value)) {
    return undefined;
  }
  try {
    const parsed = new URL(`http://${value}`);
    if (
      parsed.username !== ""
      || parsed.password !== ""
      || parsed.pathname !== "/"
      || parsed.search !== ""
      || parsed.hash !== ""
    ) {
      return undefined;
    }
    return normalizeHostname(parsed.hostname);
  } catch {
    return undefined;
  }
}

function normalizeHostname(value: string): string {
  const hostname = value.toLowerCase();
  return hostname.length > 1 && hostname.endsWith(".")
    ? hostname.slice(0, -1)
    : hostname;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`Unknown ${label} option: ${key}`);
    }
  }
}
