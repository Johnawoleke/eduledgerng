// Pure allocation logic for incoming Paystack DVA transfers.
//
// Mirrored for Deno at supabase/functions/_shared/dvaAllocation.ts; the two
// must stay identical below their headers (asserted by dvaAllocation.test.ts).
//
// Unlike Paystack Checkout (which rejects wrong-amount transfers), a Dedicated
// Virtual Account ACCEPTS any bank transfer the parent sends — exact, rounded,
// partial, or an unplanned transfer straight from their bank app next term.
// This module turns any settled DVA transfer into deterministic fee credits
// without ever over-crediting money the school did not receive.

import { schoolSettledKobo } from "./gatewayMoney";

export interface UnpaidCharge {
  feeId: string;
  name: string;
  owingNGN: number;
  sessionId: string | null;
  termId: string | null;
  /** Lexicographic period key so older terms clear first, e.g. "2025/2026|01". */
  periodSortKey: string;
}

export interface PendingItem {
  feeId: string | null;
  name: string;
  amount: number;
}

export interface PendingIntent {
  id: string;
  expectedTotalKobo: number;
  items: PendingItem[];
  sessionId: string | null;
  termId: string | null;
}

export interface AllocationResult {
  matchedPendingId: string | null;
  items: PendingItem[];
  creditedNGN: number;
  sessionId: string | null;
  termId: string | null;
  unallocatedNGN: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Decide which pending row (if any) and which fee items an incoming DVA
 * transfer of `amountPaidKobo` settles.
 */
export const allocateDvaTransfer = (
  amountPaidKobo: number,
  pendingIntents: PendingIntent[],
  unpaidCharges: UnpaidCharge[]
): AllocationResult => {
  if (!Number.isFinite(amountPaidKobo) || amountPaidKobo <= 0) {
    return {
      matchedPendingId: null,
      items: [],
      creditedNGN: 0,
      sessionId: null,
      termId: null,
      unallocatedNGN: 0,
    };
  }

  const chargeById = new Map(unpaidCharges.map((c) => [c.feeId, c]));

  // 1. Exact / near-exact match to an open pending intent (0..₦10 above quote,
  //    covering exact transfers and small bank-app rounding up).
  const exactPending = pendingIntents.find(
    (p) =>
      p.expectedTotalKobo > 0 &&
      amountPaidKobo >= p.expectedTotalKobo &&
      amountPaidKobo <= p.expectedTotalKobo + 1_000
  );

  if (exactPending && exactPending.items.length > 0) {
    // Verify each pending item is still owed (a concurrent transfer may have
    // cleared part of it already).
    const validItems: PendingItem[] = [];
    const periods = new Set<string>();
    let firstPeriod: { sessionId: string | null; termId: string | null } | null = null;

    for (const item of exactPending.items) {
      const charge = item.feeId ? chargeById.get(item.feeId) : undefined;
      if (!charge || charge.owingNGN <= 0) continue;
      const take = round2(Math.min(item.amount, charge.owingNGN));
      if (take <= 0) continue;
      validItems.push({ feeId: charge.feeId, name: charge.name, amount: take });
      periods.add(`${charge.sessionId ?? ""}|${charge.termId ?? ""}`);
      if (!firstPeriod) firstPeriod = { sessionId: charge.sessionId, termId: charge.termId };
    }

    const expectedSum = round2(exactPending.items.reduce((s, i) => s + Math.max(i.amount, 0), 0));
    const validSum = round2(validItems.reduce((s, i) => s + i.amount, 0));

    // If every selected item is still fully owed, credit the exact intent.
    if (validItems.length > 0 && Math.abs(validSum - expectedSum) < 0.01) {
      const single = periods.size === 1 ? firstPeriod : null;
      return {
        matchedPendingId: exactPending.id,
        items: validItems,
        creditedNGN: validSum,
        sessionId: single ? single.sessionId : exactPending.sessionId,
        termId: single ? single.termId : exactPending.termId,
        unallocatedNGN: 0,
      };
    }
  }

  // 2. Partial transfer, larger transfer, or direct bank-app transfer with no
  //    matching intent: credit the exact school net share (98.52% of gross).
  const latestPending = pendingIntents[0] ?? null;
  let remainingKobo = schoolSettledKobo(amountPaidKobo);

  // Order unpaid charges: items the parent recently selected first (if any),
  // then remaining unpaid charges oldest period first.
  const prioritisedIds = new Set<string>();
  const ordered: UnpaidCharge[] = [];
  if (latestPending) {
    for (const item of latestPending.items) {
      if (!item.feeId || prioritisedIds.has(item.feeId)) continue;
      const c = chargeById.get(item.feeId);
      if (c && c.owingNGN > 0) {
        prioritisedIds.add(c.feeId);
        ordered.push(c);
      }
    }
  }

  const rest = unpaidCharges
    .filter((c) => c.owingNGN > 0 && !prioritisedIds.has(c.feeId))
    .sort((a, b) => a.periodSortKey.localeCompare(b.periodSortKey) || a.name.localeCompare(b.name));
  ordered.push(...rest);

  const items: PendingItem[] = [];
  const periods = new Set<string>();
  let firstPeriod: { sessionId: string | null; termId: string | null } | null = null;
  let creditedKobo = 0;

  for (const charge of ordered) {
    if (remainingKobo <= 0) break;
    const owedKobo = Math.round(charge.owingNGN * 100);
    if (owedKobo <= 0) continue;
    const takeKobo = Math.min(remainingKobo, owedKobo);
    items.push({ feeId: charge.feeId, name: charge.name, amount: takeKobo / 100 });
    creditedKobo += takeKobo;
    remainingKobo -= takeKobo;
    periods.add(`${charge.sessionId ?? ""}|${charge.termId ?? ""}`);
    if (!firstPeriod) firstPeriod = { sessionId: charge.sessionId, termId: charge.termId };
  }

  // Ignore ≤₦1 rounding dust left over from whole-Naira gross-up; record any
  // real overpayment (>₦1 beyond every unpaid fee) explicitly so no money
  // vanishes silently from the school's ledger.
  let unallocatedNGN = 0;
  if (remainingKobo > 100) {
    unallocatedNGN = remainingKobo / 100;
    items.push({ feeId: null, name: "Unallocated Credit", amount: unallocatedNGN });
    creditedKobo += remainingKobo;
  }

  const single = periods.size === 1 ? firstPeriod : null;
  return {
    matchedPendingId: latestPending?.id ?? null,
    items,
    creditedNGN: round2(creditedKobo / 100),
    sessionId: single ? single.sessionId : (latestPending?.sessionId ?? null),
    termId: single ? single.termId : (latestPending?.termId ?? null),
    unallocatedNGN,
  };
};
