import { decryptSecret } from "../lib/crypto"
import { periodLabel, samePeriod, type Period } from "../lib/period"
import { zip, type ZipEntry } from "../lib/zip"
import { listCompanies, type CompanyRecord } from "../repositories/company.repository"
import type { Access } from "./access.service"
import { AltomateApiError, downloadPayBreakdown, listPayrollRuns } from "./altomate.service"

/**
 * A month's pay breakdown for every company this person may see pay for, as
 * one zip: one Excel per run (AltomateHR's pay breakdown, which used to be the
 * payroll summary's third sheet), plus a note naming anything left out and why.
 *
 * Pay is shown only where the person runs payroll and sees everyone (the same
 * rule as the runs list): a company's breakdown holds every employee's pay.
 */
export type PayBreakdownZip =
  | { ok: true; fileName: string; data: Buffer; files: number }
  | { ok: false; error: string }

/** Companies whose pay this person may see. */
export function payVisible(companies: CompanyRecord[], access: Access): CompanyRecord[] {
  return companies.filter(
    (c) =>
      access.canSee(c.altomate_org_id) &&
      access.canRunPayroll(c.altomate_org_id) &&
      !access.limitedIn(c.altomate_org_id),
  )
}

/**
 * At most this many companies are fetched from AltomateHR at once, across
 * every request. Each pay breakdown holds a database connection on
 * AltomateHR's side for as long as it takes to build (over a minute when
 * busy), and the database is shared with every other app: on 2026-12-09
 * fetching all companies at once, clicked ~15 times, used up every
 * connection and took the lot down for two minutes.
 */
const MAX_COMPANIES_AT_ONCE = 3
let running = 0
const waiting: Array<() => void> = []

async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_COMPANIES_AT_ONCE) await new Promise<void>((go) => waiting.push(go))
  else running++
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}

/**
 * Zips being built, by month and companies: a second click while one is
 * still building gets the same zip instead of starting all over again.
 */
const building = new Map<string, Promise<PayBreakdownZip>>()

/** Windows-safe file name part. */
function safe(text: string): string {
  return text
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .slice(0, 80)
}

export async function buildPayBreakdownZip(period: Period, access: Access): Promise<PayBreakdownZip> {
  const visible = payVisible(await listCompanies(), access)
  const key = `${periodLabel(period)}|${visible.map((c) => c.altomate_org_id).sort().join(",")}`
  const already = building.get(key)
  if (already) return already
  const build = zipPayBreakdowns(visible, period).finally(() => building.delete(key))
  building.set(key, build)
  return build
}

/** The zip for these companies (already filtered to what the person may see). */
export async function zipPayBreakdowns(
  visible: CompanyRecord[],
  period: Period,
): Promise<PayBreakdownZip> {
  const companies = visible.filter((c) => c.wp_token_enc)
  const month = periodLabel(period)
  const disconnected = visible
    .filter((c) => !c.wp_token_enc)
    .map((c) => `${c.code ? `${c.code} – ${c.name}` : c.name}: not connected to AltomateHR (no token).`)

  const results = await Promise.all(
    companies.map((company) => oneAtATime(async () => {
      const entries: ZipEntry[] = []
      const notes: string[] = []
      const who = company.code ? `${company.code} – ${company.name}` : company.name
      try {
        const token = decryptSecret(company.wp_token_enc!)
        const runs = (await listPayrollRuns(token))
          .filter((r) => samePeriod({ year: r.periodYear, month: r.periodMonth }, period))
          .sort((a, b) => a.runNumber - b.runNumber)
        const computed = runs.filter((r) => r.source !== "IMPORTED")
        if (runs.length === 0) notes.push(`${who}: no payroll run for ${month}.`)
        else if (computed.length === 0)
          notes.push(`${who}: ${month} was imported from the previous system, so it has no breakdown.`)

        for (const run of computed) {
          try {
            const file = await downloadPayBreakdown(token, run.id)
            const draft = run.status === "SUBMITTED" ? "" : " (not approved)"
            const label = computed.length > 1 ? run.label : month
            entries.push({
              name: `${safe(company.code ?? company.name)} - ${safe(label)}${draft}.xlsx`,
              data: file.data,
            })
          } catch (err) {
            const reason = err instanceof AltomateApiError ? err.message : "Couldn't download it."
            notes.push(`${who} (${run.label}): ${reason}`)
          }
        }
      } catch (err) {
        const reason =
          err instanceof AltomateApiError
            ? err.message
            : "Stored token could not be read — reconnect this company."
        notes.push(`${who}: ${reason}`)
      }
      return { entries, notes }
    })),
  )

  const entries = results.flatMap((r) => r.entries)
  const notes = [...disconnected, ...results.flatMap((r) => r.notes)]

  if (entries.length === 0) {
    return {
      ok: false,
      error:
        notes.length > 0
          ? `No pay breakdown for ${month}. ${notes.join(" ")}`
          : `No company of yours has a payroll run for ${month}.`,
    }
  }

  // Unique names (two companies without a code but the same name, say).
  const seen = new Map<string, number>()
  for (const e of entries) {
    const n = (seen.get(e.name) ?? 0) + 1
    seen.set(e.name, n)
    if (n > 1) e.name = e.name.replace(/\.xlsx$/, ` (${n}).xlsx`)
  }

  if (notes.length > 0) {
    entries.push({
      name: "Not included.txt",
      data: Buffer.from(
        [`Pay breakdown, ${month}: left out of this zip`, "", ...notes.map((n) => `- ${n}`), ""].join("\r\n"),
        "utf8",
      ),
    })
  }

  return {
    ok: true,
    fileName: `Pay breakdown ${period.year}-${String(period.month).padStart(2, "0")}.zip`,
    data: zip(entries),
    files: entries.length,
  }
}
