---
title: Running payroll
description: Create, compute, review, approve and pay a monthly payroll run in Crow HR, plus off-cycle and adjustment runs.
---

A payroll run covers one organisation and one calendar month. It moves through four states:

**Draft** (inputs editable) → **In review** (waiting for approval) → **Approved** → **Paid** (locked).

## 1. Create the run

**Payroll → New payroll run**. Choose the month and kind:

| Kind | Who is in it | Use it for |
| --- | --- | --- |
| Monthly (regular) | Everyone employed in the month | The normal monthly payroll. One per month. |
| Off-cycle final pay | The employees you choose; they are then left out of that month's regular run | Paying a leaver before the regular run. |
| Off-cycle bonus | One-off payments only | A bonus paid outside the regular run. CPF is recomputed for the whole month and the difference charged. |
| Adjustment | Created by reopening an approved or paid run | Corrections (see below). |

The pay date defaults from [payroll settings](/docs/payroll/settings/).

## 2. Add the month's items

Basic pay and recurring allowances come from People. Some items arrive on their own from the other modules each time the run is computed (see [items fed from other modules](#items-fed-from-other-modules) below); everything else is an item on the run, entered by hand:

- **Earnings**: bonus, commission, back pay, other earnings. Each is ordinary wages (OW) or additional wages (AW); an AW item needs the date it became **due and payable**, inside the run's period (CPF keys the AW ceiling to that date).
- **Overtime**: minutes worked and the period in which they were worked. For employees covered by Part 4 of the Employment Act, the pay is computed with the statutory rate on their basic pay and role on the day the overtime was worked (the last date of an overtime period you typed in; an item without dates is the run's own period, on the pay at its end); for others, enter the contractual amount (the run blocks with `OT_NOT_STATUTORY` until you do). Overtime fed from attendance keeps the classification it was approved under, whatever the pay is by the time it is paid. If no pay or employment record covers the day worked, the run blocks with `OT_AMOUNT_REQUIRED` (before any `OT_NOT_STATUTORY` check) rather than use a record from another date.
- **No-pay leave** in days, **hours** for hourly-paid staff, and **scheduled days / days worked** for staff without a fixed working week, when they are not fed.
- **Deductions**, each in an Employment Act category (accommodation, amenities, damage or loss, advance, loan, unauthorised absence, court order or tax, co-operative society, written consent and others), plus **CPF AW recovery** for an AW top-up (see [limitations](/docs/payroll/limitations/#cpf)).

### Items fed from other modules

When the run is computed, Crow HR adds these items itself, each labelled with where it came from:

| Item | From | Rule |
| --- | --- | --- |
| No-pay leave, unpaid infant care leave, unpaid company leave | [Leave](/docs/leave/leave/#how-leave-reaches-payroll) | Approved days in the run's period, in half days. A no-pay leave item you enter for the same date replaces it. |
| Overtime | [Attendance](/docs/attendance/attendance/#how-approved-overtime-reaches-payroll) | Approved overtime claims for dates in the period, plus earlier approved claims that no run has paid yet. Items you enter are added on top, so don't enter the same hours twice. |
| Regular hourly work | [Approved timesheets](/docs/attendance/attendance/#payroll-from-approved-timesheets-only) | Hours use the rate on the date worked. Every employed date needs usable approval coverage. A manual hours item replaces the entire feed for that employee in the run. |
| Days worked | Attendance | Rostered staff who clock in. An item you enter wins. |
| Scheduled days | [Published rosters](/docs/scheduling/scheduling/#payroll-scheduled-days) | Only when the whole month is published and the employee was employed all month. An item you enter wins. |
| Claims reimbursement | [Claims](/docs/claims/claims/#through-payroll) | Approved claims paid with payroll, approved by the end of the month and not yet paid. Shown under "Reimbursements (not wages)": no CPF, not in gross pay. |
| Public holiday pay | [Leave rules](/docs/leave/leave/#public-holidays-and-days-in-lieu) | With **Pay an extra day (payroll)**, one day's gross pay for each public holiday on an off day, for employees covered by the Employment Act on a monthly rate and a fixed week. For others the run blocks until you enter the day's gross pay ([holiday pay and contractual overtime](/docs/payroll/settings/#holiday-pay-and-contractual-overtime-on-a-run)). |
| Leave encashment | [Leave](/docs/leave/leave/#encash-unused-leave) | Approved encashment requests, approved before both the pay date and the end of the period. Additional wages, CPF-liable. |

Fed overtime, holiday pay, encashment and claims are each paid by one run only: recomputing keeps them, another run skips them, deleting a draft run releases them, and an adjustment run pays only the difference. Bonus-only off-cycle runs take none of these; a leaver's final-pay run takes theirs. Fed overtime carries minutes only: for overtime not covered by Part 4 on the day it was worked, or worked while paid by the hour, the run blocks (`OT_NOT_STATUTORY`, `OT_AMOUNT_REQUIRED`) until you enter the contractual amount for it in the employee's drawer ([holiday pay and contractual overtime](/docs/payroll/settings/#holiday-pay-and-contractual-overtime-on-a-run)). Something approved after you computed the run makes **Submit for approval** ask you to recompute.

## 3. Compute and review

**Recompute** calculates every employee from the current records and the items. The overview shows, in this order:

1. **Blocking issues** and **warnings**, each with a link to its source and a link to where it is fixed: the employee's drawer with the item ready to fill in (holiday pay, an overtime amount, hours, scheduled days, an item to correct), **Allowance treatment**, the company profile or the employee's record. Each issue's rule ID (for support and the [troubleshooting](/docs/help/troubleshooting/) page) is on its icon's tooltip.
2. **Who gets what**: net pay to employees, the total to CPF Board (CPF, SHG and SDL, as in the CPF EZPay file) and the foreign worker levy estimate. Gross pay, CPF and the other columns are totalled in the table's **Total** row.
3. **Changes since last month**: joiners, leavers, pay changes, new items.
4. **The employee table**: dense, numbers right-aligned. Move with the arrow keys or `j`/`k`, open an employee with Enter, close with Escape, and step through employees in the drawer with `[` and `]`.

![October 2026 payroll overview: one blocking issue, the warnings, and what goes to employees, CPF Board and the levy (fictional company)](../../../assets/screens/payroll-run-overview.webp)

The drawer shows every line of that employee's pay, the **CPF working** and the issues. See [reading the CPF working](/docs/payroll/cpf-working/).

Things that block submission:

- missing UEN, CSN or address on the company profile;
- a case the statutory engine refuses (for example `CPF_LOW_WAGE_CAPPED_AW_UNSUPPORTED`): the rest of the run still computes;
- deductions over the Employment Act limits (the 50% overall limit is only a warning on final pay);
- negative net pay;
- staff without a fixed week whose scheduled days and days worked are missing;
- an AW item dated outside the run's period.

Warnings do not block: a pay date more than 7 days after the period (salary) or 14 days after the period in which overtime was worked, missing year-to-date opening balances, back pay owed from a retroactive change, rates for future years carried forward.

## 4. Submit and approve

**Submit for approval** needs a computation with no blocking issues whose inputs still match the records. If someone changed a salary or an item after you computed, submission fails with `409` and asks you to recompute.

**Several runs in one month** (a regular run, a bonus run, final pay, an adjustment) depend on each other. CPF ceilings, SHG and CDAC for an employee count what the month's other approved runs paid them, and SDL is worked out once for the whole month and each run is charged the difference. So:

- Only one run at a time can wait for approval for the same employee and month. Submitting a second one is refused with `409` until the first is approved or rejected, even when both are submitted at the same moment.
- Approving a run, or returning an approved run to draft, can change what the month's other runs should charge. A run needs recomputing only when it did: when what the month's other runs paid the same employees changed, or when its own SDL charge would now be different. Then submitting it is refused with `409` ("Recompute the run"), and a run already waiting for approval is refused on approval, with a message that names the cause. Withdraw the run, recompute it, and submit it again. A run whose figures are still right is submitted and approved as usual.
- Runs for different employees can wait together. If the first one approved leaves the other's SDL charge unchanged (for example when the S$2 minimum applies to both), nothing more is needed. If it changes it, the other run is recomputed with the first one's SDL counted, so the month's SDL and the [CPF EZPay file](/docs/payroll/cpf-ezpay-file/)'s SDL line add up to the same amount whichever order they were approved in.
- You can't return an approved run to draft while another run of the month was computed on top of it, or a later month used its CPF year-to-date figures. The same goes when the month's other runs would no longer charge the SDL the month owes without it, as can happen in a month approved before runs were serialised. Reopen it as an adjustment instead.

The run goes through the [approvals engine](/docs/approvals/approvals/) as a **Payroll runs** request with the net total. By default an **owner** approves. An owner who submitted the run may approve it themselves when nobody else can; that decision is recorded as self-approved. Someone who entered or edited earnings for themselves on the run can never approve it, even as an owner: the approval summary names them, and another eligible owner must decide. A rejection returns the run to draft with the approver's comment. You can **withdraw** a run in review back to draft.

## 5. Release, pay, file

After approval:

- **Release payslips** (unless automatic release is on). Employees then see them under Payslips. See [payslips](/docs/payroll/payslips/).
- Download the [CPF EZPay file](/docs/payroll/cpf-ezpay-file/) and upload it in CPF EZPay.
- Download the [bank file](/docs/payroll/bank-file/) (needs a recent sign-in) and upload it to your bank, or pay another way.
- **Mark paid** once the money has gone out. This locks the run and marks the claims it reimbursed as paid, dated the pay date.

Crow HR does not submit anything to CPF Board, IRAS or your bank itself.

## Correcting an approved or paid run

**Return to draft** (an approved run that is not marked paid) is for a change that must not be paid as an adjustment, such as an employee's new bank account: give the reason, kept in the audit log, then recompute and approve the run again. Its payslips are hidden from employees until it is released again. It is refused once a later run of the year has used this run's CPF figures; reopen it as an adjustment instead.

**Reopen as an adjustment** creates an adjustment run for the same month, starting from a copy of the original inputs, with a reason kept in the audit log. The original run, its payslips and its files never change; it is marked superseded only when the adjustment is approved. The adjustment charges only the difference in CPF, SHG and SDL, its payslips are labelled as a revision and show the net amount still to pay (or overpaid), and its EZPay file is a supplementary file.

Adjustments do not recompute later months. If you reopen a month after later months were finalised, Crow HR warns; CPF's year-end (or last-month) AW recomputation absorbs the difference.

## Every result is reproducible

Each employee's result is computed from a stored snapshot of their inputs and the rate tables used. Inputs and results are stored with SHA-256 hashes, and recomputing a snapshot gives a byte-identical result, so you can show later exactly how a figure was produced.

## Leave encashment

Approved [leave encashment](/docs/leave/leave/#encash-unused-leave) enters the next regular run, or a leaver's off-cycle **Final pay** run, as **Leave encashment (N days)** (hours for balances kept in hours), and appears in the run's change list. Its amount and rate working are fixed when the request is made: the payslip shows basic pay and each included allowance, the monthly and daily gross rate, the quantity and the rounding. Encashment is additional wages and CPF-liable, with the normal AW ceiling.
