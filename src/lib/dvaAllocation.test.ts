import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { allocateDvaTransfer, type UnpaidCharge, type PendingIntent } from "./dvaAllocation";
import { quoteCheckout } from "./gatewayMoney";

const NGN = (n: number) => Math.round(n * 100);

const charges: UnpaidCharge[] = [
  {
    feeId: "fee-old",
    name: "Last Term Tuition",
    owingNGN: 20_000,
    sessionId: "s-1",
    termId: "t-1",
    periodSortKey: "2025/2026|01",
  },
  {
    feeId: "fee-tuition",
    name: "Tuition",
    owingNGN: 50_000,
    sessionId: "s-2",
    termId: "t-2",
    periodSortKey: "2026/2027|01",
  },
  {
    feeId: "fee-pta",
    name: "PTA Levy",
    owingNGN: 5_000,
    sessionId: "s-2",
    termId: "t-2",
    periodSortKey: "2026/2027|01",
  },
];

describe("allocateDvaTransfer", () => {
  it("settles the exact pending intent when the parent sends the quoted whole-Naira total", () => {
    const quote = quoteCheckout(50_000); // ₦50,752
    const pending: PendingIntent = {
      id: "pend-1",
      expectedTotalKobo: quote.totalKobo,
      items: [{ feeId: "fee-tuition", name: "Tuition", amount: 50_000 }],
      sessionId: "s-2",
      termId: "t-2",
    };

    const res = allocateDvaTransfer(quote.totalKobo, [pending], charges);
    expect(res.matchedPendingId).toBe("pend-1");
    expect(res.creditedNGN).toBe(50_000);
    expect(res.items).toEqual([{ feeId: "fee-tuition", name: "Tuition", amount: 50_000 }]);
    expect(res.sessionId).toBe("s-2");
    expect(res.termId).toBe("t-2");
    expect(res.unallocatedNGN).toBe(0);
  });

  it("still matches the pending intent if the parent rounds up by a few Naira (≤₦10)", () => {
    const quote = quoteCheckout(50_000); // ₦50,752
    const pending: PendingIntent = {
      id: "pend-1",
      expectedTotalKobo: quote.totalKobo,
      items: [{ feeId: "fee-tuition", name: "Tuition", amount: 50_000 }],
      sessionId: "s-2",
      termId: "t-2",
    };

    // Parent typed ₦50,760 instead of ₦50,752
    const res = allocateDvaTransfer(NGN(50_760), [pending], charges);
    expect(res.matchedPendingId).toBe("pend-1");
    expect(res.creditedNGN).toBe(50_000);
  });

  it("credits exact school net share (98.52%) on a partial transfer, prioritizing selected fees", () => {
    const pending: PendingIntent = {
      id: "pend-1",
      expectedTotalKobo: quoteCheckout(50_000).totalKobo,
      items: [{ feeId: "fee-tuition", name: "Tuition", amount: 50_000 }],
      sessionId: "s-2",
      termId: "t-2",
    };

    // Parent only transferred ₦25,000 today -> school nets ₦24,630
    const first = allocateDvaTransfer(NGN(25_000), [pending], charges);
    expect(first.matchedPendingId).toBe("pend-1");
    expect(first.creditedNGN).toBe(24_630);
    expect(first.items).toEqual([{ feeId: "fee-tuition", name: "Tuition", amount: 24_630 }]);

    // Next day, parent sends the remaining ₦25,752 directly (no pending intent)
    const remainingCharges: UnpaidCharge[] = [
      { ...charges[1], owingNGN: 50_000 - 24_630 }, // ₦25,370 remaining
    ];
    const second = allocateDvaTransfer(NGN(25_752), [], remainingCharges);
    expect(second.matchedPendingId).toBeNull();
    expect(second.creditedNGN).toBe(25_370);
    expect(second.unallocatedNGN).toBe(0);
    expect(first.creditedNGN + second.creditedNGN).toBe(50_000);
  });

  it("clears oldest terms first on an unplanned direct bank transfer", () => {
    const totalQuote = quoteCheckout(75_000); // clears 20k + 50k + 5k exactly
    const res = allocateDvaTransfer(totalQuote.totalKobo, [], charges);
    expect(res.matchedPendingId).toBeNull();
    expect(res.items.map((i) => i.feeId)).toEqual(["fee-old", "fee-pta", "fee-tuition"]);
    expect(res.creditedNGN).toBe(75_000);
    expect(res.unallocatedNGN).toBe(0);
  });

  it("records explicit Unallocated Credit when a transfer exceeds every unpaid fee by >₦1", () => {
    const res = allocateDvaTransfer(NGN(100_000), [], [charges[2]]); // only ₦5,000 owed
    expect(res.items[0]).toEqual({ feeId: "fee-pta", name: "PTA Levy", amount: 5_000 });
    expect(res.items[1].name).toBe("Unallocated Credit");
    expect(res.unallocatedNGN).toBeGreaterThan(90_000);
    expect(res.creditedNGN).toBe(98_520);
  });

  it("returns empty allocation for non-positive amounts", () => {
    expect(allocateDvaTransfer(0, [], charges).creditedNGN).toBe(0);
    expect(allocateDvaTransfer(-100, [], charges).creditedNGN).toBe(0);
  });
});

describe("the Deno mirror stays in sync", () => {
  const stripHeader = (s: string) =>
    s
      .replace(/^(\/\/.*\n|\s*\n)+/, "")
      .replace(/from "\.\/gatewayMoney\.ts"/g, 'from "./gatewayMoney"')
      .trim();

  it("has identical logic to src/lib/dvaAllocation.ts", () => {
    const root = resolve(__dirname, "../..");
    const web = readFileSync(resolve(root, "src/lib/dvaAllocation.ts"), "utf8");
    const deno = readFileSync(resolve(root, "supabase/functions/_shared/dvaAllocation.ts"), "utf8");
    expect(stripHeader(deno)).toBe(stripHeader(web));
  });
});
