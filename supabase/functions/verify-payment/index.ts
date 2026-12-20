// verify-payment
//
// Confirms whether a payment has landed, for BOTH:
//   1. Live Paystack DVA transfers (`payment_id` and/or `session_token`):
//      checks if the webhook already settled the transfer, and if not, queries
//      Paystack's recent successful `dedicated_nuban` transactions for the
//      student's Paystack customer and settles them idempotently through the
//      exact same `settleDvaTransfer()` path as `paystack-webhook`.
//   2. Legacy Paystack Checkout redirects (`reference` only):
//      verifies via GET /transaction/verify/{reference} and settles through
//      `settlePayment()`.
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  paystackSecret,
  verifyPaystackReference,
  listRecentDvaTransactions,
} from "../_shared/gateways.ts";
import {
  settleDvaTransfer,
  settlePayment,
  markFailed,
  FAILURE_REASONS,
} from "../_shared/recordPayment.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const { reference, payment_id, session_token } = await req.json();

    if (!reference && !payment_id && !session_token) {
      return json({ error: "Missing payment_id, reference, or session_token" }, 400);
    }
    if (
      (reference && (typeof reference !== "string" || reference.length > 100)) ||
      (payment_id && (typeof payment_id !== "string" || payment_id.length > 100)) ||
      (session_token && (typeof session_token !== "string" || session_token.length > 200))
    ) {
      return json({ error: "Invalid input" }, 400);
    }

    if (!paystackSecret()) return json({ error: "Payment provider not configured" }, 500);

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Resolve the payment row (if payment_id or reference was given).
    let row: {
      id: string;
      student_id: string;
      status?: string | null;
      gateway?: string | null;
      reference?: string | null;
      date?: string | null;
    } | null = null;

    if (payment_id) {
      const { data } = await supabaseAdmin
        .from("payments")
        .select("id, student_id, status, gateway, reference, date")
        .eq("id", payment_id)
        .maybeSingle();
      row = data;
    } else if (reference) {
      const { data } = await supabaseAdmin
        .from("payments")
        .select("id, student_id, status, gateway, reference, date")
        .eq("reference", reference)
        .maybeSingle();
      row = data;
    }

    // Resolve authenticated student when session_token is provided (DVA poll).
    let sessionStudentId: string | null = null;
    if (session_token) {
      const { data: students } = await supabaseAdmin.rpc("verify_student_session", {
        p_token: session_token,
      });
      if (students && students.length > 0) {
        sessionStudentId = students[0].id;
      }
    }

    const isDvaCheck =
      Boolean(payment_id) ||
      Boolean(sessionStudentId) ||
      row?.gateway === "paystack_dva" ||
      (typeof reference === "string" && reference.startsWith("EDU-DVA-"));

    if (isDvaCheck) {
      // Ensure caller isn't probing another student's payment_id when a token is present.
      if (row && sessionStudentId && row.student_id !== sessionStudentId) {
        return json({ error: "Unauthorized" }, 403);
      }

      // Already settled by webhook!
      if (row && row.status === "success") {
        return json({
          success: true,
          recorded: true,
          note: "already_processed",
          reference: row.reference,
        });
      }

      const studentId = row?.student_id || sessionStudentId;
      if (!studentId) {
        return json({ success: false, status: "pending" });
      }

      // Look up student's DVA and check Paystack for any settled DVA transfer
      // not yet recorded by webhook.
      const { data: dva } = await supabaseAdmin
        .from("student_virtual_accounts")
        .select("paystack_customer_id, paystack_customer_code, account_number")
        .eq("student_id", studentId)
        .maybeSingle();

      if (dva?.paystack_customer_id) {
        // Look back slightly before intent creation (or 24h) to absorb clock skew.
        const sinceMs = row?.date
          ? new Date(row.date).getTime() - 10 * 60 * 1000
          : Date.now() - 24 * 60 * 60 * 1000;
        const sinceIso = new Date(sinceMs).toISOString();

        const txns = await listRecentDvaTransactions(dva.paystack_customer_id, sinceIso);
        let settledAny = false;
        let lastRef: string | null = null;

        for (const tx of txns) {
          const res = await settleDvaTransfer(supabaseAdmin, {
            reference: tx.reference,
            amountPaidKobo: tx.amountPaidKobo,
            receiverAccountNumber: tx.receiverAccountNumber || dva.account_number,
            customerCode: tx.customerCode || dva.paystack_customer_code,
            paidAt: tx.paidAt,
            source: "verify.paystack_dva",
          });
          if (res.recorded && res.note !== "already_processed") {
            settledAny = true;
            lastRef = tx.reference;
          }
        }

        if (settledAny) {
          return json({
            success: true,
            recorded: true,
            note: "dva_verified",
            reference: lastRef,
          });
        }

        // Re-check row in case the webhook finished while we queried Paystack.
        if (row?.id) {
          const { data: refreshed } = await supabaseAdmin
            .from("payments")
            .select("status, reference")
            .eq("id", row.id)
            .maybeSingle();
          if (refreshed?.status === "success") {
            return json({
              success: true,
              recorded: true,
              note: "already_processed",
              reference: refreshed.reference,
            });
          }
        }
      }

      return json({ success: false, status: "pending" });
    }

    // --- Legacy Paystack Checkout verify path -------------------------------
    if (!reference) return json({ error: "Missing reference" }, 400);

    let result;
    try {
      result = await verifyPaystackReference(reference);
    } catch (err) {
      console.error("paystack verify failed:", err);
      return json({ success: false, status: "not_found" }, 404);
    }

    if (!result.success) {
      if (result.failed) {
        await markFailed(supabaseAdmin, reference, "verify.paystack");
      }
      return json({
        success: false,
        status: result.status || "pending",
        ...(result.failed ? { reason: FAILURE_REASONS.declined } : {}),
      });
    }

    const settled = await settlePayment(supabaseAdmin, {
      reference,
      amountPaidKobo: result.amountPaidKobo,
      metadata: result.metadata,
      gateway: "paystack",
      source: "verify.paystack",
    });

    if (settled.note === "amount_mismatch") {
      return json({
        success: false,
        status: "amount_mismatch",
        reason: FAILURE_REASONS.wrong_amount,
      });
    }
    return json({ success: true, recorded: settled.recorded, note: settled.note });
  } catch (error) {
    console.error("Error in verify-payment:", error);
    return json({ error: "Internal server error" }, 500);
  }
});
