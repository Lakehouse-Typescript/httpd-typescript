export type HttpErrorOptions = ErrorOptions & Readonly<{
  exposeMessage?: boolean;
}>;

export class HttpError extends Error {
  readonly statusCode: number;
  readonly exposeMessage: boolean;

  constructor(statusCode: number, message: string, options?: HttpErrorOptions) {
    super(message, options);
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599) {
      throw new RangeError("HttpError statusCode must be between 400 and 599");
    }
    if (options?.exposeMessage !== undefined && typeof options.exposeMessage !== "boolean") {
      throw new TypeError("HttpError exposeMessage must be a boolean");
    }
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.exposeMessage = options?.exposeMessage ?? statusCode < 500;
  }
}
