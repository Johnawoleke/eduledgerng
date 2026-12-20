import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizePhone } from "./phone";

describe("normalizePhone", () => {
  it("normalises Nigerian local 11-digit numbers", () => {
    expect(normalizePhone("08012345678")).toBe("+2348012345678");
    expect(normalizePhone("0801 234 5678")).toBe("+2348012345678");
    expect(normalizePhone("0903-555-1212")).toBe("+2349035551212");
  });

  it("normalises 10-digit Nigerian numbers missing the leading zero", () => {
    expect(normalizePhone("8012345678")).toBe("+2348012345678");
    expect(normalizePhone("7012345678")).toBe("+2347012345678");
  });

  it("normalises 234-prefixed and +2340-typo numbers", () => {
    expect(normalizePhone("2348012345678")).toBe("+2348012345678");
    expect(normalizePhone("+2348012345678")).toBe("+2348012345678");
    expect(normalizePhone("+234 0801 234 5678")).toBe("+2348012345678");
  });

  it("accepts international E.164 numbers for diaspora parents", () => {
    expect(normalizePhone("+447911123456")).toBe("+447911123456");
    expect(normalizePhone("+1 415 555 2671")).toBe("+14155552671");
  });

  it("rejects empty, non-string, and malformed inputs", () => {
    expect(normalizePhone("")).toBeNull();
    expect(normalizePhone("   ")).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone("12345")).toBeNull();
    expect(normalizePhone("not a phone")).toBeNull();
  });
});

describe("the Deno mirror stays in sync", () => {
  const stripHeader = (s: string) => s.replace(/^(\/\/.*\n|\s*\n)+/, "").trim();

  it("has identical logic to src/lib/phone.ts", () => {
    const root = resolve(__dirname, "../..");
    const web = readFileSync(resolve(root, "src/lib/phone.ts"), "utf8");
    const deno = readFileSync(resolve(root, "supabase/functions/_shared/phone.ts"), "utf8");
    expect(stripHeader(deno)).toBe(stripHeader(web));
  });
});
