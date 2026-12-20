// Settling a payment, in one place.
//
// Two callers can settle the same payment — paystack-webhook, and verify-payment
// when a parent clicks "I've paid" or a legacy checkout redirects back.
// Recording is idempotent on payments.reference (unique index), so any two
// paths racing is harmless.
import { encodeFeeItem, parseFeeItems, sumPaidForFee } from "./feeItems.ts";
import { allocateDvaTransfer, type PendingIntent, type UnpaidCharge } from "./dvaAllocation.ts";
import { notifyPaymentReceived } from "./notify.ts";

// deno-lint-ignore no-explicit-any
type Admin = any;

export interface SettleInput {
  reference: string;
  /** What the gateway says was collected, in kobo. Null when unknown. */
  amountPaidKobo: number | null;
  /** Metadata echoed back by the gateway (legacy checkout). */
  metadata: Record<string, unknown>;
  /** Which gateway is reporting. */
  gateway: string;
  /** Where this came from, for the audit log. */
  source: string;
}

export interface SettleDvaInput {
  reference: string;
  /** Gross amount received into the student's DVA, in kobo. */
  amountPaidKobo: number | null;
  /** Student's DVA account number (`authorization.receiver_bank_account_number`). */
  receiverAccountNumber?: string | null;
  /** Fallback lookup (`customer.customer_code`) when receiver NUBAN is absent. */
  customerCode?: string | null;
  /** Optional ISO timestamp when Paystack settled the transfer. */
  paidAt?: string | null;
  /** Where this came from ("webhook" | "verify.paystack_dva"). */
  source: string;
}

export interface SettleResult {
  recorded: boolean;
  note: string;
}

export const FAILURE_REASONS = {
  wrong_amount:
    "The amount sent did not match the amount requested, so the payment was " +
    "not completed. Paystack returns a wrong amount automatically, usually " +
    "within 24 hours. Please try again and send the exact amount shown at " +
    "checkout.",
  rejected_transfer:
    "This transfer was not accepted, so the payment did not go through. " +
    "Paystack sends a rejected transfer back automatically, usually within 24 " +
    "hours. Please try again and send the exact amount shown at checkout.",
  declined:
    "The payment did not go through. No money has left your account. Please " +
    "try again, or use a different payment method.",
} as const;

/** Mark a previously-pending attempt as failed. Safe to call repeatedly. */
export const markFailed = async (
  admin: Admin,
  reference: string,
  source: string,
  reason: string = FAILURE_REASONS.declined
): Promise<void> => {
  const { data: row } = await admin
    .from("payments")
    .select("id, status")
    .eq("reference", reference)
    .maybeSingle();

  if (!row) return;

  if (row.status === "pending") {
    await admin
      .from("payments")
      .update({ status: "failed", failure_reason: reason })
      .eq("id", row.id);
  }
  await admin.from("payment_events").insert({
    event_type: `${source}.failed`,
    payment_id: reference,
    status: "failed",
    payload: { reference, source, reason },
  });
};

// ---------------------------------------------------------------------------
// Paystack DVA settlement (`channel: "dedicated_nuban"`)
// ---------------------------------------------------------------------------

/**
 * Settle an incoming Paystack DVA bank transfer idempotently.
 *
 * Unlike Checkout, a DVA transfer carries no checkout metadata and can arrive
 * for any amount (exact quote, rounded whole-Naira, partial installment, or an
 * unplanned transfer straight from the parent's bank app). We identify the
 * student from `student_virtual_accounts`, reconcile against their open
 * pending intent or unpaid ledger charges via `allocateDvaTransfer`, and record
 * the exact school credit under Paystack's transaction `reference`.
 */
export const settleDvaTransfer = async (
  admin: Admin,
  { reference, amountPaidKobo, receiverAccountNumber, customerCode, paidAt, source }: SettleDvaInput
): Promise<SettleResult> => {
  if (!reference) return { recorded: false, note: "no_reference" };
  if (!Number.isFinite(Number(amountPaidKobo)) || Number(amountPaidKobo) <= 0) {
    return { recorded: false, note: "invalid_amount" };
  }
  const grossKobo = Number(amountPaidKobo);

  // Idempotency gate: Paystack's transaction reference is unique per transfer.
  const { data: already } = await admin
    .from("payments")
    .select("id, status")
    .eq("reference", reference)
    .maybeSingle();
  if (already && already.status === "success") {
    return { recorded: true, note: "already_processed" };
  }

  // Resolve the student from the receiving NUBAN (or customer code fallback).
  let dva: { student_id: string; school_id: string; account_number: string } | null = null;
  if (receiverAccountNumber) {
    const { data } = await admin
      .from("student_virtual_accounts")
      .select("student_id, school_id, account_number")
      .eq("account_number", String(receiverAccountNumber).trim())
      .maybeSingle();
    if (data) dva = data;
  }
  if (!dva && customerCode) {
    const { data } = await admin
      .from("student_virtual_accounts")
      .select("student_id, school_id, account_number")
      .eq("paystack_customer_code", String(customerCode).trim())
      .maybeSingle();
    if (data) dva = data;
  }

  if (!dva) {
    console.warn(`DVA transfer ${reference}: no matching student_virtual_accounts row`);
    return { recorded: false, note: "unknown_dva" };
  }

  // Load this student's ledger charges, periods, and payment history.
  const [chargesRes, paymentsRes, sessionsRes, termsRes] = await Promise.all([
    admin
      .from("student_charges")
      .select("class_fee_id, amount, session_id, term_id")
      .eq("student_id", dva.student_id),
    admin
      .from("payments")
      .select("id, status, items, expected_total_kobo, session_id, term_id, gateway, date")
      .eq("student_id", dva.student_id)
      .order("date", { ascending: false }),
    admin
      .from("sessions")
      .select("id, name, start_year")
      .eq("school_id", dva.school_id),
    admin
      .from("terms")
      .select("id, name, term_number")
      .eq("school_id", dva.school_id),
  ]);

  const charges = (chargesRes.data || []) as {
    class_fee_id: string;
    amount: number;
    session_id: string | null;
    term_id: string | null;
  }[];

  const feeIds = charges.map((c) => c.class_fee_id);
  const { data: feeRows } = feeIds.length
    ? await admin.from("class_fees").select("id, name").in("id", feeIds)
    : { data: [] as { id: string; name: string }[] };
  const feeNameById = new Map<string, string>(
    ((feeRows || []) as { id: string; name: string }[]).map((f) => [f.id, f.name])
  );

  const sessionById = new Map(
    ((sessionsRes.data || []) as { id: string; name: string; start_year?: number | null }[]).map(
      (s) => [s.id, s]
    )
  );
  const termById = new Map(
    ((termsRes.data || []) as { id: string; name: string; term_number?: number | null }[]).map(
      (t) => [t.id, t]
    )
  );

  const allPayments = (paymentsRes.data || []) as {
    id: string;
    status?: string | null;
    items?: string[] | null;
    expected_total_kobo?: number | null;
    session_id?: string | null;
    term_id?: string | null;
    gateway?: string | null;
    date?: string | null;
  }[];

  const settledPayments = allPayments.filter(
    (p) => p.status !== "pending" && p.status !== "failed"
  );

  // Recent open DVA intents (last 14 days), newest first.
  const cutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
  const pendingIntents: PendingIntent[] = allPayments
    .filter((p) => {
      if (p.status !== "pending" || p.gateway !== "paystack_dva") return false;
      const t = p.date ? new Date(p.date).getTime() : Date.now();
      return !Number.isFinite(t) || t >= cutoffMs;
    })
    .map((p) => ({
      id: p.id,
      expectedTotalKobo: Number(p.expected_total_kobo || 0),
      items: parseFeeItems(p.items),
      sessionId: p.session_id ?? null,
      termId: p.term_id ?? null,
    }));

  const unpaidCharges: UnpaidCharge[] = charges
    .map((c) => {
      const name = feeNameById.get(c.class_fee_id) ?? "Fee";
      const charged = Number(c.amount);
      const paid = Math.min(sumPaidForFee(settledPayments, { id: c.class_fee_id, name }), charged);
      const owingNGN = Math.max(Math.round((charged - paid) * 100) / 100, 0);
      const sess = c.session_id ? sessionById.get(c.session_id) : undefined;
      const term = c.term_id ? termById.get(c.term_id) : undefined;
      const sessKey = sess?.start_year ? String(sess.start_year) : (sess?.name ?? "9999");
      const termKey = String(term?.term_number ?? 99).padStart(2, "0");
      return {
        feeId: c.class_fee_id,
        name,
        owingNGN,
        sessionId: c.session_id,
        termId: c.term_id,
        periodSortKey: `${sessKey}|${termKey}`,
      };
    })
    .filter((c) => c.owingNGN > 0);

  const allocation = allocateDvaTransfer(grossKobo, pendingIntents, unpaidCharges);
  if (allocation.creditedNGN <= 0 || allocation.items.length === 0) {
    await admin.from("payment_events").insert({
      event_type: `${source}.dva_uncredited`,
      payment_id: reference,
      status: "uncredited",
      payload: { reference, gross_kobo: grossKobo, student_id: dva.student_id },
    });
    return { recorded: false, note: "nothing_to_credit" };
  }

  const encoded = allocation.items.map((i) => encodeFeeItem(i.feeId, i.name, i.amount));
  const settledAt = paidAt || new Date().toISOString();

  // Prefer flipping the matched pending intent so one transfer = one ledger row.
  if (allocation.matchedPendingId) {
    const patch: Record<string, unknown> = {
      reference,
      status: "success",
      amount: allocation.creditedNGN,
      amount_paid: allocation.creditedNGN,
      expected_total_kobo: grossKobo,
      items: encoded,
      method: "Bank Transfer (DVA)",
      gateway: "paystack_dva",
      date: settledAt,
      failure_reason: null,
    };
    if (allocation.sessionId) patch.session_id = allocation.sessionId;
    if (allocation.termId) patch.term_id = allocation.termId;

    const { error } = await admin
      .from("payments")
      .update(patch)
      .eq("id", allocation.matchedPendingId)
      .eq("status", "pending");

    if (error) {
      // Unique-violation means a concurrent webhook/verify already settled it.
      if (String(error.code) === "23505") {
        return { recorded: true, note: "already_processed" };
      }
      console.error("settleDvaTransfer update failed:", error.message);
      return { recorded: false, note: error.message };
    }
  } else {
    const row: Record<string, unknown> = {
      school_id: dva.school_id,
      student_id: dva.student_id,
      reference,
      status: "success",
      amount: allocation.creditedNGN,
      amount_paid: allocation.creditedNGN,
      expected_total_kobo: grossKobo,
      items: encoded,
      method: "Bank Transfer (DVA)",
      gateway: "paystack_dva",
      date: settledAt,
    };
    if (allocation.sessionId) row.session_id = allocation.sessionId;
    if (allocation.termId) row.term_id = allocation.termId;

    const { error } = await admin.from("payments").insert(row);
    if (error) {
      if (String(error.code) === "23505") {
        return { recorded: true, note: "already_processed" };
      }
      console.error("settleDvaTransfer insert failed:", error.message);
      return { recorded: false, note: error.message };
    }
  }

  await admin.from("payment_events").insert({
    event_type: `${source}.dva_recorded`,
    payment_id: reference,
    status: "success",
    payload: {
      reference,
      gateway: "paystack_dva",
      source,
      gross_kobo: grossKobo,
      credited_ngn: allocation.creditedNGN,
      unallocated_ngn: allocation.unallocatedNGN,
      matched_pending_id: allocation.matchedPendingId,
    },
  });

  await notifyPaymentReceived(admin, {
    schoolId: dva.school_id,
    reference,
    amountNGN: allocation.creditedNGN,
    studentDbId: dva.student_id,
  });

  return {
    recorded: true,
    note: allocation.matchedPendingId ? "dva_flipped" : "dva_inserted",
  };
};

// ---------------------------------------------------------------------------
// Legacy Paystack Checkout settlement (retained for in-flight historical rows)
// ---------------------------------------------------------------------------

export const settlePayment = async (
  admin: Admin,
  { reference, amountPaidKobo, metadata, gateway, source }: SettleInput
): Promise<SettleResult> => {
  if (!reference) return { recorded: false, note: "no_reference" };

  const { data: existing } = await admin
    .from("payments")
    .select("id, status, amount, school_id, student_id, expected_total_kobo")
    .eq("reference", reference)
    .maybeSingle();

  if (existing && existing.status === "success") {
    return { recorded: true, note: "already_processed" };
  }

  const expected = Number(existing?.expected_total_kobo ?? metadata.expected_total_kobo);
  if (Number.isFinite(expected) && expected > 0) {
    if (!Number.isFinite(Number(amountPaidKobo)) || Number(amountPaidKobo) < expected) {
      console.error(
        `Underpaid charge rejected: ${reference} paid ${amountPaidKobo} of ${expected} kobo`
      );
      await admin.from("payment_events").insert({
        event_type: `${source}.underpaid`,
        payment_id: reference,
        status: "underpaid",
        payload: { reference, gateway, expected_kobo: expected, paid_kobo: amountPaidKobo },
      });
      await markFailed(admin, reference, source, FAILURE_REASONS.wrong_amount);
      return { recorded: false, note: "amount_mismatch" };
    }
  }

  const items = metadata.items as
    | { fee_item_id?: string; name: string; amount: number }[]
    | undefined;

  let totalBase = 0;
  const encoded: string[] = [];
  for (const item of items || []) {
    const amt = Math.max(Number(item.amount), 0);
    if (amt <= 0) continue;
    totalBase += amt;
    encoded.push(encodeFeeItem(item.fee_item_id, item.name, amt));
  }

  if (existing) {
    const patch: Record<string, unknown> = { status: "success" };
    if (totalBase > 0) {
      patch.amount = totalBase;
      patch.amount_paid = totalBase;
      patch.items = encoded;
    }
    const { error } = await admin.from("payments").update(patch).eq("id", existing.id);
    if (error) {
      console.error("settlePayment update failed:", error.message);
      return { recorded: false, note: error.message };
    }
    await admin.from("payment_events").insert({
      event_type: `${source}.recorded`,
      payment_id: reference,
      status: "success",
      payload: { reference, gateway, source, flipped: "pending->success" },
    });
    await notifyPaymentReceived(admin, {
      schoolId: (existing.school_id as string) || (metadata.school_id as string),
      reference,
      amountNGN: totalBase > 0 ? totalBase : Number(existing.amount) || 0,
      studentDbId: (existing.student_id as string) || (metadata.student_db_id as string),
    });
    return { recorded: true, note: "flipped" };
  }

  if (!metadata.school_id || !metadata.student_db_id || !items) {
    console.warn(`${reference}: success with no usable metadata`);
    return { recorded: false, note: "no_metadata" };
  }
  if (totalBase <= 0) return { recorded: false, note: "no_valid_payments" };

  const row: Record<string, unknown> = {
    school_id: metadata.school_id,
    student_id: metadata.student_db_id,
    amount: totalBase,
    amount_paid: totalBase,
    reference,
    method: "Paystack",
    gateway,
    status: "success",
    items: encoded,
  };
  if (metadata.session_id) row.session_id = metadata.session_id;
  if (metadata.term_id) row.term_id = metadata.term_id;

  const { error } = await admin.from("payments").insert(row);
  if (error) {
    console.error("settlePayment insert failed:", error.message);
    return { recorded: false, note: error.message };
  }

  await admin.from("payment_events").insert({
    event_type: `${source}.recorded`,
    payment_id: reference,
    status: "success",
    payload: { reference, gateway, source },
  });
  await notifyPaymentReceived(admin, {
    schoolId: metadata.school_id as string,
    reference,
    amountNGN: totalBase,
    studentDbId: metadata.student_db_id as string,
  });
  return { recorded: true, note: "inserted" };
};
