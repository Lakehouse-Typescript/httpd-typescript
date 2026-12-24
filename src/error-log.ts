// Default logs contain only standard error identifiers. Error messages and
// stacks can include request URLs, headers, or credentials from upstreams.
export function logHttpError(context: string, error: unknown): void {
  const name = error instanceof Error && /^(Error|TypeError|RangeError|SyntaxError|AbortError|HttpError)$/.test(error.name)
    ? error.name
    : "Error";
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  console.error("[httpd]", context, name, ...(typeof code === "string" && ["ECONNRESET", "EPIPE", "ETIMEDOUT", "EADDRINUSE", "EACCES", "ECONNREFUSED"].includes(code) ? [code] : []));
}
