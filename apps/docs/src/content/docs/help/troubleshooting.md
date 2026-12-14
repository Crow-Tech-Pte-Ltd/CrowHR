---
title: Troubleshooting
description: Fixes for common Crow HR problems with sign-in, single sign-on, invitations, people imports and payroll runs.
---

Open **Account menu → Help** in Crow HR for instructions and shortcuts for your role. If an error offers **Help with this error**, the linked topic includes its request reference. If you cannot sign in, use **Help signing in** on the sign-in page.

For problems with the server itself (startup errors, setup code, backups, proxies), see [troubleshooting the server](/docs/self-hosting/troubleshooting/).

## Signing in

| Symptom | What to do |
| --- | --- |
| Sign-in keeps failing or is slow for someone who is sure of their password | After 10 wrong passwords from one network within 15 minutes, each further attempt has to wait (doubling up to 30 seconds), and the message stays the same. Wait a minute and try again, or an owner uses **Clear sign-in lockout** in Settings → Members. |
| Everyone in the office is rate-limited at once | The server sees one IP for everyone because it does not trust your proxy. Set `TRUSTED_PROXIES` ([reverse proxy](/docs/self-hosting/reverse-proxy/)). |
| "You were signed out after a period of inactivity" | The idle timeout (default 30 minutes) passed. Owners can change it in Settings → Security. |
| Signed out immediately after signing in | `PUBLIC_URL` does not match the address in the browser, or it is `https` while the browser uses `http`. |
| Every page says to set up two-step verification | Your role requires it and the 7-day grace period is over. Enrol, or ask an owner to change the [MFA policy](/docs/admin/mfa/). This also applies when you sign in with Google or another provider that doesn't report MFA. |
| "Password sign-in is disabled" | Your organisation uses single sign-on; use the provider's button. Owners can always use their password. |
| Asked for the password again before saving | Sensitive actions need a sign-in within the last 10 minutes. This is expected. |
| The owner lost their password and authenticator | On the server: `crowhr reset-owner-mfa --email <owner>` ([CLI](/docs/self-hosting/cli/#reset-owner-mfa)). |

## Single sign-on

| Symptom | What to do |
| --- | --- |
| "Sign-in with Google/Microsoft/… failed" | The reason is in Settings → Audit log, event `auth.sso_failed`: `state_mismatch` (expired or replayed attempt, try again), `hd_mismatch`, `tid_mismatch`, `email_not_verified`, `not_provisioned`. |
| "Your account has not been set up in …" | No member with that email. Invite them, or have them use the invitation link. |
| The provider's button is missing on the sign-in page | It is switched off, or not fully configured (Singpass without a client ID or keys). Test it and switch it on in Settings → Security. |
| Redirect URI mismatch at the provider | Register exactly the URI Crow HR showed; it is built from `PUBLIC_URL`. |

## Invitations and email

| Symptom | What to do |
| --- | --- |
| Invitation emails do not arrive | Without `SMTP_URL`, nothing is emailed: copy the link from Settings → Members. With SMTP, check Settings → Notifications for failures and your provider's SPF/DKIM for `MAIL_FROM`. |
| "Invitation expired" | Links last 7 days. Resend from Settings → Members; the old link stops working. |
| Imported employees got no invitation link | Without SMTP, import invitations are not shown. Resend them from Settings → Members. |

## People

| Symptom | What to do |
| --- | --- |
| "This NRIC's check letter does not match" | Check the last letter against the card. FINs starting with M are supported. |
| `duplicate_id_number` on a new hire | The person worked here before. Use **Rehire** to keep their history. |
| Cannot archive a department | Current employees use it; the message links to them. Move them first. |
| A foreigner cannot be hired | Add a work pass valid on the start date first. |
| A salary change is refused for a past month | That month's payroll is approved or paid. Mark the change retroactive; the next run flags the back pay. |

## Payroll

A run's issues are written out in words. The rule ID below (such as `EA_FINAL_PAY_LATE`) is on the issue icon's tooltip, and in the employee drawer under **Rule IDs, for support**.

| Issue code or symptom | What to do |
| --- | --- |
| Run cannot be submitted: company profile | Add UEN, CSN and address in Settings → Company. |
| `409` "recompute the run" on submit | Records or items changed after computing, or another run of the same month was approved since (it changes CPF ceilings and the month's SDL). Recompute, review, submit again. |
| `409` "waiting for approval" on submit | Another run of the month for some of the same employees is waiting. Have it approved or rejected first, then recompute and submit this one. |
| `409` on approving a run: "withdraw it to draft, recompute it" | Another run of the month was approved or changed after this one was computed, so its CPF or SDL is out of date. Withdraw the run, recompute it, submit it again. |
| `OT_NOT_STATUTORY` | The employee is not covered by Part 4 of the Employment Act (basic pay above the limit, not covered by the Act, or flagged as a manager or executive on the Job tab). For overtime from attendance this is judged on the day it was worked, so it can differ from the employee's pay or role now. Choose **Enter the overtime amount** on the issue and enter the contractual amount. |
| `PH_GROSS_RATE_REQUIRED` | A public holiday falls on the employee's off day and is paid as an extra day's gross pay. Classify the allowances it names in **Payroll → Allowance treatment**, or, for hourly or rostered staff, choose **Enter holiday pay** and enter the day's gross pay. |
| `ALLOWANCE_GROSS_RATE_UNSET` | A warning: an allowance paid in the run has no answer for the gross rate of pay. Set it in **Payroll → Allowance treatment** before a holiday on an off day or an encashment request needs it. |
| `YTD_BEFORE_CROWHR_MISSING` | Import [YTD opening balances](/docs/people/importing/#year-to-date-opening-balances) for months paid before Crow HR. |
| `CPF_LOW_WAGE_CAPPED_AW_UNSUPPORTED` | A case CPF has no rule for. Compute that employee's CPF with CPF Board's guidance and pay outside Crow HR, or adjust the AW timing. |
| Scheduled days / days worked missing | The employee has no fixed working week. Add both items for the month. |
| Deduction over the limit | Reduce the deduction by the amount shown; the 50% overall limit is only a warning on final pay. |
| `CPF_RATES_ASSUMED_CARRIED_FORWARD` | The month is beyond CPF's published tables. Check the rates when CPF publishes them. |
| Payslips cannot be released, naming an item | A mandatory payslip item is missing, often the employer's legal name. Fix the record. |
| Employee cannot see their payslip | It is not released yet, or the run is not approved. |
| An employee is missing from the bank file | They have no bank account current on the pay date; the download lists excluded employees. |
| An employee is missing from the EZPay file | Foreign employees with SHG and no S/T number are listed for you to key in EZPay. |

## Attendance

| Symptom | What to do |
| --- | --- |
| A punch is missing or incorrect | Open your timesheet and request a correction. Check the request in your Inbox. |
| The app refuses a clock-in | Allow location access if your organisation uses it. Check whether the company requires a particular workplace network or location. Ask your administrator to review the attendance policy. |
| Your leave balance looks wrong | Check the leave year and any pending requests. Ask HR to review the entitlement, carry-over and any prior corrections. |

## Still stuck

Employees should give their company administrator the **technical summary** from Help. An owner can see additional health checks in **Help → Server, backups and errors**, and open a support email draft. The summary uses the area, version, UTC check time, request reference when available, and the owner’s fixed health categories. Review it before sharing. Describe what happened and what you expected, using fictional staff details where needed.

Self-hosted owners can run `docker compose exec app crowhr doctor` and use the request reference to find the matching line in the app logs. Keep server logs within your company. If you can reproduce a software bug with fictional data, share those steps in a [public issue](https://github.com/Crow-Tech-Pte-Ltd/CrowHR/issues) or use the support email draft.
