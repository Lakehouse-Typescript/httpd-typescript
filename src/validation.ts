const FORBIDDEN_HOSTNAME_CHARACTERS = /[\u0000-\u0020\u007f/\\?#]/;

export function hasForbiddenHostnameCharacters(value: string): boolean {
  return FORBIDDEN_HOSTNAME_CHARACTERS.test(value);
}

export function normalizeDecimalString(value: string): string {
  return value.replace(/^0+/, "") || "0";
}

export function compareNormalizedDecimalStrings(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length < right.length ? -1 : 1;
  }
  return left === right ? 0 : left < right ? -1 : 1;
}

export const MAX_TIMEOUT_MS = 2_147_483_647;

export function validateTimeoutMs(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`${name} must be an integer between 0 and ${MAX_TIMEOUT_MS}`);
  }
}
