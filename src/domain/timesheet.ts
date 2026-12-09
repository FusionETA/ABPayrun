import { normalizeName } from "./matching"

/**
 * Ayu Borneo monthly timesheet — parse + normalize.
 *
 * The workbook has ONE sheet, one row per employee-per-outlet. Companies
 * are mixed and split by the `Company` column. An employee can appear on
 * several rows:
 *   - basic split across working outlets (e.g. Fally: 420 @ PM + 1380 @ MA2),
 *   - plus an `HQ` outlet row that's a deduction-only line (basic 0, a
 *     negative `Deduction`, e.g. AH FU: -500 @ HQ).
 * Because of that, EVERY numeric field is summed per employee to get their
 * one true monthly figure. This module is pure (no I/O) so it's easy to
 * test; the SheetJS read lives in the service.
 */

/**
 * The pay items (everything but Basic) for one outlet + group of an employee.
 * Their rows under the same outlet and group are added together; the parts
 * of one employee always sum to that employee's line.
 */
export type TimesheetPart = {
  outlet: string
  group: string
  unpaidLeave: number
  travelling: number
  meal: number
  parking: number
  otHours: number
  otAmount: number
  commission: number
  bonus: number
  /** Signed as in the sheet — negative means a deduction. */
  deduction: number
  /** Rest-day OT (`RD Hours` / `RD OT`), ×2.0. Missing on older imports. */
  rdHours?: number
  rdOt?: number
  /** Public-holiday OT (`PH Hours` / `PH OT`), ×3.0. Missing on older imports. */
  phHours?: number
  phOt?: number
  /** Any other column with amounts (ExtraColumn.key → sum), e.g. "x:mc-claim". */
  extras?: Record<string, number>
}

/**
 * A column the sheet has beyond the standard ones — "MC Claim", "Phone",
 * "Advance" — with amounts in it. Customers add what they need; each is
 * mapped once to an AltomateHR pay item on the Map columns step and
 * remembered by its key.
 */
export type ExtraColumn = {
  /** "x:" + the header lowercased, non-letters as "-": "x:mc-claim". */
  key: string
  /** The header as written, e.g. "MC Claim". */
  label: string
}

/** One employee's month, aggregated across all their outlet rows. */
export type EmployeeLine = {
  company: string
  /** Original `Staff` cell, e.g. "AL426) Ivy". */
  staffRaw: string
  /** Name with any code prefix stripped, e.g. "Ivy". */
  name: string
  /** Leading staff code if present, e.g. "AL426"; else null. */
  code: string | null
  /** `Group` from the employee's first row (e.g. "FD"). */
  group: string
  /** Every outlet the employee appeared under, e.g. ["PM","MA2"]. */
  outlets: string[]
  basic: number
  /** Unpaid leave (`U/L`). */
  unpaidLeave: number
  travelling: number
  meal: number
  parking: number
  /** OT hours (`Hours`). */
  otHours: number
  /** OT amount (`OT`). */
  otAmount: number
  commission: number
  bonus: number
  /** Signed as in the sheet — negative means a deduction. */
  deduction: number
  totalGross: number
  /** Rest-day OT (`RD Hours` / `RD OT`), ×2.0. Missing on older imports. */
  rdHours?: number
  rdOt?: number
  /** Public-holiday OT (`PH Hours` / `PH OT`), ×3.0. Missing on older imports. */
  phHours?: number
  phOt?: number
  /** Any other column with amounts (ExtraColumn.key → sum). */
  extras?: Record<string, number>
  /** How many timesheet rows merged into this line. */
  sourceRows: number
  /**
   * The same pay items per outlet + group, so each can be posted as its own
   * adjustment row. Missing on imports parsed before this was kept.
   */
  parts?: TimesheetPart[]
}

export type CompanyTotals = {
  count: number
  basic: number
  allowances: number
  ot: number
  commission: number
  bonus: number
  deduction: number
  gross: number
}

export type CompanyGroup = {
  company: string
  employees: EmployeeLine[]
  totals: CompanyTotals
}

export type ParsedTimesheet = {
  companies: CompanyGroup[]
  /** Columns beyond the standard ones that carry amounts. Missing on older imports. */
  extraColumns?: ExtraColumn[]
  totalEmployees: number
  totalRows: number
  skippedBlankRows: number
  warnings: string[]
}

/** Expected headers → the aliases we accept (matched exact, lowercased). */
const HEADER_FIELDS = {
  staff: ["staff", "name"],
  company: ["company"],
  group: ["group"],
  outlet: ["outlet"],
  basic: ["basic"],
  unpaidLeave: ["u/l", "ul", "unpaid", "unpaid leave"],
  travelling: ["travelling", "traveling", "travel"],
  meal: ["meal"],
  parking: ["parking"],
  otHours: ["hours", "ot hours"],
  otAmount: ["ot", "ot amount"],
  // Rare: overtime on a rest day (×2.0) or a public holiday (×3.0), in its
  // own pair of columns so the payslip shows the right rate. Normal OT
  // (Hours / OT) is the working-day ×1.5 — SQL Payroll's default HW15.
  rdHours: ["rd hours", "rd hrs", "rest day hours", "rest day hrs"],
  rdOt: ["rd ot", "rest day ot", "ot rest day", "ot rd", "rd ot amount"],
  phHours: ["ph hours", "ph hrs", "public holiday hours", "public holiday hrs"],
  phOt: ["ph ot", "public holiday ot", "ot public holiday", "ot ph", "ph ot amount"],
  commission: ["comm", "commission"],
  bonus: ["bonus"],
  deduction: ["deduction", "deduct"],
  totalGross: ["total gross", "gross", "total"],
} as const

type FieldKey = keyof typeof HEADER_FIELDS

// A staff code may carry a suffix: AltomateHR's Duplicate gives "AB111-T" when
// AB111 is already taken in the other company. Some sheets also open the
// bracket ("(AD1029) Tika"); that bracket is optional, the closing one is what
// marks a code — the same rule as a code in an AltomateHR nickname.
const STAFF_CODE_RE = /^\s*\(?\s*([A-Za-z]{1,6}\d+(?:-[A-Za-z0-9]{1,4})?)\s*\)\s*(.*)$/

function normHeader(v: unknown): string {
  return String(v ?? "").trim().toLowerCase()
}

function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0
  const n = Number.parseFloat(String(v ?? "").replace(/[, ]/g, ""))
  return Number.isFinite(n) ? n : 0
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/** Split "AL426) Ivy" or "(AL426) Ivy" → { code: "AL426", name: "Ivy" } ("AB111-T) Yasmin" works too). No code → name only. */
export function parseStaff(raw: string): { code: string | null; name: string } {
  const m = STAFF_CODE_RE.exec(raw)
  if (m && m[2] && m[2].trim()) {
    return { code: m[1]!.toUpperCase(), name: m[2].trim() }
  }
  return { code: null, name: raw.trim() }
}

/** The key an extra column is remembered by: "MC Claim" → "x:mc-claim". */
export function extraColumnKey(header: string): string {
  const slug = header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `x:${slug.slice(0, 70) || "column"}`
}

/**
 * Numbers that aren't money: row numbers, IDs, account and phone numbers.
 * Never offered as pay columns.
 */
const NOT_MONEY = new Set([
  "no", "no.", "bil", "bil.", "#", "s/n", "sn", "sno", "num", "number",
  "ic", "ic no", "ic no.", "nric", "passport", "id", "staff id", "staff no", "emp id", "employee id", "employee no",
  "account", "account no", "account no.", "acc no", "acc no.", "bank", "bank account", "bank acc",
  "phone", "phone no", "tel", "tel no", "contact", "hp", "hp no",
  "epf no", "kwsp no", "socso no", "perkeso no", "tax no", "income tax no",
  "year", "month", "date",
])

/** Every header that isn't a standard column, by position (first of a key wins). */
function extraHeaderIndex(headerRow: unknown[]): { index: number; column: ExtraColumn }[] {
  const known = new Set([...(Object.values(HEADER_FIELDS).flat() as string[]), ...NOT_MONEY])
  const seen = new Set<string>()
  const out: { index: number; column: ExtraColumn }[] = []
  headerRow.forEach((raw, index) => {
    const label = String(raw ?? "").trim()
    if (!label || known.has(normHeader(label))) return
    const key = extraColumnKey(label)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ index, column: { key, label } })
  })
  return out
}

/** A cell holding a number (not a name, a date written as text, a remark). */
function isAmount(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v)
  const t = String(v ?? "").replace(/[, ]/g, "")
  return t !== "" && /^-?\d+(\.\d+)?$/.test(t)
}

function buildHeaderIndex(headerRow: unknown[]): Record<FieldKey, number> {
  const normed = headerRow.map(normHeader)
  const idx = {} as Record<FieldKey, number>
  for (const field of Object.keys(HEADER_FIELDS) as FieldKey[]) {
    const aliases = HEADER_FIELDS[field] as readonly string[]
    idx[field] = normed.findIndex((h) => aliases.includes(h))
  }
  return idx
}

function roundPart(part: TimesheetPart): TimesheetPart {
  return {
    ...part,
    unpaidLeave: round2(part.unpaidLeave),
    travelling: round2(part.travelling),
    meal: round2(part.meal),
    parking: round2(part.parking),
    otHours: round2(part.otHours),
    otAmount: round2(part.otAmount),
    commission: round2(part.commission),
    bonus: round2(part.bonus),
    deduction: round2(part.deduction),
    ...roundSpecialOt(part),
    extras: roundExtras(part.extras),
  }
}

const SPECIAL_OT = ["rdHours", "rdOt", "phHours", "phOt"] as const

/** The rest-day / public-holiday OT fields, rounded — only those the sheet had. */
function roundSpecialOt(x: Partial<Record<(typeof SPECIAL_OT)[number], number>>) {
  const out: Partial<Record<(typeof SPECIAL_OT)[number], number>> = {}
  for (const k of SPECIAL_OT) if (x[k] != null) out[k] = round2(x[k]!)
  return out
}

function roundExtras(extras: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!extras) return undefined
  return Object.fromEntries(Object.entries(extras).map(([k, v]) => [k, round2(v)]))
}

function addExtra(target: { extras?: Record<string, number> }, key: string, value: number) {
  const extras = (target.extras ??= {})
  extras[key] = (extras[key] ?? 0) + value
}

function roundLine(line: EmployeeLine): EmployeeLine {
  return {
    ...line,
    parts: line.parts?.map(roundPart),
    basic: round2(line.basic),
    unpaidLeave: round2(line.unpaidLeave),
    travelling: round2(line.travelling),
    meal: round2(line.meal),
    parking: round2(line.parking),
    otHours: round2(line.otHours),
    otAmount: round2(line.otAmount),
    commission: round2(line.commission),
    bonus: round2(line.bonus),
    deduction: round2(line.deduction),
    totalGross: round2(line.totalGross),
    ...roundSpecialOt(line),
    extras: roundExtras(line.extras),
  }
}

function companyTotals(employees: EmployeeLine[]): CompanyTotals {
  const t: CompanyTotals = {
    count: employees.length,
    basic: 0,
    allowances: 0,
    ot: 0,
    commission: 0,
    bonus: 0,
    deduction: 0,
    gross: 0,
  }
  for (const e of employees) {
    t.basic += e.basic
    t.allowances += e.travelling + e.meal + e.parking
    t.ot += e.otAmount + (e.rdOt ?? 0) + (e.phOt ?? 0)
    t.commission += e.commission
    t.bonus += e.bonus
    t.deduction += e.deduction
    t.gross += e.totalGross
  }
  t.basic = round2(t.basic)
  t.allowances = round2(t.allowances)
  t.ot = round2(t.ot)
  t.commission = round2(t.commission)
  t.bonus = round2(t.bonus)
  t.deduction = round2(t.deduction)
  t.gross = round2(t.gross)
  return t
}

/**
 * Normalize a raw 2D cell grid (header row + data rows) into per-company,
 * per-employee lines. Blank separator rows are skipped; an employee's
 * outlet rows are summed. `knownCompanies` (optional) drives an
 * "unconfigured company" warning.
 */
export function normalizeTimesheet(
  rows: unknown[][],
  knownCompanies: string[] = [],
): ParsedTimesheet {
  const warnings: string[] = []
  if (!rows.length) {
    return {
      companies: [],
      totalEmployees: 0,
      totalRows: 0,
      skippedBlankRows: 0,
      warnings: ["The sheet is empty."],
    }
  }

  const idx = buildHeaderIndex(rows[0]!)
  if (idx.staff < 0 || idx.company < 0) {
    return {
      companies: [],
      totalEmployees: 0,
      totalRows: 0,
      skippedBlankRows: 0,
      warnings: [
        "Couldn't find the Staff and Company columns — is this the right timesheet?",
      ],
    }
  }

  const cell = (row: unknown[], f: FieldKey): unknown =>
    idx[f] >= 0 ? row[idx[f]] : ""
  const extraHeaders = extraHeaderIndex(rows[0]!)
  // Extra columns that turn out to hold amounts; a text column ("Remark",
  // "IC No") is read as nothing and said once.
  const extraWithAmounts = new Set<string>()

  const byCompany = new Map<string, Map<string, EmployeeLine>>()
  let dataRows = 0
  let skipped = 0

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] ?? []
    const staffRaw = String(cell(row, "staff") ?? "").trim()
    const company = String(cell(row, "company") ?? "").trim().toUpperCase()

    if (!staffRaw && !company) {
      skipped++
      continue
    }
    if (!staffRaw || !company) {
      warnings.push(
        `Row ${r + 1}: missing ${!staffRaw ? "staff name" : "company"} — skipped.`,
      )
      skipped++
      continue
    }
    dataRows++

    const { code, name } = parseStaff(staffRaw)
    // One person's rows merge by code when one name is the other written
    // shorter ("AL426) Ivy" and "AL426) Ivy Tan": every word of one is in the
    // other). Any other difference — two people written with one code, e.g.
    // a duplicate given the other company's number, even when they share a
    // word like "binti" or "Muhammad" — stays a separate line, so matching
    // flags it (or both lines match one person and posting is blocked)
    // instead of one person silently getting both rows' pay.
    let key = code ? code : name.toLowerCase()
    if (code) {
      const words = new Set(normalizeName(name).split(" ").filter(Boolean))
      const compMapForCode = byCompany.get(company)
      const sameCode = compMapForCode ? [...compMapForCode.entries()].filter(([k]) => k === code || k.startsWith(`${code}|`)) : []
      const related = sameCode.find(([, l]) => {
        const other = normalizeName(l.name).split(" ").filter(Boolean)
        const otherSet = new Set(other)
        return other.every((w) => words.has(w)) || [...words].every((w) => otherSet.has(w))
      })
      key = related ? related[0] : sameCode.length === 0 ? code : `${code}|${normalizeName(name)}`
    }
    const outlet = String(cell(row, "outlet") ?? "").trim()
    const group = String(cell(row, "group") ?? "").trim()

    let compMap = byCompany.get(company)
    if (!compMap) {
      compMap = new Map()
      byCompany.set(company, compMap)
    }
    let line = compMap.get(key)
    if (!line) {
      line = {
        company,
        staffRaw,
        name,
        code,
        group,
        outlets: [],
        basic: 0,
        unpaidLeave: 0,
        travelling: 0,
        meal: 0,
        parking: 0,
        otHours: 0,
        otAmount: 0,
        commission: 0,
        bonus: 0,
        deduction: 0,
        totalGross: 0,
        sourceRows: 0,
        parts: [],
      }
      compMap.set(key, line)
    }
    // The outlet + group this row belongs to — its pay items post as their
    // own adjustment row (Basic is summed into the salary only).
    const parts = (line.parts ??= [])
    let part = parts.find(
      (p) => p.outlet.toUpperCase() === outlet.toUpperCase() && p.group.toUpperCase() === group.toUpperCase(),
    )
    if (!part) {
      part = { outlet, group, unpaidLeave: 0, travelling: 0, meal: 0, parking: 0, otHours: 0, otAmount: 0, commission: 0, bonus: 0, deduction: 0 }
      parts.push(part)
    }
    part.unpaidLeave += num(cell(row, "unpaidLeave"))
    part.travelling += num(cell(row, "travelling"))
    part.meal += num(cell(row, "meal"))
    part.parking += num(cell(row, "parking"))
    part.otHours += num(cell(row, "otHours"))
    part.otAmount += num(cell(row, "otAmount"))
    part.commission += num(cell(row, "commission"))
    part.bonus += num(cell(row, "bonus"))
    part.deduction += num(cell(row, "deduction"))
    for (const k of SPECIAL_OT) {
      if (idx[k] < 0) continue
      const n = num(cell(row, k))
      part[k] = (part[k] ?? 0) + n
      line[k] = (line[k] ?? 0) + n
    }
    for (const { index, column } of extraHeaders) {
      const v = row[index]
      if (!isAmount(v)) continue
      const n = num(v)
      if (n === 0) continue
      extraWithAmounts.add(column.key)
      addExtra(part, column.key, n)
      addExtra(line, column.key, n)
    }
    if (outlet && !line.outlets.includes(outlet)) line.outlets.push(outlet)
    line.basic += num(cell(row, "basic"))
    line.unpaidLeave += num(cell(row, "unpaidLeave"))
    line.travelling += num(cell(row, "travelling"))
    line.meal += num(cell(row, "meal"))
    line.parking += num(cell(row, "parking"))
    line.otHours += num(cell(row, "otHours"))
    line.otAmount += num(cell(row, "otAmount"))
    line.commission += num(cell(row, "commission"))
    line.bonus += num(cell(row, "bonus"))
    line.deduction += num(cell(row, "deduction"))
    line.totalGross += num(cell(row, "totalGross"))
    line.sourceRows++
  }

  const known = new Set(knownCompanies.map((c) => c.toUpperCase()))
  const companies: CompanyGroup[] = []
  for (const [company, compMap] of byCompany) {
    const employees = [...compMap.values()]
      .map(roundLine)
      .sort((a, b) => a.name.localeCompare(b.name))
    if (known.size && !known.has(company)) {
      warnings.push(`Company "${company}" isn't a configured ABPay company.`)
    }
    companies.push({ company, employees, totals: companyTotals(employees) })
  }
  companies.sort((a, b) => a.company.localeCompare(b.company))

  const extraColumns = extraHeaders.filter((h) => extraWithAmounts.has(h.column.key)).map((h) => h.column)
  const unread = extraHeaders.filter((h) => !extraWithAmounts.has(h.column.key)).map((h) => h.column.label)
  if (unread.length > 0) {
    warnings.push(`No amounts in ${unread.map((l) => `"${l}"`).join(", ")} — not imported.`)
  }

  return {
    companies,
    extraColumns,
    totalEmployees: companies.reduce((s, c) => s + c.employees.length, 0),
    totalRows: dataRows,
    skippedBlankRows: skipped,
    warnings,
  }
}
