# 07 — Payments Subsystem (Paystack DVA + Subaccount Split)

EduLedgerNG collects Nigerian school fees through **Paystack Dedicated Virtual Accounts (DVA)** split directly into each school's own **Paystack Subaccount**:

- Each school has one Paystack subaccount (`percentage_charge: 1.48`), receiving **98.52%** of every incoming transfer automatically on T+1 settlement.
- EduLedgerNG's main Paystack account receives **1.48%** and bears Paystack's DVA processing fee (**1% capped at ₦300**).
- Each student gets one permanent **Paystack-Titan** account number stored in `public.student_virtual_accounts`, bound to the school's subaccount (and automatically re-bound via `POST /dedicated_account/split` if the school updates its bank details).
- Parents transfer a **whole-Naira grossed-up total** (`~1.50%` all-in charge) so the school always receives **100%** of the fee it set, with zero Paystack Transfers API fees and zero ₦50 outbound transfer stamp duty.

---

## 1. Live Components

| Piece | Path | Role |
|---|---|---|
| Live money math | `src/lib/gatewayMoney.ts` + `supabase/functions/_shared/gatewayMoney.ts` | `1.48%` subaccount gross-up (`grossUpDvaKobo`, `schoolSettledKobo`, `quoteCheckout`) |
| Transfer allocator | `src/lib/dvaAllocation.ts` + `supabase/functions/_shared/dvaAllocation.ts` | Reconciles exact, rounded, partial, unplanned, and overpaid DVA transfers |
| Phone normalisation | `src/lib/phone.ts` + `supabase/functions/_shared/phone.ts` | E.164 normalisation for Paystack customer creation |
| Paystack adapter | `supabase/functions/_shared/gateways.ts` | Subaccount create/upgrade (`1.48%`), per-student customer, DVA assign/re-bind, DVA tx lookup |
| Settlement helper | `supabase/functions/_shared/recordPayment.ts` | Idempotent `settleDvaTransfer()` (+ legacy `settlePayment()`) |
| `create-payment` | `supabase/functions/create-payment/index.ts` | Validates fees, ensures school subaccount + student DVA, creates pending intent, returns DVA details |
| `paystack-webhook` | `supabase/functions/paystack-webhook/index.ts` | HMAC-SHA512 verified `charge.success` (`channel: "dedicated_nuban"`) settler |
| `verify-payment` | `supabase/functions/verify-payment/index.ts` | Polled / manual transfer check (DB check + Paystack customer transaction fallback) |
| Student checkout UI | `src/pages/SchoolStudentDashboard.tsx` | Fee selector, one-time phone prompt, DVA transfer card with Copy + live 5s polling |
| Public calculator | `src/pages/Calculator.tsx` | Live `quoteCheckout()` school-facing breakdown |

---

## 2. Money Model (`1.48%` Subaccount Split)

| School Fee (Base) | Parent Transfers | All-in Charge | Effective % | School Receives | Paystack DVA Fee | EduLedgerNG Net |
|---:|---:|---:|---:|---:|---:|---:|
| ₦5,000 | ₦5,076 | +₦76 | 1.52% | ≥ ₦5,000.00 | ₦50.76 | ₦24.37 (0.49%) |
| ₦10,000 | ₦10,151 | +₦151 | 1.51% | ≥ ₦10,000.00 | ₦101.51 | ₦48.73 (0.49%) |
| ₦30,000 | ₦30,451 | +₦451 | 1.50% | ≥ ₦30,000.00 | ₦300.00 *(cap)* | ₦150.68 (0.50%) |
| ₦50,000 | ₦50,752 | +₦752 | 1.50% | ≥ ₦50,000.00 | ₦300.00 *(cap)* | ₦451.13 (0.90%) |
| ₦100,000 | ₦101,503 | +₦1,503 | 1.50% | ≥ ₦100,000.00 | ₦300.00 *(cap)* | ₦1,202.25 (1.20%) |
| ₦150,000 | ₦152,254 | +₦2,254 | 1.50% | ≥ ₦150,000.00 | ₦300.00 *(cap)* | ₦1,953.36 (1.30%) |

---

## 3. Critical Invariants

1. **Unique customer email per student:** Paystack customers are created with `student-<uuid>@students.eduledgerng.com` (never `parent_email`), so siblings sharing a parent email always get distinct Paystack customers and distinct NUBANs.
2. **Legacy subaccount upgrade:** Any subaccount created previously with `percentage_charge: 0` is automatically updated to `1.48` on that school's next DVA payment via `PUT /subaccount/{code}`. Because Paystack resets `is_verified` on subaccount updates, run `PAYSTACK_SECRET_KEY=sk_live_... npm run paystack:unverified` and click **Verify Subaccounts** in Paystack Dashboard.
3. **Bank change re-binding:** Changing a school's bank details clears `paystack_subaccount_code` + `paystack_subaccount_pct` via the `guard_settlement_row` DB trigger. On the next payment, `create-payment` detects `dva.subaccount_code !== newSubaccountCode` and calls `POST /dedicated_account/split` to re-bind the student's permanent NUBAN to the new subaccount.
4. **Partial & direct transfers:** Unlike Checkout, DVAs accept any amount. `allocateDvaTransfer()` matches exact/near-exact quotes to pending intents, and credits `schoolSettledKobo(grossKobo)` (`98.52%`) across selected/oldest unpaid fees for partial or unplanned direct bank transfers.
5. **Migration order:** Apply `supabase/migrations/20261220120000_paystack_dva.sql` → deploy edge functions (`create-payment`, `verify-payment`, `paystack-webhook`, `student-auth`) → deploy frontend.
