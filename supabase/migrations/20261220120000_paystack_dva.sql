-- =============================================================================
-- PAYSTACK DEDICATED VIRTUAL ACCOUNTS (DVA) — PERMANENT STUDENT ACCOUNT NUMBERS
--
-- Moves EduLedgerNG from Paystack Checkout (1.5% + ₦100, cap ₦2,000) to
-- Paystack Dedicated Virtual Accounts (1%, cap ₦300) split directly to each
-- school's Paystack subaccount (1.48% main share, main bears DVA fee).
--
-- Net effect:
--   * Parents transfer to their child's permanent Paystack-Titan NUBAN
--   * Parent surcharge drops to a flat ~1.50% (whole-Naira rounded)
--   * School receives 100% of its set fee via automated Paystack subaccount
--     settlement (no Transfers API fees, no ₦50 outbound transfer stamp duty)
--
-- Additive and idempotent. Safe to run ahead of edge-function & frontend
-- deploys. Run on prod via SQL editor; on staging via `supabase db push`.
-- =============================================================================

-- 1. Optional parent/guardian phone number on students (Paystack requires a
--    phone number when creating a customer + assigning a DVA).
alter table public.students
  add column if not exists parent_phone text;

comment on column public.students.parent_phone is
  'Optional parent/guardian phone number (E.164, e.g. +2348012345678). Required '
  'by Paystack to issue a Dedicated Virtual Account; prompted once at first '
  'payment if not provided by the school.';

-- 2. Permanent Paystack DVA per student.
--    Separate table with member-only SELECT and NO client write policies, so
--    nobody holding the anon key or an admin JWT can forge or hijack a
--    student''s payment account number.
create table if not exists public.student_virtual_accounts (
  id                            uuid primary key default gen_random_uuid(),
  student_id                    uuid not null unique references public.students(id) on delete cascade,
  school_id                     uuid not null references public.schools(id) on delete cascade,
  paystack_customer_id          bigint,
  paystack_customer_code        text not null,
  paystack_dedicated_account_id bigint,
  bank_name                     text not null,
  bank_slug                     text not null,
  account_number                text not null unique,
  account_name                  text not null,
  -- School subaccount currently attached to this DVA via Paystack split.
  -- Compared against school_settlement on every payment so a bank-details
  -- change automatically re-binds the DVA via POST /dedicated_account/split.
  subaccount_code               text not null,
  active                        boolean not null default true,
  created_at                    timestamptz not null default now(),
  updated_at                    timestamptz not null default now()
);

comment on table public.student_virtual_accounts is
  'Permanent Paystack Dedicated Virtual Account (NUBAN) per student. Written '
  'only by service-role edge functions; read by school members via RLS and by '
  'students via student-auth / create-payment.';

create index if not exists student_virtual_accounts_school_id_idx
  on public.student_virtual_accounts (school_id);

create index if not exists student_virtual_accounts_customer_code_idx
  on public.student_virtual_accounts (paystack_customer_code);

alter table public.student_virtual_accounts enable row level security;

drop policy if exists eduledger_student_virtual_accounts_select on public.student_virtual_accounts;
create policy eduledger_student_virtual_accounts_select
  on public.student_virtual_accounts
  for select
  using (public.is_school_member(school_id));

-- No INSERT / UPDATE / DELETE client policies: service role only.

-- 3. Partial index for matching incoming DVA transfers against open pending
--    payment intents for a student.
create index if not exists payments_student_pending_idx
  on public.payments (student_id, date desc)
  where status = 'pending';

-- Clean up the legacy 'squad' default on payments.gateway.
alter table public.payments
  alter column gateway set default 'paystack_dva';

-- 4. Extend guard_settlement_row() so paystack_subaccount_pct (which tracks
--    whether the school's subaccount has been configured with the DVA 1.48%
--    split) is protected and cleared on bank-details changes too.
create or replace function public.guard_settlement_row()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  c_protected constant text[] := array[
    'paystack_subaccount_code',
    'paystack_bank_code',
    'paystack_subaccount_pct',
    'squad_sub_merchant_id',
    'squad_bank_code'
  ];
  v_bank_changed boolean;
  k text;
begin
  new.settings := coalesce(new.settings, '{}'::jsonb);
  new.updated_at := now();

  if tg_op = 'INSERT' then
    if auth.uid() is not null then
      foreach k in array c_protected loop
        new.settings := new.settings - k;
      end loop;
    end if;
    return new;
  end if;

  v_bank_changed :=
    new.bank_name is distinct from old.bank_name
    or new.account_number is distinct from old.account_number;

  if auth.uid() is not null then
    foreach k in array c_protected loop
      new.settings := new.settings - k;
      if not v_bank_changed and coalesce(old.settings, '{}'::jsonb) ? k then
        new.settings := jsonb_set(new.settings, array[k], old.settings -> k);
      end if;
    end loop;
    return new;
  end if;

  if v_bank_changed then
    foreach k in array c_protected loop
      if new.settings -> k is not distinct from coalesce(old.settings, '{}'::jsonb) -> k then
        new.settings := new.settings - k;
      end if;
    end loop;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_settlement_row() from public, anon, authenticated;
grant execute on function public.guard_settlement_row() to service_role;
