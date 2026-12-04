import {
  MAPPABLE_COLUMNS,
  postColumns,
  planCompany,
  decideRun,
  alreadyInOtherRuns,
  runNameClash,
  type OtherRun,
  lineLabel,
  resolveMapping,
  salaryEffectiveDate,
  type ColumnMapping,
  type TaxedAsNormal,
  resolveTaxedAsNormal,
  type CompanyPlan,
} from "../domain/posting"
import type { ExtraColumn, ParsedTimesheet } from "../domain/timesheet"
import {
  findTransfers,
  postingSteps,
  waitingFor,
  waitingMessage,
  type CompanyRoster,
  type Transfer,
  type Waiting,
} from "../domain/transfers"
import { decryptSecret } from "../lib/crypto"
import { periodLabel, type Period } from "../lib/period"
import { listCompanies, type CompanyRecord } from "../repositories/company.repository"
import {
  claimImportForPosting,
  getImport,
  getImportPayload,
  timesheetName,
  updateImportStatus,
  type ImportRecord,
} from "../repositories/import.repository"
import { listColumnMappings, listColumnsTaxedAsNormal } from "../repositories/mapping.repository"
import { listRunsForImport, recordRun, type PostedRun } from "../repositories/run.repository"
import {
  AltomateApiError,
  createPayrollRun,
  deletePayrollRun,
  generatePayrollRun,
  getPayrollRunPeople,
  importSalaryChanges,
  listAdjustmentCategories,
  listPayrollEmployees,
  listPayrollRuns,
  saveRunAdjustment,
  setRunSkipProration,
  type AltomatePayrollEmployee,
  type AltomatePayrollRun,
  type AltomateRunDetail,
  type AltomateAdjustmentCategory,
} from "./altomate.service"
import { validateTimesheet } from "./validate.service"

export type LoadedImport = {
  record: ImportRecord
  period: Period
  parsed: ParsedTimesheet
}

export async function loadImport(id: number): Promise<LoadedImport | null> {
  const record = await getImport(id)
  if (!record) return null
  const json = await getImportPayload(id)
  if (!json) return null
  return {
    record,
    period: { year: record.period_year, month: record.period_month },
    parsed: JSON.parse(json) as ParsedTimesheet,
  }
}

/**
 * The companies where replacing this timesheet deletes nothing in AltomateHR:
 * ABPay posted a run for them, and that run has since been deleted there (an
 * admin did it by hand) or approved (approved runs are left alone). Who is on
 * the old timesheet for these companies doesn't matter to a replace.
 *
 * Companies never posted aren't listed, nor any whose runs can't be read
 * right now — the replace check then still looks at their people.
 */
export async function companiesWithNothingToReplace(
  importId: number,
  companies: CompanyRecord[],
): Promise<Set<string>> {
  const posted = (await listRunsForImport(importId)).filter((p) => p.altomate_run_id)
  const byCode = new Map(
    companies.filter((c) => c.code).map((c) => [c.code!.toUpperCase(), c] as const),
  )
  const done = new Set<string>()
  await Promise.all(
    posted.map(async (p) => {
      const company = byCode.get(p.company_code.toUpperCase())
      const token = company ? tokenOf(company) : null
      if (!token) return
      try {
        const run = (await listPayrollRuns(token)).find((r) => r.id === p.altomate_run_id)
        if (!run || run.status === "SUBMITTED") done.add(p.company_code.toUpperCase())
      } catch {
        // Can't tell: leave it to the check.
      }
    }),
  )
  return done
}

function tokenOf(company: CompanyRecord): string | null {
  if (!company.wp_token_enc) return null
  try {
    return decryptSecret(company.wp_token_enc)
  } catch {
    return null
  }
}

function describe(err: unknown, fallback: string): string {
  return err instanceof AltomateApiError ? err.message : fallback
}

/**
 * The pay items a timesheet column can post as: allowances, remuneration and
 * ordinary deductions. Statutory (PCB, zakat, CP38), TP1 reliefs and benefits
 * in kind are left out — none of them is a timesheet figure. The catalogue is
 * the same in every company, so the first connected one is asked.
 */
export async function loadMappableCategories(): Promise<AltomateAdjustmentCategory[]> {
  for (const company of await listCompanies()) {
    const token = tokenOf(company)
    if (!token) continue
    const all = await listAdjustmentCategories(token)
    return all.filter(
      (c) =>
        (c.group === "ALLOWANCE" || c.group === "REMUNERATION" || c.group === "DEDUCTION") &&
        !c.feedsLp1Relief &&
        !c.cashNeutral &&
        !c.nonCash &&
        !/^deduct_(zakat|cp38|additional_pcb|departure_levy)/.test(c.code),
    )
  }
  throw new AltomateApiError("auth", "No connected company to read AltomateHR's pay items from.")
}

// extras: the timesheet's own extra columns (ParsedTimesheet.extraColumns).
export async function currentMapping(extras: readonly ExtraColumn[] = []): Promise<ColumnMapping> {
  return resolveMapping(await listColumnMappings(), extras)
}

export async function currentTaxedAsNormal(extras: readonly ExtraColumn[] = []): Promise<TaxedAsNormal> {
  const [saved, mappings] = await Promise.all([listColumnsTaxedAsNormal(), listColumnMappings()])
  // Rest-day and public-holiday OT follow normal OT's PCB treatment until
  // someone saves their own (they're the same kind of pay).
  if (saved.has("otAmount")) {
    for (const key of ["rdOt", "phOt"]) if (!mappings.has(key)) saved.add(key)
  }
  return resolveTaxedAsNormal(saved, extras)
}

export type CompanyPostingPlan = {
  code: string
  companyName: string
  company: CompanyRecord | null
  plan: CompanyPlan | null
  /** Couldn't build a plan at all (no token, AltomateHR down, missing scope). */
  error: string | null
  posted: PostedRun | null
  /**
   * What posting does with the month's run: make it, replace the draft an
   * earlier upload of this month made, or nothing — the month is already
   * approved for this company. Null when there's no plan.
   */
  action: "create" | "replace" | "approved" | "waiting" | null
  /** This timesheet's own run for the month in AltomateHR, if it has one. */
  existingRun: AltomatePayrollRun | null
  /**
   * Set when action is "waiting": the companies someone moved from this
   * month whose month isn't approved yet. This one is posted after them.
   */
  waitingFor: Waiting[]
  /** 1 = post now; 2 = after step 1's companies are approved; and so on. */
  step: number
  /** This company's roster and runs as loaded — for working out transfers. */
  roster: AltomatePayrollEmployee[] | null
  runs: AltomatePayrollRun[] | null
}

export type PostingPlan = {
  imp: LoadedImport
  mapping: ColumnMapping
  /** In posting order — a company someone moved from comes before the one they moved to. */
  companies: CompanyPostingPlan[]
  /** People who moved between companies this month. */
  transfers: Transfer[]
  /** Every blocker, company-prefixed. Empty = ready to post. */
  problems: string[]
  ok: boolean
}

/**
 * Build the whole month's plan from LIVE AltomateHR data: match the
 * timesheet again (a roster may have changed since the upload), read each
 * company's payroll profiles, and lay out every salary change and pay line.
 * The review screen renders this; posting executes the same thing.
 */
export async function buildPostingPlan(importId: number): Promise<PostingPlan | null> {
  const imp = await loadImport(importId)
  if (!imp) return null

  const extras = imp.parsed.extraColumns ?? []
  const [companies, mapping, taxedAsNormal, categories, posted] = await Promise.all([
    listCompanies(),
    currentMapping(extras),
    currentTaxedAsNormal(extras),
    loadMappableCategories(),
    listRunsForImport(importId),
  ])
  const report = await validateTimesheet(imp.parsed, companies)
  const byCode = new Map(
    companies.filter((c) => c.code).map((c) => [c.code!.toUpperCase(), c] as const),
  )

  const results = await Promise.all(
    report.companies.map(async (v): Promise<CompanyPostingPlan> => {
      const company = byCode.get(v.code.toUpperCase()) ?? null
      let already = posted.find((p) => p.company_code === v.code) ?? null
      const base = {
        code: v.code,
        companyName: v.companyName ?? v.code,
        company,
        posted: already,
        action: null,
        existingRun: null,
        waitingFor: [] as Waiting[],
        step: 1,
        roster: null,
        runs: null,
      }
      if (v.error || !company) {
        return { ...base, plan: null, error: v.error ?? `No company uses the code ${v.code}.` }
      }
      const token = tokenOf(company)
      if (!token) return { ...base, plan: null, error: "No API token connected." }

      let payrollEmployees
      let runs
      try {
        ;[payrollEmployees, runs] = await Promise.all([
          listPayrollEmployees(token),
          listPayrollRuns(token),
        ])
      } catch (err) {
        return {
          ...base,
          plan: null,
          error: describe(err, "Couldn't load payroll profiles from AltomateHR."),
        }
      }
      // AltomateHR is the record: a run ABPay posted that has since been
      // deleted there counts as not posted, so posting again recreates it.
      if (already?.altomate_run_id && !runs.some((r) => r.id === already!.altomate_run_id)) {
        already = null
        base.posted = null
      }

      const plan = planCompany({
        period: imp.period,
        lines: v.employees.map((e) => ({ ...e, matchedUserId: e.match.altomateId })),
        payrollEmployees,
        mapping,
        taxedAsNormal,
        categories,
        columns: postColumns(extras),
      })
      // Outlets must match too — the same all-or-nothing gate as the preview.
      for (const o of v.outlets) {
        if (!o.matched) plan.problems.push(`Outlet ${o.outlet} isn't matched to an AltomateHR project.`)
      }
      // Where the month stands in AltomateHR now — runs may have changed
      // since the upload.
      const decision = decideRun(runs, imp.period, already?.altomate_run_id ?? null)
      plan.problems.push(...decision.problems)

      // The month's other runs — another timesheet's, or one made in
      // AltomateHR. Nobody on this timesheet may already be in one: a person
      // is paid in only one run a month.
      if (decision.action !== "approved") {
        const others = runs.filter(
          (r) =>
            r.periodYear === imp.period.year &&
            r.periodMonth === imp.period.month &&
            r.id !== decision.existing?.id,
        )
        // AltomateHR refuses a second run with the same name (or one whose
        // files would be named the same) — say so here, before anything is sent.
        const clash = runNameClash(timesheetName(imp.record), others)
        if (clash) plan.problems.push(clash)
        try {
          const otherRuns: OtherRun[] = await Promise.all(
            others.map(async (r) => ({ label: r.label, people: await getPayrollRunPeople(token, r.id) })),
          )
          plan.problems.push(
            ...alreadyInOtherRuns(
              plan.employees.map((e) => ({ employeeProfileId: e.employeeProfileId, name: e.name })),
              otherRuns,
            ),
          )
        } catch (err) {
          plan.problems.push(
            describe(err, `Couldn't check who is in this month's other AltomateHR runs.`),
          )
        }
      }
      return {
        ...base,
        plan,
        error: null,
        action: decision.action,
        existingRun: decision.existing,
        roster: payrollEmployees,
        runs,
      }
    }),
  )

  // ---- Transfers: who moved between companies this month, and the order ----
  // Companies not on this timesheet count too: someone may have moved from
  // one that is posted separately. Their rosters are read the same way.
  const onSheet = new Set(results.map((r) => r.code.toUpperCase()))
  const others = await Promise.all(
    companies
      .filter((co) => co.code && !onSheet.has(co.code.toUpperCase()) && tokenOf(co))
      .map(async (co) => {
        try {
          const token = tokenOf(co)!
          const [roster, runs] = await Promise.all([listPayrollEmployees(token), listPayrollRuns(token)])
          return { code: co.code!, name: co.name, roster, runs }
        } catch {
          return null // unreachable: its transfers just can't be seen
        }
      }),
  )
  // A company's month is approved only once every run in it is — with
  // several (one per timesheet), the least advanced one says where it stands.
  const monthStatus = (runs: AltomatePayrollRun[] | null) => {
    const month = (runs ?? []).filter(
      (r) => r.periodYear === imp.period.year && r.periodMonth === imp.period.month,
    )
    if (month.length === 0) return null
    if (month.some((r) => r.status === "DRAFT")) return "DRAFT"
    if (month.some((r) => r.status === "PENDING_APPROVAL")) return "PENDING_APPROVAL"
    return "SUBMITTED"
  }
  const rosters: CompanyRoster[] = [
    ...results
      .filter((r) => r.roster)
      .map((r) => ({ code: r.code, name: r.companyName, people: r.roster!, monthRunStatus: monthStatus(r.runs) })),
    ...others
      .filter((o) => o !== null)
      .map((o) => ({ code: o!.code, name: o!.name, people: o!.roster, monthRunStatus: monthStatus(o!.runs) })),
  ]
  const transfers = findTransfers(imp.period, rosters)
  const waits = waitingFor(transfers, rosters)
  for (const r of results) {
    const w = waits.get(r.code)
    if (!w || r.posted?.status === "POSTED") continue
    if (r.action === "create" || r.action === "replace") {
      r.action = "waiting"
      r.waitingFor = w
    } else if (r.action === "approved") {
      // Approved before the company they moved from — PCB missed that month.
      r.plan?.warnings.push(
        ...w.map(
          (x) =>
            `Approved in AltomateHR before ${x.fromName}'s ${periodLabel(imp.period)} — its PCB for ${x.people.map((p) => p.name).join(", ")} doesn't include what ${x.fromName} paid this month.`,
        ),
      )
    }
  }
  const steps = postingSteps(
    results.map((r) => r.code),
    transfers,
  )
  if (steps) {
    const stepOf = new Map(steps.flatMap((codes, i) => codes.map((c) => [c, i + 1] as const)))
    for (const r of results) r.step = stepOf.get(r.code) ?? 1
    results.sort((a, b) => a.step - b.step)
  }

  const problems: string[] = []
  if (!steps) {
    problems.push(
      "People moved between the same companies in both directions this month, so ABPay can't tell which goes first. Post these companies by hand in AltomateHR.",
    )
  }
  for (const r of results) {
    if (r.posted?.status === "POSTED") continue // done; nothing more is sent
    if (r.action === "approved") continue // approved in AltomateHR; left alone
    if (r.error) problems.push(`${r.companyName}: ${r.error}`)
    for (const p of r.plan?.problems ?? []) problems.push(`${r.companyName}: ${p}`)
  }

  if (results.length > 0 && results.every((r) => r.action === "approved")) {
    problems.push(
      `Every company on this timesheet already has an approved ${periodLabel(imp.period)} run — there's nothing to post.`,
    )
  }

  return { imp, mapping, companies: results, transfers, problems, ok: problems.length === 0 }
}

/** What ABPay keeps about a company's posted run (posted_run.summary_json). */
export type PostedRunSummary = {
  payslipCount: number
  employees: number
  salaryChanges: number
  excluded: number
  skipped: { name: string; reason: string }[]
  totalGross: number
  totalNet: number
  totalCostToEmployer: number
  /**
   * AltomateHR's run uses ABPay's figures as final (skipProration). Missing
   * on runs posted before ABPay set it.
   */
  finalFigures?: boolean
  /** Things to check in AltomateHR, said on the result page. */
  warnings?: string[]
}

/** Said when AltomateHR doesn't have `skipProration` yet. */
export const PRORATION_UNSUPPORTED =
  "AltomateHR does not support skipProration yet — part-month staff may be prorated twice."

/**
 * Make sure a run uses ABPay's figures as final before payroll is run.
 * ABPay's figures already prorate part-month staff, so AltomateHR must not
 * prorate them again. A run created with the flag already has it; otherwise
 * it's set now. Returns a warning when this AltomateHR doesn't have the flag
 * yet (the import carries on); a run that isn't a draft any more throws
 * AltomateHR's 409, which stops the company without generating anything.
 */
export async function makeFiguresFinal(
  run: Pick<AltomateRunDetail, "id" | "skipProration">,
  setFlag: (runId: string) => Promise<"set" | "unsupported">,
): Promise<string | null> {
  if (run.skipProration === true) return null
  if ((await setFlag(run.id)) === "set") return null
  console.warn(`[abpay] ${PRORATION_UNSUPPORTED} (run ${run.id})`)
  return PRORATION_UNSUPPORTED
}

export type PostOutcome =
  | { ok: true; posted: number; failed: number }
  | { ok: false; error: string }

/**
 * Post the month to AltomateHR, company by company:
 *   1. new basic salaries (salary-change import, recorded in history),
 *   2. create the month's DRAFT run, leaving out anyone not on the timesheet,
 *   3. make sure the run uses ABPay's figures as final (skipProration), so
 *      part-month staff aren't prorated again,
 *   4. save each person's pay lines as their run adjustment,
 *   5. run payroll (EPF, SOCSO, EIS, PCB are computed by AltomateHR).
 * Runs stay DRAFT: the admin reviews and submits them in AltomateHR.
 *
 * A company whose month is already approved in AltomateHR is left alone.
 * One with a draft from an earlier upload of this month gets that run
 * deleted and made again, so the new upload replaces it whole.
 *
 * It stops at the first company that fails, so a problem is fixed once
 * rather than repeated eleven times; posting again resumes — companies
 * already POSTED are skipped, and the rest are replaced as above.
 */
export async function postImport(importId: number, postedBy: string): Promise<PostOutcome> {
  const plan = await buildPostingPlan(importId)
  if (!plan) return { ok: false, error: "That import no longer exists — upload the timesheet again." }
  if (!plan.ok) return { ok: false, error: "The review still has problems to fix." }
  if (!(await claimImportForPosting(importId))) {
    return { ok: false, error: "This month is already being posted, or has been posted." }
  }

  const label = periodLabel(plan.imp.period)
  // Each company's run is named after the timesheet, so a month's runs can
  // be told apart in AltomateHR (and in their files).
  const runName = timesheetName(plan.imp.record)
  const note = `Imported by ABPay from ${plan.imp.record.filename ?? "the timesheet"} (${label}), posted by ${postedBy}.`
  let posted = 0
  let failed = 0

  try {
    for (const c of plan.companies) {
      if (c.action === "approved") {
        // Approved in AltomateHR: nothing is sent. A run this import posted
        // keeps its record; otherwise note why the company was passed over.
        if (c.posted?.status !== "POSTED") {
          await recordRun({
            importId,
            companyCode: c.code,
            altomateRunId: c.existingRun?.id ?? null,
            status: "APPROVED",
          })
        }
        continue
      }
      if (c.posted?.status === "POSTED") {
        posted++
        continue
      }
      if (c.action === "waiting") {
        // Held until the company someone moved from is approved — posting
        // again then sends it. Its own earlier draft id is kept, so that
        // draft is still recognised as ABPay's to replace.
        await recordRun({
          importId,
          companyCode: c.code,
          altomateRunId: c.posted?.altomate_run_id ?? null,
          status: "WAITING",
          error: c.waitingFor.map((w) => waitingMessage(w, plan.imp.period)).join(" "),
        })
        continue
      }
      const company = c.company!
      const token = tokenOf(company)!
      const companyPlan = c.plan!
      let runId: string | null = null
      // Whether the earlier draft (ABPay's own) is gone yet. Until it is, a
      // failure must keep its id: forgetting it would make every later review
      // treat ABPay's own draft as "a run ABPay didn't make".
      let oldDraftDeleted = false

      try {
        // 1. Salaries first, so the run is generated on the new figures.
        const changes = companyPlan.employees.filter((e) => e.newSalary != null)
        if (changes.length > 0) {
          const effectiveDate = salaryEffectiveDate(plan.imp.period)
          await importSalaryChanges(
            token,
            changes.map((e) => ({
              email: e.email,
              newSalary: e.newSalary!,
              effectiveDate,
              reason:
                e.currentSalary != null && e.newSalary! > e.currentSalary ? "RAISE" : "OTHER",
              notes: `ABPay timesheet ${label}: ${
                e.currentSalary != null ? e.currentSalary.toFixed(2) : "—"
              } → ${e.newSalary!.toFixed(2)}`,
            })),
          )
        }

        // 2. The month's run — a draft an earlier upload made is replaced.
        if (c.action === "replace" && c.existingRun) {
          await deletePayrollRun(token, c.existingRun.id)
          oldDraftDeleted = true
        }
        let created: AltomateRunDetail
        try {
          created = await createPayrollRun(token, {
            periodYear: plan.imp.period.year,
            periodMonth: plan.imp.period.month,
            name: runName,
            excludedEmployeeProfileIds: companyPlan.excluded.map((e) => e.employeeProfileId),
          })
          runId = created.id
        } catch (err) {
          if (err instanceof AltomateApiError && err.code === "conflict") {
            // AltomateHR says why: a run by this name already exists, or
            // everyone on it is already in another run this month.
            throw new AltomateApiError(
              "conflict",
              `AltomateHR wouldn't create the ${label} – ${runName} run: ${err.message}`,
            )
          }
          throw err
        }
        // Remember it straight away: a crash after this must not create a second run.
        await recordRun({ importId, companyCode: c.code, altomateRunId: runId, status: "POSTING" })

        // AltomateHR leaves out anyone already in another run this month. The
        // review checked, but another timesheet may have been posted since —
        // so make sure everyone on this one is actually in the run.
        const inRun = await getPayrollRunPeople(token, runId)
        if (inRun !== "everyone") {
          const have = new Set(inRun)
          const missing = companyPlan.employees.filter((e) => !have.has(e.employeeProfileId))
          if (missing.length > 0) {
            throw new AltomateApiError(
              "conflict",
              `AltomateHR left ${missing.map((e) => e.name).join(", ")} out of the ${label} – ${runName} run — they're already in another run this month (posted since this page was reviewed). Take them off this timesheet, then post again — ABPay replaces this draft.`,
            )
          }
        }

        // 3. ABPay's figures are final — before payroll is run, or AltomateHR
        //    prorates part-month staff a second time.
        const warnings: string[] = []
        const flagWarning = await makeFiguresFinal(created, (id) => setRunSkipProration(token, id))
        if (flagWarning) warnings.push(flagWarning)

        // 4. Each person's pay lines (PUT replaces, so a retry is idempotent).
        for (const e of companyPlan.employees) {
          await saveRunAdjustment(token, runId, e.employeeProfileId, {
            manualLineItems: e.lines.map((l) => ({
              category: l.category,
              // "Travelling (MA2 / KT)", "OT 12.5 hrs @ RM 14.23/hr (MA2 / KT)" — one row per outlet and group.
              label: lineLabel(l),
              amount: l.amount,
              // Taxed as normal monthly pay in PCB when the column is set so
              // (Map columns page) — e.g. overtime paid every month.
              treatAsRecurring: l.taxedAsNormal,
            })),
            notes: note,
          })
        }

        // 5. Run payroll, then check AltomateHR kept ABPay's figures as final.
        const result = await generatePayrollRun(token, runId)
        const finalFigures = result.run.skipProration === true
        if (!finalFigures && !flagWarning) {
          warnings.push(
            "AltomateHR's run doesn't show skipProration after payroll was run — check part-month staff weren't prorated twice.",
          )
        }
        if (result.run.isStale) {
          warnings.push("AltomateHR marks this run as out of date — run payroll again there before submitting.")
        }
        const summary: PostedRunSummary = {
          payslipCount: result.payslipCount,
          employees: companyPlan.employees.length,
          salaryChanges: changes.length,
          excluded: companyPlan.excluded.length,
          skipped: result.skippedEmployees.map((s) => ({ name: s.name, reason: s.reason })),
          totalGross: result.run.totalGross,
          totalNet: result.run.totalNet,
          totalCostToEmployer: result.run.totalCostToEmployer,
          finalFigures,
          warnings,
        }
        await recordRun({
          importId,
          companyCode: c.code,
          altomateRunId: runId,
          status: "POSTED",
          postedAt: new Date().toISOString().slice(0, 19).replace("T", " "),
          summary,
        })
        posted++
      } catch (err) {
        failed++
        console.error(`[abpay] posting ${c.companyName} failed:`, err)
        await recordRun({
          importId,
          companyCode: c.code,
          // The new run if it was made; otherwise the old draft, if it's still there.
          altomateRunId:
            runId ?? (c.action === "replace" && !oldDraftDeleted ? (c.existingRun?.id ?? null) : null),
          status: "FAILED",
          error: describe(err, "Something went wrong posting this company."),
        })
        break
      }
    }
  } finally {
    const total = plan.companies.filter((c) => c.action !== "approved").length
    // A company held for a transfer leaves the month PARTIAL, so it can be
    // posted again once the other company is approved.
    const waiting = plan.companies.some((c) => c.action === "waiting")
    await updateImportStatus(
      importId,
      posted === total ? "POSTED" : posted > 0 || waiting ? "PARTIAL" : "FAILED",
    )
  }

  return { ok: true, posted, failed }
}

export { MAPPABLE_COLUMNS }
