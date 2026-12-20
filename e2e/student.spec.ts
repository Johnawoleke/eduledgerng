import { test, expect } from "@playwright/test";
import { mockSupabase, studentAuthResponse, SESSION_TOKEN, type Invocation } from "./fixtures";

// Log in as the mocked student and land on the dashboard.
async function login(page: import("@playwright/test").Page) {
  await page.goto("/school/test-school");
  await page.getByPlaceholder("e.g. EDU/2024/001").fill("TST-1234");
  await page.getByPlaceholder("Enter your password").fill("password");
  await page.getByRole("button", { name: "Sign In" }).click();
  await expect(page).toHaveURL(/\/school\/test-school\/student/);
  await expect(page.getByText(/Welcome, Ada/i)).toBeVisible();
}

test.describe("Student payment flow", () => {
  test("logs in and sees the dashboard", async ({ page }) => {
    await mockSupabase(page);
    await login(page);
    await expect(page.getByRole("button", { name: /^Pay ₦/ })).toBeVisible();
  });

  // The exact production shape when this was reported: student-auth had been
  // deployed 47s after the commit adding `owing`, and 36 minutes BEFORE the one
  // adding `totals`. So `owing` arrived and `totals` did not — and the page did
  // `setTotals(data.totals)` then rendered `totals.billed`, which throws. The
  // dashboard did not hide the button; it crashed before drawing it.
  for (const missing of [["totals"], ["owing", "owing_total", "totals"]]) {
    test(`the dashboard still pays when student-auth omits ${missing.join(", ")}`, async ({ page }) => {
      await mockSupabase(page);
      await page.route(/\/functions\/v1\/student-auth/, async (route) => {
        const body = { ...(studentAuthResponse as Record<string, unknown>) };
        for (const k of missing) delete body[k];
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      });
      const crashes: string[] = [];
      page.on("pageerror", (e) => crashes.push(e.message));
      await login(page);
      await expect(page.getByRole("button", { name: /^Pay ₦/ })).toBeVisible();
      expect(crashes, "the dashboard must not throw on a older student-auth").toEqual([]);
    });
  }

  test("payment breakdown adds the ~1.5% DVA service charge ON TOP of the school fee", async ({ page }) => {
    const invocations: Invocation[] = [];
    await mockSupabase(page, invocations);
    await login(page);

    await page.getByRole("button", { name: /^Pay ₦/ }).click();

    // Only the unpaid Tuition (₦5,000) is selectable; Books is already paid.
    await page.getByRole("checkbox").first().check();

    const dialog = page.getByRole("dialog");
    await expect(
      dialog.locator("div").filter({ hasText: /^School Fees₦5,000$/ })
    ).toBeVisible();
    await expect(dialog.getByText(/Service & Transfer Charge/i)).toBeVisible();
    await expect(dialog.getByText("₦76", { exact: true })).toBeVisible(); // ₦5,000 -> ₦5,076 whole Naira
    await expect(page.getByRole("button", { name: /Pay ₦5,076/ })).toBeVisible();
  });

  test("paying collects parent phone once, calls create-payment, and shows the permanent DVA", async ({ page }) => {
    const invocations: Invocation[] = [];
    await mockSupabase(page, invocations);
    await login(page);

    await page.getByRole("button", { name: /^Pay ₦/ }).click();
    await page.getByRole("checkbox").first().check();
    await page.getByLabel(/Parent\/Guardian Phone Number/i).fill("08012345678");
    await page.getByRole("button", { name: /^Pay ₦5,076/ }).click();

    // Shows the student's permanent Paystack-Titan transfer details in the modal.
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Transfer to Pay")).toBeVisible();
    await expect(dialog.getByText("Paystack-Titan")).toBeVisible();
    await expect(dialog.getByText("9652872022")).toBeVisible();
    await expect(dialog.getByText("₦5,076")).toBeVisible();

    const created = invocations.find((i) => i.name === "create-payment");
    expect(created).toBeTruthy();
    expect(created!.body.session_token).toBe(SESSION_TOKEN);
    expect(created!.body).not.toHaveProperty("pin");
    expect(created!.body.parent_phone).toBe("08012345678");
    const feePayments = created!.body.fee_payments as { fee_item_id: string; amount: number }[];
    expect(feePayments).toEqual([{ fee_item_id: "fee-tuition", amount: 5000 }]);
  });

  test("shows permanent DVA card with 1.5% total and sent-vs-credited charge breakdown on history & receipt", async ({ page }) => {
    await mockSupabase(page);
    await page.route(/\/functions\/v1\/student-auth/, async (route) => {
      const body = {
        ...studentAuthResponse,
        virtual_account: {
          bank_name: "Paystack-Titan",
          account_number: "9652872022",
          account_name: "EDULEDGERNG/ADA TEST",
        },
        payments: [
          {
            id: "pay-direct-1",
            reference: "T-DIRECT-5000",
            date: "2026-12-20T10:00:00.000Z",
            method: "Bank Transfer (DVA)",
            gateway: "paystack_dva",
            status: "success",
            amount: 4926,
            expected_total_kobo: 500000,
            items: ["fee-tuition|Tuition|4926"],
            session_id: "sess-1",
            term_id: "term-1",
          },
        ],
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });

    await login(page);

    // #3: Permanent DVA card with exact transfer total including 1.5%
    await expect(page.getByText("Your Permanent Transfer Account")).toBeVisible();
    await expect(page.getByText("9652872022")).toBeVisible();
    await expect(page.getByText(/₦5,076/)).toBeVisible();
    await expect(page.getByText(/includes ₦76 ~1\.5% service charge/i)).toBeVisible();

    // #2: Sent vs credited breakdown on the payment history row
    await expect(page.getByText(/Transferred ₦5,000.*₦74 service charge.*₦4,926 credited/)).toBeVisible();

    // #2 on the Receipt page too
    await page.getByRole("button", { name: /View/i }).click();
    await expect(page.getByText("Total Transferred")).toBeVisible();
    await expect(page.getByText("Credited to School Fees")).toBeVisible();
    await expect(page.getByText("₦5,000", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("₦4,926", { exact: true }).first()).toBeVisible();
  });
});

test.describe("Student self-service password change", () => {
  test("changes password via the dashboard and confirms success", async ({ page }) => {
    const invocations: Invocation[] = [];
    await mockSupabase(page, invocations);
    await login(page);

    await page.getByRole("button", { name: "Change password" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Current password").fill("password");
    await dialog.getByLabel("New password", { exact: true }).fill("newpass123");
    await dialog.getByLabel("Confirm new password").fill("newpass123");
    await dialog.getByRole("button", { name: "Change password" }).click();

    await expect(page.getByText(/signed out on any other devices/i)).toBeVisible();

    // Goes through change-pin, which re-authenticates with the CURRENT password:
    // a session token alone must not be enough to take over an account.
    const call = invocations.find((i) => i.name === "change-pin");
    expect(call).toBeTruthy();
    expect(call!.body).toMatchObject({
      student_id: "TST-1234",
      old_pin: "password",
      new_pin: "newpass123",
    });
  });
});
