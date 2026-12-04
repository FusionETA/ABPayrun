/**
 * Posting plan: turn a validated timesheet + the column mapping into exactly
 * what will be sent to AltomateHR for one company — each person's new basic
 * salary (if it changed) and their manual pay lines — plus everything that
 * must stop the post. Pure (no I/O): the same plan is shown on the review
 * screen and then executed, so what you approve is what is sent.
 */

import { comparePeriods, currentPeriod, periodLabel, type Period } from "../lib/period"
import type { EmployeeLine, ExtraColumn, TimesheetPart } from "./timesheet"

/** A timesheet column that posts as an AltomateHR pay item. */
export type MappableColumn = {
  key: MappableKey
  label: string
  /** The category used until someone saves a mapping. */
  defaultCategory: string
  /**
   * Pay (not a deduction), so it can be set to be taxed as normal monthly pay
   * rather than as a one-off in PCB.
   */
  earning: boolean
  /**
   * Overtime: what each hour is paid at, as a multiple of the ordinary hourly
   * rate (×1.5 working day, ×2.0 rest day, ×3.0 public holiday), and the
   * column with its hours. Shown on the payslip line as SQL Payroll did.
   */
  multiplier?: number
  hoursKey?: "otHours" | "rdHours" | "phHours"
}

export type MappableKey =
  | "travelling"
  | "meal"
  | "parking"
  | "otAmount"
  | "rdOt"
  | "phOt"
  | "commission"
  | "bonus"
  | "unpaidLeave"
  | "deduction"

/**
 * Basic is not here: it sets the person's salary in AltomateHR. Total Gross
 * is not either: it's the sheet's own total, shown for reference only.
 */
export const MAPPABLE_COLUMNS: readonly MappableColumn[] = [
  { key: "travelling", label: "Travelling", defaultCategory: "allowance_travel_private", earning: true },
  { key: "meal", label: "Meal", defaultCategory: "allowance_meal", earning: true },
  { key: "parking", label: "Parking", defaultCategory: "allowance_parking", earning: true },
  // Normal OT is working-day OT: SQL Payroll's default HW15, ×1.5.
  { key: "otAmount", label: "OT", defaultCategory: "wages_overtime", earning: true, multiplier: 1.5, hoursKey: "otHours" },
  { key: "rdOt", label: "OT Rest Day", defaultCategory: "wages_overtime", earning: true, multiplier: 2, hoursKey: "rdHours" },
  { key: "phOt", label: "OT Public Holiday", defaultCategory: "wages_overtime", earning: true, multiplier: 3, hoursKey: "phHours" },
  { key: "commission", label: "Comm", defaultCategory: "wages_commission", earning: true },
  { key: "bonus", label: "Bonus", defaultCategory: "wages_bonus_non_annual", earning: true },
  { key: "unpaidLeave", label: "U/L", defaultCategory: "deduct_unpaid_leave", earning: false },
  { key: "deduction", label: "Deduction", defaultCategory: "deduct_miscellaneous", earning: false },
]

/**
 * Every column a timesheet can post: the standard ones, then whatever else
 * the sheet has amounts in (ExtraColumn — "MC Claim", "Phone"…). An extra
 * column has no suggested pay item: it's chosen once on the Map columns step.
 */
export type PostColumn = {
  key: string
  label: string
  /** Used until someone saves a mapping; null for an extra column (must be chosen). */
  defaultCategory: string | null
  earning: boolean
  extra: boolean
  multiplier?: number
  hoursKey?: "otHours" | "rdHours" | "phHours"
}

export function postColumns(extras: readonly ExtraColumn[] = []): PostColumn[] {
  return [
    ...MAPPABLE_COLUMNS.map((c) => ({ ...c, extra: false })),
    ...extras.map((c) => ({ key: c.key, label: c.label, defaultCategory: null, earning: true, extra: true })),
  ]
}

/** One person's (or one outlet's) amount in a column. */
export function amountIn(
  x: Pick<EmployeeLine, MappableKey | "extras"> | Pick<TimesheetPart, MappableKey | "extras">,
  col: Pick<PostColumn, "key" | "extra">,
): number {
  return col.extra ? (x.extras?.[col.key] ?? 0) : (x[col.key as MappableKey] ?? 0)
}

/** The hours behind an overtime column's amount, or 0. */
export function hoursIn(
  x: Partial<Pick<EmployeeLine, "otHours" | "rdHours" | "phHours">>,
  col: Pick<PostColumn, "hoursKey">,
): number {
  return col.hoursKey ? (x[col.hoursKey] ?? 0) : 0
}

/**
 * Column key → category code, or null for "don't import". An extra column
 * nobody has chosen for yet is absent.
 */
export type ColumnMapping = Record<string, string | null>

/**
 * Earning columns whose pay AltomateHR taxes as normal monthly pay in PCB
 * (`treatAsRecurring`), not as additional remuneration. Only changes anything
 * for pay items AltomateHR treats as additional remuneration — overtime,
 * commission, bonus.
 */
export type TaxedAsNormal = ReadonlySet<string>

export function resolveTaxedAsNormal(saved: Set<string>, extras: readonly ExtraColumn[] = []): TaxedAsNormal {
  return new Set(postColumns(extras).filter((c) => c.earning && saved.has(c.key)).map((c) => c.key))
}

export function resolveMapping(saved: Map<string, string | null>, extras: readonly ExtraColumn[] = []): ColumnMapping {
  const out: ColumnMapping = {}
  for (const col of postColumns(extras)) {
    if (saved.has(col.key)) out[col.key] = saved.get(col.key) ?? null
    else if (!col.extra) out[col.key] = col.defaultCategory
    // An extra column never chosen for stays absent: posting waits for it.
  }
  return out
}

export type PlanCategory = {
  code: string
  label: string
  kind: "ALLOWANCE" | "DEDUCTION" | "REIMBURSEMENT"
}

export type PlanPayrollEmployee = {
  employeeProfileId: string
  userId: string
  name: string
  email: string
  salaryType: "MONTHLY" | "HOURLY"
  monthlySalary: number | null
  joinDate: string | null
  leaveDate: string | null
  isArchived: boolean
  /** AltomateHR's last payable day (leave date, else archived date). */
  lastPayableDay?: string | null
  notPayableReason: string | null
  hasPayrollProfile: boolean
  profileIncompleteSections: string[]
}

export type PlanLine = {
  /** PostColumn.key — a standard column, or an extra one ("x:mc-claim"). */
  column: string
  columnLabel: string
  category: string
  categoryLabel: string
  kind: PlanCategory["kind"]
  /** Positive; `kind` says whether it adds or deducts. */
  amount: number
  /**
   * The outlet this row came from, e.g. "MA2" — with its group ("MA2 / KT")
   * only where the outlet alone would name two rows the same (see
   * partLabels). Null for a column posted as one summed row.
   */
  breakdown: string | null
  /**
   * OT hours behind this row (from the timesheet's Hours column), shown on the
   * row's label. Only on OT rows; null elsewhere or when the sheet has none.
   * Never sent as AltomateHR's OT hours — those make AltomateHR price the OT
   * itself, which would pay it twice on top of the timesheet amount.
   */
  hours: number | null
  /** Overtime's multiple of the ordinary hourly rate (×1.5 / ×2.0 / ×3.0); null otherwise. */
  multiplier?: number | null
  /** Taxed as normal monthly pay in PCB (sent as `treatAsRecurring`). */
  taxedAsNormal: boolean
}

/**
 * The adjustment row's label, which is what the payslip prints:
 * "OT 12.5 hrs @ RM 14.23/hr (MA2)", "Travelling (PM)".
 *
 * An OT row shows its hours and the rate each hour was paid at (amount ÷
 * hours), so staff can see how the OT figure was made, as SQL Payroll's
 * payslip did — and as the Employment Regulations 1957 ask of a payslip
 * (reg. 5(c)(1)(iv)–(vi): overtime rate per hour, hours, amount). The
 * timesheet has no multiplier column, so the rate is the one actually paid:
 * ×1.5 on basic ÷ 195 for most Ayu staff, but not for all (part-month basic,
 * flat hourly rates), and a derived "× 1.5" would be wrong for those.
 */
export function lineLabel(
  l: Pick<PlanLine, "columnLabel" | "breakdown" | "hours" | "amount"> & Pick<Partial<PlanLine>, "multiplier">,
): string {
  const hours = l.hours ? ` ${Number(l.hours.toFixed(2))} hrs` : ""
  // As SQL Payroll's payslip: hours × multiplier @ the ordinary hourly rate
  // ("P.Rate"), worked back from the amount so the line always adds up —
  // 65 hrs × 1.5 @ RM 9.49/hr = RM 925.00.
  const rate =
    l.hours && l.amount
      ? l.multiplier
        ? ` × ${l.multiplier.toFixed(1)} @ RM ${(l.amount / (l.hours * l.multiplier)).toFixed(2)}/hr`
        : ` @ RM ${(l.amount / l.hours).toFixed(2)}/hr`
      : ""
  return `${l.columnLabel}${hours}${rate}${l.breakdown ? ` (${l.breakdown})` : ""}`
}

/** "MA2 / KT" — the outlet and group a timesheet part came from. */
export function partLabel(part: { outlet: string; group: string }): string | null {
  return [part.outlet.trim(), part.group.trim()].filter(Boolean).join(" / ") || null
}

/**
 * What each of one column's rows is called on the payslip: the outlet alone
 * ("SA"), as Ayu asked — the group ("OUT", "FD") means nothing to staff.
 * Where the outlet alone would give two rows the same name (someone at one
 * outlet under two groups) or there is no outlet, the group is kept
 * ("BV / CLEANER", "BV / LM"), so no two rows ever read the same.
 */
export function partLabels(parts: { outlet: string; group: string }[]): (string | null)[] {
  const outletCount = new Map<string, number>()
  for (const p of parts) {
    const o = p.outlet.trim()
    outletCount.set(o, (outletCount.get(o) ?? 0) + 1)
  }
  return parts.map((p) => {
    const o = p.outlet.trim()
    return o && outletCount.get(o) === 1 ? o : partLabel(p)
  })
}

export type EmployeePlan = {
  name: string
  /** The AltomateHR person the row matched — shown when it isn't the sheet's name. */
  altomateName: string
  code: string | null
  employeeProfileId: string
  email: string
  currentSalary: number | null
  /** The timesheet Basic when it differs from AltomateHR; else null (no change). */
  newSalary: number | null
  lines: PlanLine[]
  /** The sheet's Total Gross, for reference. */
  sheetGross: number
}

export type CompanyPlan = {
  employees: EmployeePlan[]
  /** On AltomateHR's payroll but not on the timesheet: left out of the run. */
  excluded: { employeeProfileId: string; name: string }[]
  /** Anything here blocks the post. */
  problems: string[]
  /** Worth reading, but doesn't block. */
  warnings: string[]
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

function money(n: number): string {
  return n.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** "2026-10-13…" → "13/10". */
function dayMonth(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}`
}

/**
 * Archived, but their last day is in this payroll month or later — someone
 * who left (or transferred out) during the month. AltomateHR still puts them
 * in the month's run, so ABPay treats them like anyone else on the roster:
 * paid what the timesheet says, or left out when they aren't on it.
 */
export function leftDuringOrAfter(
  p: Pick<PlanPayrollEmployee, "isArchived" | "leaveDate" | "lastPayableDay">,
  period: { year: number; month: number },
): boolean {
  const last = lastDay(p)
  if (!p.isArchived || !last) return false
  const first = `${period.year}-${String(period.month).padStart(2, "0")}-01`
  return last.slice(0, 10) >= first
}

/**
 * The day AltomateHR stops paying them. Its own rule — the leave date, or,
 * archived without one, the day they were archived — so someone archived
 * mid-month with no Last day set is still caught.
 */
export function lastDay(p: Pick<PlanPayrollEmployee, "leaveDate" | "lastPayableDay">): string | null {
  return p.lastPayableDay ?? p.leaveDate ?? null
}

/** "2026-09-15..." falls inside the period? */
function inPeriod(iso: string | null, period: { year: number; month: number }): boolean {
  if (!iso) return false
  const [y, m] = iso.slice(0, 7).split("-").map(Number)
  return y === period.year && m === period.month
}

export function planCompany(input: {
  period: { year: number; month: number }
  /** Timesheet lines with the AltomateHR USER id each one matched (null = unmatched). */
  lines: (EmployeeLine & { matchedUserId: string | null })[]
  payrollEmployees: PlanPayrollEmployee[]
  mapping: ColumnMapping
  /** Columns taxed as normal monthly pay; none when omitted. */
  taxedAsNormal?: TaxedAsNormal
  categories: PlanCategory[]
  /** The timesheet's columns (postColumns); the standard ones when omitted. */
  columns?: readonly PostColumn[]
}): CompanyPlan {
  const { period, mapping } = input
  const columns = input.columns ?? postColumns()
  const problems: string[] = []
  const warnings: string[] = []
  const byUser = new Map(input.payrollEmployees.map((p) => [p.userId, p]))
  const categories = new Map(input.categories.map((c) => [c.code, c]))
  const seen = new Map<string, string>()
  const employees: EmployeePlan[] = []

  for (const col of columns) {
    const code = mapping[col.key]
    if (code && !categories.has(code)) {
      problems.push(`The ${col.label} column is mapped to "${code}", which AltomateHR doesn't have.`)
    }
  }

  for (const col of columns) {
    if (mapping[col.key]) continue
    const total = round2(input.lines.reduce((s, l) => s + Math.abs(amountIn(l, col)), 0))
    if (total <= 0) continue
    // A column the sheet added that nobody has said what it is: never
    // guessed, never silently dropped.
    if (!(col.key in mapping)) {
      problems.push(
        `New column "${col.label}" (${money(total)}): choose what it's posted as on the Map columns step.`,
      )
      continue
    }
    // Set to "don't import" — said once per column.
    warnings.push(`${col.label} isn't imported: ${money(total)} on the timesheet is left out.`)
  }

  for (const line of input.lines) {
    const who = line.code ? `${line.name} (${line.code})` : line.name
    if (!line.matchedUserId) {
      problems.push(`${who} isn't matched to an AltomateHR employee.`)
      continue
    }
    const earlier = seen.get(line.matchedUserId)
    if (earlier) {
      problems.push(`${who} and ${earlier} match the same AltomateHR employee.`)
      continue
    }
    seen.set(line.matchedUserId, who)

    const profile = byUser.get(line.matchedUserId)
    if (!profile || !profile.hasPayrollProfile) {
      problems.push(`${who} has no payroll profile in AltomateHR — set one up first.`)
      continue
    }
    const leaver = leftDuringOrAfter(profile, period)
    if (profile.isArchived && !leaver) {
      const last = lastDay(profile)
      problems.push(
        last
          ? `${who} left on ${dayMonth(last)} and is archived in AltomateHR — take them off this company's rows.`
          : `${who} is archived in AltomateHR — restore them there, or take them off this company's rows.`,
      )
      continue
    }
    // An in-month leaver reads "Archived" here; that's covered above.
    if (profile.notPayableReason && !leaver) {
      problems.push(`${who} can't be paid in AltomateHR yet: ${profile.notPayableReason}`)
      continue
    }
    // AltomateHR only puts complete profiles in a run: an incomplete one would
    // get no payslip, with no error, while its salary change still went in.
    if (profile.profileIncompleteSections.length > 0) {
      problems.push(
        `${who} has an incomplete payroll profile in AltomateHR (${profile.profileIncompleteSections.join(", ")}) — finish it first.`,
      )
      continue
    }
    if (profile.salaryType === "HOURLY") {
      problems.push(
        `${who} is paid hourly in AltomateHR; ABPay sets a monthly Basic. Change them to monthly first.`,
      )
      continue
    }

    const basic = round2(line.basic)
    if (basic < 0) {
      problems.push(`${who}: Basic is ${money(basic)} on the timesheet. It can't be negative — check the sheet.`)
      continue
    }
    // No Basic means paid on commission (or other columns) only: their basic
    // in AltomateHR is set to 0, so it doesn't pay their profile salary on top.
    const current = profile.monthlySalary
    const newSalary = current != null && round2(current) === basic ? null : basic

    if (inPeriod(profile.joinDate, period) || inPeriod(lastDay(profile), period)) {
      warnings.push(
        `${who} ${inPeriod(profile.joinDate, period) ? "joined" : "leaves"} this month: ABPay's figures are final (AltomateHR won't prorate them), so Basic and allowances should already be the part-month amounts.`,
      )
    }

    const lines: PlanLine[] = []
    for (const col of columns) {
      const value = round2(amountIn(line, col))
      const code = mapping[col.key]
      if (!code) continue
      const cat = categories.get(code)
      if (!cat) continue // reported above

      // One row per outlet + group, as long as every row has the sign its
      // column should have; their sum is the employee's total either way.
      const nonZero = (line.parts ?? []).filter((p) => round2(amountIn(p, col)) !== 0)
      const names = partLabels(nonZero)
      const parts = nonZero.map((p, i) => ({
        breakdown: names[i] ?? null,
        value: round2(amountIn(p, col)),
        hours: round2(hoursIn(p, col)),
      }))
      const wrongSign = (v: number) =>
        (cat.kind !== "DEDUCTION" && v < 0) || (col.key === "deduction" && v > 0)
      // A deduction column the customer added may be written either way
      // round, but not both ways in one person's rows.
      const mixedSigns = parts.some((p) => p.value < 0) && parts.some((p) => p.value > 0)
      const partsTotal = round2(parts.reduce((s, p) => s + p.value, 0))
      if (parts.length > 0 && !mixedSigns && !parts.some((p) => wrongSign(p.value)) && partsTotal === value) {
        for (const p of parts) {
          lines.push({
            column: col.key,
            columnLabel: col.label,
            category: code,
            categoryLabel: cat.label,
            kind: cat.kind,
            amount: Math.abs(p.value),
            breakdown: p.breakdown,
            hours: col.hoursKey && p.hours > 0 ? p.hours : null,
            multiplier: col.multiplier ?? null,
            taxedAsNormal: input.taxedAsNormal?.has(col.key) ?? false,
          })
        }
        continue
      }
      if (parts.length > 1 && value !== 0) {
        warnings.push(
          `${who}: ${col.label} has rows of both signs across outlets, so it's posted as one summed row (${money(value)}).`,
        )
      }

      // Fallback: one summed row (imports parsed before parts were kept, or
      // rows whose signs don't agree).
      if (value === 0) continue
      if (cat.kind !== "DEDUCTION" && value < 0) {
        problems.push(
          `${who}: ${col.label} is ${money(value)}, but it's mapped to an allowance. Map it to a deduction or fix the sheet.`,
        )
        continue
      }
      // The sheet writes deductions as negatives; a positive one is ambiguous.
      if (col.key === "deduction" && value > 0) {
        problems.push(
          `${who}: Deduction is +${money(value)}. Deductions are negative on the timesheet — check the sign.`,
        )
        continue
      }
      lines.push({
        column: col.key,
        columnLabel: col.label,
        category: code,
        categoryLabel: cat.label,
        kind: cat.kind,
        amount: Math.abs(value),
        breakdown: null,
        hours: col.hoursKey && round2(hoursIn(line, col)) > 0 ? round2(hoursIn(line, col)) : null,
        multiplier: col.multiplier ?? null,
        taxedAsNormal: input.taxedAsNormal?.has(col.key) ?? false,
      })
    }

    // No Basic, and the other columns pay nothing once deductions are taken:
    // AltomateHR refuses to approve a negative payslip, so say it here, at
    // review, before their salary is set to 0.
    if (basic === 0) {
      const pay = round2(lines.filter((l) => l.kind !== "DEDUCTION").reduce((s, l) => s + l.amount, 0))
      const deducted = round2(lines.filter((l) => l.kind === "DEDUCTION").reduce((s, l) => s + l.amount, 0))
      if (pay === 0) {
        problems.push(`${who} has nothing to pay on the timesheet — no Basic and no other pay. Remove them from the sheet.`)
        continue
      }
      if (deducted >= pay) {
        problems.push(
          `${who} has no Basic, and their deductions (${money(deducted)}) are at least their other pay (${money(pay)}) — their payslip would be negative. Check the sheet.`,
        )
        continue
      }
    }
    if (basic === 0 && newSalary != null) {
      warnings.push(
        `${who} has no Basic on the timesheet, so their basic salary in AltomateHR is set to ${money(0)} (from ${money(current ?? 0)}) and they're paid only the other columns. Later months stay at ${money(0)} until a timesheet gives them a Basic.`,
      )
    }

    employees.push({
      name: line.name,
      altomateName: profile.name,
      code: line.code,
      employeeProfileId: profile.employeeProfileId,
      email: profile.email,
      currentSalary: current,
      newSalary,
      lines,
      sheetGross: round2(line.totalGross),
    })
  }

  const posted = new Set(employees.map((e) => e.employeeProfileId))
  const matchedUsers = new Set(seen.keys())
  // Everyone AltomateHR would put in this month's run but who isn't on the
  // timesheet — including anyone who left during the month (a transfer
  // archives them in the old company, yet AltomateHR still pays their last
  // days, and with ABPay's figures final it would pay a FULL month).
  const notOnSheet = input.payrollEmployees.filter(
    (p) =>
      p.hasPayrollProfile &&
      (!p.isArchived || leftDuringOrAfter(p, period)) &&
      !posted.has(p.employeeProfileId) &&
      !matchedUsers.has(p.userId),
  )
  for (const p of notOnSheet) {
    const last = lastDay(p)
    if (p.isArchived && last && inPeriod(last, period)) {
      warnings.push(
        `${p.name} left on ${dayMonth(last)} and isn't on this company's rows, so ABPay leaves them out of this run — their last days here won't be paid unless you add them to the timesheet.`,
      )
    }
  }
  const excluded = notOnSheet
    .map((p) => ({ employeeProfileId: p.employeeProfileId, name: p.name }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return { employees, excluded, problems, warnings }
}

/**
 * The date a basic-salary change from the timesheet takes effect: the first
 * of the payroll month. AltomateHR only takes today or earlier, so a month
 * that hasn't started yet is recorded from today.
 */
export function salaryEffectiveDate(period: Period, now: Date = new Date()): string {
  const iso = (p: Period, day: number) =>
    `${p.year}-${String(p.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  return comparePeriods(period, currentPeriod(now)) > 0
    ? iso(currentPeriod(now), now.getDate())
    : iso(period, 1)
}

/** A company's payroll run in AltomateHR, as far as deciding goes. */
export type ExistingRun = {
  id: string
  periodYear: number
  periodMonth: number
  status: "DRAFT" | "PENDING_APPROVAL" | "SUBMITTED"
}

/**
 * What posting `period` does with a company's runs. A month can hold several
 * runs — one per timesheet — so ABPay only ever looks at its OWN run:
 * `ownRunId` is the run an earlier upload of this timesheet made (from
 * ABPay's records), if any. Other runs in the month are left alone.
 *   - its own run is approved (SUBMITTED) → "approved": left alone;
 *   - it has its own draft → "replace" it (one awaiting approval must go
 *     back to draft in AltomateHR first — it's flagged as a problem);
 *   - otherwise → "create" one.
 * Plus what stops it: a later month already run, or an earlier month with a
 * run that isn't approved yet. Whether anyone on the timesheet is already in
 * another of the month's runs is `alreadyInOtherRuns`.
 */
export function decideRun<R extends ExistingRun>(
  runs: R[],
  period: Period,
  ownRunId: string | null,
): { action: "create" | "replace" | "approved"; existing: R | null; problems: string[] } {
  const of = (r: R): Period => ({ year: r.periodYear, month: r.periodMonth })
  const newestFirst = [...runs].sort((x, y) => comparePeriods(of(y), of(x)))
  const later = newestFirst.find((r) => comparePeriods(of(r), period) > 0)
  const own = (ownRunId && runs.find((r) => r.id === ownRunId)) || null
  const earlier = newestFirst.find((r) => comparePeriods(of(r), period) < 0)
  // Every run of the newest earlier month — with several, all must be approved.
  const earlierOpen = earlier
    ? runs.find(
        (r) => comparePeriods(of(r), of(earlier)) === 0 && r.status !== "SUBMITTED",
      )
    : undefined
  const label = periodLabel(period)

  if (own?.status === "SUBMITTED") return { action: "approved", existing: own, problems: [] }

  const problems: string[] = []
  if (later) {
    problems.push(
      `AltomateHR already has a ${periodLabel(of(later))} run, so ${label} can't be posted any more.`,
    )
  }
  if (own?.status === "PENDING_APPROVAL") {
    // AltomateHR only deletes a draft, so posting would fail at the delete.
    problems.push(
      `This timesheet's ${label} run is awaiting approval in AltomateHR, so ABPay can't replace it — send it back to draft there (or approve it as it is), then reload this page.`,
    )
  }
  if (earlierOpen) {
    problems.push(
      `${periodLabel(of(earlierOpen))} isn't approved yet — submit it in AltomateHR before ${label} can be posted.`,
    )
  }
  return { action: own ? "replace" : "create", existing: own, problems }
}

/**
 * The part of a run name AltomateHR puts in file names: letters and digits
 * only, at most 30. Two runs in a month may not share it (AltomateHR refuses
 * the second), so ABPay checks it before posting anything.
 */
export function runFileTag(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "").slice(0, 30)
}

/** Why `name` can't sit beside the month's other runs, or null. */
export function runNameClash(
  name: string,
  others: { name: string | null; label: string }[],
): string | null {
  const tag = runFileTag(name).toLowerCase()
  for (const other of others) {
    if (!other.name) continue
    if (other.name.trim().toLowerCase() === name.trim().toLowerCase()) {
      return `AltomateHR already has a ${other.label} run, so this timesheet needs another name — upload it again with a different timesheet name.`
    }
    if (tag && runFileTag(other.name).toLowerCase() === tag) {
      return `The timesheet name “${name}” is too close to AltomateHR's ${other.label} run — their files would get the same name. Upload it again with a more different timesheet name.`
    }
  }
  return null
}

/** Another run of the month, and who it's for ("everyone": a run with no list). */
export type OtherRun = { label: string; people: string[] | "everyone" }

/**
 * The timesheet is refused while anyone on it is already in another of the
 * month's runs — a person is paid in only one run a month. One problem per
 * run, naming the people.
 */
export function alreadyInOtherRuns(
  people: { employeeProfileId: string; name: string }[],
  others: OtherRun[],
): string[] {
  const problems: string[] = []
  for (const other of others) {
    if (other.people === "everyone") {
      problems.push(
        `AltomateHR's ${other.label} run covers everyone in the company, so this timesheet can't add another run for the month. Narrow or delete that run in AltomateHR first.`,
      )
      continue
    }
    const taken = new Set(other.people)
    const clash = people.filter((p) => taken.has(p.employeeProfileId)).map((p) => p.name)
    if (clash.length > 0) {
      problems.push(
        `${clash.join(", ")} ${clash.length === 1 ? "is" : "are"} already in AltomateHR's ${other.label} run — a person can be paid in only one run a month. Take them off this timesheet — or, if this is a corrected copy of that timesheet, upload it as a replacement of it.`,
      )
    }
  }
  return problems
}
