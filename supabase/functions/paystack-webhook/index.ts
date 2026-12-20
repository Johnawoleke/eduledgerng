// paystack-webhook
//
// Receives Paystack events, verifies the x-paystack-signature header
// (HMAC-SHA512 of the raw body with the secret key), and on charge.success
// records the payment idempotently (unique on payments.reference).
//
// Handles BOTH:
//   - Live Paystack DVA transfers (`channel === "dedicated_nuban"`) via
//     settleDvaTransfer() — reconciles by receiving NUBAN / customer code.
//   - Legacy Checkout payments via settlePayment() — retained for any
//     historical/in-flight checkout transactions.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  settleDvaTransfer,
  settlePayment,
  markFailed,
  FAILURE_REASONS,
} from "../_shared/recordPayment.ts";
import {
  isTransferRejection,
  referenceFromWebhook,
  rejectionMessageFrom,
} from "../_shared/paymentOutcome.ts";

const redactPayload = (payload: Record<string, unknown>): Record<string, unknown> => {
  const clone = JSON.parse(JSON.stringify(payload ?? {}));
  for (const container of [clone?.data, clone?.payment]) {
    if (container && typeof container === "object") {
      delete container.authorization;
      delete container.customer;
      delete container.ip_address;
      delete container.log;
      delete container.fees_breakdown;
    }
  }
  return clone;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-paystack-signature",
};

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

async function hmacSha512Hex(secret: string, payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );
  const buf = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const bodyText = await req.text();
    if (!bodyText) return json({ received: true, ignored: "empty body" });

    const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!secret) {
      console.error("PAYSTACK_SECRET_KEY not set - rejecting webhook");
      return json({ error: "not configured" }, 401);
    }

    const signature = req.headers.get("x-paystack-signature") || "";
    const expected = await hmacSha512Hex(secret, bodyText);
    if (!signature || !constantTimeEqual(expected, signature.trim())) {
      console.warn("Paystack webhook rejected: signature mismatch");
      return json({ error: "Invalid signature" }, 401);
    }

    let payload: { event?: string; data?: Record<string, unknown> };
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const event = payload.event || "";
    const data = (payload.data || {}) as Record<string, unknown>;
    const status = String(data.status || "");
    const reference = referenceFromWebhook(data);

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Audit log for every verified event (card/customer/IP branches stripped).
    await supabaseAdmin.from("payment_events").insert({
      event_type: event || null,
      payment_id: reference || String(data.id || "") || null,
      status: status || null,
      amount_usd: null,
      payload: redactPayload(payload as Record<string, unknown>),
    });

    if (event === "charge.failed" || (event === "charge" && status === "failed")) {
      await markFailed(supabaseAdmin, reference, "webhook", FAILURE_REASONS.declined);
      return json({ received: true, marked: "failed", reference });
    }

    if (isTransferRejection(event)) {
      const detail = rejectionMessageFrom(data);
      const reason = detail
        ? `${FAILURE_REASONS.rejected_transfer} (Paystack: ${detail})`
        : FAILURE_REASONS.rejected_transfer;
      await markFailed(supabaseAdmin, reference, "webhook", reason);
      return json({ received: true, marked: "failed", reason: "rejected_transfer", reference });
    }

    if (event !== "charge.success" || status !== "success") {
      return json({ received: true, ignored: event || status || "unknown" });
    }

    const amountPaidKobo = Number.isFinite(Number(data.amount)) ? Number(data.amount) : null;
    const authorization = (data.authorization || {}) as Record<string, unknown>;
    const customer = (data.customer || {}) as Record<string, unknown>;
    const channel = String(data.channel || authorization.channel || "");

    // Live Paystack Dedicated Virtual Account bank transfer.
    if (channel === "dedicated_nuban") {
      const settled = await settleDvaTransfer(supabaseAdmin, {
        reference,
        amountPaidKobo,
        receiverAccountNumber: authorization.receiver_bank_account_number
          ? String(authorization.receiver_bank_account_number)
          : null,
        customerCode: customer.customer_code ? String(customer.customer_code) : null,
        paidAt: data.paid_at ? String(data.paid_at) : null,
        source: "webhook",
      });
      return json({ received: true, reference, channel, ...settled });
    }

    // Legacy Paystack Checkout flow (metadata-driven).
    const metadata = (data.metadata || {}) as Record<string, unknown>;
    const settled = await settlePayment(supabaseAdmin, {
      reference,
      amountPaidKobo,
      metadata,
      gateway: "paystack",
      source: "webhook",
    });

    return json({ received: true, reference, ...settled });
  } catch (error) {
    console.error("Webhook error:", error);
    return json({ error: "Internal server error" }, 500);
  }
});
