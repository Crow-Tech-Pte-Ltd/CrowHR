---
title: Limitations and what needs your judgement
description: What Crow HR does not do, statutory questions it cannot settle for you, and the results you must check before paying or filing.
---

Crow HR computes what the cited rules say and shows its working, but some questions have no published answer, some inputs only you know, and some features are not built. This page lists them. Nothing here, or elsewhere in these docs, is legal, tax or CPF advice.

## Decisions that are yours

Crow HR does not decide these; it computes from what you enter.

- **OW or AW.** Each earning is marked ordinary or additional wages by the person entering it, and each allowance type is CPF-liable OW unless changed. Use CPF's guidance on [what constitutes wages](https://www.cpf.gov.sg/employer/employer-obligations/what-constitutes-wages-for-cpf-contributions).
- **The date an AW became due and payable**, which keys the AW ceiling.
- **Retroactive pay**: a later-decided increment is AW of the month paid; one paid late by mistake is OW of the original months and needs those months recomputed (reopen them as adjustments).
- **Whether a deduction is permitted** under Employment Act s 27, and that you have the employee's written consent where needed. Crow HR checks the amount limits, not the legal basis.
- **"Days worked"** for incomplete-month salary: whether outpatient sick leave or childcare leave counts is your policy.
- **SPR rate options** (F/G, F/F): record them only after CPF approves the joint election.
- **Opening balances** when you start mid-year: they drive the AW ceiling for the rest of the year.

## CPF

- **2028 rates are not published.** From January 2028 the 2027 tables are carried forward with warning `CPF_RATES_ASSUMED_CARRIED_FORWARD`. Re-check when CPF publishes the new rates.
- **Low-wage months with capped AW** (total wages above S$50 and up to S$750 with AW over the ceiling) are refused with `CPF_LOW_WAGE_CAPPED_AW_UNSUPPORTED`: CPF publishes no rule, so the run blocks for that employee.
- **Open questions** (no official answer found): whether AW payable in one year but paid in the next also changes the rate table; whether a known leaving month should shorten the AW ceiling estimate before the last month; when an approved SPR F/G or F/F election takes effect and whether it can be reversed; mid-month changes of residency.
- **AW top-up recovery** (CPF Act s 7(9)): the employee share of a top-up on earlier AW may be deducted with a "CPF AW recovery" item until 30 June of the following year; otherwise the employer bears it, shown as "Employee share absorbed". Remittance never waits for recovery. Recovering other CPF arrears caused by the employer is blocked; the s 7(6A) route (non-negligent error, with consent) and waivers for leavers are not supported.
- **CPF late-payment interest** is not computed.

## Payroll inputs

- **Fed inputs**: approved unpaid leave, approved overtime, rostered staff's days worked and scheduled days, and approved claims reach the run automatically ([items fed from other modules](/docs/payroll/running-payroll/#items-fed-from-other-modules)). To pay a claim by transfer, mark it paid outside payroll under Claims before computing the run.
- **Regular hourly work** can come from approved timesheets when the corresponding payroll setting is on and all employed days are covered. The run asks for manual hours when an old approval lacks daily records, punches are incomplete, or overtime, special days or leave need review. Manual hours replace the automatic hours for that employee in the run.
- **Fed overtime has no amount**: for overtime not covered by Part 4 on the day it was worked, or worked while the employee was paid by the hour, approved overtime from attendance blocks the run until you enter the contractual amount on the run ([holiday pay and contractual overtime](/docs/payroll/settings/#holiday-pay-and-contractual-overtime-on-a-run)).
- **Rest-day and public-holiday work premiums** are entered by hand. Pay for a public holiday on an off day is automatic for monthly-paid staff on a fixed week; for hourly or rostered staff you enter the amount on the run. A holiday on a rest day gives a substitute day off.
- **Leave encashment**, including days encashed at year end, is paid only after an approved request. The employee's active allowances must first be classified for the gross rate in **Payroll → Allowance treatment** ([allowance treatment](/docs/payroll/settings/#allowance-treatment)); for shift staff the request states the contractual average workdays per week.
- **Back pay** from a retroactive change is flagged on the next run (`BACKPAY_OWED`) but not computed; enter the amount as a "Back pay" item.
- **Staff without a fixed week** (rostered or shift) need scheduled days and days worked for an incomplete month; the run blocks without them. They come from published rosters and attendance when the whole month is covered, otherwise HR enters them. A mid-month rate change and SPR graduated-to-full conversion are blocked for these staff.
- **Not handled**: daily-rated and piece-rated pay.
- **Approval keeps one month consistent, not a whole year**: Crow HR refuses to approve a run when another run of the same month changed its CPF or SDL after it was computed. A later month waiting for approval when an earlier month is approved keeps its old CPF year-to-date figures (a warning says so, nothing blocks), so approve months in order.
- **Adjustments do not recompute later months**; CPF's December (or last-month) AW recomputation absorbs the difference, and Crow HR warns when you reopen an earlier month.

## Employment Act checks

- **Payment deadlines**: salary is checked against 7 days after the period (s 21(1)) and each overtime entry against 14 days after the period in which it was worked (s 21(2)). The Interpretation Act rule that moves a deadline falling on a Sunday or public holiday to the next day is not applied, so a run can be flagged a day early. Paying on a non-working day is allowed and only noted.
- **Deduction limits**: accommodation, amenities and services share one 25% cap; damage or loss, advances and loans are 25% each; all deductions together 50%, with employee CPF and SHG counting towards it; the 50% limit is only a warning on final pay.
- **Final pay timing** when the employer ends the employment (last day, or within 3 working days) is not checked yet.
- **Overtime rounding** has no MOM rule; the default reproduces MOM's published example.

## Files you upload

- **No direct submission** to CPF Board, IRAS or any bank. Crow HR produces files; you upload them.
- **CPF EZPay file**: built from CPF's specification and a golden-file test, not confirmed by CPF Board or accepted in a live submission. See [CPF EZPay file](/docs/payroll/cpf-ezpay-file/).
- **Bank file**: generic ISO 20022 `pain.001.001.03`, not mapped to any bank's guide and not tested with any bank. See [bank file](/docs/payroll/bank-file/).
- **IR8A**: rows for IRAS's import template, with Appendix 8A and 8B rows from the benefits and share gains recorded under Year end; several items are not filled, owned-premises 2a and 2b are keyed in myTax, and AIS API submission is not available. See [IR8A export](/docs/payroll/ir8a-export/).
- **Not available**: IR21 tax clearance, income tax withholding, bank-specific formats (DBS, OCBC, UOB and others), MOM or Myinfo integrations.

## Where the law or format is unclear

The independent review of the payroll choices marked these as **unclear**: the available sources do not settle them. Crow HR's current choice is shown; check it against your own advice.

| Question | Crow HR's choice |
| --- | --- |
| Should foreign employees' SHG appear in the EZPay file only as a fund summary, without detail records? | Crow HR excludes their contributions from the export totals and lists the employees for manual entry in CPF EZPay. |
| How is a top-up on earlier AW encoded in the EZPay file when the month has no new AW? | Reported in the current month's CPF amount, with no new AW in that month's AW column. |
| Is a pay date after the raw 7- or 14-day deadline always late, given the Interpretation Act rule for Sundays and public holidays? | Flagged as late on the raw count (may be a day early). |
| Should the bank file set a service level (FAST/GIRO), and which charge bearer? | No service level; charge bearer `SLEV`. Depends on your bank. |
| Are 8-character BICs and punctuation in references accepted? | Accepted by the generic file; some banks require 11 characters and plainer references. |

## Platform and sign-in

- **Singpass** requires a registered Login app and the official logo on the sign-in button. Test your production configuration before enabling it for staff. See [Singpass](/docs/admin/sso/singpass/).
- **Invitation and password-reset emails are not retried**: they are sent once, because their one-time links are never stored. If one doesn't arrive, resend the invitation or have an owner create a reset link. Other emails are retried.
- **A notification email can arrive twice in two rare cases**: if the server process stops after your mail server accepted a message but before Crow HR marked it sent, or a mail connection stalls for more than 10 minutes and then completes, the email is sent again about 10 minutes after the first attempt. Slow mail servers and several app replicas do not cause duplicates. A large backlog is sent over several one-minute ticks rather than all at once.
- **Changing the sign-in email needs SMTP**: the new address is verified by a link, so a server without email can't change it ([changing your sign-in email](/docs/admin/sign-in-methods/#changing-your-sign-in-email)). An owner can't change someone else's sign-in email.
- **No row-level security** in the database: isolation is enforced by the application and composite foreign keys, with a test that every route refuses another organisation's IDs.
- **The common-password list** is a curated list of a few hundred entries plus patterns, not a breach corpus.
- **Reverse proxies:** the Caddy, nginx and Traefik examples are tested automatically, with test certificates instead of Let's Encrypt; Cloudflare Tunnel was tested by hand ([reverse proxy](/docs/self-hosting/reverse-proxy/)).
- **Virus scanning is optional**: configure your own clamd with `CLAMAV_HOST` / `CLAMAV_PORT` ([configuration](/docs/self-hosting/configuration/#optional-virus-scanning)) and receipts, documents and medical certificates are scanned in the background. Without it, uploads are stored unscanned.
