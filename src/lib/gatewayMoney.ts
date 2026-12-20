// PRODUCTION gateway money math. This is the live payment maths — not the
// modelling library at src/lib/gatewayFees.ts, which exists to compare providers
// we might use. Only what we actually charge belongs here.
//
// Mirrored for Deno at supabase/functions/_shared/gatewayMoney.ts; the two must
// stay identical below their headers (asserted by src/lib/gatewayMoney.test.ts),
// because if they drift the amount a parent is asked to transfer and the amount
// they are credited stop agreeing.
//
// Live model: Paystack Dedicated Virtual Accounts (DVA) split directly to each
// school's Paystack subaccount with `percentage_charge: 1.48`.
//   - Paystack's DVA fee is 1% capped at ₦300, borne by EduLedgerNG's main
//     account out of its 1.48% subaccount share.
//   - The school subaccount receives 98.52% of every incoming transfer.
//   - The quoted transfer total is rounded UP to the nearest whole Naira so
//     parents never have to type kobo in Nigerian banking apps, while
//     guaranteeing schoolSettledKobo(total) >= baseKobo on every fee size.
//   - Net result: parent pays a flat ~1.50% (1.52% at ₦5k, 1.50% at ₦25k+);
//     school receives 100% of the fee it set; EduLedgerNG nets ~0.49% under
//     ₦30k and 0.90%–1.47% once Paystack's ₦300 DVA cap binds.
//
// All amounts are in KOBO (₦1 = 100 kobo) unless a name says NGN.

/**
 * Percentage kept by EduLedgerNG's main Paystack account on each school's
 * subaccount (`percentage_charge` in Paystack's Subaccounts API).
 *
 * EduLedgerNG bears Paystack's DVA fee (1% capped at ₦300) out of this share,
 * so 1.48% guarantees a positive platform margin even on small fees while
 * keeping the parent's gross-up at ~1.50%.
 */
export const SUBACCOUNT_PERCENTAGE_CHARGE = 1.48;

/** Paystack Dedicated Virtual Account rate: 1% capped at ₦300. */
export const DVA_FEE_RATE = 0.01;
export const DVA_FEE_CAP_KOBO = 30_000;

/**
 * Effective display rate shown to parents/schools (~1.5% all-in service &
 * transfer charge, covering both Paystack DVA processing and EduLedgerNG).
 */
export const PARENT_CHARGE_DISPLAY_PCT = 1.5;

/**
 * Gateway ids recorded on `payments.gateway`.
 *   - "paystack_dva": live Paystack Dedicated Virtual Account flow
 *   - "paystack":     historical Paystack Checkout rows (retained for verify/history)
 */
export type GatewayId = "paystack_dva" | "paystack";

/** Paystack's actual DVA processing fee (1%, capped at ₦300) on a gross transfer. */
export const dvaFeeKobo = (grossKobo: number): number => {
  if (grossKobo <= 0) return 0;
  return Math.min(Math.ceil(grossKobo * DVA_FEE_RATE), DVA_FEE_CAP_KOBO);
};

/**
 * Maximum cut routed to EduLedgerNG's main Paystack account on a gross DVA
 * transfer (`ceil` so our school-settlement guarantee never under-estimates).
 */
export const mainAccountShareKobo = (
  grossKobo: number,
  percentageCharge = SUBACCOUNT_PERCENTAGE_CHARGE
): number => {
  if (grossKobo <= 0) return 0;
  return Math.ceil((grossKobo * percentageCharge) / 100);
};

/**
 * Guaranteed minimum kobo that settles into the school's Paystack subaccount
 * from a gross DVA transfer. Used both to compute the gross-up quote and to
 * credit unplanned / partial DVA transfers without ever over-crediting the
 * school's ledger.
 */
export const schoolSettledKobo = (
  grossKobo: number,
  percentageCharge = SUBACCOUNT_PERCENTAGE_CHARGE
): number => Math.max(grossKobo - mainAccountShareKobo(grossKobo, percentageCharge), 0);

/**
 * Smallest whole-Naira total T (multiple of 100 kobo) such that
 * `schoolSettledKobo(T) >= baseKobo`.
 *
 * Whole Naira by design: most Nigerian mobile banking apps reject or drop kobo
 * decimals, and dropping kobo would under-settle the school by a few kobo.
 */
export const grossUpDvaKobo = (
  baseKobo: number,
  percentageCharge = SUBACCOUNT_PERCENTAGE_CHARGE
): number => {
  if (baseKobo <= 0) return 0;
  const schoolRatio = 1 - percentageCharge / 100;
  let total = Math.ceil(baseKobo / schoolRatio / 100) * 100;
  while (schoolSettledKobo(total, percentageCharge) < baseKobo) total += 100;
  while (
    total - 100 >= baseKobo &&
    schoolSettledKobo(total - 100, percentageCharge) >= baseKobo
  ) {
    total -= 100;
  }
  return total;
};

/** Which gateway takes a new payment. Always Paystack DVA. */
export const selectGateway = (_baseKobo: number): GatewayId => "paystack_dva";

export interface CheckoutQuote {
  gateway: GatewayId;
  /** The fee the school set, and receives in full (100%). */
  baseKobo: number;
  /** Total extra charge borne by the parent (`totalKobo - baseKobo`, ~1.5%). */
  chargeKobo: number;
  /** What EduLedgerNG nets after paying Paystack's DVA fee, in kobo. */
  platformKobo: number;
  /** What clears after Paystack's DVA fee (`totalKobo - processingFeeKobo`). */
  targetKobo: number;
  /** Whole-Naira amount the parent transfers to the student's DVA, in kobo. */
  totalKobo: number;
  /** Paystack's DVA fee (1% capped at ₦300), paid from EduLedgerNG's share. */
  processingFeeKobo: number;
}

/** Full DVA payment breakdown for a base school fee in NGN. */
export const quoteCheckout = (
  baseAmountNGN: number,
  percentageCharge = SUBACCOUNT_PERCENTAGE_CHARGE
): CheckoutQuote => {
  const baseKobo = Math.round(baseAmountNGN * 100);
  if (baseKobo <= 0) {
    return {
      gateway: "paystack_dva",
      baseKobo: 0,
      chargeKobo: 0,
      platformKobo: 0,
      targetKobo: 0,
      totalKobo: 0,
      processingFeeKobo: 0,
    };
  }
  const totalKobo = grossUpDvaKobo(baseKobo, percentageCharge);
  const chargeKobo = Math.max(totalKobo - baseKobo, 0);
  const processingFeeKobo = dvaFeeKobo(totalKobo);
  const mainShare = mainAccountShareKobo(totalKobo, percentageCharge);
  const platformKobo = Math.max(mainShare - processingFeeKobo, 0);
  const targetKobo = Math.max(totalKobo - processingFeeKobo, 0);
  return {
    gateway: "paystack_dva",
    baseKobo,
    chargeKobo,
    platformKobo,
    targetKobo,
    totalKobo,
    processingFeeKobo,
  };
};
