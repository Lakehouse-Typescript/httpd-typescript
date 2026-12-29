import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, unlinkSync } from "node:fs";
import fs from "node:fs";
import { mkdtemp, mkdir, open as openFileHandle, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HttpApplication, serveStatic } from "../dist/index.js";
import { closeApp, listen, request, text } from "./helpers.mjs";

async function makeRoot(t) {
  const root = await mkdtemp(join(tmpdir(), "httpd-static-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function startStatic(t, root, options = {}, middleware) {
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  if (middleware !== undefined) app.use(middleware);
  app.use(serveStatic(root, { ...options, etagMode: options.etagMode ?? "weak" }));
  const server = await listen(app);
  return { app, port: server.address().port };
}

function middlewareContext(pathname, method = "GET", headersSent = false) {
  const headers = new Map();
  const context = {
    url: { pathname, search: "" },
    method,
    signal: new AbortController().signal,
    isOptionsStar: false,
    response: {
      headersSent,
      statusCode: 200,
      getHeader: (name) => headers.get(name),
      setHeader: (name, value) => headers.set(name, value),
      removeHeader: (name) => headers.delete(name),
    },
    headers: {},
    status(statusCode) { this.response.statusCode = statusCode; return this; },
    header(name, value) { headers.set(name, value); return this; },
    text(body, statusCode) {
      if (statusCode !== undefined) this.status(statusCode);
      this.body = body;
    },
    html(body) { this.body = body; },
    end() { this.ended = true; },
    redirect(location, statusCode) { this.location = location; this.status(statusCode); },
    includeServerMethods() {},
    includeResourceMethods() {},
  };
  return context;
}

test("static serving returns files, HEAD metadata, redirects, and conditional responses", async (t) => {
  const root = await makeRoot(t);
  await mkdir(join(root, "folder"));
  await writeFile(join(root, "index.html"), "home");
  await writeFile(join(root, "folder", "index.html"), "inside");
  await writeFile(join(root, "asset.txt"), "0123456789");
  const { port } = await startStatic(t, root);

  const home = await request(port, { path: "/" });
  assert.equal(text(home), "home");
  assert.equal(home.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(home.headers["cache-control"], "public, max-age=0, must-revalidate");
  assert.equal(home.headers["x-content-type-options"], "nosniff");
  assert.match(home.headers.vary, /Accept-Encoding/i);

  const head = await request(port, { path: "/asset.txt", method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers["content-length"], "10");
  assert.match(head.headers.etag, /^W\//);
  assert.ok(head.headers["last-modified"]);

  const directoryRedirect = await request(port, { path: "/folder?x=1" });
  assert.equal(directoryRedirect.status, 308);
  assert.equal(directoryRedirect.headers.location, "/folder/?x=1");
  assert.equal(text(await request(port, { path: "/folder/" })), "inside");

  const tag = head.headers.etag;
  const notModified = await request(port, { path: "/asset.txt", headers: { "if-none-match": tag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers["content-length"], undefined);
  const modifiedSince = await request(port, {
    path: "/asset.txt",
    headers: { "if-modified-since": new Date(Date.now() + 10_000).toUTCString() },
  });
  assert.equal(modifiedSince.status, 304);
  const precondition = await request(port, { path: "/asset.txt", headers: { "if-match": '"no-match"' } });
  assert.equal(precondition.status, 412);
  assert.equal(precondition.headers["cache-control"], "no-store");
  const unmodified = await request(port, {
    path: "/asset.txt",
    headers: { "if-unmodified-since": "Thu, 01 Jan 1970 00:00:00 GMT" },
  });
  assert.equal(unmodified.status, 412);
  const wildcardMatch = await request(port, { path: "/asset.txt", headers: { "if-match": "*" } });
  assert.equal(wildcardMatch.status, 200);
  const invalidDate = await request(port, { path: "/asset.txt", headers: { "if-modified-since": "not a date" } });
  assert.equal(invalidDate.status, 200);
});

test("static middleware recovers from a missing root and composes with prior middleware", async (t) => {
  const parent = await makeRoot(t);
  const root = join(parent, "created-later");
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.use((context, next) => {
    if (context.url.pathname === "/headers-sent") context.response.writeHead(200, { "x-earlier": "yes" });
    return next();
  });
  app.use(serveStatic(root));
  const server = await listen(app);
  const port = server.address().port;

  const missingRoot = await request(port, { path: "/later.txt" });
  assert.equal(missingRoot.status, 500);
  const nonRetrieval = await request(port, { path: "/later.txt", method: "POST" });
  assert.equal(nonRetrieval.status, 404);
  await mkdir(root);
  await writeFile(join(root, "later.txt"), "available");
  assert.equal(text(await request(port, { path: "/later.txt" })), "available");
  const alreadyStarted = await request(port, { path: "/headers-sent" });
  assert.equal(alreadyStarted.status, 200);
  assert.equal(alreadyStarted.headers["x-earlier"], "yes");
  assert.deepEqual(JSON.parse(text(alreadyStarted)), { error: "Not Found" });
  const optionsStar = await request(port, { path: "*", method: "OPTIONS" });
  assert.equal(optionsStar.status, 204);
  assert.match(optionsStar.headers.allow, /GET/);
});

test("static middleware validates direct URL contexts and passes through non-retrieval errors", async (t) => {
  const parent = await makeRoot(t);
  const root = join(parent, "root");
  await mkdir(root);
  const middleware = serveStatic(root);

  let nextCalls = 0;
  const sentHeaders = middlewareContext("/sent", "GET", true);
  await middleware(sentHeaders, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);

  const malformed = middlewareContext("/%");
  await middleware(malformed, async () => { nextCalls += 1; });
  assert.equal(malformed.response.statusCode, 400);
  assert.equal(malformed.body, "Malformed URL path");

  const malformedPost = middlewareContext("/bad\\path", "POST");
  await middleware(malformedPost, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 2);

  const traversal = middlewareContext("/../../outside.txt");
  await serveStatic(root, { dotfiles: "allow" })(traversal, async () => { nextCalls += 1; });
  assert.equal(traversal.response.statusCode, 403);
  assert.equal(traversal.body, "Forbidden");

  const missingRoot = serveStatic(join(parent, "missing"));
  const missingPost = middlewareContext("/file", "POST");
  await missingRoot(missingPost, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 3);
});

test("static listing and open operations tolerate paths disappearing during lookup", async (t) => {
  const parent = await makeRoot(t);
  const listingRoot = join(parent, "listing-root");
  const directory = join(listingRoot, "docs");
  await mkdir(directory, { recursive: true });
  const listingContext = middlewareContext("/docs/");
  let pathnameReads = 0;
  Object.defineProperty(listingContext.url, "pathname", {
    get() {
      pathnameReads += 1;
      if (pathnameReads === 3) rmSync(directory, { recursive: true, force: true });
      return "/docs/";
    },
  });
  let nextCalls = 0;
  await serveStatic(listingRoot, { directoryListing: true })(listingContext, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);

  const openRoot = join(parent, "open-root");
  await mkdir(openRoot);
  const filePath = join(openRoot, "disappearing.txt");
  await writeFile(filePath, "data");
  const openContext = middlewareContext("/disappearing.txt");
  Object.defineProperty(openContext, "headers", {
    get() {
      unlinkSync(filePath);
      return {};
    },
  });
  await serveStatic(openRoot, { precompressed: false })(openContext, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 2);
});

test("static serving closes non-file opens and ignores malformed conditional headers", async (t) => {
  const root = await makeRoot(t);
  const changingFile = join(root, "changing.txt");
  await writeFile(changingFile, "file");
  const changingContext = middlewareContext("/changing.txt");
  let replaced = false;
  Object.defineProperty(changingContext, "headers", {
    get() {
      if (!replaced) {
        unlinkSync(changingFile);
        mkdirSync(changingFile);
        replaced = true;
      }
      return {};
    },
  });
  let nextCalls = 0;
  await serveStatic(root, { precompressed: false })(changingContext, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);

  const tagFile = join(root, "tag.txt");
  await writeFile(tagFile, "tag");
  const malformedTag = middlewareContext("/tag.txt", "HEAD");
  malformedTag.headers = { "if-none-match": '"invalid\u0001tag"' };
  await serveStatic(root, { precompressed: false })(malformedTag, async () => { nextCalls += 1; });
  assert.equal(malformedTag.ended, true);

  const emptyFile = join(root, "empty.txt");
  await writeFile(emptyFile, "");
  const arrayIfRange = middlewareContext("/empty.txt", "GET");
  arrayIfRange.headers = { range: "bytes=0-0", "if-range": ['"tag"'] };
  await serveStatic(root, { precompressed: false })(arrayIfRange, async () => { nextCalls += 1; });
  assert.equal(arrayIfRange.ended, true);
});

test("static serving closes handles when metadata reads fail", async (t) => {
  const root = await makeRoot(t);
  const filePath = join(root, "unreadable-metadata.txt");
  await writeFile(filePath, "data");
  const handle = await openFileHandle(filePath, "r");
  const handlePrototype = Object.getPrototypeOf(handle);
  await handle.close();
  t.mock.method(handlePrototype, "stat", async () => { throw new Error("metadata read failed"); });

  const context = middlewareContext("/unreadable-metadata.txt");
  await assert.rejects(
    serveStatic(root, { precompressed: false })(context, async () => {}),
    /metadata read failed/,
  );
});

test("static serving handles missing and failed stats after path resolution", async (t) => {
  const root = await makeRoot(t);
  const filePath = join(root, "vanishing.txt");
  await writeFile(filePath, "present on disk");
  let nextCalls = 0;
  const next = async () => { nextCalls += 1; };
  const withStatError = (target, code) => {
    const original = fs.promises.stat;
    fs.promises.stat = async (path, ...args) => {
      if (String(path) === target) {
        const error = new Error(`${code} while reading ${target}`);
        error.code = code;
        throw error;
      }
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    return () => {
      fs.promises.stat = original;
      syncBuiltinESMExports();
    };
  };

  let restore = withStatError(filePath, "ENOENT");
  try {
    await serveStatic(root, { precompressed: false })(middlewareContext("/vanishing.txt"), next);
  } finally {
    restore();
  }
  assert.equal(nextCalls, 1);

  restore = withStatError(filePath, "EIO");
  try {
    await assert.rejects(
      serveStatic(root, { precompressed: false })(middlewareContext("/vanishing.txt"), next),
      /EIO while reading/,
    );
  } finally {
    restore();
  }

  restore = withStatError(filePath, "EIO");
  try {
    await serveStatic(root, { precompressed: false })(middlewareContext("/vanishing.txt", "POST"), next);
  } finally {
    restore();
  }
  assert.equal(nextCalls, 2);

  const directory = join(root, "docs");
  await mkdir(directory);
  const indexPath = join(directory, "index.html");
  await writeFile(indexPath, "index");
  restore = withStatError(indexPath, "ENOENT");
  try {
    const listing = middlewareContext("/docs/");
    await serveStatic(root, { precompressed: false, directoryListing: true })(listing, next);
    assert.match(listing.body, /Index of \/docs\//);
  } finally {
    restore();
  }

  restore = withStatError(indexPath, "ENOENT");
  try {
    await serveStatic(root, { precompressed: false, directoryListing: true })(middlewareContext("/docs/", "POST"), next);
  } finally {
    restore();
  }
  assert.equal(nextCalls, 3);

  restore = withStatError(indexPath, "EIO");
  try {
    await serveStatic(root, { precompressed: false })(middlewareContext("/docs/", "POST"), next);
  } finally {
    restore();
  }
  assert.equal(nextCalls, 4);

  restore = withStatError(indexPath, "EIO");
  try {
    await assert.rejects(
      serveStatic(root, { precompressed: false })(middlewareContext("/docs/"), next),
      /EIO while reading/,
    );
  } finally {
    restore();
  }
});

test("default static ETags, Vary metadata, and encoded control paths are handled", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "asset.txt"), "asset");
  const app = new HttpApplication({ onError: () => {} });
  closeApp(t, app);
  app.use((context, next) => {
    if (context.url.pathname === "/star.txt") context.header("vary", "*");
    if (context.url.pathname === "/existing.txt") context.header("vary", "Accept-Encoding");
    return next();
  });
  await writeFile(join(root, "star.txt"), "star");
  await writeFile(join(root, "existing.txt"), "existing");
  app.use(serveStatic(root));
  const server = await listen(app);
  const port = server.address().port;

  const star = await request(port, { path: "/star.txt" });
  assert.equal(star.headers.vary, "*");
  assert.match(star.headers.etag, /^\"sha256-/);
  assert.equal((await request(port, { path: "/star.txt", headers: { "if-match": star.headers.etag } })).status, 200);
  const partial = await request(port, {
    path: "/star.txt",
    headers: { range: "bytes=0-0", "if-range": star.headers.etag },
  });
  assert.equal(partial.status, 206);
  assert.equal(text(partial), "s");
  const existing = await request(port, { path: "/existing.txt" });
  assert.equal(existing.headers.vary, "Accept-Encoding");
  const nul = await request(port, { path: "/%00secret" });
  assert.equal(nul.status, 400);
});

test("single byte ranges, If-Range validators, and range failures are handled", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "range.txt"), "0123456789");
  const { port } = await startStatic(t, root);
  const full = await request(port, { path: "/range.txt" });

  const partial = await request(port, { path: "/range.txt", headers: { range: "bytes=2-4" } });
  assert.equal(partial.status, 206);
  assert.equal(text(partial), "234");
  assert.equal(partial.headers["content-range"], "bytes 2-4/10");
  const suffix = await request(port, { path: "/range.txt", headers: { range: "bytes=-3" } });
  assert.equal(text(suffix), "789");
  const openEnded = await request(port, { path: "/range.txt", headers: { range: "bytes=8-" } });
  assert.equal(text(openEnded), "89");
  const unsatisfiable = await request(port, { path: "/range.txt", headers: { range: "bytes=20-" } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers["content-range"], "bytes */10");
  assert.equal(unsatisfiable.headers["cache-control"], "no-store");
  const multiple = await request(port, { path: "/range.txt", headers: { range: "bytes=0-1,4-5" } });
  assert.equal(multiple.status, 200);
  const malformed = await request(port, { path: "/range.txt", headers: { range: "items=0-1" } });
  assert.equal(malformed.status, 200);
  const weakIfRange = await request(port, {
    path: "/range.txt",
    headers: { range: "bytes=0-1", "if-range": full.headers.etag },
  });
  assert.equal(weakIfRange.status, 200);
  const dateIfRange = await request(port, {
    path: "/range.txt",
    headers: { range: "bytes=0-1", "if-range": full.headers["last-modified"] },
  });
  assert.equal(dateIfRange.status, 200);
  assert.equal(text(dateIfRange), "0123456789");
  const lastModifiedDate = new Date(full.headers["last-modified"]);
  const asctimeIfRange = [
    ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][lastModifiedDate.getUTCDay()],
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][lastModifiedDate.getUTCMonth()],
    String(lastModifiedDate.getUTCDate()).padStart(2, " "),
    `${String(lastModifiedDate.getUTCHours()).padStart(2, "0")}:${String(lastModifiedDate.getUTCMinutes()).padStart(2, "0")}:${String(lastModifiedDate.getUTCSeconds()).padStart(2, "0")}`,
    String(lastModifiedDate.getUTCFullYear()),
  ].join(" ");
  const obsoleteDateIfRange = await request(port, {
    path: "/range.txt",
    headers: { range: "bytes=0-1", "if-range": asctimeIfRange },
  });
  assert.equal(obsoleteDateIfRange.status, 200);
  assert.equal(text(obsoleteDateIfRange), "0123456789");
  const staleIfRange = await request(port, {
    path: "/range.txt",
    headers: { range: "bytes=0-1", "if-range": "Thu, 01 Jan 1970 00:00:00 GMT" },
  });
  assert.equal(staleIfRange.status, 200);
  assert.equal((await request(port, { path: "/range.txt", headers: { range: "bytes=-" } })).status, 200);
  assert.equal((await request(port, { path: "/range.txt", headers: { range: "bytes=-0" } })).status, 416);
  const clamped = await request(port, { path: "/range.txt", headers: { range: "bytes=8-999" } });
  assert.equal(text(clamped), "89");
  const head = await request(port, { path: "/range.txt", method: "HEAD", headers: { range: "bytes=0-1" } });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
});

test("precompressed variants negotiate encoding and obey identity quality", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "doc.txt"), "plain");
  await writeFile(join(root, "doc.txt.br"), "brotli");
  await writeFile(join(root, "doc.txt.gz"), "gzip");
  const { port } = await startStatic(t, root);

  const brotli = await request(port, { path: "/doc.txt", headers: { "accept-encoding": "br, gzip;q=0.5" } });
  assert.equal(text(brotli), "brotli");
  assert.equal(brotli.headers["content-encoding"], "br");
  assert.equal(brotli.headers["content-length"], "6");
  const gzip = await request(port, { path: "/doc.txt", headers: { "accept-encoding": "gzip" } });
  assert.equal(text(gzip), "gzip");
  assert.equal(gzip.headers["content-encoding"], "gzip");
  const identity = await request(port, { path: "/doc.txt", headers: { "accept-encoding": "br;q=0, gzip;q=0" } });
  assert.equal(text(identity), "plain");
  const selected = await request(port, { path: "/doc.txt", headers: { "accept-encoding": "*;q=1" } });
  assert.equal(selected.headers["content-encoding"], "br");
  const qualified = await request(port, {
    path: "/doc.txt",
    headers: { "accept-encoding": ", ,gzip;q=0.8;level=1, br;q=0.4, identity;q=0.2" },
  });
  assert.equal(qualified.headers["content-encoding"], "gzip");
  const empty = await request(port, { path: "/doc.txt", headers: { "accept-encoding": "  " } });
  assert.equal(text(empty), "plain");
  const unknownParameter = await request(port, {
    path: "/doc.txt",
    headers: { "accept-encoding": "gzip;level=1;q=0.7, identity;q=0.2" },
  });
  assert.equal(unknownParameter.headers["content-encoding"], "gzip");

  const { port: identityPort } = await startStatic(t, root, { precompressed: false });
  const unacceptable = await request(identityPort, { path: "/doc.txt", headers: { "accept-encoding": "identity;q=0" } });
  assert.equal(unacceptable.status, 406);
  const invalidQuality = await request(identityPort, { path: "/doc.txt", headers: { "accept-encoding": "identity;q=2" } });
  assert.equal(invalidQuality.status, 406);

  const plainRoot = await makeRoot(t);
  await writeFile(join(plainRoot, "plain.txt"), "plain");
  const { port: plainPort } = await startStatic(t, plainRoot);
  const missingSidecars = await request(plainPort, {
    path: "/plain.txt",
    headers: { "accept-encoding": "br, gzip" },
  });
  assert.equal(text(missingSidecars), "plain");
});

test("directory listings are escaped, sorted, and method-aware", async (t) => {
  const root = await makeRoot(t);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "z&file.txt"), "z");
  await writeFile(join(root, "docs", "<a>.txt"), "a");
  await writeFile(join(root, "docs", ".hidden"), "hidden");
  await writeFile(join(root, "docs", "index.html"), "index");
  await rm(join(root, "docs", "index.html"));
  await mkdir(join(root, "docs", "adir"));
  await symlink(join(root, "docs", "z&file.txt"), join(root, "docs", "linked.txt"));
  const { port } = await startStatic(t, root, { directoryListing: true });

  const listing = await request(port, { path: "/docs/" });
  assert.equal(listing.status, 200);
  assert.match(text(listing), /Index of \/docs\//);
  assert.match(text(listing), /%3Ca%3E\.txt/);
  assert.match(text(listing), /z&amp;file\.txt/);
  assert.doesNotMatch(text(listing), /\.hidden/);
  assert.doesNotMatch(text(listing), /linked\.txt/);
  assert.match(listing.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(listing.headers["cache-control"], "no-store");

  const head = await request(port, { path: "/docs/", method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  const options = await request(port, { path: "/docs/", method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.match(options.headers.allow, /GET/);
  const post = await request(port, { path: "/docs/", method: "POST" });
  assert.equal(post.status, 405);
  assert.match(post.headers.allow, /HEAD/);

  const { port: hiddenPort } = await startStatic(t, root, { directoryListing: true, dotfiles: "allow" });
  const hidden = await request(hiddenPort, { path: "/docs/.hidden" });
  assert.equal(text(hidden), "hidden");
});

test("static middleware handles hidden paths, forbidden symlinks, absent files, and resource methods", async (t) => {
  const root = await makeRoot(t);
  const outside = join(root, "..", "outside-static-secret.txt");
  await writeFile(outside, "outside");
  t.after(() => rm(outside, { force: true }));
  await writeFile(join(root, "visible.txt"), "visible");
  await mkdir(join(root, "empty"));
  await mkdir(join(root, "invalid-index"));
  await mkdir(join(root, "invalid-index", "index.html"));
  const indexOutside = join(root, "..", `outside-index-${Date.now()}.html`);
  await writeFile(indexOutside, "outside index");
  t.after(() => rm(indexOutside, { force: true }));
  await mkdir(join(root, "linked-directory"));
  await symlink(indexOutside, join(root, "linked-directory", "index.html"));
  await symlink(join(root, "loop.txt"), join(root, "loop.txt"));
  await writeFile(join(root, ".secret"), "secret");
  await symlink(outside, join(root, "escape.txt"));
  const { port } = await startStatic(t, root);

  assert.equal((await request(port, { path: "/.secret" })).status, 404);
  assert.equal((await request(port, { path: "/escape.txt" })).status, 403);
  assert.equal((await request(port, { path: "/absent" })).status, 404);
  assert.equal((await request(port, { path: "/empty/" })).status, 404);
  assert.equal((await request(port, { path: "/linked-directory/" })).status, 403);
  assert.equal((await request(port, { path: "/invalid-index/" })).status, 404);
  assert.equal((await request(port, { path: "/loop.txt" })).status, 500);
  assert.equal((await request(port, { path: "/loop.txt", method: "POST" })).status, 404);
  assert.equal(text(await request(port, { path: "/visible.txt" })), "visible");
  const post = await request(port, { path: "/visible.txt", method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers["cache-control"], "no-store");
  assert.match(post.headers.allow, /GET/);
  const options = await request(port, { path: "/visible.txt", method: "OPTIONS" });
  assert.equal(options.status, 204);
  assert.match(options.headers.allow, /OPTIONS/);
  const badEscape = await request(port, { path: "/bad%2F%5Cname" });
  assert.equal(badEscape.status, 400);

  const rootWithDotfile = await startStatic(t, root, { dotfiles: "allow" });
  assert.equal(text(await request(rootWithDotfile.port, { path: "/.secret" })), "secret");
});

test("static file opens recheck root containment after path resolution", async (t) => {
  const root = await makeRoot(t);
  const inside = join(root, "content");
  const savedInside = join(root, "content-saved");
  const outside = join(root, "..", `outside-static-race-${Date.now()}`);
  await Promise.all([mkdir(inside), mkdir(outside)]);
  await writeFile(join(inside, "secret.txt"), "inside");
  await writeFile(join(outside, "secret.txt"), "outside secret");
  await symlink(inside, join(root, "swap"));
  await symlink(inside, join(root, "internal"));
  t.after(() => rm(outside, { recursive: true, force: true }));

  const original = fs.promises.realpath;
  let swapped = false;
  fs.promises.realpath = async (path, ...args) => {
    const result = await original(path, ...args);
    if (!swapped && String(path) === join(root, "swap", "secret.txt")) {
      await fs.promises.rename(inside, savedInside);
      await symlink(outside, inside);
      swapped = true;
    }
    return result;
  };
  syncBuiltinESMExports();
  try {
    const { port } = await startStatic(t, root, { precompressed: false });
    const internal = await request(port, { path: "/internal/secret.txt" });
    assert.equal(internal.status, 200);
    assert.equal(text(internal), "inside");
    const response = await request(port, { path: "/swap/secret.txt" });
    assert.equal(swapped, true);
    assert.equal(response.status, 403);
    assert.notEqual(text(response), "outside secret");
  } finally {
    fs.promises.realpath = original;
    syncBuiltinESMExports();
  }
});

test("static middleware validates configuration and custom cache policies", async (t) => {
  assert.throws(() => serveStatic(""), /rootDirectory/);
  assert.throws(() => serveStatic(".", null), /options must be an object/);
  assert.throws(() => serveStatic(".", { indexFile: "../secret" }), /file name inside/);
  assert.throws(() => serveStatic(".", { indexFile: "sub/index.html" }), /file name inside/);
  assert.throws(() => serveStatic(".", { maxAgeSeconds: -1 }), /maxAgeSeconds/);
  assert.throws(() => serveStatic(".", { cacheControl: "" }), /cacheControl/);
  assert.throws(() => serveStatic(".", { cacheControl: "bad\r\nheader" }), /Invalid character in header content/);
  assert.throws(() => serveStatic(".", { etagMode: "invalid" }), /etagMode/);
  assert.throws(() => serveStatic(".", { dotfiles: "invalid" }), /dotfiles/);
  assert.throws(() => serveStatic(".", { precompressed: "yes" }), /precompressed/);
  assert.throws(() => serveStatic(".", { directoryListing: 1 }), /directoryListing/);

  const root = await makeRoot(t);
  await writeFile(join(root, "private.txt"), "private");
  const { port } = await startStatic(t, root, { maxAgeSeconds: 60, cacheControl: "private, no-store" });
  const response = await request(port, { path: "/private.txt" });
  assert.equal(response.headers["cache-control"], "private, no-store");
});

test("static file metadata supports date validators and weak entity tag comparisons", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "dates.txt"), "date");
  const fixed = new Date("2020-01-02T03:04:05.000Z");
  await utimes(join(root, "dates.txt"), fixed, fixed);
  const { port } = await startStatic(t, root);
  const full = await request(port, { path: "/dates.txt" });

  const since = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Thu, 02 Jan 2020 03:04:05 GMT" },
  });
  assert.equal(since.status, 304);
  const noneMatch = await request(port, { path: "/dates.txt", headers: { "if-none-match": `W/${full.headers.etag.slice(2)}` } });
  assert.equal(noneMatch.status, 304);
  const ifMatch = await request(port, { path: "/dates.txt", headers: { "if-match": full.headers.etag } });
  assert.equal(ifMatch.status, 412);
  const ifMatchWeakIgnored = await request(port, {
    path: "/dates.txt",
    headers: { "if-match": `W/${full.headers.etag.slice(2)}`, "if-unmodified-since": "Thu, 01 Jan 1970 00:00:00 GMT" },
  });
  assert.equal(ifMatchWeakIgnored.status, 412);
  const ifNoneArray = await request(port, { path: "/dates.txt", headers: { "if-none-match": ["\"other\"", full.headers.etag] } });
  assert.equal(ifNoneArray.status, 304);
  const ifRangeWrongDate = await request(port, {
    path: "/dates.txt",
    headers: { range: "bytes=0-0", "if-range": "Wed, 01 Jan 2020 03:04:05 GMT" },
  });
  assert.equal(ifRangeWrongDate.status, 200);

  const listMatch = await request(port, {
    path: "/dates.txt",
    headers: { "if-none-match": `"old", ${full.headers.etag}` },
  });
  assert.equal(listMatch.status, 304);
  const malformedTag = await request(port, { path: "/dates.txt", headers: { "if-none-match": '"old" trailing' } });
  assert.equal(malformedTag.status, 200);
  assert.equal((await request(port, { path: "/dates.txt", headers: { "if-none-match": "  , , " } })).status, 200);
  assert.equal((await request(port, { path: "/dates.txt", headers: { "if-none-match": "unquoted" } })).status, 200);
  assert.equal((await request(port, { path: "/dates.txt", headers: { "if-none-match": '"unclosed' } })).status, 200);
  const rfc850Date = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Thursday, 02-Jan-20 03:04:05 GMT" },
  });
  assert.equal(rfc850Date.status, 304);
  const oldRfc850Date = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Sunday, 06-Nov-94 08:49:37 GMT" },
  });
  assert.equal(oldRfc850Date.status, 200);
  const asctimeDate = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Thu Jan  2 03:04:05 2020" },
  });
  assert.equal(asctimeDate.status, 304);
  const invalidCalendarDate = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Mon, 31 Feb 2020 03:04:05 GMT" },
  });
  assert.equal(invalidCalendarDate.status, 200);
  const invalidTime = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Thu, 02 Jan 2020 25:04:05 GMT" },
  });
  assert.equal(invalidTime.status, 200);
  const leapSecond = await request(port, {
    path: "/dates.txt",
    headers: { "if-modified-since": "Thu, 02 Jan 2020 23:58:60 GMT" },
  });
  assert.equal(leapSecond.status, 200);
});

test("strong ETags support If-Match, If-Range, and selected compressed representations", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "strong.txt"), "0123456789");
  await writeFile(join(root, "strong.txt.br"), "compressed");
  const { port } = await startStatic(t, root, { etagMode: "sha256" });

  const full = await request(port, { path: "/strong.txt", headers: { "accept-encoding": "identity" } });
  const strongTag = `"sha256-${createHash("sha256").update("0123456789").digest("hex")}"`;
  assert.equal(full.headers.etag, strongTag);
  assert.equal((await request(port, { path: "/strong.txt", headers: { "if-match": strongTag } })).status, 200);
  assert.equal((await request(port, { path: "/strong.txt", headers: { "if-match": '"different"' } })).status, 412);
  const partial = await request(port, {
    path: "/strong.txt",
    headers: { range: "bytes=2-4", "if-range": strongTag, "accept-encoding": "identity" },
  });
  assert.equal(partial.status, 206);
  assert.equal(text(partial), "234");
  const fullRangeFallback = await request(port, {
    path: "/strong.txt",
    headers: { range: "bytes=2-4", "if-range": '"different"', "accept-encoding": "identity" },
  });
  assert.equal(fullRangeFallback.status, 200);
  assert.equal(text(fullRangeFallback), "0123456789");

  const compressed = await request(port, { path: "/strong.txt", headers: { "accept-encoding": "br" } });
  const compressedTag = `"sha256-br-${createHash("sha256").update("compressed").digest("hex")}"`;
  assert.equal(compressed.headers.etag, compressedTag);
  assert.equal(compressed.headers["content-encoding"], "br");
});

test("strong ETag generation reports a file that shrinks while hashing", async (t) => {
  const root = await makeRoot(t);
  const filePath = join(root, "changing.txt");
  await writeFile(filePath, "present on disk");
  const handle = await openFileHandle(filePath, "r");
  const handlePrototype = Object.getPrototypeOf(handle);
  await handle.close();
  const missing = t.mock.method(handlePrototype, "read", async function readMissingBytes(buffer) {
    return { bytesRead: 0, buffer };
  });

  const { port } = await startStatic(t, root, { etagMode: "sha256" });
  const response = await request(port, { path: "/changing.txt" });
  assert.equal(response.status, 500);
  assert.equal(response.headers["cache-control"], "no-store");
  missing.mock.restore();
  assert.equal(text(await request(port, { path: "/changing.txt" })), "present on disk");
});

test("parallel range and validation requests read a cold representation once for the ETag", async (t) => {
  const root = await makeRoot(t);
  const path = join(root, "receipt.json");
  const bytes = Buffer.from(JSON.stringify({ id: "9007199254740993", note: "x".repeat(256 * 1024) }));
  const tag = `"sha256-${createHash("sha256").update(bytes).digest("hex")}"`;
  await writeFile(path, bytes);
  const handle = await openFileHandle(path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  let readBytes = 0;
  t.mock.method(prototype, "read", async function (...args) {
    const result = await read.apply(this, args);
    readBytes += result.bytesRead;
    return result;
  });
  const { port } = await startStatic(t, root, { etagMode: "sha256" });
  const [head, unchanged, ...parts] = await Promise.all([
    request(port, { method: "HEAD", path: "/receipt.json" }),
    request(port, { method: "HEAD", path: "/receipt.json", headers: { "if-none-match": tag } }),
    ...[0, 16, 32].map((start) => request(port, {
      path: "/receipt.json?currency=EUR",
      headers: { range: `bytes=${start}-${start + 15}`, "if-range": tag },
    })),
  ]);
  assert.equal(head.status, 200);
  assert.equal(unchanged.status, 304);
  assert.equal(head.headers.etag, tag);
  for (const [index, part] of parts.entries()) {
    assert.equal(part.status, 206);
    assert.equal(part.headers.etag, tag);
    assert.deepEqual(part.body, bytes.subarray(index * 16, index * 16 + 16));
  }
  // File streams may use the same read method for the three requested slices.
  assert.ok(readBytes >= bytes.length && readBytes <= bytes.length + 48, String(readBytes));
});

test("a cancelled ETag waiter leaves independently and a live request takes over from a cancelled reader", async (t) => {
  const root = await makeRoot(t);
  const path = join(root, "receipt.json");
  await writeFile(path, "receipt");
  const handle = await openFileHandle(path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(resume.resolve);
  const reads = t.mock.method(prototype, "read", async function (...args) {
    reading.resolve();
    await resume.promise;
    return read.apply(this, args);
  });
  const serve = serveStatic(root, { precompressed: false });
  function start() {
    const context = middlewareContext("/receipt.json", "HEAD");
    const controller = new AbortController();
    context.signal = controller.signal;
    const waiting = Promise.withResolvers();
    const add = context.signal.addEventListener;
    t.mock.method(context.signal, "addEventListener", function (...args) {
      if (args[0] === "abort") waiting.resolve();
      return add.apply(this, args);
    });
    return { context, controller, waiting: waiting.promise, done: serve(context, assert.fail) };
  }
  const owner = start();
  await reading.promise;
  const leaving = start();
  const staying = start();
  await Promise.all([leaving.waiting, staying.waiting]);
  leaving.controller.abort();
  await assert.rejects(leaving.done, { name: "AbortError" });
  owner.controller.abort();
  resume.resolve();
  await assert.rejects(owner.done, { name: "AbortError" });
  await staying.done;
  const tag = staying.context.response.getHeader("etag");
  assert.equal(tag, `"sha256-${createHash("sha256").update("receipt").digest("hex")}"`);
  await start().done;
  assert.equal(reads.mock.callCount(), 2);
});

test("strong ETags reuse unchanged files and refresh after replacement", async (t) => {
  const root = await makeRoot(t);
  const path = join(root, "cached.txt");
  await writeFile(path, "first");
  const handle = await openFileHandle(path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  const reads = t.mock.method(prototype, "read", function (...args) {
    return read.apply(this, args);
  });
  const { port } = await startStatic(t, root, { etagMode: "sha256" });
  const first = await request(port, { path: "/cached.txt", method: "HEAD" });
  const count = reads.mock.callCount();
  assert.ok(count > 0);
  const second = await request(port, { path: "/cached.txt", method: "HEAD" });
  assert.equal(second.headers.etag, first.headers.etag);
  assert.equal(reads.mock.callCount(), count);
  await writeFile(join(root, "replacement.txt"), "other");
  const { rename } = await import("node:fs/promises");
  await rename(join(root, "replacement.txt"), path);
  const replaced = await request(port, { path: "/cached.txt", method: "HEAD" });
  assert.notEqual(replaced.headers.etag, first.headers.etag);
  assert.ok(reads.mock.callCount() > count);

  const uncached = await startStatic(t, root, { etagMode: "sha256", cacheStrongEtags: false });
  const before = reads.mock.callCount();
  await request(uncached.port, { path: "/cached.txt", method: "HEAD" });
  const after = reads.mock.callCount();
  await request(uncached.port, { path: "/cached.txt", method: "HEAD" });
  assert.ok(after > before && reads.mock.callCount() > after);
});

test("strong ETags and ranges stay correct across large streamed files", async (t) => {
  const root = await makeRoot(t);
  const contents = Buffer.alloc(700_000);
  for (let index = 0; index < contents.length; index += 1) contents[index] = index % 251;
  await writeFile(join(root, "large.bin"), contents);
  const { port } = await startStatic(t, root, { etagMode: "sha256" });
  const full = await request(port, { path: "/large.bin" });
  const tag = `"sha256-${createHash("sha256").update(contents).digest("hex")}"`;
  assert.equal(full.headers.etag, tag);
  assert.deepEqual(full.body, contents);
  const partial = await request(port, {
    path: "/large.bin",
    headers: { range: "bytes=250000-520000", "if-range": tag },
  });
  assert.equal(partial.status, 206);
  assert.deepEqual(partial.body, contents.subarray(250000, 520001));
});

test("empty static files and precompressed sidecar fallback are handled", async (t) => {
  const root = await makeRoot(t);
  await writeFile(join(root, "empty.txt"), "");
  await writeFile(join(root, "fallback.txt"), "fallback");
  await mkdir(join(root, "fallback.txt.br"));
  await writeFile(join(root, "broken.txt"), "broken");
  await symlink(join(root, "missing-sidecar"), join(root, "broken.txt.br"));
  const { port } = await startStatic(t, root);

  const empty = await request(port, { path: "/empty.txt", headers: { range: "bytes=0-0" } });
  assert.equal(empty.status, 416);
  assert.equal(empty.headers["content-range"], "bytes */0");
  const fallback = await request(port, { path: "/fallback.txt", headers: { "accept-encoding": "br" } });
  assert.equal(text(fallback), "fallback");
  const broken = await request(port, { path: "/broken.txt", headers: { "accept-encoding": "br" } });
  assert.equal(text(broken), "broken");
});
