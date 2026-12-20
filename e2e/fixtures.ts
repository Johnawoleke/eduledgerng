import { Page, Route } from "@playwright/test";

// Deterministic fixtures for a mocked school + student. Tuition is unpaid (₦5,000)
// and Books is fully paid (₦2,000) so the outstanding balance is exactly ₦5,000.
export const SCHOOL = { id: "school-1", name: "Test High School", slug: "test-school", settings: {} };
export const STUDENT = {
  id: "stu-1",
  student_id: "TST-1234",
  name: "Ada Test",
  class: "JSS1",
  must_change_pin: false,
  school_id: "school-1",
};
export const SESSION = { id: "sess-1", name: "2026/2027", start_year: 2026, end_year: 2027, is_current: true, school_id: "school-1" };
export const TERM = { id: "term-1", session_id: "sess-1", name: "Term 1", term_number: 1, is_current: true, school_id: "school-1" };
export const FEE_ITEMS = [
  { id: "fee-tuition", name: "Tuition", amount: 5000, paid: 0, status: "unpaid", session_id: "sess-1", term_id: "term-1" },
  { id: "fee-books", name: "Books", amount: 2000, paid: 2000, status: "paid", session_id: "sess-1", term_id: "term-1" },
];

// student-auth mints an opaque session token on login; every later privileged
// call carries that instead of the student's password.
export const SESSION_TOKEN = "e2e0000000000000000000000000000000000000000000000000000000000000";

// Everything still owed, in EVERY period, with the term it belongs to. The
// dashboard reads this rather than deriving a split from the period selector,
// so the mock has to carry it or the whole "what you owe" section is absent.
export const OWING = FEE_ITEMS
  .filter((f) => f.amount - f.paid > 0)
  .map((f) => ({ ...f, period_label: `${SESSION.name} · ${TERM.name}` }));

export const studentAuthResponse = {
  student: STUDENT,
  school: SCHOOL,
  feeItems: FEE_ITEMS,
  owing: OWING,
  owing_total: OWING.reduce((s, f) => s + (f.amount - f.paid), 0),
  arrears: [] as unknown[],
  arrears_total: 0,
  payments: [] as unknown[],
  sessions: [SESSION],
  terms: [TERM],
  session_token: SESSION_TOKEN,
  session_expires_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
};

export type Invocation = { name: string; body: Record<string, unknown> };

// Intercept every Supabase call and serve fixtures. Records edge-function
// invocations so tests can assert on them (e.g. what was sent to Paystack).
export async function mockSupabase(page: Page, invocations: Invocation[] = []): Promise<Invocation[]> {
  await page.route(/https:\/\/[a-z0-9]+\.supabase\.co\/.*/, async (route: Route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (url.includes("/functions/v1/")) {
      const name = url.split("/functions/v1/")[1].split("?")[0];
      let body: Record<string, unknown> = {};
      try {
        body = req.postDataJSON() as Record<string, unknown>;
      } catch {
        /* no body */
      }
      invocations.push({ name, body });
      if (name === "student-auth") return json(studentAuthResponse);
      if (name === "student-set-pin") return json({ success: true, session_token: SESSION_TOKEN });
      // A password change revokes every prior session and issues a fresh one.
      if (name === "change-pin") {
        return json({
          success: true,
          session_token: `${SESSION_TOKEN.slice(0, -1)}1`,
          session_expires_at: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        });
      }
      // Paystack DVA is the live payment flow.
      if (name === "create-payment") {
        return json({
          mode: "dva",
          gateway: "paystack_dva",
          payment_id: "pay-dva-e2e-1",
          reference: "EDU-DVA-E2E-TEST",
          base_amount: 5000,
          service_charge: 76,
          processing_fee: 50.76,
          platform_fee: 24.37,
          total_ngn: 5076,
          parent_phone: "+2348012345678",
          dva: {
            bank_name: "Paystack-Titan",
            account_number: "9652872022",
            account_name: "EDULEDGERNG/ADA TEST",
          },
        });
      }
      if (name === "verify-payment") return json({ success: false, status: "pending" });
      return json({});
    }

    if (url.includes("/rest/v1/schools")) return json(SCHOOL); // .maybeSingle() -> object
    if (url.includes("/rest/v1/sessions")) return json([SESSION]);
    if (url.includes("/rest/v1/terms")) return json([TERM]);
    if (url.includes("/rest/v1/")) return json([]);
    return json({});
  });

  // Stub the checkout the app redirects to, so we never hit a real gateway.
  await page.route("**/e2e/gateway-stub", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<html><body><h1>Gateway Stub Checkout</h1></body></html>",
    })
  );

  return invocations;
}

// ---------------------------------------------------------------------------
// Admin dashboard
//
// The roster upload is the primary onboarding path and had no e2e coverage at
// all, which is how a bug that silently discarded students survived in it. This
// mocks just enough for the dashboard to render: a signed-in owner, one school,
// and empty lists for everything else.
// ---------------------------------------------------------------------------
export const ADMIN_USER = { id: "user-1", email: "owner@test.school", aud: "authenticated", role: "authenticated" };

export async function mockAdmin(page: Page, invocations: Invocation[] = []): Promise<Invocation[]> {
  await page.addInitScript(() => {
    // supabase-js reads its session straight out of localStorage on boot.
    const token = {
      access_token: "e2e-fake-access-token",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "e2e-fake-refresh",
      user: { id: "user-1", email: "owner@test.school", aud: "authenticated", role: "authenticated" },
    };
    // supabase-js namespaces its storage key by project ref, and dev mode
    // points at staging while production is hardcoded. Write both rather than
    // guessing which build the test is running against.
    for (const ref of ["ifonivphhfplntzshtsb", "vmqeqwszeekzkvtxkebv"]) {
      localStorage.setItem(`sb-${ref}-auth-token`, JSON.stringify(token));
    }
  });

  await page.route(/https:\/\/[a-z0-9]+\.supabase\.co\/.*/, async (route: Route) => {
    const req = route.request();
    const url = req.url();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (url.includes("/auth/v1/user")) return json(ADMIN_USER);
    if (url.includes("/auth/v1/token")) {
      return json({ access_token: "e2e-fake-access-token", token_type: "bearer", expires_in: 3600, refresh_token: "r", user: ADMIN_USER });
    }

    if (url.includes("/functions/v1/")) {
      const name = url.split("/functions/v1/")[1].split("?")[0];
      let body: Record<string, unknown> = {};
      try { body = req.postDataJSON() as Record<string, unknown>; } catch { /* none */ }
      invocations.push({ name, body });
      return json({ success: true });
    }

    if (url.includes("/rest/v1/profiles")) return json({ must_change_password: false });
    if (url.includes("/rest/v1/schools")) return json(SCHOOL);
    if (url.includes("/rest/v1/school_admins")) return json({ role: "owner" });
    if (url.includes("/rest/v1/sessions")) return json([SESSION]);
    if (url.includes("/rest/v1/terms")) return json([TERM]);

    // The insert the upload makes. Record it so a test can assert exactly which
    // students were sent — the thing that silently went wrong before.
    if (url.includes("/rest/v1/students") && req.method() === "POST") {
      let body: unknown = [];
      try { body = req.postDataJSON(); } catch { /* none */ }
      invocations.push({ name: "students.insert", body: { rows: body } as Record<string, unknown> });
      return json(Array.isArray(body) ? body : [body]);
    }

    if (url.includes("/rest/v1/")) return json([]);
    return json({});
  });

  return invocations;
}
