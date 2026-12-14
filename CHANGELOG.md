# Changelog

All notable changes to Crow HR are recorded here. Versions follow [semantic versioning](https://semver.org/): the Docker image tags `1`, `1.x` and `1.x.y` move with it, and the `/api/v1` API stays additive-only within a major version.

## [Unreleased]

## [1.2.1] - 2026-12-15

Security maintenance for the 1.2.0 image and build tools. Upgrading is `docker compose pull && docker compose up -d`; nothing else changes.

### Security

- **The server image takes Alpine's security fixes at build time**: the pinned Bun base image lagged fixed `busybox` (CVE-2026-140044) and OpenSSL `libssl3`/`libcrypto3` (CVE-2026-107494) packages, so the image now runs `apk upgrade` before adding its own packages.
- **`cross-spawn` 7.1.2** (CVE-2026-137199, CVE-2026-137197), pulled in by the AI assistant connector's MCP SDK. The advisories concern Windows command lines and didn't apply to the Linux image, but the image audit flagged it.
- **Build tools**: drizzle-kit's loader uses `esbuild` 0.25 instead of 0.18 (moderate advisory about esbuild's development server, which drizzle-kit doesn't run). The override applies only to that loader, so other tools keep their own esbuild. It doesn't ship in the server image.

### Fixed

- `bun.lock` lists the workspaces at their released version again (it still said 1.1.1 in 1.2.0).
- **Developers**: the upper-case cross-organisation sweep capitalises only UUIDs (session token hashes are case-sensitive), and the payroll self-earnings upgrade test proves the payroll guard refuses the editor on its own, without the stored exclusion.
- **Developers**: two public-demo browser tests no longer fail on a busy machine: the slow-boot test leaves slack under its 30-second threshold, and the demo waits up to 20 seconds for the persona picker.

## [1.2.0] - 2026-12-14

Company branding, a read-only AI assistant connector, report PDFs and exports, help and diagnostics, localisation, dedicated hosting, and a bug-fix pass over payroll, overtime, claims, restores and email delivery. Upgrading from 1.1.x is `docker compose pull && docker compose up -d`: migrations run on start, and the API stays additive (contract 1.2). Back up first, as before every upgrade.

### Added

- **Help in the web app** gives employees and admins troubleshooting steps and role-appropriate shortcuts. It also provides a reviewable technical summary and an owner support email draft.
- Export data in the web app offers Excel, CSV and JSON for reports and the employee list, adds payroll registers and line items, leave requests and daily timesheets, and links to payslip, statutory and other native files.
- **Portable VPS install**. The hosted installer prepares a private Docker Compose project, handles HTTPS through Caddy, checks service health and exports encrypted backups. See the [operator runbook](deploy/hosted/README.md#start-on-a-vps-with-caddy).
- **Approved hourly work in payroll**: the approved-timesheets-only setting brings unambiguous, dated regular hours into an hourly employee's run. Payroll explains when it needs a manual amount.
- **Web controls for HR**: create allowance types and manage recurring allowances from hire or the Pay tab, adjust tracked leave balances, correct child records, set start times by work schedule, and file overtime on behalf of employees or refile a returned claim.
- **Dedicated hosting**: a digest-pinned Compose overlay binds the app to host loopback and checks for HTTPS, encrypted scheduled backups and the protected setup flow. See the [operator runbook](deploy/hosted/README.md).
- **Company branding**: the owner sets the web app logo and accent colour (Settings → Company → Appearance), shown on the company's sign-in page and in the app. Reports download as branded PDFs.
- **Read-only AI assistant connector** (off by default): on an HTTPS install the owner can let members connect ChatGPT or Claude to read their own Crow HR data through read-only tools, with tenant isolation, audit logging, per-account disconnect and 30-day connections ([AI assistants](https://hr.crow.sg/docs/admin/company-and-structure/#ai-assistants)).
- **Languages**: the web app and the public demo are available in Simplified Chinese, Malay and Tamil as well as English.
- **Encrypted off-host backups**: send `age`-encrypted backups to S3-compatible storage, with hosted recovery guidance ([backups](https://hr.crow.sg/docs/self-hosting/backups/)).
- **Shared Singpass login for hosted installs**, so a hosted company can sign in with Singpass through a managed relying party; customers still own their Singpass registration.
- **Reporting navigation** groups reports and export data, and wide Reports and Export data pages use two columns. The demo launches in one step and its work pass downloads as a real PDF.

### Security

- **One-time account links are scrubbed from error monitoring** (invites, password resets, setup codes), and release images are audited for vulnerabilities with dependency updates tracked.
- **Server dependencies patched**: `hono` 4.13.20 and `@hono/node-server` 2.1.11 fix moderate advisories in the web framework the server and the demo run on (a backslash in the path read as a separator, middleware skipped for some routes and mounts, `csrf()` not checking hyperlink-auditing requests, form validation skipped for some multipart requests, a crash on a reset WebSocket upgrade). The documentation site's `astro` 7.4.13 fixes two more. One moderate advisory remains, in a development tool that isn't shipped ([known limitations](docs/limitations.md#self-hosting)).
- **IDs are compared the same whatever their letter case**: an employee or membership ID sent in capitals is now treated exactly like the lowercase ID. Before, it could get past the "you can't change your own record" checks (an HR admin correcting their own attendance, a payroll admin changing their own bank details) and made managers' and employees' own records look like "not found".

### Changed

- **The server runs on Bun** (Hono's Node adapter, same image and compose file) with optional GlitchTip/Sentry tracing, and does less database work under load.
- **Approving a payroll run** is refused with a clear message when another run of the same month was approved or changed after it was computed and that changes its CPF or SDL: withdraw it, recompute and submit again. An approved run that another run of the month depends on can't be returned to draft; reopen it as an adjustment instead.
- **Loading claim types** and checking claim caps cost the same number of database queries however many capped claim types an organisation has.
- **`crowhr restore`** waits up to 2 minutes for the running app to stop and then stops with nothing changed; it has a new `--resume` option, and it no longer deletes the previous files folder until the whole restore has finished. The app container needs a restart policy (the shipped compose file has one).
- **Developers**: the cross-organisation test sweep counts a route as checked only when a valid request reached its handler, calls nested routes with real parent/child pairs, and repeats the sweep with uppercase IDs. Four new real-PostgreSQL concurrency suites (payroll month, overtime, outbox, restore) run in CI.

### Fixed

- **Concurrent approvals and escalation**: escalation skips requests locked by another decision, processes other due requests and retries failed work on a later sweep.
- **Nobody approves two steps of the same request**: a manager who was also an HR admin could approve a claim's manager step and then its HR step. A later step now goes to someone who hasn't approved the request (the other HR admins, then owners), and an earlier approver's decision on it is refused. When nobody else may decide it (one person is the manager, the only HR admin and the only owner), they decide it too and the chain and audit log mark it as a repeat approval, so requests never wait for ever. Migration `0022` adds the mark and applies it to requests already waiting where nobody else holds the step. The API gained `repeatApproval` on request detail tasks ([one person per step](https://hr.crow.sg/docs/approvals/approvals/#one-person-per-step)).
- **Docs home buttons**: "Set up with an AI agent" had no side padding, so its text touched its border.
- **The public demo works in Safari**: it never got past sign-in in Safari (and other WebKit browsers), showing "This page failed to load: The demo is still starting". WebKit ran the demo's background worker a second time and the second copy, without a database, answered every request. The worker now starts from a small entry script that nothing else imports, and the demo build fails if one does. **Reset** in Safari also kept the old copy; the page now stops the worker and deletes the copy itself. The demo's browser tests run in WebKit as well as Chromium.
- **Payroll runs of the same month stay consistent**: two runs for the same employee and month can no longer be submitted for approval at the same moment; exactly one enters review and the other is asked to recompute. SDL is now worked out from each employee's total pay across the month's runs that stand and rounded once, so the levy charged across several runs (including runs for different employees, an adjustment that lowers an earlier bonus, and runs approved without seeing each other) and the CPF EZPay SDL line equal working the month out in one go.
- **Overtime is checked and priced on the day it was worked**: an overtime claim can no longer be approved after a punch correction leaves the timesheet with less overtime than was claimed (the approver sees the overtime the timesheet shows now). Making a claim, approving it, and punching or correcting the same employee's timesheet take turns, and an HR correction that reopens a timesheet no longer fails while that employee's overtime is being approved. Overtime paid in a later month is classified and priced as on the work date, so a pay rise, pay cut or role change in between no longer turns contractual overtime into automatic statutory pay or the reverse; employees outside the Employment Act no longer get automatic overtime, and when no pay or employment record covers the day, payroll asks for the amount. Typed-in overtime with dates is priced on its work date too.
- **Claim receipts can't be lost to a race**: a receipt can no longer be deleted at the same moment a claim is saved or submitted with it; either the claim or the delete is refused, and a submitted claim never loses its receipt.
- **Claims lists show every claim**: My claims and All claims page through every claim (50 a page) instead of stopping at the first 100, and no longer repeat or skip claims that share a date or amount. Sorting by Claim, Amount or Waiting sorts the whole list. The All claims header says whether its amount covers this page or all matching claims, claims ticked to be marked paid always match what you see, and the payment confirmation reports what actually happened.
- **"Paid this year"** on My claims no longer counts payments dated in the following year.
- **The claim form keeps your work when claim types can't be loaded**: it shows a "Try again" message instead of saying no claim types are set up, and no longer clears the chosen types when you change the employee. Draft claims in All claims show "Draft" instead of an empty link.
- **Restores that stop part-way no longer leave a half-restored system**: a restore waits until every running Crow HR process has stopped serving requests and background jobs (coordinated through PostgreSQL, not clocks), keeps the app offline if it is interrupted (crash, full disk, failed file move or upgrade), keeps your previous files and the backup's copies, and `crowhr restore --resume` finishes it. The old app process restarts afterwards instead of continuing with the old encryption key. An uncertain database outcome is never treated as a rollback, a second `--force` restore no longer discards the first one's recovery state, `--secrets-only` can't run alongside another restore, and a start-up error such as a missing encryption key now exits instead of hanging.
- **Notification emails are sent once**: a slow batch can no longer be sent twice when another replica sweeps meanwhile, and a sender that stalled and answers late can no longer turn a sent email back into a retry. Retry and "sent at" times follow the real send or failure time, one email that can't be built no longer holds up the rest, and a sweep works for at most 45 seconds per tick so a large backlog no longer delays other background jobs.

## [1.1.1] - 2026-11-15

A small update: demo companies no longer take uploads from the mobile apps, and the docs gained a setup prompt for AI agents. Upgrading from 1.1.0 is `docker compose pull && docker compose up -d`; there are no migrations, and the API is unchanged apart from one more documented error on upload routes.

### Added

- **Docs for AI agents**: [Set up with an AI agent](https://hr.crow.sg/docs/self-hosting/ai-agent/) gives a ready-made prompt that lets a coding agent (Claude Code, Codex and others) install Crow HR with you, leaving secrets and the owner account to you. Every docs page has **Copy page** (the page as Markdown) and **Copy for my AI** under its title, and is also served as Markdown at `<page>.md`, with [llms.txt](https://hr.crow.sg/docs/llms.txt) and [llms-full.txt](https://hr.crow.sg/docs/llms-full.txt). API reference endpoints get a copy button.
- **Docs search engine details**: structured data (TechArticle, the software, a breadcrumb), a share image, and a `robots.txt` on hr.crow.sg that points at the docs sitemap.

### Changed

- **Demo companies take no uploads from the mobile apps**: a receipt photo from the app answers 403 `disabled_in_demo` with a message to add receipts in the browser instead. The apps' "Data Not Collected" store labels then hold on a demo server run by the apps' publisher. The web app's uploads are unchanged.

## [1.1.0] - 2026-11-13

Timesheet approval, IR8A Appendix 8A and 8B, demo companies for trying the mobile apps, dark mode, and many payroll, leave and approval fixes. Upgrading from 1.0.0 is `docker compose pull && docker compose up -d`: five migrations (`0017`–`0021`) run on the first start, after an automatic backup. The `/api/v1` API only gained things; the 1.0.0 iOS and Android apps keep working.

Check its results before you pay or file, and read the [project status](https://hr.crow.sg/docs/status/) and the [known limitations](https://hr.crow.sg/docs/payroll/limitations/) (full list: [docs/limitations.md](https://github.com/Crow-Tech-Pte-Ltd/CrowHR/blob/main/docs/limitations.md)).

### Added

- **Timesheet approval** (optional, off by default; Settings → Attendance): employees, or their managers, submit each month, half month or week for approval through the usual approval chains; managers approve or return it with a comment. An approved period is locked: punches, manager corrections and new overtime claims are refused, and an HR correction reopens it (audited, employee notified). Payroll can be set to take overtime and days worked only from approved timesheets. New API: `/api/v1/attendance/timesheets`.
- **Payroll → Year end**: record benefits-in-kind (IR8A Appendix 8A: housing, hotel stays, cars, home leave passages and other benefits) and share-plan gains (Appendix 8B) per employee. Crow HR values housing, cars, drivers and share gains with IRAS's formulas, shows the working, and adds IR8A d7 and d8. The IR8A download gains the template's Appendix 8A and 8B sheets for each part.
- **Payroll → Allowance treatment**: CPF liability, pro-ration and the Employment Act gross rate of pay per allowance type, with MOM and CPF guidance. Every run warns while an allowance it pays has no gross-rate answer, so a public holiday on an off day no longer blocks the run months after go-live. Every blocking issue, and leave encashment's question about an allowance, links to the screen that fixes it; an approved, unpaid run can go back to draft with a reason.
- **Demo companies** for a public demo server (`DEMO_COMPANIES=1`, off by default; never on a company's own install): anyone can open `/try`, get a private copy of the fictional Kopi Kaki in one tap and sign in by picking a person, in the browser and in the 1.0.0 mobile apps (link or QR code). Each copy is deleted with everything in it after 72 hours. Starts are limited per network (an IPv4 address or an IPv6 /48), per server per hour and in total; the limits keep counts only, never an address. Crow Tech runs one at [hr-demo.crow.sg/try](https://hr-demo.crow.sg/try). See [configuration](https://hr.crow.sg/docs/self-hosting/configuration/#demo-companies).
- **Sign-in email**: members change their own sign-in email, confirmed from a link sent to the new address (the old one is told). Needs SMTP; without it the web app says why it can't.
- **Organisations**: a switcher in the account menu for people in more than one organisation, and a company logo upload in Settings → Company.
- **Claims**: owners and HR file a claim for an employee from the web form; a warning when a claim's exchange rate is more than 20% from the organisation's last rate for that currency; receipts uploaded but never attached are deleted after 7 days.
- **Dark mode**: Theme (System, Light or Dark) in the account menu, kept per browser. Payslips and letters stay black on white.
- **Hiring and import**: the under-16 conditions appear on the hire form as soon as the dates are known; CSV import takes optional `workman` and `manager_or_executive` columns (Part 4 of the Employment Act).

### Fixed

- **Payroll**: reopening a bonus run no longer pays the month's salary again; a second final-pay run for the same month is refused; same-month reviews and hourly rate changes within a period are handled ("Hours worked" takes the date worked).
- **Leave**: part-timers' unpaid leave in hours is deducted as hours, not days; open-ended carry-forward for Part 4 staff; per-child adjustments.
- **Approvals**: requests no longer get stuck after a manager change; no double HR approval; role removal, out-of-office cover and reassignment fixes. The Inbox treats anyone with tasks as an approver.
- **Everywhere**: another organisation's IDs answer 404 instead of 500; claims, documents, attendance and scheduling fixes; claim numbers sort as numbers (C-9999 before C-10000).
- **Web app**: employees get the employee layout with the bottom tab bar; buttons only appear when you're allowed to use them; the command palette's Sign out signs out; payroll levy sector and tier are dropdowns; the leave balances report shows hours for part-timers; many accessibility fixes (page titles, headings, focus, contrast, screen-reader names).

### Changed

- **A calmer look**: a plain one-column sign-in page showing only the methods the organisation has enabled; consistent labels, plain empty states and status chips only where the status matters; payroll says each figure once; every date field uses the same date picker.
- **Faster**: Home's inbox, leave balances, audit lookups and timesheets at 200 employees; payroll compute and submit; the sign-in page loads 143 kB of JavaScript instead of 251 kB; the server sends the web app's files pre-compressed.
- **API**: contract version 1.1, additive only against 1.0 (CI checks it). New: timesheets, IR8A appendices, sign-in email change, `GET /api/v1/me/organisations`, demo companies, optional paging of `GET /api/v1/documents`, `fxWarning` on claim lines and references on payroll issues.
- **The in-browser demo** at [hr.crow.sg](https://hr.crow.sg) opens on its own date, looks lived in (opening balances imported, allowances classified) and links to the demo-company try page for the phone apps.
- My profile → Mobile app links the apps on Google Play and the App Store (iPhone and iPad, live since 13 Nov 2026).

### Mobile apps 1.1.0 (on their way to the stores)

The 1.0.0 apps in the App Store and Google Play work with this server. App version 1.1.0 went to App Store review and to Google Play review on 13 Nov 2026. It adds:

- **Both apps**: leave for a child, the team calendar, shift swaps and open shifts, the exchange-rate warning on claims, and notifications that open their item. The iOS app also takes claims in several currencies with several lines, as Android already did.
- **Clock-in**: a punch's time is the moment you tap, not when the location fix arrived; on iPhone, unsent punches are no longer lost when iOS had started the app in the background; on Android, leaving the Clock tab straight after a tap no longer drops the punch.
- **iOS**: session, punch-queue and leave fixes, approval details, approvals beside the list on iPad; no redirects to other hosts; a session you switched away from can't sign out the one in use; receipt photos are prepared off the main thread.
- **Android**: claim drafts (change, submit, withdraw, copy); forms survive rotation; approximate location accepted; asks for notification permission; receipt orientation fixed; each stored value decrypted once; the session renewed a minute before it expires; a tab's last content shown at once while it reloads.

## [1.0.0] - 2026-11-11

The first public release: free, MIT-licensed HR and payroll for Singapore SMEs that you host yourself.

Check its results before you pay or file, and read the [project status](https://hr.crow.sg/docs/status/) and the [known limitations](https://hr.crow.sg/docs/payroll/limitations/) (full list: [docs/limitations.md](docs/limitations.md)) before you rely on it.

### Included

- **Self-hosting**: one Docker image for amd64 and arm64 at `ghcr.io/crow-tech-pte-ltd/crowhr`, plus `postgres:17-alpine`. Install with `.env` + `docker compose up -d`; first-run setup wizard; automatic migrations with a lock; scheduled and manual backups (encrypted with `BACKUP_PASSPHRASE`) and restore; the `crowhr` CLI; Settings → System.
- **Sign-in and security**: email and password with TOTP two-step verification, Google Workspace, Microsoft Entra ID and generic OpenID Connect SSO, Singpass (tested against Singpass staging only), a server-enforced permission matrix and an append-only, hash-chained audit log.
- **People**: company structure, employee records with effective-dated history, CSV import, lifecycle events, work passes, self-service change requests.
- **Approvals and notifications**: approval policies, delegation and escalation, a Home work-to-do list, in-app and email notifications.
- **Leave, attendance and scheduling**: statutory and company leave types with accrual and carry-forward, clock in and out with an offline queue, timesheets and overtime claims, shift rosters with swaps and open shifts.
- **Claims**: claim types with caps, receipts, foreign currency at manual rates, reimbursement through payroll or outside it.
- **Payroll**: monthly, off-cycle and adjustment runs with CPF, SHG, SDL and an FWL estimate from cited, effective-dated rules (`packages/sg-rules`); payslips; the CPF EZPay file, an ISO 20022 bank file and an IR8A export to upload yourself. Nothing is submitted to CPF Board, IRAS or banks directly.
- **Documents and reports**: employee documents, HR letters and KETs from templates, acknowledgements; reports with CSV and XLSX export.
- **Optional error monitoring**: send errors, performance traces and logs to your own Sentry-compatible service (for example GlitchTip) by setting `SENTRY_DSN` / `SENTRY_BROWSER_DSN`. Off by default: without them the SDK is never loaded. Tokens, query strings, failed-query values, NRIC/FIN and email addresses are redacted, and nothing goes to Crow Tech.
- **API**: the versioned REST API (`/api/v1`) the web app uses, documented with OpenAPI.
- **Demo**: the same app running in your browser with a fictional company at [hr.crow.sg](https://hr.crow.sg).

### Not included yet

- The iOS app (iPhone and iPad, with iPad layouts: a sidebar, readable widths, payslips beside the list, Split View and Slide Over) and the Android app are built but not in the App Store or Google Play.
- Direct submission to CPF, IRAS or banks; virus scanning of uploads (a hook only; bring your own ClamAV).
- Production Singpass has not been tried, and the Singpass button needs the official logo, which you add yourself.
