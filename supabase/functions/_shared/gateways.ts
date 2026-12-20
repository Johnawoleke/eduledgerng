// Gateway adapters for Paystack (Dedicated Virtual Accounts + Subaccounts).
//
// Backend only — talks to Paystack's API and reads secrets. The money maths
// lives in _shared/gatewayMoney.ts, which is mirrored to the frontend.
import {
  SUBACCOUNT_PERCENTAGE_CHARGE,
  type GatewayId,
} from "./gatewayMoney.ts";
import { matchBankCode, type BankRef } from "./bankNames.ts";
import { isTerminalFailure } from "./paymentOutcome.ts";

export { matchBankCode, normaliseBankName, type BankRef } from "./bankNames.ts";

export interface VerifyResult {
  success: boolean;
  failed: boolean;
  status: string;
  amountPaidKobo: number | null;
  metadata: Record<string, unknown>;
  raw: unknown;
}

export interface SettlementArgs {
  schoolName: string;
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankCode?: string;
}

export interface DedicatedAccountInfo {
  customerId: number | null;
  customerCode: string;
  dedicatedAccountId: number | null;
  bankName: string;
  bankSlug: string;
  accountNumber: string;
  accountName: string;
}

export interface DvaTransaction {
  reference: string;
  amountPaidKobo: number;
  paidAt: string | null;
  receiverAccountNumber: string | null;
  customerCode: string | null;
  raw: Record<string, unknown>;
}

const PAYSTACK_API = "https://api.paystack.co";

const requirePaystackKey = (): string => {
  const key = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!key) throw new Error("PAYSTACK_SECRET_KEY not set");
  return key;
};

export const paystackSecret = (): string | undefined =>
  Deno.env.get("PAYSTACK_SECRET_KEY");

/** Where a school's Paystack subaccount code lives in school_settlement.settings. */
export const settlementKey = (_id?: GatewayId): string => "paystack_subaccount_code";

// ---------------------------------------------------------------------------
// Subaccounts (1.48% platform share; main account bears Paystack's DVA fee)
// ---------------------------------------------------------------------------

/**
 * Ensure an existing Paystack subaccount carries the target `percentage_charge`
 * (1.48% for the DVA split model).
 *
 * Only sends PUT when the stored rate actually differs, because Paystack resets
 * `is_verified` whenever a subaccount is updated.
 */
export const ensureSubaccountPercentage = async (
  subaccountCode: string,
  expectedPct = SUBACCOUNT_PERCENTAGE_CHARGE
): Promise<{ updated: boolean; verified: boolean | null }> => {
  const key = requirePaystackKey();
  const getRes = await fetch(
    `${PAYSTACK_API}/subaccount/${encodeURIComponent(subaccountCode)}`,
    { headers: { Authorization: `Bearer ${key}` } }
  );
  const getData = await getRes.json();
  if (!getRes.ok || !getData?.data) {
    throw new Error(getData?.message || "Could not verify school settlement subaccount");
  }

  const currentPct = Number(getData.data.percentage_charge);
  const verified = typeof getData.data.is_verified === "boolean" ? getData.data.is_verified : null;
  if (Number.isFinite(currentPct) && Math.abs(currentPct - expectedPct) < 0.001) {
    return { updated: false, verified };
  }

  const putRes = await fetch(
    `${PAYSTACK_API}/subaccount/${encodeURIComponent(subaccountCode)}`,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ percentage_charge: expectedPct }),
    }
  );
  const putData = await putRes.json();
  if (!putRes.ok || putData?.status === false) {
    throw new Error(putData?.message || "Could not update school subaccount split percentage");
  }
  return { updated: true, verified: false };
};

/**
 * Create (or reuse) a school's Paystack subaccount configured for DVA splits
 * (`percentage_charge: 1.48`).
 *
 * Reuses an existing subaccount pointing at the same account number so we do
 * not create duplicate subaccounts that each require a manual Verify click in
 * Paystack's dashboard.
 */
export const createSettlementAccount = async (
  args: SettlementArgs
): Promise<{ id: string; extra: Record<string, unknown> }> => {
  const key = requirePaystackKey();
  if (!args.bankCode) throw new Error("A bank code is required to create a Paystack subaccount");

  const existing = await findSubaccount(key, args.accountNumber);
  if (existing) {
    await ensureSubaccountPercentage(existing, SUBACCOUNT_PERCENTAGE_CHARGE);
    return {
      id: existing,
      extra: {
        paystack_bank_code: args.bankCode,
        paystack_subaccount_pct: SUBACCOUNT_PERCENTAGE_CHARGE,
      },
    };
  }

  const res = await fetch(`${PAYSTACK_API}/subaccount`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      business_name: args.schoolName,
      settlement_bank: args.bankCode,
      account_number: args.accountNumber,
      percentage_charge: SUBACCOUNT_PERCENTAGE_CHARGE,
    }),
  });
  const data = await res.json();
  const code = data?.data?.subaccount_code;
  if (!res.ok || !code) {
    throw new Error(data?.message || "Paystack could not create the school's subaccount");
  }
  return {
    id: String(code),
    extra: {
      paystack_bank_code: args.bankCode,
      paystack_subaccount_pct: SUBACCOUNT_PERCENTAGE_CHARGE,
    },
  };
};

// ---------------------------------------------------------------------------
// Dedicated Virtual Accounts (one permanent Paystack-Titan NUBAN per student)
// ---------------------------------------------------------------------------

/** Split a full student name into Paystack's required first_name + last_name. */
export const splitStudentName = (
  fullName: string,
  fallbackLast = "Student"
): { firstName: string; lastName: string } => {
  const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "Student", lastName: fallbackLast };
  if (parts.length === 1) return { firstName: parts[0], lastName: fallbackLast };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
};

/**
 * Create (or update) a Paystack customer for one student.
 *
 * The customer email MUST be unique per student (not the parent's email) so
 * siblings sharing a parent email each receive their own distinct DVA NUBAN
 * and webhook reconciliation always knows which student was paid for.
 */
export const ensurePaystackCustomer = async (args: {
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  metadata?: Record<string, unknown>;
}): Promise<{ customerId: number | null; customerCode: string }> => {
  const key = requirePaystackKey();
  const res = await fetch(`${PAYSTACK_API}/customer`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: args.email,
      first_name: args.firstName,
      last_name: args.lastName,
      phone: args.phone,
      metadata: args.metadata ?? {},
    }),
  });
  const data = await res.json();
  const code = data?.data?.customer_code;
  if (!res.ok || !code) {
    throw new Error(data?.message || "Could not create Paystack customer for student");
  }

  // If the customer already existed before (e.g. phone was previously missing),
  // ensure phone + name are set before assigning the DVA.
  if (!data?.data?.phone || data.data.phone !== args.phone) {
    await fetch(`${PAYSTACK_API}/customer/${encodeURIComponent(String(code))}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        first_name: args.firstName,
        last_name: args.lastName,
        phone: args.phone,
      }),
    });
  }

  const id = Number(data?.data?.id);
  return {
    customerId: Number.isFinite(id) ? id : null,
    customerCode: String(code),
  };
};

/**
 * Bind (or re-bind) a Paystack DVA to a school's subaccount. Called whenever a
 * school changes its settlement bank so existing student DVAs immediately route
 * to the new subaccount.
 */
export const updateDedicatedAccountSplit = async (
  accountNumber: string,
  subaccountCode: string
): Promise<void> => {
  const key = requirePaystackKey();
  const res = await fetch(`${PAYSTACK_API}/dedicated_account/split`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      account_number: accountNumber,
      subaccount: subaccountCode,
    }),
  });
  const data = await res.json();
  if (!res.ok || data?.status === false) {
    throw new Error(data?.message || "Could not attach school subaccount to virtual account");
  }
};

/**
 * Provision a permanent Paystack Dedicated Virtual Account for a student and
 * bind it directly to the school's Paystack subaccount.
 *
 * Uses `test-bank` under `sk_test_...` (Paystack's sandbox bank) and
 * `titan-paystack` (falling back to `wema-bank`) under `sk_live_...`.
 */
export const createDedicatedAccount = async (args: {
  customerId: number | null;
  customerCode: string;
  subaccountCode: string;
}): Promise<DedicatedAccountInfo> => {
  const key = requirePaystackKey();
  const banksToTry = key.startsWith("sk_test_")
    ? ["test-bank"]
    : ["titan-paystack", "wema-bank"];

  let lastError = "Could not create virtual account";

  for (const preferredBank of banksToTry) {
    const res = await fetch(`${PAYSTACK_API}/dedicated_account`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        customer: args.customerCode,
        preferred_bank: preferredBank,
        subaccount: args.subaccountCode,
      }),
    });
    const data = await res.json();
    const d = data?.data;
    if (res.ok && d?.account_number) {
      const accountNumber = String(d.account_number);
      // Belt-and-suspenders: if Paystack returned an existing DVA whose split
      // points elsewhere, ensure it is bound to this school's current subaccount.
      const boundSub = d?.split_config?.subaccount;
      if (boundSub !== args.subaccountCode) {
        await updateDedicatedAccountSplit(accountNumber, args.subaccountCode);
      }
      const dvaId = Number(d.id);
      return {
        customerId: args.customerId,
        customerCode: args.customerCode,
        dedicatedAccountId: Number.isFinite(dvaId) ? dvaId : null,
        bankName: String(d?.bank?.name || (preferredBank === "titan-paystack" ? "Paystack-Titan" : "Wema Bank")),
        bankSlug: String(d?.bank?.slug || preferredBank),
        accountNumber,
        accountName: String(d?.account_name || ""),
      };
    }
    lastError = String(data?.message || lastError);
  }

  throw new Error(lastError);
};

// ---------------------------------------------------------------------------
// Verification & Transaction Lookup
// ---------------------------------------------------------------------------

/** Verify a single legacy/checkout transaction by reference. */
export const verifyPaystackReference = async (reference: string): Promise<VerifyResult> => {
  const key = requirePaystackKey();
  const res = await fetch(
    `${PAYSTACK_API}/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${key}` } }
  );
  const data = await res.json();
  const d = data?.data ?? {};
  const status = String(d.status ?? "unknown");
  return {
    success: status === "success",
    failed: isTerminalFailure(status),
    status,
    amountPaidKobo: Number.isFinite(Number(d.amount)) ? Number(d.amount) : null,
    metadata: (d.metadata ?? {}) as Record<string, unknown>,
    raw: data,
  };
};

/**
 * Fetch recent successful DVA transfers for a Paystack customer. Used by
 * verify-payment as a fallback if a parent clicks "I've paid" before the
 * webhook arrives.
 */
export const listRecentDvaTransactions = async (
  customerId: number,
  sinceIso?: string
): Promise<DvaTransaction[]> => {
  const key = requirePaystackKey();
  const url = new URL(`${PAYSTACK_API}/transaction`);
  url.searchParams.set("customer", String(customerId));
  url.searchParams.set("status", "success");
  url.searchParams.set("perPage", "10");
  if (sinceIso) url.searchParams.set("from", sinceIso);

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${key}` },
  });
  const data = await res.json();
  if (!res.ok || !Array.isArray(data?.data)) return [];

  const out: DvaTransaction[] = [];
  for (const row of data.data) {
    if (String(row?.status) !== "success") continue;
    const ch = String(row?.channel || row?.authorization?.channel || "");
    if (ch !== "dedicated_nuban") continue;
    const ref = String(row?.reference || "");
    const amt = Number(row?.amount);
    if (!ref || !Number.isFinite(amt) || amt <= 0) continue;
    out.push({
      reference: ref,
      amountPaidKobo: amt,
      paidAt: row?.paid_at ? String(row.paid_at) : null,
      receiverAccountNumber: row?.authorization?.receiver_bank_account_number
        ? String(row.authorization.receiver_bank_account_number)
        : null,
      customerCode: row?.customer?.customer_code ? String(row.customer.customer_code) : null,
      raw: row as Record<string, unknown>,
    });
  }
  return out;
};

// ---------------------------------------------------------------------------
// Bank lookup & Subaccount inspection
// ---------------------------------------------------------------------------

const fetchNigerianBanks = async (key: string): Promise<BankRef[]> => {
  const banks: BankRef[] = [];
  let next: string | null = null;

  for (let page = 0; page < 20; page++) {
    const url = new URL(`${PAYSTACK_API}/bank`);
    url.searchParams.set("currency", "NGN");
    url.searchParams.set("perPage", "100");
    url.searchParams.set("use_cursor", "true");
    if (next) url.searchParams.set("next", next);

    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${key}` } });
    const data = await res.json();
    if (!res.ok || !Array.isArray(data?.data)) break;

    banks.push(...(data.data as BankRef[]));
    next = (data?.meta?.next as string | null) ?? null;
    if (!next) break;
  }
  return banks;
};

const findSubaccount = async (
  key: string,
  accountNumber: string
): Promise<string | null> => {
  const wanted = String(accountNumber).replace(/\D/g, "");
  if (!wanted) return null;

  for (let page = 1; page <= 20; page++) {
    const url = new URL(`${PAYSTACK_API}/subaccount`);
    url.searchParams.set("perPage", "100");
    url.searchParams.set("page", String(page));

    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) return null;
    const data = await res.json();
    const rows = data?.data;
    if (!Array.isArray(rows) || rows.length === 0) return null;

    for (const row of rows) {
      const acct = String(row?.account_number ?? "").replace(/\D/g, "");
      if (acct && acct === wanted && row?.subaccount_code) {
        return String(row.subaccount_code);
      }
    }
    if (rows.length < 100) return null;
  }
  return null;
};

/** Whether Paystack has released this subaccount for payouts yet. */
export const subaccountVerified = async (
  subaccountCode: string
): Promise<boolean | null> => {
  const key = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!key || !subaccountCode) return null;
  const res = await fetch(`${PAYSTACK_API}/subaccount/${encodeURIComponent(subaccountCode)}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const v = data?.data?.is_verified;
  return typeof v === "boolean" ? v : null;
};

/** Resolve a Nigerian bank name to the code Paystack expects. */
export const resolveBankCode = async (bankName: string): Promise<string | null> => {
  const key = Deno.env.get("PAYSTACK_SECRET_KEY");
  if (!key) return null;
  const banks = await fetchNigerianBanks(key);
  if (!banks.length) return null;
  return matchBankCode(banks, bankName);
};
