---
title: Claims
description: Expense claims in Crow HR - claim types and caps, receipts and upload checks, foreign currency, approvals, and reimbursement through payroll or outside it.
---

Employees file expense claims under **Claims**, with a photo or PDF of each receipt. Claims go through [approvals](/docs/approvals/approvals/) and are then reimbursed with the next payroll run, or paid by transfer and recorded as paid. Owners and HR admins set up claim types under **Settings → Claim types**.

## Claim types

A claim type has:

- a **name** and a **code** (2 to 32 capitals, digits or underscores, such as `TRANSPORT`), used in approval rules and exports;
- a **category**: medical, dental, transport, meals, entertainment, travel, phone, training or other. Medical receipts and details are shown only to HR, the employee and the current approver;
- a **receipt rule**: **Always required**, **Required above an amount** (a line strictly above it) or **Not needed**;
- an optional **cap** per employee: **Per claim**, **Per calendar month** or **Per calendar year**, one cap per type;
- **Who can claim**: employment types (full-time, part-time, contract, intern; none ticked means everyone), and whether it is **Available during probation**;
- whether **lines may carry GST**, whether it is a **taxable benefit**, how it is **paid** by default (**With payroll** or **By transfer, outside payroll**) and an optional **GL code** for your accounts.

On an empty list, Crow HR offers a starter set you can edit:

| Type | Receipt | Cap | Who can claim |
| --- | --- | --- | --- |
| Transport | Above S$20 | none | Everyone |
| Meals | Above S$10 | none | Everyone |
| Client entertainment | Always | none | Everyone |
| Medical (outpatient) | Always | S$500 a year | Everyone |
| Dental | Always | S$300 a year | Everyone |
| Mobile phone | Always | S$50 a month | Full-time |

Types are archived, not deleted, once used: an archived type disappears from the claim form, and a draft that still uses it can't be submitted. **Restore** brings it back.

The **submission window** (default 90 days, from 7 to 730) is how long after the expense date a claim may be filed.

Whether an employee can use a type (employment type, probation) is checked against their employment record as it is today, not on the expense date.

## Filing a claim

**My claims** shows your claims and totals ("S$15.20 waiting for approval · S$0.00 to be paid · S$18.40 paid this year") with tabs for **Waiting**, **To be paid**, **Paid**, **Drafts** and **Closed**. **Paid this year** counts claims by their payment date, from 1 January to 31 December in Singapore time: a payment you scheduled for January shows from 1 January, not before. Each tab lists 50 claims a page; when there are more, previous and next buttons under the list, with "51–100 of 101", take you to the rest. Click **Claim** or **Amount** in the table header to sort the whole list (not just the page you are on); the other columns aren't sortable, because the list is paged. **New claim** opens the claim form:

![The new claim form: snap a receipt or choose a file, then currency, amount, type, date, merchant and description (fictional company)](../../../assets/screens/claims-new-claim.webp)

1. **Snap receipt** (opens the phone camera) or **Choose file**.
2. Currency and amount, the type, the date, the merchant and a description.
3. **Add another expense** for more lines: a claim holds 1 to 30 lines, each with up to 5 receipts, and can mix types.
4. **Submit**, or **Save draft** to finish later. Drafts are only checked for structure; the full checks run on submit, and a claim that fails them stays as a draft.

If the claim types can't be loaded (a dropped connection, for example), the form says so, keeps everything you have entered and chosen, and **Try again** loads them again; it never reads that as "no claim types are set up". Choosing another employee clears the types that employee can't use only once their types have loaded.

Submitting checks that each line's type is open to you, the date is not in the future or older than the submission window, required receipts are attached and every merchant is filled in. The claim then gets a number such as `C-0004`. Lists and exports sort claim numbers in number order, so `C-10000` comes after `C-9999`.

### Filing for an employee

Owners and HR admins can file a claim for any employee, for example from a paper form or a receipt handed in at the office. **New claim** (on **My claims** or **All claims**; **New claim for an employee** if your account isn't linked to an employee record) has a **Claim for** field at the top: search by name or employee number, or keep **Me**. The claim types, caps and receipts then follow that employee: only the types they may use are offered, the remaining cap is theirs, and receipts are uploaded as theirs. Choosing another employee removes receipts already attached, because a receipt belongs to the employee it was uploaded for.

The claim is the employee's: it goes to their approver, they see it under **My claims**, and either they or you can withdraw it while it is waiting. A draft you save for an employee stays theirs when you edit it. Only owners and HR admins see the **Claim for** field; managers and payroll admins file their own claims only.

### Caps

Caps are per employee and type, counted by expense date in Singapore time (the calendar month or year of the expense). The form shows what is left as you type ("S$30.00 left of S$100.00 in October"). On submit, this claim plus your waiting, approved and paid claims must fit the cap; on approval it is checked again against approved and paid claims, so two claims that each fit cannot both be approved over the cap. The error names the numbers: "Mobile phone has a monthly cap of S$50.00: used S$35.50, pending S$0.00, remaining S$14.50 for October 2026. This claim asks for S$20.00. Reduce the amount to S$14.50 or less."

### Duplicate receipts

A receipt file that is already attached to another submitted claim is flagged, not blocked: "Possible duplicate of claim C-0002: the same receipt image is attached there." The approver decides.

## Receipts

- **Accepted**: PDF, JPEG, PNG, WebP and HEIC/HEIF, up to **10 MB**. The type is checked from the file's content, never its name or extension; anything else is refused with "This file is not a PDF or image. Upload a photo or PDF of the receipt". Files that look like a disguised web page, script or archive are refused too.
- **Viewing**: JPEG, PNG and WebP receipts preview in the app. PDFs open in your PDF viewer, and HEIC files are stored but not previewed ("Preview not available. Download to view."). Downloads are served with the detected type and headers that stop the browser running them.
- **Who sees them**: the employee, approvers, HR and payroll admins, and managers for their team; for medical and dental-category lines, only owners, HR admins, the employee and the approver whose task is open.
- **Deleting a receipt**: you can delete a receipt you uploaded while no claim uses it. If you delete it at the same moment a claim is saved or submitted with it, one of the two wins: the claim is refused with "a receipt is missing. Upload it again", or the delete is refused because the receipt is on a claim. A claim never ends up with a receipt that has been deleted.
- **Uploads never attached**: a receipt that is on no claim line (for example one removed from a draft, or left behind when a draft is deleted) is deleted once it is 7 days old. Receipts on any claim, drafts included, are kept.

:::caution[Scanning is optional]
Without a configured scanner, receipts are stored **unscanned** and usable after the content and size checks; owners see that scanning is off. With your own clamd configured (`CLAMAV_HOST` / `CLAMAV_PORT`), receipts are scanned in the background and must come back clean before the claim can be submitted. Infected files are removed and the uploader is notified; a receipt that can't be scanned after three attempts stays blocked. See [server configuration](/docs/self-hosting/configuration/#optional-virus-scanning).
:::

## Foreign currency

Pick the currency on a line and enter the **rate in SGD per 1 unit** (up to 6 decimal places), for example the rate on your card statement. The form shows the SGD amount as you type. Crow HR does not fetch exchange rates.

Each line is converted once and rounded half-up to the cent: MYR 125.50 at 0.301234 is S$37.80. The claim total is the sum of the rounded lines. Currencies without cents (JPY, KRW, VND) and with three decimals (KWD) are handled. GST can be entered only on SGD lines, from a tax invoice, and never more than the amount.

Approvers see the original amount, the rate and the SGD amount ("MYR 125.50 @ 0.301234").

### Unusual rates

When a submitted claim's rate is more than 20% above or below the last rate used in your organisation for that currency, the claim page and the approval request show a warning: "MYR 0.400000 is 33.34% above the last MYR rate used, 0.300000 on 2 Nov 2026." It is a prompt to check the receipt or card statement, never a block; the approver decides.

The last rate used is the rate on the most recently submitted other claim with a line in that currency, among claims submitted before this one that are still waiting, approved or paid (the last such line on it). Drafts, rejected and withdrawn claims don't count, nor do other lines of the same claim. Exactly 20% doesn't warn, and the first claim in a currency has nothing to compare with.

## Approval

A submitted claim goes through the approval engine as a **Claims** request. The default chain is the employee's **manager**, then an **HR admin**, each escalating after 3 days. Under **Settings → Approvals** you can add rules, for example an extra owner step for claims of S$1,000 or more, or a different chain for certain claim types. A claim with several types is matched on its largest type by SGD amount.

- Approvers decide from **Home** or the **Inbox**; the request links to the claim with its receipts and any duplicate flags.
- Rejecting needs a comment, which the employee sees ("Not approved: …").
- The employee can withdraw a claim while it is waiting, and **Copy to new draft** a rejected or withdrawn claim to fix and resubmit it.

**Claims → All claims** (owners, HR admins, payroll admins) or **Team claims** (managers) lists everything in scope with tabs **Waiting**, **To pay**, **Paid**, **Closed** and **All**, 50 claims a page with previous and next buttons under the list (a new tab, search, type or sort starts again at the first page). **Claim**, **Amount** and, on the Waiting tab, **Waiting** sort the whole list; the other columns aren't sortable, because the list is paged. The line under the title counts every matching claim and says what the amount covers: "101 claims · S$50.00 on this page" when there is more than one page, "7 claims · S$412.30 in total" when they all fit on one. It shows how many days a claim has been waiting, totals by expense date (by type, department, employee or month, with GST), and **Export** of the line register, totals and payout register as CSV or Excel.

## Reimbursement

### Through payroll

Approved claims to be paid **with payroll** are added to the employee's next regular monthly run automatically:

- A run picks up every approved, unpaid claim whose **approval date** (Singapore time) is on or before the last day of the run's month. The payroll cutoff day in payroll settings only drives the reminder; it does not hold claims back.
- When the run is computed, those claims are reserved for it so no other run can pay them. Discarding a draft run releases them.
- A claim approved **after the run was computed** but while it is still a draft makes **Submit for approval** fail with a request to recompute, which picks it up.
- A claim approved **after the run was submitted**, or after the month ended, **rolls over** to the next month's run.
- The payslip shows one line per claim type ("Claims reimbursement: Transport") under **Reimbursements (not wages)**. Reimbursements are not wages: they add to net pay but not gross pay, attract no CPF and exempt business reimbursements are not reported in IR8A. Cash reimbursements marked taxable are included in IR8A d1; review [tax classifications](/docs/payroll/ir8a-export/#taxable-cash-reimbursements).
- When the run is marked **paid**, its claims become **Paid**, dated the run's pay date.

Off-cycle bonus runs pay no claims; an off-cycle final-pay run pays the leaver's approved claims. An adjustment run of a month carries that month's claims over without paying any claim twice.

### Outside payroll

Claims whose types are paid **by transfer**, or any approved claim you choose to pay yourself, are recorded on **Claims → All claims → To pay**. Tick the claims, **Mark N paid**, and enter the date paid and the bank or FAST/PayNow reference. Ticks apply to the page in front of you, which holds at most 50 claims: changing the tab, search, type, sort or page clears them, and **Mark N paid** and its confirmation always list exactly the claims ticked. To pay more than 50, mark one page, then the next. (The server itself accepts up to 200 claims in one payment.) If the ticked claims change while the confirmation is open, for example because payroll picked one up, it closes without paying and asks you to tick again. The batch is refused if any claim is already in a payroll run, paid or not approved. A claim marked paid outside payroll is never paid again by payroll. Each one is audit-logged with the reference. Only owners and payroll admins can mark claims paid.

![Marking an approved claim paid outside payroll with the date and FAST reference (fictional company)](../../../assets/screens/claims-mark-paid.webp)

## Who can do what

| | Owner | HR admin | Payroll admin | Manager | Employee |
| --- | --- | --- | --- | --- | --- |
| File claims | Anyone | Anyone | Own | Own | Own |
| See claims | All | All | All | Team | Own |
| Edit claim types | Yes | Yes | — | — | — |
| Mark paid outside payroll | Yes | — | Yes | — | — |
| Claims report and exports | Yes | Yes | Yes | — | — |

Owners and HR admins file claims for any employee ([Filing for an employee](#filing-for-an-employee)). See the [permission matrix](/docs/roles-and-permissions/).

## Claim reports

**Reports → Claims** has five reports, each with CSV and Excel downloads: claims by type, department or month (with GST totals), claims waiting by age (more than 7 days flagged), cap usage by employee for a month, the payout register, and the claim lines register. Merchants, descriptions and receipt counts of medical lines are shown only to owners and HR admins; payroll admins see the amounts. See [Reports](/docs/reports/running-reports/) for how each figure is worked out.

## Not available

- Automatic exchange rates.
- Mileage or per-diem claim types, and corporate cards.
- Non-cash benefits as claims: record them under Payroll → Year end ([Appendix 8A](/docs/payroll/ir8a-export/#appendix-8a-and-8b-benefits-and-share-gains)). The **Taxable benefit** flag covers cash reimbursements in IR8A d1.
