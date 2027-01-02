import { compareNormalizedDecimalStrings, normalizeDecimalString } from "./validation.js";

export type ByteRange = Readonly<{ start: number; end: number }>;

type ParsedByteRange = Readonly<{ range: ByteRange }> | Readonly<{ unsatisfiable: true }>;

export function parseByteRange(value: string, fileSize: number): ParsedByteRange | undefined {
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

export const HTTP_MONTH_INDEX = new Map([
  ["Jan", 0], ["Feb", 1], ["Mar", 2], ["Apr", 3], ["May", 4], ["Jun", 5],
  ["Jul", 6], ["Aug", 7], ["Sep", 8], ["Oct", 9], ["Nov", 10], ["Dec", 11],
]);

const HTTP_WEEKDAY_INDEX = new Map([
  ["Sun", 0], ["Sunday", 0], ["Mon", 1], ["Monday", 1], ["Tue", 2], ["Tuesday", 2],
  ["Wed", 3], ["Wednesday", 3], ["Thu", 4], ["Thursday", 4], ["Fri", 5], ["Friday", 5],
  ["Sat", 6], ["Saturday", 6],
]);

export function parseHttpDateParts(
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

export function entityTagListMatches(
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

export function trimHttpWhitespace(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

function weakTag(value: string): string {
  return value.startsWith("W/") ? value.slice(2) : value;
}
