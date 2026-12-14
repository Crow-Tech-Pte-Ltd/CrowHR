# Known limitations

What Crow HR doesn't do, or does only in part, so nothing here gets described as working. Users get
the same facts where they need them on the documentation site (the
[project status](https://hr.crow.sg/docs/status/) page and each module's guide). Remove an entry in
the change that fixes it.

## Sign-in and security

- **Singpass production approval is specific to the registered user journey.** The Crow HR demo
  has an active production app registered for demo visitors. For a self-hosted installation, complete
  staging and production sign-in tests with your own registration. Singpass's
  [button specification](https://docs.developer.singpass.gov.sg/docs/getting-started/singpass-button-design-specification)
  requires its official logo, which can't be redistributed in this repository: whoever runs the
  server adds it (`<DATA_DIR>/branding/singpass-logo.svg` or `.png`; `VITE_SINGPASS_LOGO_SRC` for the
  demo). Without it the button is plain text and not compliant, so don't go live with Singpass
  without it. Behind Cloudflare Bot Fight Mode, Singpass can't fetch the JWKS URL; paste a JWKS object
  in the Singpass portal instead.
- **Managed Singpass for Crow Tech hosting** still needs an end-to-end Singpass staging test and
  production approval for employee sign-in. See the [managed login runbook](../apps/managed-login/README.md).
- **Google Workspace and Microsoft Entra ID** have been tested against the mock identity provider
  only, not the real services.
- **Invitation and password-reset emails are sent directly**, not through the retryable outbox: their
  one-time links are stored only hashed, so a failed send isn't retried; HR copies the link or
  resends. Security notices (new browser or device, password and two-step changes, blocked
  attempts) go through the outbox. A member's first sign-in is never reported, and clearing cookies
  makes the next sign-in look like a new browser.
- **A notification email can arrive twice in two rare cases.** SMTP has no way to record "accepted" and "marked sent" together, and a send that is still in flight when its 10-minute lease ends looks the same as a crashed one. If the server process dies after the mail server accepted a message but before Crow HR marked it sent, or a connection stalls for more than 10 minutes and then completes, the email is sent again by the next sweep; the late sender never changes the record. Slow batches and two replicas sweeping at once do not cause duplicates, and one sweep sends for at most 45 seconds (500 emails) per tick, leaving the rest for the next one.
- **Common passwords** are a curated list of a few hundred entries plus patterns, not a breach corpus.
- **Sign-in email changes need SMTP**: a member changes their own address from a link sent to the new
  one (24 hours). Without SMTP the new address can't be verified, so the change isn't offered rather
  than made unverified. Owners can't change another member's sign-in email.
- **No row-level security**: tenant isolation is enforced by the application (org-scoped queries)
  and composite foreign keys, with a test that every route refuses another organisation's IDs.
- **Audit integrity**: verification compares the hash chain with `audit_heads` and detects a
  truncated tail, but a database superuser who rewrites both the history and its head can forge a
  consistent chain. There are no external checkpoints.

## Approvals and notifications

- **No eligible approver**: filer and beneficiary exclusions never fall back to self-approval. If every
  eligible member is excluded, the request stays pending; appoint an uninvolved approver, then
  withdraw and resubmit. Granting a role doesn't re-resolve a chain with no open tasks.
- **One person per step** can't hold when one person is the employee's manager, the only HR admin
  and the only owner: they approve every step, and the later decisions are marked as repeat
  approvals in the chain and the audit log. Requests already waiting at the upgrade to migration
  `0022` keep a later-step task that sits with its earlier approver when nobody else holds that
  step, marked the same way; it isn't moved to an owner.
- **Email templates are fixed in code**; they carry the organisation's name, not its logo.
- **Work-pass renewals** must be added as a new pass with a later expiry; reminders read each
  employee's latest pass.
- **Lock order on PostgreSQL**: cancelling or expiring a shift swap locks the swap first, while
  approving it locks the request first. A concurrent decision can deadlock and one side can fail.
  A bulk decision fails as a batch when an item raises a non-domain error, even if earlier decisions
  in the batch already committed.

## People

- **Invitations from an import** go out once the import is confirmed; without SMTP their links are
  not shown, so HR resends them from Settings → Members.
- **Hire age checks**: hires under 13 are refused and start dates before 2025 are not checked. The
  Employment Act's family-only exception is not supported. The under-16 conditions (light duties, MOM
  notification for industrial work, hour limits) are shown in the hire form, not enforced or tracked.
- **Personal-details changes apply from the approval date**; future-dated personal details aren't
  supported.
- **A scheduled hire or rehire can't be cancelled**; record a termination instead.
- **Duplicate inbox endpoint**: `GET /api/v1/people/inbox` repeats part of the Home inbox (kept for
  API compatibility).
- **Error codes** `duplicate_id_number`, `in_use` and `reporting_cycle` are sent as `409 conflict`
  with `details.reason`.

## Payroll

- **No direct submission** to CPF Board, IRAS or banks. Payroll produces the CPF EZPay file, an ISO
  20022 `pain.001.001.03` bank file and the IR8A rows for you to upload. IRAS's AIS API needs an
  approved software vendor, Corppass and APEX credentials.
- **The bank file is generic**: SS611 leaves service level (FAST or GIRO), charge bearer and BIC
  details to each bank. It validates against the ISO 20022 schema but is not mapped to any bank's
  guide and hasn't been tested with a bank.
- **CPF EZPay file** (not confirmed by CPF Board): the export excludes SHG for employees without a
  CPF account from the file totals and lists the employees for manual entry. A top-up on earlier AW
  is reported in the current month's amount with no AW in that month's AW column. Each run gets its
  own advice code, and a month past code 99 is refused.
- **IR8A** is exported as rows in the column layout of IRAS's IR8A import template (version 1.0), at
  most 200 records per part, to paste into the template and import in myTax Portal. Not filled:
  residential address, director's fees, d3 gratuity and notice pay, d6 excess employer CPF, tax
  borne by the employer, remission and exempt income. Employees with another ID type or without a
  recorded sex are left out and listed; IR21-cleared leavers are only flagged.
- **Appendix 8A and 8B** rows come from the benefits-in-kind and share gains HR records under Year end
  (research/sg-ir8a-appendices.md). Premises the employer owns are valued at annual value, which
  IRAS's import template can't take yet, so their 2a and 2b are keyed in myTax after import; in a
  leap year HR enters 2a (IRAS hasn't published the day basis). Not supported: ERIS, QEEBR, the
  deemed exercise rule for leaving foreigners (IR21), loan interest calculations, exchange rates,
  and printed appendix forms. Computed values are rounded down to the cent (no IRAS rule).
- **Back pay** from a retroactive pay change is flagged on the next run (`BACKPAY_OWED`) but not
  computed: enter it as a "Back pay" item.
- **Hourly payroll from timesheets** requires the approved-timesheets-only setting and usable
  approvals for each employed date. Older approvals need to be reopened and approved again.
  Incomplete punches, overtime, special-day work and leave may require manual review. A manual
  hours item replaces the whole feed for the employee in that run. Split manual hours at a rate
  change and supply the dates.
- **Pro-ration without a fixed week** (rostered or shift staff) needs "Scheduled days" and "Days
  worked" (EA s 20A); scheduled days come from published rosters only when the whole period is
  published and the person was employed throughout. A mid-month rate change and an SPR
  graduated-to-full change are blocked for these staff. Daily-rated and piece-rated pay are not
  handled.
- **The gross rate of pay has no default** for an allowance: every run warns
  (`ALLOWANCE_GROSS_RATE_UNSET`) until each allowance paid in it is classified, and an off-day public
  holiday blocks payroll for the staff who get an unclassified one.
- **Changing an existing monthly allowance** in the web app uses a month boundary. Enter an earlier
  difference as a one-off item. A legacy API caller that creates two full-rate records in the same
  month can still produce both amounts on a run.
- **Off-day holiday pay for hourly or rostered staff** is entered on the run (one day's gross pay per
  holiday); it is computed only for monthly-rated staff on a fixed week.
- **CPF AW top-up recovery** (CPF Act s 7(9)) can be deducted up to 30 June of the following year;
  otherwise the employer bears it. Recovering other employer-caused arrears, the s 7(6A) route and
  waivers for leavers are not supported. An adjustment of a run with an absorbed share can offer that
  share for recovery twice (not fixed): enter the recovery amount explicitly on adjustments.
- **Payment deadlines** don't apply the Interpretation Act's next-working-day rule, so a run can be
  flagged a day early.
- **Deductions**: whether a deduction is one the Employment Act permits, with the employee's
  consent, is HR's responsibility; Crow HR checks the 25% and 50% limits only.
- **FWL** is an estimate from the organisation's sector, tier and skill; MOM's bill is authoritative.
- **Adjustments don't recompute later months**: reopening a month after later months are final warns,
  and CPF's year-end AW recomputation absorbs the difference.
- **Only the same month is held consistent at approval**: submitting, approving and returning a run to
  draft take a per-organisation, per-month lock, and approval re-checks the month's other runs (CPF
  for the same employees and the employer-wide SDL). A later month that is waiting for approval when an
  earlier month is approved still keeps its old CPF year-to-date figures; Crow HR warns
  (`EARLIER_MONTH_NOT_FINALISED`) but doesn't refuse, so approve months in order.
- **Tax classification**: non-cash benefits, employer-borne tax and the CPF treatment of a taxable
  allowance remain the employer's call.
- **PDF scripts**: Latin, Chinese and Tamil are embedded; other characters print as `?` with a
  warning (`packages/core/src/pdf/fonts.md`).

## Claims

- **Exchange rates are manual** (no rate feed, at most 6 decimal places). The warning for a rate more
  than 20% from the last one used compares with other submitted claims only, never with other lines
  of the same claim, and never blocks.
- **HEIC receipts** are stored but not previewed.
- **Approval policies see one claim type**: a claim with several types is routed by its largest type
  by SGD amount.
- **Claims reports** cover the whole organisation; there's no manager team view. Per-claim caps are
  checked on each claim but not listed in the cap report.
- **Virus scanning** needs your own ClamAV (`CLAMAV_HOST`); none ships with Crow HR. Polyglot
  detection is heuristic.

## Leave

- **The leave year is the calendar year.** Annual leave is pro-rated by completed months in the first
  calendar year of service and the year of leaving, an interpretation of MOM's service-year rules
  explained on every balance.
- **No-pay leave and service**: MOM's guidance is ambiguous on whether one unpaid day excludes a whole
  month; the default counts a month as excluded only when every working day was no-pay leave.
- **Shift workers**: a day counts only when the published roster has a shift; without a published
  roster every day except the holiday counts, with a warning. Parental leave assumes a 5-day week for
  shift workers.
- **Part-time leave in hours** rounds to 1 decimal place, as MOM's examples do; the regulation's own
  rounding couldn't be confirmed.
- **Government-paid leave** is not claimed from the Government (the portal has no API): the report lists
  the days and deadlines, without amounts. The other parent's shared parental leave isn't known.
- **EA maternity leave** for a child who isn't a citizen approximates "fewer than 2 living children" by
  birth order.
- **The 2026 National Day Rally childcare changes** are recorded without an effective date and not
  applied.
- **Encashment** for shift staff needs their contractual average workdays per week; approved payouts
  need a payroll correction to undo.
- **The manager/executive flag** (Part 4 carry-forward floor) is set by HR; it's not inferred.
- **Not fixed:**
  - Counted days are fixed when leave is applied for: a holiday added later doesn't recount it. Cancel
    and re-apply.
  - Changes after a leave year is closed stay in that year (a December request decided in January,
    for example); fix with a balance adjustment.
  - A leaver's unused leave can be encashed only in the calendar year they left.
  - A change between part-time and full-time mid-year mixes hours and days in one balance.
  - Carry-forward expiry longer than 12 months has no effect once the next year is closed.
- **Roster conflicts**: leave approved after a roster is published notifies the publisher and HR;
  the shift isn't removed.

## Attendance

- **Part 4 overtime** is never applied to staff flagged as managers or executives.
- **Overtime approval checks the timesheet when it is decided**, not afterwards: a claim the timesheet no
  longer supports can't be approved, but a punch corrected *after* a claim was approved doesn't change
  or withdraw the approved claim. Making a claim, approving one, and every punch, correction or void
  for the same employee take turns (one lock per employee, not per day, since which day a punch
  belongs to is only known after reading the earlier punches), so none of them reads a timesheet
  another is part-way through changing.
- **Overtime is priced on the day it was worked** (pay, manager or executive status, workman, Employment
  Act coverage), taken from the effective-dated records when the run is computed: for approved overtime
  from attendance, and for overtime typed in on the run with its dates (on the last date). Typed-in
  overtime without dates is the run's own period and uses the pay at its end. If no pay or employment
  record covers the day, nothing is priced automatically and the run asks for an amount (a claim made
  then is filed contractual, but payroll doesn't read that as "not covered": it asks for the amount). If those
  records are corrected later, recompute the run; the claim's statutory or contractual mark is not
  re-derived.
- **Overnight work** is split at 04:00: a clock-out before 04:00 closes the previous day's shift. A
  clock-in after midnight (back from a break) starts the next day.
- **Without a published roster** there's no start time, so lateness and early out aren't computed for
  shift staff.
- **Location** comes from the device and can be spoofed on a rooted phone; office IP ranges are the
  stronger check.
- **Clock skew** includes network latency (default threshold 2 minutes; flags never block).
- **Rest-day and public-holiday base pay** isn't passed to payroll; the overtime feed carries
  overtime only.
- **Punches older than 7 days** are refused; a manager or HR adds them as corrections.
- **Corrections don't re-date earlier punches** (not fixed): a corrected 22:00 clock-in doesn't pick
  up a lone 02:00 clock-out already dated the next day. Void the clock-out and add it again.
- **Timesheet approval** (optional, off by default) is per organisation. Leave can be approved
  later. Approved hours use the approved snapshot, while payroll's days-worked figure uses the
  current leave records. Home reminds only of the latest ended period, with no due date.
- **Overlapping timesheet periods** (not fixed): after the period setting changes, two submissions of
  differently shaped overlapping periods at the same instant could both be accepted; the overlap
  check runs in each transaction, and only same-start duplicates are stopped by the database.

## Scheduling

- **No real-time collaboration**: editors see each other's changes on reload, and editing a shift
  someone else changed answers 409.
- **Hour warnings are planning checks** on rostered time, shown for everyone (Part 4 coverage isn't
  checked).
- **Rest days**: one marked rest cell per week, else the work schedule's or Sunday. The rule that a
  non-Sunday rest-day roster must be issued before the month starts isn't checked.
- **Pay implications** of rest-day and holiday shifts are shown as text; payroll doesn't price them
  from the roster.
- **Swaps** stay within one roster, and a shift with unpublished edits can't be offered.
- **Open shifts** are picked up through approval only.
- **Managers roster only their team**, so they can't roster themselves.
- **Overlapping roster scopes** (not fixed): someone in two rosters' scopes for one week, where only the
  one without them is published, counts as off all week. Keep each person on one roster per week.
- **The week grid** moves shifts by drag (no copy-drag), and keyboard shortcuts act on the first shift
  in a cell.
- **A shift-swap approval task** links to My schedule, not the roster week.
- **CSV export** is for roster editors only.

## Documents

- **No e-signature**: "I acknowledge" records the time, IP address, browser and the file's SHA-256; it
  isn't a binding signature.
- **Italic** in letter templates prints upright (the embedded fonts have no italic). Logos must be PNG.
- **Retention** defaults to the Employment Act minimum (12 months after the last day); IRAS and CPF
  keeping periods weren't researched. Nothing is deleted automatically.
- **Word and Excel files** are checked by structure (no macros) and always downloaded, never
  previewed.
- **Default categories and templates come back** (not fixed): a deleted default category or a renamed
  default template reappears when the server restarts. Archive or edit them instead.
- **Acknowledgement requests for replaced versions** stay listed as outstanding; ask again after
  replacing a file.
- **My documents is one list**: an employee's own documents aren't paginated (HR's lists and each
  employee's Documents tab are, 25 a page).

## Reports

- **The report set is fixed**: no custom builder, saved views or scheduled reports.
- **Charts** draw the current page's rows only and are hidden when a label repeats; the table is the
  accessible view.
- **Exports** hold at most 50,000 rows; XLSX is built in memory without compression.
- **SDL by department** is an allocation of the employer's total, not a statutory figure.
- **Leave liability** values annual leave for monthly-rated staff only.
- **Manager scope** uses today's reporting lines, not those in force on the report's dates.

## Statutory rules (`packages/sg-rules`)

How the rules were checked is in `packages/sg-rules/VERIFICATION.md`.

- **CPF rates from 2028** aren't published: the 2027 tables carry forward with a warning.
- **Low-wage months** (total wages $50 to $750) with AW above the ceiling are refused; no official rule
  covers them.
- **Open CPF questions** (listed in VERIFICATION.md): delayed AW across years, a known leaving month in
  the AW-ceiling projection, SPR election timing, mid-month residency changes.
- **Not encoded**: income tax, IR21, CPF late-payment interest and work-pass salary thresholds.
- **Overtime rounding** has no MOM rule; the default reproduces MOM's published example.

## Self-hosting

- **CI** builds and tests the amd64 image only (on `main`, nightly and pull requests that change the
  packaging or the server); arm64 is built and smoke-tested when a version is released.
- **Reverse proxies**: the Caddy, nginx and Traefik examples are tested automatically with test
  certificates, so getting and renewing Let's Encrypt certificates isn't. Cloudflare Tunnel in front of
  Traefik was tested by hand; the tunnel-straight-to-app example hasn't been run.
- **Scheduled backups** try once a day; a failed attempt is retried the next day.
- **Restore** restarts the app by signalling the container's main process; outside Docker it asks you
  to restart instead.
- **Restore coordinates through PostgreSQL advisory locks.** Every app process holds a shared lock
  on its database connection while it serves; the restore needs the same lock exclusively, so it
  waits until each process has refused new requests, finished its requests and sweep, and let go (a
  process that dies lets go by itself, and no clocks or files are involved). An app process that has
  stepped aside for a restore exits afterwards and relies on the container's restart policy (the
  shipped compose file has one) to start again with the restored key and data. A restore run in a
  separate container (`docker compose run`) cannot restart the running app container itself, but the
  app steps aside and restarts as described. Apps that use a different database cannot be seen, and a
  restore that cannot get the lock in two minutes stops without changing anything. An app process
  whose lock connection dies stops at once (process exit, mid-request if need be, which rolls back what
  it was writing) instead of finishing its work without the lock; a restore whose own lock connection
  dies, or that finds a marker it did not write, stops without writing to the marker. The lock is
  checked just before each marker change, not atomically with it, so a connection that dies in the
  few milliseconds between the check and the write is not caught. A database step
  that fails with a rollback the tools confirm (`psql` exit code 3, an unreadable dump) is treated as
  having changed nothing; any other failure (a connection lost around the commit, a killed process) is
  treated as unknown, keeps every saved copy, and `--resume` replaces the database again from the saved
  copy. Starting a restore over an unfinished one with `--force` keeps the earlier journal until the new
  restore has replaced the database. The restore flushes the staged files, the directories that hold
  them and the journal to disk before relying on them. A real I/O error while flushing stops the restore;
  only "this filesystem cannot flush directories" (EINVAL, ENOTSUP, EOPNOTSUPP, and Windows) is ignored.
  It does not defend against a disk that lies about flushing.
  Real-PostgreSQL tests (`apps/server/src/backup/restore-concurrency.test.ts`, run in CI against
  PostgreSQL 17 and locally with `CROWHR_TEST_POSTGRES_URL`) cover the lock modes, an app that never
  lets go, a killed lock connection (restore and app), start-up failures, which `psql` outcomes count as
  "unchanged", an interrupted restore resumed with the real `pg_dump`/`pg_restore`, an uncertain commit,
  a setup that finishes during the wait, and two real app processes stepping aside. Crash-after-every-phase
  cases run on PGlite with a stand-in for `pg_restore`; a SIGKILL of a real restore process in each
  phase is not exercised.
- **Dependency audit** (`bun audit`, 22 Nov 2026): nothing shipped has a known advisory. One moderate
  advisory remains in a development-only tool that isn't in the image: drizzle-kit (migration
  generator) pulls esbuild 0.18 through `@esbuild-kit/core-utils`
  ([GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99), any website can read
  esbuild's development server). That path only transforms files and never starts the server. Not
  fixable yet: drizzle-kit 0.31.11 is the latest stable release (its 1.0 release candidates drop the
  dependency), and bun supports only top-level overrides, which would force drizzle-kit's and tsx's
  own esbuild outside their declared ranges.
- **PGlite server mode** (`DATABASE_URL=pglite:…`) is for development and tests only.
- **Performance** has a synthetic PGlite and PostgreSQL 17 benchmark
  (`packages/core/scripts/bench-hot-paths.ts`), including concurrent reads, payroll, exports and
  backups. The benchmark calls the API in process. Production network performance and capacity on
  a particular VPS depend on the installation and need separate measurement.

## Public demo

The demo (https://hr.crow.sg) is the real web app and API running in the visitor's browser; see
`docs/architecture.md`. What differs from a real install:

- **Sign-in** is one click per persona, or the shared password `qinghe-foods-demo`, without two-step
  verification. The SSO buttons explain they're unavailable, and Singpass works only when the build
  is configured for the demo's Singpass round trip.
- **Email** goes to the demo outbox; nothing is sent.
- **Passwords** use a demo-only hash a real server refuses, and the encryption key is stored with the
  data. Fine for fictional data, never a pattern for real data.
- **The clock** always opens on Saturday 31 Oct 2026 at 11:30 Singapore time, then runs normally.
- **One tab at a time** can open the demo company.
- **A tab closed mid-request** can lose that request.
- **Downloads and receipt previews** need a service worker; where there is none (some private modes),
  they fail.
- **History**: past onboarding checklist items are closed at seed time without audit entries, and the
  year-to-date balances for January to June are deliberately missing, so payroll shows that warning.
- **The docs** under `/docs` allow inline scripts; they hold no user data.
- **Deployed by hand**: a change reaches hr.crow.sg only when a maintainer deploys it
  (`docs/deploy-demo.md`).

## Mobile apps

- **No remote push**: the apps refresh in the background and show local notifications, so Crow Tech
  needs no push service that would see your data.
- **Done on the web, not in the apps**: adding a child's record, leave or claims filed for someone
  else, GST on a claim line, and half days on requests longer than a day (Android). On iOS also
  editing or copying a sent claim, opening leave attachments and downloading a payslip PDF other than
  through the share sheet; on Android also viewing a receipt photo and opening a request from the
  team calendar.
- **The "Data Not Collected" store answers** haven't had a legal review.
- **Not covered by automated tests**: the camera (QR scanning and receipts), Face ID and Touch ID,
  the system browser's sign-in page, the Android permission prompts (their decision logic is
  unit-tested), and iPad Split View, Slide Over and Stage Manager resizing.
- **Accessibility**: Xcode's accessibility audit is clean on iPhone and iPad, but the manual
  VoiceOver and Dynamic Type pass on a real iPhone is still to do.

## Demo companies

- **Only on Crow Tech's demo server.** `DEMO_COMPANIES` is off by default; hr-demo.crow.sg runs it
  from 1.1.0, and the docs (`TRY_LIVE` in `apps/docs/src/lib/links.ts`) and the in-browser demo
  (`VITE_TRY_URL`) link its try page. Seeding was first measured on a workstation with the same CPU
  as that server; on the server a copy takes about 20 s.
- **Seeding slows over time.** A copy is the sample company's June–October 2026 history plus a
  catch-up to the seeding day (rosters, clocked shifts, fresh requests), which grows every day:
  about 18 s per copy in November 2026. No payroll runs exist after October until a visitor makes
  one.
- **Memory**: each seed runs in its own in-memory PGlite. With PostgreSQL the app went from about
  320 MB to a peak of about 1.1 GB during a seed and stayed near 950 MB after. One seed runs at a
  time per process; several replicas each keep their own pool.
- **The 1.0.0 apps** need a sign-in method in `GET /api/v1/meta`, and `kind` is a closed enum, so a
  demo company is listed with `kind: "password"` and the name "Pick a person (demo company, no
  password)". Both apps ask for the organisation when the server hosts several, so a demo company
  opens by link, QR code or by typing the server address and its company code.
- **On a server with demo companies**, `/sign-in` and `GET /api/v1/meta` never fall back to the only
  organisation, so a real organisation's people there use `/sign-in/<slug>`.
- **In a demo company the apps upload nothing**: a receipt photo answers "The app doesn't upload photos
  or files to a demo company", so a claim from the app goes without one (receipts work in the web app).
  The apps' store labels say "Data Not Collected", and hr-demo is Crow Tech's own server.
- **In a demo company** people hired there get no sign-in (invitations are refused) and so aren't on
  the sign-in page, re-authentication is not asked for, and a browser signed in to one company is
  sent to its home page from another company's sign-in page (sign out first).
- **Backups on a demo server** contain the demo companies live at that moment; keep scheduled
  backups off there.
- The image keeps PGlite (27 MB) for the seed; it loads only when the first copy is made.

## Testing

- **End-to-end gaps**: the SSO round trip, audit-log filtering and export, and device sessions are
  covered by integration tests against a mock identity provider, not by Playwright.
- **NRIC and bank reveal** have no web unit test (no DOM test environment); Playwright covers them.
