import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  SUBACCOUNT_PERCENTAGE_CHARGE,
  DVA_FEE_CAP_KOBO,
  dvaFeeKobo,
  mainAccountShareKobo,
  schoolSettledKobo,
  grossUpDvaKobo,
  quoteCheckout,
  selectGateway,
} from "./gatewayMoney";

const NGN = (n: number) => Math.round(n * 100);

describe("Paystack DVA rates (1% capped at ₦300)", () => {
  it("charges 1% below ₦30,000 and caps at ₦300 at/above ₦30,000", () => {
    expect(dvaFeeKobo(0)).toBe(0);
    expect(dvaFeeKobo(NGN(1_000))).toBe(NGN(10));
    expect(dvaFeeKobo(NGN(10_000))).toBe(NGN(100));
    expect(dvaFeeKobo(NGN(29_999))).toBe(Math.ceil(0.01 * NGN(29_999)));
    expect(dvaFeeKobo(NGN(30_000))).toBe(DVA_FEE_CAP_KOBO);
    expect(dvaFeeKobo(NGN(500_000))).toBe(DVA_FEE_CAP_KOBO);
  });
});

describe("grossUpDvaKobo — school gets 100%, whole Naira, platform never loses money", () => {
  const sweep: number[] = [];
  for (let n = 1; n <= 3_000; n += 1) sweep.push(NGN(n));
  for (let n = 3_100; n <= 500_000; n += 500) sweep.push(NGN(n));
  sweep.push(NGN(1_000_000), NGN(5_000_000));

  it("returns 0 for non-positive base", () => {
    expect(grossUpDvaKobo(0)).toBe(0);
    expect(grossUpDvaKobo(-500)).toBe(0);
  });

  it("always produces a whole-Naira transfer total that settles >= baseKobo and is minimal", () => {
    for (const base of sweep) {
      const total = grossUpDvaKobo(base);
      expect(total % 100).toBe(0);
      expect(schoolSettledKobo(total)).toBeGreaterThanOrEqual(base);
      // One Naira less must NOT settle the full base fee — parent never overpays.
      expect(schoolSettledKobo(total - 100)).toBeLessThan(base);
    }
  });

  it("main account's 1.48% share ALWAYS covers Paystack's DVA fee (never negative)", () => {
    for (const base of sweep) {
      const total = grossUpDvaKobo(base);
      expect(mainAccountShareKobo(total)).toBeGreaterThanOrEqual(dvaFeeKobo(total));
    }
  });

  it("keeps parent surcharge at ~1.50%–1.52% for real school fees (₦2,500+)", () => {
    for (const baseNGN of [2_500, 5_000, 10_000, 25_000, 30_000, 50_000, 100_000, 500_000]) {
      const q = quoteCheckout(baseNGN);
      const pct = (q.chargeKobo / q.baseKobo) * 100;
      expect(pct).toBeGreaterThanOrEqual(1.5);
      expect(pct).toBeLessThanOrEqual(1.525);
    }
  });
});

describe("quoteCheckout — worked examples and accounting invariants", () => {
  it("uses 1.48% subaccount percentage_charge", () => {
    expect(SUBACCOUNT_PERCENTAGE_CHARGE).toBe(1.48);
  });

  it("matches hand-verified whole-Naira transfer totals", () => {
    expect(quoteCheckout(5_000)).toMatchObject({
      gateway: "paystack_dva",
      baseKobo: NGN(5_000),
      totalKobo: NGN(5_076),
      chargeKobo: NGN(76),
    });
    expect(quoteCheckout(10_000)).toMatchObject({
      baseKobo: NGN(10_000),
      totalKobo: NGN(10_151),
      chargeKobo: NGN(151),
    });
    expect(quoteCheckout(50_000)).toMatchObject({
      baseKobo: NGN(50_000),
      totalKobo: NGN(50_752),
      chargeKobo: NGN(752),
      processingFeeKobo: DVA_FEE_CAP_KOBO,
    });
    expect(quoteCheckout(100_000)).toMatchObject({
      baseKobo: NGN(100_000),
      totalKobo: NGN(101_503),
      chargeKobo: NGN(1_503),
      processingFeeKobo: DVA_FEE_CAP_KOBO,
    });
  });

  it("splits every kobo cleanly: school + platform + Paystack === total", () => {
    for (const fee of [100, 1_000, 5_000, 25_000, 50_000, 100_000, 300_000]) {
      const q = quoteCheckout(fee);
      expect(schoolSettledKobo(q.totalKobo) + q.platformKobo + q.processingFeeKobo).toBe(
        q.totalKobo
      );
      expect(q.baseKobo + q.chargeKobo).toBe(q.totalKobo);
    }
  });

  it("returns all zeros for zero base", () => {
    expect(quoteCheckout(0)).toEqual({
      gateway: "paystack_dva",
      baseKobo: 0,
      chargeKobo: 0,
      platformKobo: 0,
      targetKobo: 0,
      totalKobo: 0,
      processingFeeKobo: 0,
    });
  });
});

describe("selectGateway", () => {
  it("routes everything to paystack_dva", () => {
    for (const fee of [NGN(500), NGN(50_000), NGN(500_000)]) {
      expect(selectGateway(fee)).toBe("paystack_dva");
    }
  });
});

describe("the Deno mirror stays in sync", () => {
  const stripHeader = (s: string) => s.replace(/^(\/\/.*\n|\s*\n)+/, "").trim();

  it("has identical logic to src/lib/gatewayMoney.ts", () => {
    const root = resolve(__dirname, "../..");
    const web = readFileSync(resolve(root, "src/lib/gatewayMoney.ts"), "utf8");
    const deno = readFileSync(resolve(root, "supabase/functions/_shared/gatewayMoney.ts"), "utf8");
    expect(stripHeader(deno)).toBe(stripHeader(web));
  });
});
