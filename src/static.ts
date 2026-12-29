import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats, Dir, Dirent, ReadStream, Stats } from "node:fs";
import {
  open as nodeOpen,
  opendir as nodeOpendir,
  readdir as nodeReaddir,
  realpath as nodeRealpath,
  stat as nodeStat,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { HttpContext } from "./context.js";
import { HttpError } from "./errors.js";
import type { HttpMiddleware } from "./types.js";
import { compareNormalizedDecimalStrings, normalizeDecimalString } from "./validation.js";

const STATIC_READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
const MAX_STRONG_ENTITY_TAG_CACHE_ENTRIES = 256;
const MAX_STRONG_ETAG_CHUNK_BYTES = 256 * 1024;

type PendingEntityTag = Readonly<{ result: Promise<string>; owner: AbortSignal }>;
type EntityTagCache = Map<string, string | PendingEntityTag>;

const mimeTypes: Readonly<Record<string, string>> = Object.freeze({
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".eot": "application/vnd.ms-fontobject",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".ogg": "audio/ogg",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webmanifest": "application/manifest+json",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
});
export type StaticOptions = Readonly<{
  indexFile?: string;
  maxAgeSeconds?: number;
  cacheControl?: string;
  etagMode?: ETagMode;
  cacheStrongEtags?: boolean;
  dotfiles?: "allow" | "ignore";
  precompressed?: boolean;
  directoryListing?: boolean;
}>;

export type ETagMode = "weak" | "sha256";

export function serveStatic(rootDirectory: string, options: StaticOptions = {}): HttpMiddleware {
  if (typeof rootDirectory !== "string" || rootDirectory.length === 0) {
    throw new TypeError("rootDirectory must be a non-empty path");
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("options must be an object");
  }
  const indexFile = options.indexFile === undefined ? "index.html" : options.indexFile;
  const maxAgeSeconds = options.maxAgeSeconds === undefined ? 0 : options.maxAgeSeconds;
  const cacheControl = options.cacheControl;
  const etagMode = options.etagMode === undefined ? "sha256" : options.etagMode;
  const cacheStrongEtags = options.cacheStrongEtags === undefined ? etagMode === "sha256" : options.cacheStrongEtags;
  const dotfiles = options.dotfiles === undefined ? "ignore" : options.dotfiles;
  const precompressed = options.precompressed === undefined ? true : options.precompressed;
  const directoryListing = options.directoryListing === undefined ? false : options.directoryListing;
  if (
    typeof indexFile !== "string"
    || indexFile.length === 0
    || indexFile === "."
    || indexFile === ".."
    || isAbsolute(indexFile)
    || indexFile.includes("\0")
    || indexFile.includes("/")
    || indexFile.includes("\\")
  ) {
    throw new TypeError("indexFile must be a file name inside the document root");
  }
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
    throw new RangeError("maxAgeSeconds must be a non-negative integer");
  }
  if (cacheControl !== undefined && (typeof cacheControl !== "string" || cacheControl.length === 0)) {
    throw new TypeError("cacheControl must be a non-empty string");
  }
  if (cacheControl !== undefined) {
    validateHeaderValue("cache-control", cacheControl);
  }
  if (etagMode !== "weak" && etagMode !== "sha256") {
    throw new TypeError('etagMode must be "weak" or "sha256"');
  }
  if (typeof cacheStrongEtags !== "boolean") {
    throw new TypeError("cacheStrongEtags must be a boolean");
  }
  if (cacheStrongEtags && etagMode !== "sha256") {
    throw new TypeError('cacheStrongEtags requires etagMode "sha256"');
  }
  if (dotfiles !== "allow" && dotfiles !== "ignore") {
    throw new TypeError('dotfiles must be "allow" or "ignore"');
  }
  if (typeof precompressed !== "boolean") {
    throw new TypeError("precompressed must be a boolean");
  }
  if (typeof directoryListing !== "boolean") {
    throw new TypeError("directoryListing must be a boolean");
  }

  const configuredRoot = resolve(rootDirectory);
  let rootPromise: Promise<string> | undefined;
  const strongEntityTagCache: EntityTagCache | undefined = cacheStrongEtags ? new Map() : undefined;
  const getRoot = (): Promise<string> => {
    if (rootPromise === undefined) {
      rootPromise = staticFsCall(() => nodeRealpath(configuredRoot))
        .then(async (root) => {
          if (!(await staticFsCall(() => nodeStat(root))).isDirectory()) {
            throw new TypeError("rootDirectory must refer to a directory");
          }
          return root;
        })
        .catch((error: unknown) => {
          rootPromise = undefined;
          throw error;
        });
    }
    return rootPromise;
  };
  return async (context, next) => {
    if (context.response.headersSent) {
      await next();
      return;
    }
    if (context.isOptionsStar) {
      context.includeServerMethods(["GET", "HEAD", "OPTIONS"]);
      await next();
      return;
    }
    const isRetrievalMethod = context.method === "GET" || context.method === "HEAD" || context.method === "OPTIONS";

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(context.url.pathname);
    } catch {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      context.text("Malformed URL path", 400);
      return;
    }
    if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      context.text("Malformed URL path", 400);
      return;
    }
    if (dotfiles === "ignore" && decodedPath.split("/").some((part) => part.startsWith(".") && part.length > 1)) {
      await next();
      return;
    }

    let root: string;
    try {
      root = await getRoot();
    } catch (error) {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      throw error;
    }
    const candidate = resolve(root, `.${decodedPath}`);
    if (!isInside(root, candidate)) {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      context.text("Forbidden", 403);
      return;
    }

    let filePath: string;
    try {
      filePath = await staticFsCall(() => nodeRealpath(candidate));
    } catch (error) {
      if (isMissingPathError(error)) {
        await next();
        return;
      }
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      throw error;
    }
    if (!isInside(root, filePath)) {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      context.text("Forbidden", 403);
      return;
    }

    let fileInfo: Stats | undefined;
    try {
      fileInfo = await statIfExists(filePath);
    } catch (error) {
      if (!isRetrievalMethod) {
        await next();
        return;
      }
      throw error;
    }
    if (fileInfo === undefined) {
      await next();
      return;
    }
    if (fileInfo.isDirectory()) {
      if (!context.url.pathname.endsWith("/")) {
        if (!isRetrievalMethod) {
          await next();
          return;
        }
        const pathname = makeRootRelativePath(context.url.pathname);
        context.redirect(`${pathname}/${context.url.search}`, 308);
        return;
      }
      const directoryPath = filePath;
      const indexPath = resolve(directoryPath, indexFile);
      try {
        filePath = await staticFsCall(() => nodeRealpath(indexPath));
      } catch (error) {
        if (isMissingPathError(error)) {
          if (directoryListing) {
            if (context.method === "GET" || context.method === "HEAD") {
              const sent = await sendDirectoryListing(
                context,
                root,
                filePath,
                makeRootRelativePath(context.url.pathname),
                decodedPath,
                dotfiles,
              );
              if (!sent) {
                await next();
              }
            } else {
              context.includeResourceMethods(["GET", "HEAD", "OPTIONS"]);
              await next();
            }
            return;
          }
          await next();
          return;
        }
        if (!isRetrievalMethod) {
          await next();
          return;
        }
        throw error;
      }
      if (!isInside(root, filePath)) {
        if (!isRetrievalMethod) {
          await next();
          return;
        }
        context.text("Forbidden", 403);
        return;
      }
      let indexInfo: Stats | undefined;
      try {
        indexInfo = await statIfExists(filePath);
      } catch (error) {
        if (!isRetrievalMethod) {
          await next();
          return;
        }
        throw error;
      }
      if (indexInfo === undefined) {
        if (directoryListing) {
          if (context.method === "GET" || context.method === "HEAD") {
            const sent = await sendDirectoryListing(
              context,
              root,
              directoryPath,
              makeRootRelativePath(context.url.pathname),
              decodedPath,
              dotfiles,
            );
            if (!sent) {
              await next();
            }
          } else {
            context.includeResourceMethods(["GET", "HEAD", "OPTIONS"]);
            await next();
          }
        } else {
          await next();
        }
        return;
      }
      fileInfo = indexInfo;
    }
    if (!fileInfo.isFile()) {
      await next();
      return;
    }

    if (context.method !== "GET" && context.method !== "HEAD") {
      context.includeResourceMethods(["GET", "HEAD", "OPTIONS"]);
      await next();
      return;
    }

    const encodingPreference = negotiateAcceptEncoding(context.headers["accept-encoding"]);
    appendVaryAcceptEncoding(context);
    let selectedFile: OpenStaticFile | PrecompressedVariant | undefined;
    if (precompressed) {
      const variant = await findPrecompressedVariant(root, filePath, encodingPreference.encodings);
      if (variant !== undefined) {
        selectedFile = variant;
      }
    }
    if (selectedFile === undefined && !encodingPreference.identityAllowed) {
      context.status(406).end();
      return;
    }
    if (selectedFile === undefined) {
      selectedFile = await openStaticFile(root, filePath);
      if (selectedFile === undefined) {
        await next();
        return;
      }
    }

    const responseEncoding = "encoding" in selectedFile ? selectedFile.encoding : undefined;
    const representationInfo = selectedFile.info;
    let stream: ReadStream | undefined;
    try {
      const entityTag = etagMode === "sha256"
        ? await getStrongEntityTag(selectedFile, context.signal, strongEntityTagCache)
        : makeWeakEntityTag(representationInfo);
      const effectiveModifiedAt = Math.min(representationInfo.mtimeMs, Date.now());
      const lastModified = new Date(effectiveModifiedAt).toUTCString();
      context.header("accept-ranges", "bytes");
      const revalidation = maxAgeSeconds === 0 ? ", must-revalidate" : "";
      context.header("cache-control", cacheControl ?? `public, max-age=${maxAgeSeconds}${revalidation}`);
      context.header("content-type", mimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream");
      if (responseEncoding !== undefined) {
        context.header("content-encoding", responseEncoding);
      }
      context.header("etag", entityTag);
      context.header("last-modified", lastModified);
      context.header("x-content-type-options", "nosniff");

      if (etagMode === "sha256") {
        context.signal.throwIfAborted();
        await assertStrongEntityTagSnapshot(selectedFile);
        context.signal.throwIfAborted();
      }

      if (isPreconditionFailed(context, entityTag, effectiveModifiedAt)) {
        context.header("cache-control", "no-store").header("content-length", 0).status(412).end();
        return;
      }

      if (isNotModified(context, entityTag, effectiveModifiedAt)) {
        context.status(304).end();
        return;
      }

      let byteRange: ByteRange | undefined;
      const rangeHeader = context.headers.range;
      if (
        context.method === "GET"
        && typeof rangeHeader === "string"
        && isRangeAllowed(context, entityTag)
      ) {
        const parsedRange = parseByteRange(rangeHeader, representationInfo.size);
        if (parsedRange !== undefined && "unsatisfiable" in parsedRange) {
          context.header("cache-control", "no-store")
            .header("content-range", `bytes */${representationInfo.size}`)
            .status(416)
            .end();
          return;
        }
        byteRange = parsedRange !== undefined && "range" in parsedRange ? parsedRange.range : undefined;
        if (byteRange !== undefined) {
          context.status(206);
          context.header("content-range", `bytes ${byteRange.start}-${byteRange.end}/${representationInfo.size}`);
          context.header("content-length", byteRange.end - byteRange.start + 1);
        } else {
          context.header("content-length", representationInfo.size);
        }
      } else {
        context.header("content-length", representationInfo.size);
      }

      if (context.method === "HEAD" || representationInfo.size === 0) {
        context.end();
        return;
      }
      const streamOptions = byteRange === undefined
        ? { start: 0, end: representationInfo.size - 1 }
        : { start: byteRange.start, end: byteRange.end };
      const streamSize = streamOptions.end - streamOptions.start + 1;
      const fileStream = selectedFile.handle.createReadStream({
        ...streamOptions,
        autoClose: false,
        ...(etagMode === "sha256" ? {
          highWaterMark: Math.min(MAX_STRONG_ETAG_CHUNK_BYTES, Math.max(64 * 1024, streamSize)),
        } : {}),
      });
      stream = fileStream;
      await context.sendStream(
        etagMode === "sha256"
          ? Readable.from(streamWithStableSnapshot(fileStream, selectedFile), { objectMode: false })
          : fileStream,
      );
    } finally {
      if (stream !== undefined && !stream.destroyed) {
        stream.destroy();
      }
      await selectedFile.handle.close().catch(() => {});
    }
  };
}

async function sendDirectoryListing(
  context: HttpContext,
  root: string,
  directoryPath: string,
  pathname: string,
  displayPath: string,
  dotfiles: "allow" | "ignore",
): Promise<boolean> {
  pathname = makeRootRelativePath(pathname);
  const entries = await readStaticDirectoryEntries(root, directoryPath);
  if (entries === undefined) {
    return false;
  }
  const visibleEntries = entries
    .filter((entry) => !entry.isSymbolicLink())
    .filter((entry) => entry.isDirectory() || entry.isFile())
    .filter((entry) => !entry.name.includes("\\"))
    .filter((entry) => dotfiles === "allow" || !entry.name.startsWith("."))
    .sort((left, right) => {
      const leftDirectory = left.isDirectory();
      const rightDirectory = right.isDirectory();
      if (leftDirectory !== rightDirectory) {
        return leftDirectory ? -1 : 1;
      }
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });
  const items = visibleEntries.map((entry) => {
    const isDirectory = entry.isDirectory();
    const name = entry.name.toWellFormed();
    const label = `${name}${isDirectory ? "/" : ""}`;
    const href = `${pathname}${encodeURIComponent(name)}${isDirectory ? "/" : ""}`;
    return `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></li>`;
  }).join("");
  const safePath = escapeHtml(displayPath);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Index of ${safePath}</title></head><body><main><h1>Index of ${safePath}</h1><ul>${items}</ul></main></body></html>`;
  context.header("cache-control", "no-store");
  context.header("content-security-policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  context.header("x-content-type-options", "nosniff");
  context.html(html);
  return true;
}

async function readStaticDirectoryEntries(root: string, directoryPath: string): Promise<Dirent[] | undefined> {
  let resolvedPath: string;
  try {
    resolvedPath = await staticFsCall(() => nodeRealpath(directoryPath));
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
  if (!isInside(root, resolvedPath)) {
    throw new HttpError(403, "Forbidden");
  }
  const pathInfo = await statIfExists(resolvedPath, true);
  if (pathInfo === undefined || !pathInfo.isDirectory()) {
    return undefined;
  }

  const descriptorPath = getDirectoryDescriptorPath();
  if (descriptorPath !== undefined) {
    let handle: FileHandle;
    try {
      handle = await staticFsCall(() => nodeOpen(resolvedPath, STATIC_READ_FLAGS));
    } catch (error) {
      if (isMissingPathError(error)) {
        return undefined;
      }
      throw error;
    }

    try {
      const openedInfo = await staticFsCall(() => handle.stat({ bigint: true }));
      if (!openedInfo.isDirectory() || !sameFileIdentity(pathInfo, openedInfo)) {
        throw new HttpError(403, "Forbidden");
      }
      if (!(await directoryPathMatches(root, directoryPath, openedInfo))) {
        return undefined;
      }

      let entries: Dirent[];
      try {
        entries = await staticFsCall(() => nodeReaddir(descriptorPath(handle.fd), { withFileTypes: true }));
      } catch (error) {
        if (!isMissingPathError(error)) {
          throw error;
        }
        const fallback = await readDirectoryHandle(root, resolvedPath, directoryPath, openedInfo);
        if (fallback === undefined) {
          return undefined;
        }
        entries = fallback;
      }

      if (!(await directoryPathMatches(root, directoryPath, openedInfo))) {
        return undefined;
      }
      return entries;
    } finally {
      await handle.close();
    }
  }

  return readDirectoryHandle(root, resolvedPath, directoryPath, pathInfo);
}

async function readDirectoryHandle(
  root: string,
  resolvedPath: string,
  directoryPath: string,
  expectedInfo: BigIntStats,
): Promise<Dirent[] | undefined> {
  let directory: Dir;
  try {
    directory = await staticFsCall(() => nodeOpendir(resolvedPath));
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }

  try {
    if (!(await directoryPathMatches(root, directoryPath, expectedInfo))) {
      return undefined;
    }
    const entries: Dirent[] = [];
    for (;;) {
      const entry = await staticFsCall(() => directory.read());
      if (entry === null) {
        break;
      }
      entries.push(entry);
    }
    if (!(await directoryPathMatches(root, directoryPath, expectedInfo))) {
      return undefined;
    }
    return entries;
  } finally {
    await directory.close().catch(() => {});
  }
}

async function directoryPathMatches(root: string, directoryPath: string, expectedInfo: BigIntStats): Promise<boolean> {
  let resolvedPath: string;
  try {
    resolvedPath = await staticFsCall(() => nodeRealpath(directoryPath));
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
    throw error;
  }
  if (!isInside(root, resolvedPath)) {
    throw new HttpError(403, "Forbidden");
  }
  const currentInfo = await statIfExists(resolvedPath, true);
  if (currentInfo === undefined) {
    return false;
  }
  if (!currentInfo.isDirectory() || !sameFileIdentity(expectedInfo, currentInfo)) {
    throw new HttpError(403, "Forbidden");
  }
  return true;
}

function sameFileIdentity(
  left: Pick<BigIntStats, "dev" | "ino">,
  right: Pick<BigIntStats, "dev" | "ino">,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function getDirectoryDescriptorPath(): ((fd: number) => string) | undefined {
  if (process.platform === "linux") {
    return (fd) => `/proc/self/fd/${fd}`;
  }
  if (process.platform !== "win32") {
    return (fd) => `/dev/fd/${fd}`;
  }
  return undefined;
}

function makeRootRelativePath(pathname: string): string {
  return pathname.replace(/^\/{2,}/, "/");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}

type ContentEncoding = "br" | "gzip";
type EncodingPreference = Readonly<{
  encodings: readonly ContentEncoding[];
  identityAllowed: boolean;
}>;
type PrecompressedVariant = Readonly<{
  path: string;
  handle: FileHandle;
  info: OpenStaticInfo;
  encoding: ContentEncoding;
}>;
type OpenStaticFile = Readonly<{
  path: string;
  handle: FileHandle;
  info: OpenStaticInfo;
}>;
type OpenStaticInfo = Readonly<{
  dev: bigint;
  ino: bigint;
  size: number;
  sizeBigInt: bigint;
  mtimeMs: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  isFile: boolean;
}>;
type ByteRange = Readonly<{ start: number; end: number }>;
type ParsedByteRange = Readonly<{ range: ByteRange }> | Readonly<{ unsatisfiable: true }>;

function negotiateAcceptEncoding(value: string | readonly string[] | undefined): EncodingPreference {
  if (value === undefined) {
    return { encodings: [], identityAllowed: true };
  }
  const header = (typeof value === "string" ? value : value.join(",")).trim();
  if (header.length === 0) {
    return { encodings: [], identityAllowed: true };
  }

  const qualities = new Map<string, number>();
  for (const item of header.split(",")) {
    const [rawName = "", ...parameters] = item.split(";");
    const name = rawName.trim().toLowerCase();
    if (name.length === 0) {
      continue;
    }
    let quality = 1;
    for (const parameter of parameters) {
      const separator = parameter.indexOf("=");
      const name = (separator < 0 ? parameter : parameter.slice(0, separator)).trim().toLowerCase();
      if (name !== "q") {
        continue;
      }
      quality = separator < 0 ? 0 : parseQuality(parameter.slice(separator + 1).trim());
      break;
    }
    qualities.set(name, quality);
  }

  const wildcardQuality = qualities.get("*");
  const identityQuality = qualities.get("identity") ?? (wildcardQuality === 0 ? 0 : 1);
  const encodingQuality = (encoding: ContentEncoding): number => qualities.get(encoding) ?? wildcardQuality ?? 0;
  const encodings = (["br", "gzip"] as const)
    .map((encoding) => ({ encoding, quality: encodingQuality(encoding) }))
    .filter(({ quality }) => quality > 0 && quality >= identityQuality)
    .sort((left, right) => right.quality - left.quality)
    .map(({ encoding }) => encoding);
  return { encodings, identityAllowed: identityQuality > 0 };
}

function parseQuality(value: string): number {
  if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value)) {
    return 0;
  }
  return Number(value);
}

async function findPrecompressedVariant(
  root: string,
  filePath: string,
  preferences: readonly ContentEncoding[],
): Promise<PrecompressedVariant | undefined> {
  for (const encoding of preferences) {
    const suffix = encoding === "br" ? ".br" : ".gz";
    try {
      const candidate = await staticFsCall(() => nodeRealpath(`${filePath}${suffix}`));
      if (!isInside(root, candidate)) {
        continue;
      }
      const candidateInfo = await statIfExists(candidate);
      if (candidateInfo === undefined || !candidateInfo.isFile()) {
        continue;
      }
      const openedFile = await openStaticFile(root, candidate);
      if (openedFile !== undefined) {
        return { ...openedFile, encoding };
      }
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
  return undefined;
}

async function openStaticFile(root: string, filePath: string): Promise<OpenStaticFile | undefined> {
  let handle: FileHandle;
  try {
    handle = await staticFsCall(() => nodeOpen(filePath, STATIC_READ_FLAGS));
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }

  let keepOpen = false;
  try {
    const bigintInfo = await staticFsCall(() => handle.stat({ bigint: true }));
    if (!bigintInfo.isFile()) {
      return undefined;
    }

    let resolvedPath: string;
    try {
      resolvedPath = await staticFsCall(() => nodeRealpath(filePath));
    } catch (error) {
      if (isMissingPathError(error)) {
        return undefined;
      }
      throw error;
    }
    if (!isInside(root, resolvedPath)) {
      throw new HttpError(403, "Forbidden");
    }

    const currentInfo = await statIfExists(resolvedPath, true);
    if (currentInfo === undefined) {
      return undefined;
    }
    if (
      !currentInfo.isFile()
      || !sameFileIdentity(bigintInfo, currentInfo)
    ) {
      throw new HttpError(403, "Forbidden");
    }

    const info: OpenStaticInfo = {
      dev: currentInfo.dev,
      ino: currentInfo.ino,
      size: Number(currentInfo.size),
      sizeBigInt: currentInfo.size,
      mtimeMs: Number(currentInfo.mtimeMs),
      mtimeNs: currentInfo.mtimeNs,
      ctimeNs: currentInfo.ctimeNs,
      isFile: true,
    };
    keepOpen = true;
    return { path: resolvedPath, handle, info };
  } finally {
    if (!keepOpen) {
      await handle.close().catch(() => {});
    }
  }
}

function appendVaryAcceptEncoding(context: HttpContext): void {
  const current = context.response.getHeader("vary");
  const values = Array.isArray(current) ? current.map(String) : current === undefined ? [] : [String(current)];
  const names = values.flatMap((value) => value.split(",").map((name) => name.trim().toLowerCase()));
  if (names.includes("*")) {
    return;
  }
  if (names.includes("accept-encoding")) {
    return;
  }
  context.header("vary", [...values, "Accept-Encoding"].filter((value) => value.length > 0).join(", "));
}

function parseByteRange(value: string, fileSize: number): ParsedByteRange | undefined {
  if (value.includes(",")) {
    return undefined;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (match === null) {
    return undefined;
  }
  const rawFirst = match[1] ?? "";
  const rawLast = match[2] ?? "";
  if (rawFirst.length === 0 && rawLast.length === 0) {
    return undefined;
  }
  if (fileSize === 0) {
    return { unsatisfiable: true };
  }

  const first = rawFirst.length === 0 ? "" : normalizeDecimalString(rawFirst);
  const last = rawLast.length === 0 ? "" : normalizeDecimalString(rawLast);
  const fileSizeDecimal = String(fileSize);
  const fileSizeBigInt = BigInt(fileSize);

  if (rawFirst.length === 0) {
    if (last === "0") {
      return { unsatisfiable: true };
    }
    const start = compareNormalizedDecimalStrings(last, fileSizeDecimal) >= 0
      ? 0n
      : fileSizeBigInt - BigInt(last);
    return { range: { start: Number(start), end: fileSize - 1 } };
  }

  if (
    compareNormalizedDecimalStrings(first, fileSizeDecimal) >= 0
    || (last.length > 0 && compareNormalizedDecimalStrings(last, first) < 0)
  ) {
    return { unsatisfiable: true };
  }
  const start = BigInt(first);
  const end = rawLast.length === 0 || compareNormalizedDecimalStrings(last, fileSizeDecimal) >= 0
    ? fileSizeBigInt - 1n
    : BigInt(last);
  return {
    range: {
      start: Number(start),
      end: Number(end),
    },
  };
}

function isPreconditionFailed(context: HttpContext, entityTag: string, modifiedAt: number): boolean {
  const ifMatch = context.headers["if-match"];
  if (ifMatch !== undefined) {
    return !ifMatchMatches(ifMatch, entityTag);
  }
  const ifUnmodifiedSince = context.headers["if-unmodified-since"];
  if (typeof ifUnmodifiedSince !== "string") {
    return false;
  }
  const since = parseHttpDate(ifUnmodifiedSince);
  return since !== undefined && Math.floor(modifiedAt / 1_000) * 1_000 > since;
}

function isNotModified(context: HttpContext, entityTag: string, modifiedAt: number): boolean {
  const ifNoneMatch = context.headers["if-none-match"];
  if (ifNoneMatch !== undefined) {
    return ifNoneMatchMatches(ifNoneMatch, entityTag);
  }
  const ifModifiedSince = context.headers["if-modified-since"];
  if (typeof ifModifiedSince !== "string") {
    return false;
  }
  const since = parseHttpDate(ifModifiedSince);
  return since !== undefined && Math.floor(modifiedAt / 1_000) * 1_000 <= since;
}

const IMF_FIXDATE_PATTERN = /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/;
const RFC850_DATE_PATTERN = /^(?<weekday>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/;
const ASCTIME_DATE_PATTERN = /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?<day>\d{2}| \d) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/;
const HTTP_MONTH_INDEX = new Map([
  ["Jan", 0], ["Feb", 1], ["Mar", 2], ["Apr", 3], ["May", 4], ["Jun", 5],
  ["Jul", 6], ["Aug", 7], ["Sep", 8], ["Oct", 9], ["Nov", 10], ["Dec", 11],
]);
const HTTP_WEEKDAY_INDEX = new Map([
  ["Sun", 0], ["Sunday", 0], ["Mon", 1], ["Monday", 1], ["Tue", 2], ["Tuesday", 2],
  ["Wed", 3], ["Wednesday", 3], ["Thu", 4], ["Thursday", 4], ["Fri", 5], ["Friday", 5],
  ["Sat", 6], ["Saturday", 6],
]);

function parseHttpDate(value: string): number | undefined {
  const dateValue = trimHttpWhitespace(value);
  const imfFixdate = IMF_FIXDATE_PATTERN.exec(dateValue);
  if (imfFixdate?.groups !== undefined) {
    return parseHttpDateParts(imfFixdate.groups, Number(imfFixdate.groups.year));
  }

  const rfc850Date = RFC850_DATE_PATTERN.exec(dateValue);
  if (rfc850Date?.groups !== undefined) {
    const yearSuffix = Number(rfc850Date.groups.year);
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    let year = Math.floor(currentYear / 100) * 100 + yearSuffix;
    if (isMoreThan50YearsAhead(rfc850Date.groups, year, now)) {
      year -= 100;
    }
    return parseHttpDateParts(rfc850Date.groups, year);
  }

  const asctimeDate = ASCTIME_DATE_PATTERN.exec(dateValue);
  if (asctimeDate?.groups !== undefined) {
    return parseHttpDateParts(asctimeDate.groups, Number(asctimeDate.groups.year));
  }
  return undefined;
}

function isMoreThan50YearsAhead(
  parts: Readonly<Record<string, string | undefined>>,
  year: number,
  now: Date,
): boolean {
  const yearDifference = year - now.getUTCFullYear();
  if (yearDifference !== 50) {
    return yearDifference > 50;
  }

  const timestampParts = [
    HTTP_MONTH_INDEX.get(parts.month ?? ""),
    Number(parts.day?.trim()),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  ];
  const cutoffParts = [
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    now.getUTCMinutes(),
    now.getUTCSeconds(),
  ];
  for (let index = 0; index < timestampParts.length; index += 1) {
    const timestampPart = timestampParts[index];
    const cutoffPart = cutoffParts[index];
    if (timestampPart !== cutoffPart) {
      return timestampPart !== undefined && cutoffPart !== undefined && timestampPart > cutoffPart;
    }
  }
  return false;
}

function parseHttpDateParts(
  parts: Readonly<Record<string, string | undefined>>,
  year: number,
): number | undefined {
  const month = HTTP_MONTH_INDEX.get(parts.month ?? "");
  const day = Number(parts.day?.trim());
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  if (
    month === undefined
    || !Number.isInteger(year)
    || !Number.isInteger(day)
    || day < 1
    || day > 31
    || !Number.isInteger(hour)
    || hour < 0
    || hour > 23
    || !Number.isInteger(minute)
    || minute < 0
    || minute > 59
    || !Number.isInteger(second)
    || second < 0
    || second > 60
    || (second === 60 && (hour !== 23 || minute !== 59))
  ) {
    return undefined;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, Math.min(second, 59), 0);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month
    || date.getUTCDate() !== day
    || HTTP_WEEKDAY_INDEX.get(parts.weekday ?? "") !== date.getUTCDay()
  ) {
    return undefined;
  }
  return date.getTime() + (second === 60 ? 1_000 : 0);
}

function ifNoneMatchMatches(value: string | readonly string[], entityTag: string): boolean {
  return entityTagListMatches(value, entityTag, true);
}

function ifMatchMatches(value: string | readonly string[], entityTag: string): boolean {
  return entityTagListMatches(value, entityTag, false);
}

function entityTagListMatches(
  value: string | readonly string[],
  entityTag: string,
  weakComparison: boolean,
): boolean {
  const header: string = typeof value === "string" ? value : value.join(",");
  if (trimHttpWhitespace(header) === "*") {
    return true;
  }

  let index = 0;
  let matches = false;
  while (index < header.length) {
    while (index < header.length && (header[index] === " " || header[index] === "\t" || header[index] === ",")) {
      index += 1;
    }
    if (index === header.length) {
      break;
    }

    const start = index;
    if (header.startsWith("W/", index)) {
      index += 2;
    }
    if (header[index] !== "\"") {
      return false;
    }
    index += 1;
    while (index < header.length && header[index] !== "\"") {
      const code = header.charCodeAt(index);
      if (code < 0x21 || code === 0x7f || code > 0xff) {
        return false;
      }
      index += 1;
    }
    if (index === header.length) {
      return false;
    }
    index += 1;
    const candidate = header.slice(start, index);
    matches ||= weakComparison
      ? weakTag(candidate) === weakTag(entityTag)
      : !candidate.startsWith("W/") && !entityTag.startsWith("W/") && candidate === entityTag;

    while (index < header.length && (header[index] === " " || header[index] === "\t")) {
      index += 1;
    }
    if (index < header.length && header[index] !== ",") {
      return false;
    }
    if (header[index] === ",") {
      index += 1;
    }
  }
  return matches;
}

function isRangeAllowed(context: HttpContext, entityTag: string): boolean {
  const ifRange = context.headers["if-range"];
  if (ifRange === undefined) {
    return true;
  }
  if (typeof ifRange !== "string") {
    return false;
  }
  const value = trimHttpWhitespace(ifRange);
  if (value.startsWith("\"") || value.startsWith("W/")) {
    return value === entityTag && !entityTag.startsWith("W/");
  }
  return false;
}

function trimHttpWhitespace(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

async function makeStrongEntityDigest(
  file: OpenStaticFile | PrecompressedVariant,
  signal: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, file.info.size)));
  let position = 0;
  while (position < file.info.size) {
    signal.throwIfAborted();
    const length = Math.min(buffer.byteLength, file.info.size - position);
    const { bytesRead } = await staticFsCall(() => file.handle.read(buffer, 0, length, position));
    signal.throwIfAborted();
    if (bytesRead === 0) {
      throw new Error("Static representation changed while its strong ETag was generated");
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  signal.throwIfAborted();
  return hash.digest("hex");
}

async function assertStrongEntityTagSnapshot(file: OpenStaticFile | PrecompressedVariant): Promise<void> {
  const currentInfo = await staticFsCall(() => file.handle.stat({ bigint: true }));
  if (
    !currentInfo.isFile()
    || currentInfo.dev !== file.info.dev
    || currentInfo.ino !== file.info.ino
    || currentInfo.size !== file.info.sizeBigInt
    || currentInfo.mtimeNs !== file.info.mtimeNs
    || currentInfo.ctimeNs !== file.info.ctimeNs
  ) {
    throw new Error("Static representation changed during strong ETag validation or streaming");
  }
}

async function* streamWithStableSnapshot(
  stream: ReadStream,
  file: OpenStaticFile | PrecompressedVariant,
): AsyncGenerator<Buffer> {
  try {
    for await (const chunk of stream) {
      await assertStrongEntityTagSnapshot(file);
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
  } finally {
    if (!stream.destroyed) {
      stream.destroy();
    }
  }
}

async function getStrongEntityTag(
  file: OpenStaticFile | PrecompressedVariant,
  signal: AbortSignal,
  cache: EntityTagCache | undefined,
): Promise<string> {
  signal.throwIfAborted();
  if (cache === undefined) return computeStrongEntityTag(file, signal);

  const key = strongEntityTagCacheKey(file);
  for (;;) {
    const cached = cache.get(key);
    if (cached === undefined) break;
    cache.delete(key);
    cache.set(key, cached);
    if (typeof cached === "string") return cached;

    // The first request owns the file handle. A cancelled waiter can close its
    // own handle immediately. If the owner stops, one remaining reader takes over.
    const waiter = Promise.withResolvers<string>();
    const abort = () => waiter.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void cached.result.then(waiter.resolve, waiter.reject);
    try {
      return await waiter.promise;
    } catch (error) {
      signal.throwIfAborted();
      if (!cached.owner.aborted) throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  const pending = { result: computeStrongEntityTag(file, signal), owner: signal };
  cache.set(key, pending);
  if (cache.size > MAX_STRONG_ENTITY_TAG_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  try {
    const tag = await pending.result;
    // A long-running read can finish after this entry was evicted and replaced.
    if (cache.get(key) === pending) cache.set(key, tag);
    return tag;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}

async function computeStrongEntityTag(
  file: OpenStaticFile | PrecompressedVariant,
  signal: AbortSignal,
): Promise<string> {
  await assertStrongEntityTagSnapshot(file);
  signal.throwIfAborted();
  const digestValue = await makeStrongEntityDigest(file, signal);
  signal.throwIfAborted();
  await assertStrongEntityTagSnapshot(file);
  signal.throwIfAborted();
  const encoding = "encoding" in file ? `${file.encoding}-` : "";
  return `"sha256-${encoding}${digestValue}"`;
}

function strongEntityTagCacheKey(file: OpenStaticFile | PrecompressedVariant): string {
  const { dev, ino, sizeBigInt, mtimeNs, ctimeNs } = file.info;
  const encoding = "encoding" in file ? file.encoding : "identity";
  return [file.path, encoding, dev, ino, sizeBigInt, mtimeNs, ctimeNs]
    .map(String)
    .join("\0");
}

function makeWeakEntityTag(info: OpenStaticInfo): string {
  return `W/"${info.sizeBigInt.toString(16)}-${info.mtimeNs.toString(16)}-${info.ctimeNs.toString(16)}-${info.dev.toString(16)}-${info.ino.toString(16)}"`;
}

function weakTag(value: string): string {
  return value.startsWith("W/") ? value.slice(2) : value;
}

function isInside(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === ""
    || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot));
}

function isMissingPathError(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function staticFsCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (
      error !== null
      && typeof error === "object"
      && "code" in error
      && (error.code === "EACCES" || error.code === "EPERM")
    ) {
      throw new HttpError(403, "Forbidden", { cause: error });
    }
    throw error;
  }
}

async function statIfExists(filePath: string): Promise<Stats | undefined>;
async function statIfExists(filePath: string, bigint: true): Promise<BigIntStats | undefined>;
async function statIfExists(filePath: string, bigint?: true): Promise<Stats | BigIntStats | undefined> {
  try {
    return bigint
      ? await staticFsCall(() => nodeStat(filePath, { bigint: true }))
      : await staticFsCall(() => nodeStat(filePath));
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
}
