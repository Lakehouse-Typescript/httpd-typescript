import type { HttpContext } from "./context.js";
import { HttpError } from "./errors.js";
import type { HttpHandler, HttpMethod, HttpMiddleware, RouteParams } from "./types.js";

type Route = Readonly<{
  method: string;
  matcher: RegExp;
  parameterNames: readonly string[];
  handler: HttpHandler;
}>;

type PathMatch = Readonly<{
  route: Route;
  params: Readonly<Record<string, string>>;
}>;

type RouteMiddleware = HttpMiddleware & Readonly<{ literalPath: string | undefined }>;

type IndexedValue<T> = Readonly<{ index: number; value: T }>;

class RouteIndex<T> {
  #literals = new Map<string, IndexedValue<T>[]>();
  #patterns: IndexedValue<T>[] = [];
  #size = 0;

  get size(): number {
    return this.#size;
  }

  add(literalPath: string | undefined, value: T): void {
    const entry = { index: this.#size++, value };
    if (literalPath === undefined) {
      this.#patterns.push(entry);
      return;
    }
    const entries = this.#literals.get(literalPath);
    if (entries === undefined) {
      this.#literals.set(literalPath, [entry]);
    } else {
      entries.push(entry);
    }
  }

  *candidates(pathname: string, limit = this.#size): Generator<T> {
    const key = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    const literals = this.#literals.get(key) ?? [];
    let literalIndex = 0;
    let patternIndex = 0;
    // Merge in registration order so parameter routes keep their precedence.
    for (;;) {
      const literal = literals[literalIndex];
      const pattern = this.#patterns[patternIndex];
      const entry = literal !== undefined && (pattern === undefined || literal.index < pattern.index)
        ? literal
        : pattern;
      if (entry === undefined || entry.index >= limit) {
        return;
      }
      if (entry === literal) {
        literalIndex += 1;
      } else {
        patternIndex += 1;
      }
      yield entry.value;
    }
  }
}

export class RouteMiddlewareGroup {
  #routes = new RouteIndex<RouteMiddleware>();

  add(middleware: RouteMiddleware): void {
    this.#routes.add(middleware.literalPath, middleware);
  }

  snapshot(): HttpMiddleware {
    // Requests retain the registration boundary captured with their middleware list.
    const limit = this.#routes.size;
    return async (context, next) => {
      if (context.isOptionsStar) {
        await next();
        return;
      }
      const candidates = this.#routes.candidates(normalizePathname(context.url.pathname), limit);
      const advance = async (): Promise<void> => {
        const candidate = candidates.next();
        if (candidate.done) {
          await next();
        } else {
          await candidate.value(context, advance);
        }
      };
      await advance();
    };
  }
}

const invokedRouteHandlers = new WeakSet<HttpContext>();

export function wasRouteHandlerInvoked(context: HttpContext): boolean {
  return invokedRouteHandlers.has(context);
}

const METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RECOGNIZED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "CONNECT", "OPTIONS", "TRACE"]);

export class HttpRouter {
  #routes: Route[] = [];
  #routeIndex = new RouteIndex<Route>();
  #routeVersion = 0;
  #normalizedPathnames = new WeakMap<HttpContext, Readonly<{ pathname: string; normalized: string }>>();
  #optionsMethodsCollected = new WeakMap<HttpContext, { routeVersion: number; pathname: string }>();
  #explicitHeadRouteMatches = new WeakMap<HttpContext, {
    routeVersion: number;
    pathname: string;
    matches: boolean;
  }>();

  get serverAllowMethods(): readonly string[] {
    return this.#allowedMethods(this.#routes);
  }

  recognizesMethod(method: string): boolean {
    return RECOGNIZED_METHODS.has(method)
      || this.#routes.some((route) => route.method === method);
  }

  add<Path extends string>(method: HttpMethod, path: Path, handler: HttpHandler<RouteParams<Path>>): RouteMiddleware {
    if (typeof method !== "string" || (method !== "*" && !METHOD_TOKEN.test(method))) {
      throw new TypeError("route method must be a valid HTTP token or *");
    }
    if (method === "CONNECT") {
      throw new TypeError("CONNECT tunnel requests are handled by the listener and cannot be registered as routes");
    }
    if (typeof handler !== "function") {
      throw new TypeError("route handler must be a function");
    }
    const compiled = compilePath(path);
    const route: Route = {
      method: method === "*" ? "*" : method,
      matcher: compiled.matcher,
      parameterNames: compiled.parameterNames,
      handler: handler as unknown as HttpHandler,
    };
    this.#routes.push(route);
    this.#routeIndex.add(compiled.literalPath, route);
    this.#routeVersion += 1;
    const middleware: HttpMiddleware = async (context, next) => {
      if (context.isOptionsStar) {
        await next();
        return;
      }
      const params = this.#matchRoute(route, context);
      const requestMethod = context.method;
      if (params !== undefined && requestMethod === "OPTIONS") {
        const pathname = context.url.pathname;
        const cachedMethods = this.#optionsMethodsCollected.get(context);
        if (cachedMethods?.routeVersion !== this.#routeVersion || cachedMethods.pathname !== pathname) {
          const matches = this.#matchPath(context);
          context.includeResourceMethods(this.#allowedMethods(matches.map((match) => match.route)));
          this.#optionsMethodsCollected.set(context, { routeVersion: this.#routeVersion, pathname });
        }
      }
      let explicitHeadMatch = false;
      if (params !== undefined && requestMethod === "HEAD" && route.method === "*") {
        const pathname = context.url.pathname;
        const cachedMatch = this.#explicitHeadRouteMatches.get(context);
        if (cachedMatch?.routeVersion === this.#routeVersion && cachedMatch.pathname === pathname) {
          explicitHeadMatch = cachedMatch.matches;
        } else {
          explicitHeadMatch = this.#routes.some((candidate) =>
            candidate.method === "HEAD" && this.#matchRoute(candidate, context) !== undefined
          );
          this.#explicitHeadRouteMatches.set(context, {
            routeVersion: this.#routeVersion,
            pathname,
            matches: explicitHeadMatch,
          });
        }
      }
      if (
        params === undefined
        || explicitHeadMatch
        || (
          route.method !== "*"
          && route.method !== requestMethod
        )
      ) {
        await next();
        return;
      }
      context.params = params;
      invokedRouteHandlers.add(context);
      await handler(context as unknown as HttpContext<RouteParams<Path>>);
    };
    return Object.assign(middleware, { literalPath: compiled.literalPath });
  }

  async dispatch(context: HttpContext): Promise<void> {
    const method = context.method;
    if (!this.recognizesMethod(method)) {
      context.header("cache-control", "no-store").json({ error: "Not Implemented" }, 501);
      return;
    }

    const matches = this.#matchPath(context);
    if (method === "OPTIONS") {
      context.includeResourceMethods(this.#allowedMethods(matches.map((match) => match.route)));
    }
    if (matches.length === 0) {
      if (context.resourceAllowMethods.length > 0) {
        const allow = this.#allowHeader([], context.resourceAllowMethods);
        if (method === "OPTIONS") {
          context.header("allow", allow).status(204).end();
          return;
        }
        context.header("cache-control", "no-store").header("allow", allow).json({ error: "Method Not Allowed" }, 405);
        return;
      }
      context.header("cache-control", "no-store").json({ error: "Not Found" }, 404);
      return;
    }

    const allow = this.#allowHeader(
      matches.map((match) => match.route),
      context.resourceAllowMethods,
    );

    const explicitMatch = matches.find((candidate) => candidate.route.method === method)
      ?? matches.find((candidate) => candidate.route.method === "*");
    if (explicitMatch !== undefined) {
      context.params = explicitMatch.params;
      invokedRouteHandlers.add(context);
      await explicitMatch.route.handler(context);
      return;
    }

    if (method === "OPTIONS") {
      context.header("allow", allow).status(204).end();
      return;
    }

    const match = method === "HEAD" ? matches.find((candidate) => candidate.route.method === "GET") : undefined;
    if (match !== undefined) {
      context.params = match.params;
      invokedRouteHandlers.add(context);
      await match.route.handler(context);
      return;
    }

    context.header("cache-control", "no-store").header("allow", allow).json({ error: "Method Not Allowed" }, 405);
  }

  #matchPath(context: HttpContext): PathMatch[] {
    const matches: PathMatch[] = [];
    if (this.#routes.length === 0) {
      return matches;
    }
    for (const route of this.#routeIndex.candidates(this.#normalizedPathname(context))) {
      const params = this.#matchRoute(route, context);
      if (params !== undefined) {
        matches.push({ route, params });
      }
    }
    return matches;
  }

  #allowHeader(routes: readonly Route[], additionalMethods: readonly string[] = []): string {
    const allowedMethods = new Set(this.#allowedMethods(routes));
    for (const method of additionalMethods) {
      if (method !== "CONNECT") {
        allowedMethods.add(method);
      }
    }
    return [...allowedMethods].sort().join(", ");
  }

  #allowedMethods(routes: readonly Route[]): string[] {
    const allowedMethods = new Set(
      routes.map((route) => route.method).filter((method) => method !== "*" && method !== "CONNECT"),
    );
    if (routes.some((route) => route.method === "*")) {
      for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
        allowedMethods.add(method);
      }
    }
    if (allowedMethods.has("GET")) {
      allowedMethods.add("HEAD");
    }
    allowedMethods.add("OPTIONS");
    return [...allowedMethods].sort();
  }

  #matchRoute(route: Route, context: HttpContext): Readonly<Record<string, string>> | undefined {
    const normalized = this.#normalizedPathname(context);
    const result = route.matcher.exec(normalized);
    if (result === null) {
      return undefined;
    }
    const params: Record<string, string> = Object.create(null) as Record<string, string>;
    try {
      route.parameterNames.forEach((name, index) => {
        const value = result[index + 1];
        if (value !== undefined) {
          params[name] = decodeURIComponent(value);
        }
      });
    } catch {
      throw new HttpError(400, "Malformed percent escape in request path");
    }
    return Object.freeze(params);
  }

  #normalizedPathname(context: HttpContext): string {
    const pathname = context.url.pathname;
    const cached = this.#normalizedPathnames.get(context);
    if (cached?.pathname === pathname) {
      return cached.normalized;
    }
    const normalized = normalizePathname(pathname);
    this.#normalizedPathnames.set(context, { pathname, normalized });
    return normalized;
  }
}

function normalizePathname(pathname: string): string {
  try {
    return pathname.split("/").map((segment) => encodeURIComponent(decodeURIComponent(segment))).join("/");
  } catch {
    throw new HttpError(400, "Malformed percent escape in request path");
  }
}

function compilePath(path: string): Readonly<{
  matcher: RegExp;
  parameterNames: readonly string[];
  literalPath: string | undefined;
}> {
  if (typeof path !== "string") {
    throw new TypeError("route path must be a string");
  }
  if (!path.startsWith("/") || path.includes("//") || path.includes("?") || path.includes("#")) {
    throw new TypeError(`Route path must start with / and contain no repeated slash, query, or fragment: ${path}`);
  }

  const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  if (normalized === "/") {
    return { matcher: /^\/$/, parameterNames: [], literalPath: "/" };
  }

  const parameterNames: string[] = [];
  const segments = normalized.slice(1).split("/");
  const pattern = segments.map((segment, index) => {
    if (segment === "*") {
      if (index !== segments.length - 1) {
        throw new TypeError("A wildcard route segment must be the final segment");
      }
      if (parameterNames.includes("wildcard")) {
        throw new TypeError("Duplicate route parameter name: wildcard");
      }
      parameterNames.push("wildcard");
      return "(.*)";
    }
    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new TypeError(`Invalid route parameter name: ${name}`);
      }
      if (parameterNames.includes(name)) {
        throw new TypeError(`Duplicate route parameter name: ${name}`);
      }
      parameterNames.push(name);
      return "([^/]+)";
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new TypeError(`Invalid percent escape in route path: ${path}`);
    }
    if (decoded === "." || decoded === "..") {
      throw new TypeError(`Route path must not contain dot segments: ${path}`);
    }
    return escapeRegExp(encodeURIComponent(decoded));
  }).join("/");

  return {
    matcher: new RegExp(`^/${pattern}/?$`),
    parameterNames,
    literalPath: parameterNames.length === 0 ? normalizePathname(normalized) : undefined,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
