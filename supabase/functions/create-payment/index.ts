// create-payment
//
// Paystack Dedicated Virtual Account (DVA) payment initiation.
//
// The money model:
//   - Each school's Paystack subaccount carries `percentage_charge: 1.48`, so
//     the school receives 98.52% of every incoming DVA transfer and EduLedgerNG
//     keeps 1.48% (from which Paystack deducts its 1% capped-₦300 DVA fee).
//   - The parent's transfer total is rounded UP to the nearest whole Naira so
//     schoolSettledKobo(total) >= baseKobo on every fee size (~1.50% flat).
//   - Each student receives ONE permanent Paystack-Titan NUBAN bound to their
//     school's subaccount (re-bound automatically if the school changes banks).
//   - Every guard from earlier builds is preserved:
//       * authorised by the student's session token, never a password
//       * only PUBLISHED fees charged in `student_charges` are payable
//       * fee ids are deduplicated and clamped server-side to what is owed
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { encodeFeeItem, sumPaidForFee } from "../_shared/feeItems.ts";
import {
  SUBACCOUNT_PERCENTAGE_CHARGE,
  quoteCheckout,
} from "../_shared/gatewayMoney.ts";
import {
  paystackSecret,
  settlementKey,
  resolveBankCode,
  createSettlementAccount,
  ensureSubaccountPercentage,
  splitStudentName,
  ensurePaystackCustomer,
  createDedicatedAccount,
  updateDedicatedAccountSplit,
} from "../_shared/gateways.ts";
import { normalizePhone } from "../_shared/phone.ts";
import {
  getSettlement,
  cacheSettlementAccount,
  cachedAccountId,
} from "../_shared/settlement.ts";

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
    const {
      school_slug,
      session_token,
      fee_payments,
      session_id,
      term_id,
      parent_phone,
    } = await req.json();

    if (!school_slug || !session_token || !fee_payments?.length) {
      return json({ error: "Missing required fields" }, 400);
    }
    if (
      typeof session_token !== "string" || session_token.length > 200 ||
      typeof school_slug !== "string" || school_slug.length > 100 ||
      !Array.isArray(fee_payments) || fee_payments.length > 50
    ) {
      return json({ error: "Invalid input" }, 400);
    }

    if (!paystackSecret()) {
      console.error("paystack_dva: PAYSTACK_SECRET_KEY not configured");
      return json({ error: "Payment provider not configured" }, 500);
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // --- School + student ---------------------------------------------------
    const { data: school } = await supabaseAdmin
      .from("schools")
      .select("id, name, slug")
      .eq("slug", school_slug)
      .maybeSingle();
    if (!school) return json({ error: "School not found" }, 404);

    const { data: students, error: verifyError } = await supabaseAdmin.rpc(
      "verify_student_session",
      { p_token: session_token }
    );
    if (verifyError || !students || students.length === 0) {
      return json({ error: "Your session has expired. Please log in again." }, 401);
    }
    const student = students[0];
    if (student.school_id !== school.id) {
      return json({ error: "Your session has expired. Please log in again." }, 401);
    }
    if (student.must_change_pin) {
      return json({ error: "Please set your own password before paying." }, 403);
    }

    // --- Validate against what this student was actually CHARGED ------------
    const requestedIds = Array.from(
      new Set(
        (fee_payments as { fee_item_id?: unknown }[])
          .map((fp) => (typeof fp?.fee_item_id === "string" ? fp.fee_item_id : null))
          .filter((id): id is string => Boolean(id))
      )
    );
    if (requestedIds.length === 0) return json({ error: "No valid payments" }, 400);

    const { data: charges } = await supabaseAdmin
      .from("student_charges")
      .select("class_fee_id, amount, session_id, term_id")
      .eq("student_id", student.id)
      .in("class_fee_id", requestedIds);

    const { data: feeRows } = await supabaseAdmin
      .from("class_fees")
      .select("id, name, status")
      .in("id", requestedIds);
    const feeById = new Map(
      (feeRows || []).map((f: { id: string; name: string; status: string }) => [f.id, f])
    );

    const { data: existingPayments } = await supabaseAdmin
      .from("payments")
      .select("id, reference, items, status, expected_total_kobo, gateway, date")
      .eq("student_id", student.id)
      .order("date", { ascending: false });

    const settledPayments = (existingPayments || []).filter(
      (p: { status?: string | null }) => p.status !== "pending" && p.status !== "failed"
    );

    // Collapse by fee id first — sending the same id twice must not charge twice.
    const requestedByFee = new Map<string, number>();
    for (const fp of fee_payments) {
      const feeId = typeof fp?.fee_item_id === "string" ? fp.fee_item_id : null;
      const amount = Number(fp?.amount);
      if (!feeId || !Number.isFinite(amount) || amount <= 0) continue;
      requestedByFee.set(feeId, (requestedByFee.get(feeId) || 0) + amount);
    }

    let baseAmountNGN = 0;
    const validatedItems: { fee_item_id: string; amount: number; name: string }[] = [];
    const paidPeriods: { session_id: string | null; term_id: string | null }[] = [];
    for (const [feeId, requested] of requestedByFee) {
      const charge = (charges || []).find(
        (c: { class_fee_id: string }) => c.class_fee_id === feeId
      );
      if (!charge) continue;
      const fee = feeById.get(feeId);
      if (!fee || fee.status !== "published") continue;

      const owed = Number(charge.amount);
      const totalPaid = Math.min(
        sumPaidForFee(settledPayments, { id: feeId, name: fee.name }),
        owed
      );
      const payAmount = Math.min(requested, Math.round((owed - totalPaid) * 100) / 100);
      if (payAmount <= 0) continue;

      baseAmountNGN += payAmount;
      validatedItems.push({ fee_item_id: feeId, amount: payAmount, name: fee.name });
      paidPeriods.push({ session_id: charge.session_id, term_id: charge.term_id });
    }

    baseAmountNGN = Math.round(baseAmountNGN * 100) / 100;
    if (baseAmountNGN <= 0) return json({ error: "No valid payments" }, 400);

    const quote = quoteCheckout(baseAmountNGN);
    if (quote.baseKobo < 100) return json({ error: "The minimum payment is ₦1." }, 400);

    const distinctPeriods = Array.from(
      new Set(paidPeriods.map((p) => `${p.session_id ?? ""}|${p.term_id ?? ""}`))
    );
    const singlePeriod = distinctPeriods.length === 1 ? paidPeriods[0] : null;
    const paymentSessionId = singlePeriod ? singlePeriod.session_id : session_id || null;
    const paymentTermId = singlePeriod ? singlePeriod.term_id : term_id || null;

    // --- Check student's existing DVA + phone requirement upfront -----------
    // Validate phone BEFORE provisioning/mutating anything on Paystack so a
    // missing phone number returns a clean prompt immediately.
    const [{ data: existingDva }, { data: studentRecord }] = await Promise.all([
      supabaseAdmin
        .from("student_virtual_accounts")
        .select("*")
        .eq("student_id", student.id)
        .maybeSingle(),
      supabaseAdmin
        .from("students")
        .select("parent_email, parent_phone")
        .eq("id", student.id)
        .maybeSingle(),
    ]);

    const normalizedIncomingPhone =
      parent_phone !== undefined && parent_phone !== null && String(parent_phone).trim() !== ""
        ? normalizePhone(String(parent_phone))
        : null;

    if (parent_phone !== undefined && String(parent_phone).trim() !== "" && !normalizedIncomingPhone) {
      return json(
        {
          error: "That phone number doesn't look right. Enter a valid Nigerian number like 08012345678.",
          code: "invalid_phone",
        },
        400
      );
    }

    const effectivePhone = normalizedIncomingPhone || normalizePhone(studentRecord?.parent_phone);

    if (!existingDva && !effectivePhone) {
      return json(
        {
          error: "Please enter a parent/guardian phone number (e.g. 08012345678) to generate your bank transfer account.",
          code: "phone_required",
        },
        400
      );
    }

    // Persist newly provided parent phone onto the student row.
    if (normalizedIncomingPhone && normalizedIncomingPhone !== studentRecord?.parent_phone) {
      await supabaseAdmin
        .from("students")
        .update({ parent_phone: normalizedIncomingPhone })
        .eq("id", student.id);
    }

    // --- Ensure school subaccount exists & has percentage_charge = 1.48 -----
    const settlement = await getSettlement(supabaseAdmin, school.id);
    const key = settlementKey("paystack_dva");
    let subaccountCode = cachedAccountId(settlement, key);

    if (!subaccountCode) {
      if (!settlement.bankName || !settlement.accountNumber) {
        return json(
          {
            error:
              "This school has not set up its bank account for receiving payments. Ask the school owner to add bank details in Settings.",
          },
          400
        );
      }
      const bankCode = await resolveBankCode(settlement.bankName);
      if (!bankCode) {
        return json(
          {
            error: `Could not match the school's bank ("${settlement.bankName}") to a bank code. Ask the school owner to re-select their bank in Settings.`,
          },
          400
        );
      }
      try {
        const created = await createSettlementAccount({
          schoolName: school.name,
          accountNumber: settlement.accountNumber,
          accountName: settlement.accountName || school.name,
          bankName: settlement.bankName,
          bankCode,
        });
        subaccountCode = created.id;
        await cacheSettlementAccount(
          supabaseAdmin,
          school.id,
          settlement,
          key,
          created.id,
          created.extra
        );
      } catch (err) {
        console.error("subaccount provisioning failed:", err);
        return json(
          { error: err instanceof Error ? err.message : "Could not set up the school's settlement account." },
          502
        );
      }
    } else if (Number(settlement.settings.paystack_subaccount_pct) !== SUBACCOUNT_PERCENTAGE_CHARGE) {
      // Legacy subaccount created before the DVA 1.48% split: upgrade once so
      // incoming DVA transfers route 98.52% to the school and 1.48% to platform.
      try {
        await ensureSubaccountPercentage(subaccountCode, SUBACCOUNT_PERCENTAGE_CHARGE);
        await cacheSettlementAccount(supabaseAdmin, school.id, settlement, key, subaccountCode, {
          paystack_subaccount_pct: SUBACCOUNT_PERCENTAGE_CHARGE,
        });
      } catch (err) {
        console.error("subaccount percentage sync failed:", err);
        return json(
          { error: err instanceof Error ? err.message : "Could not verify the school's settlement account." },
          502
        );
      }
    }

    // --- Ensure student's permanent Paystack-Titan DVA ----------------------
    let dvaInfo: {
      bank_name: string;
      account_number: string;
      account_name: string;
      bank_slug: string;
    };

    if (existingDva) {
      // If the school changed its bank account, re-bind this student's DVA to
      // the new subaccount before showing the account number.
      if (existingDva.subaccount_code !== subaccountCode) {
        try {
          await updateDedicatedAccountSplit(existingDva.account_number, subaccountCode);
          await supabaseAdmin
            .from("student_virtual_accounts")
            .update({ subaccount_code: subaccountCode, updated_at: new Date().toISOString() })
            .eq("id", existingDva.id);
        } catch (err) {
          console.error("DVA split re-bind failed:", err);
          return json(
            { error: err instanceof Error ? err.message : "Could not update virtual account settlement routing." },
            502
          );
        }
      }
      dvaInfo = {
        bank_name: existingDva.bank_name,
        account_number: existingDva.account_number,
        account_name: existingDva.account_name,
        bank_slug: existingDva.bank_slug,
      };
    } else {
      // Globally unique per-student email on a domain we own so siblings
      // sharing a parent_email never collide onto the same Paystack customer
      // and NUBAN. Real parent_email stays in customer metadata.
      const uniqueCustomerEmail = `student-${student.id}@students.eduledgerng.com`;
      const { firstName, lastName } = splitStudentName(
        String(student.name || ""),
        String(student.student_id || "Student")
      );

      try {
        const customer = await ensurePaystackCustomer({
          email: uniqueCustomerEmail,
          firstName,
          lastName,
          phone: effectivePhone!,
          metadata: {
            school_id: school.id,
            school_slug,
            student_db_id: student.id,
            student_id: student.student_id,
            parent_email: studentRecord?.parent_email || null,
          },
        });

        const assigned = await createDedicatedAccount({
          customerId: customer.customerId,
          customerCode: customer.customerCode,
          subaccountCode,
        });

        const { error: saveDvaError } = await supabaseAdmin
          .from("student_virtual_accounts")
          .upsert(
            {
              student_id: student.id,
              school_id: school.id,
              paystack_customer_id: assigned.customerId,
              paystack_customer_code: assigned.customerCode,
              paystack_dedicated_account_id: assigned.dedicatedAccountId,
              bank_name: assigned.bankName,
              bank_slug: assigned.bankSlug,
              account_number: assigned.accountNumber,
              account_name: assigned.accountName,
              subaccount_code: subaccountCode,
              active: true,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "student_id" }
          );
        if (saveDvaError) {
          console.error("Failed to save student_virtual_accounts row:", saveDvaError.message);
          return json({ error: "Could not save virtual account details. Please try again." }, 500);
        }

        dvaInfo = {
          bank_name: assigned.bankName,
          account_number: assigned.accountNumber,
          account_name: assigned.accountName,
          bank_slug: assigned.bankSlug,
        };
      } catch (err) {
        console.error("DVA provisioning failed:", err);
        return json(
          { error: err instanceof Error ? err.message : "Could not generate bank transfer account." },
          502
        );
      }
    }

    // --- Record (or reuse recent identical) pending DVA intent --------------
    const encodedItems = validatedItems.map((i) => encodeFeeItem(i.fee_item_id, i.name, i.amount));
    const fifteenMinAgo = Date.now() - 15 * 60 * 1000;
    const reusable = (existingPayments || []).find(
      (p: {
        id: string;
        reference?: string | null;
        status?: string | null;
        gateway?: string | null;
        expected_total_kobo?: number | null;
        items?: string[] | null;
        date?: string | null;
      }) =>
        p.status === "pending" &&
        p.gateway === "paystack_dva" &&
        Number(p.expected_total_kobo) === quote.totalKobo &&
        JSON.stringify(p.items || []) === JSON.stringify(encodedItems) &&
        p.date &&
        new Date(p.date).getTime() >= fifteenMinAgo
    );

    let paymentId: string | null = reusable?.id ?? null;
    let reference: string =
      reusable?.reference ||
      `EDU-DVA-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

    if (!reusable) {
      const { data: inserted, error: pendingError } = await supabaseAdmin
        .from("payments")
        .insert({
          school_id: school.id,
          student_id: student.id,
          amount: baseAmountNGN,
          amount_paid: 0,
          reference,
          method: "Bank Transfer (DVA)",
          gateway: "paystack_dva",
          expected_total_kobo: quote.totalKobo,
          status: "pending",
          items: encodedItems,
          session_id: paymentSessionId,
          term_id: paymentTermId,
        })
        .select("id, reference")
        .maybeSingle();

      if (pendingError) {
        console.error("create-payment: pending insert failed:", pendingError.message);
      } else if (inserted) {
        paymentId = inserted.id;
        reference = inserted.reference || reference;
      }
    }

    return json({
      mode: "dva",
      gateway: "paystack_dva",
      payment_id: paymentId,
      reference,
      base_amount: baseAmountNGN,
      service_charge: quote.chargeKobo / 100,
      processing_fee: quote.processingFeeKobo / 100,
      platform_fee: quote.platformKobo / 100,
      total_ngn: quote.totalKobo / 100,
      dva: dvaInfo,
      parent_phone: effectivePhone,
    });
  } catch (error) {
    console.error("Error in create-payment:", error);
    return json({ error: "Internal server error" }, 500);
  }
});
