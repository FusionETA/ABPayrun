import { periodLabel, type Period } from "../lib/period"
import type { AltomateAdjustmentCategory } from "../services/altomate.service"

export type MappingColumnRow = {
  key: string
  label: string
  /** Sum of the column's absolute amounts across the whole timesheet. */
  total: number
  /** How many employees have a non-zero amount in it. */
  employees: number
  /** Selected category code, or null for "don't import". */
  selected: string | null
  /** Suggested pay item; null for a column the sheet added. */
  defaultCategory: string | null
  /** A column the sheet added (not one of the standard ones). */
  extra: boolean
  /** …and nobody has chosen what it is yet. */
  isNew: boolean
  /** Pay, not a deduction — can be set to be taxed as normal monthly pay. */
  earning: boolean
  /** Taxed as normal monthly pay in PCB rather than as a one-off. */
  taxedAsNormal: boolean
}

function money(n: number): string {
  return n.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

const GROUPS: { group: string; label: string }[] = [
  { group: "ALLOWANCE", label: "Allowances" },
  { group: "REMUNERATION", label: "Remuneration" },
  { group: "DEDUCTION", label: "Deductions" },
]

const CELL = "px-3 py-3"

/**
 * Step 2: which AltomateHR pay item each timesheet column posts as. The
 * choice decides EPF, SOCSO, EIS and PCB treatment, so it's shown with the
 * money in each column and saved for next month.
 */
export function ImportMappingPage({
  importId,
  period,
  name,
  columns,
  categories,
}: {
  importId: number
  period: Period
  name: string
  columns: MappingColumnRow[]
  categories: AltomateAdjustmentCategory[]
}) {
  return (
    <div>
      <a href="/convert" class="text-sm font-semibold text-brand hover:underline">
        ← Convert
      </a>
      <div class="mt-4 mb-6">
        <h1 class="text-2xl font-extrabold tracking-tight text-ink">
          Map columns — {periodLabel(period)} – {name}
        </h1>
        <p class="mt-1.5 text-sm text-muted">
          Choose what each timesheet column is posted as in AltomateHR. The pay item decides
          whether EPF, SOCSO, EIS and PCB apply. Your choices are remembered for next month.
          Tick <strong>Taxed as normal monthly pay</strong> for pay that comes every month, such as
          overtime: PCB then counts it with the salary, as LHDN&apos;s form does, instead of taxing
          it as a one-off like a bonus.
        </p>
        <p class="mt-1.5 text-sm text-muted">
          Columns you add to the timesheet (for example <strong>MC Claim</strong>) appear here too.
          Choose once what each one is — a medical claim is usually <strong>Expense Claim</strong>{" "}
          (no EPF, SOCSO, EIS or tax); a column of hours or days is{" "}
          <strong>Don&apos;t import</strong> — and it&apos;s remembered for next month.
        </p>
      </div>

      <form method="post" action={`/imports/${importId}/mapping`}>
        <div class="glass overflow-hidden rounded-3xl p-2">
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead class="whitespace-nowrap text-left text-xs font-semibold uppercase tracking-wide text-muted">
                <tr>
                  <th class={CELL}>Timesheet column</th>
                  <th class={`${CELL} text-right`}>Staff</th>
                  <th class={`${CELL} text-right`}>Total in file</th>
                  <th class={CELL}>Posted in AltomateHR as</th>
                </tr>
              </thead>
              <tbody>
                <tr class="border-t border-slate-200/70">
                  <td class={`${CELL} font-semibold text-ink`}>Basic</td>
                  <td class={`${CELL} text-right text-muted`}>—</td>
                  <td class={`${CELL} text-right text-muted`}>—</td>
                  <td class={`${CELL} text-muted`}>
                    Sets the employee&apos;s basic salary (recorded in their salary history when it
                    changes)
                  </td>
                </tr>
                {columns.map((col, i) => (
                  <tr class={`border-t border-slate-200/70 ${col.isNew ? "bg-amber-50/70" : ""}`}>
                    <td class={`${CELL} font-semibold text-ink`}>
                      {col.label}
                      {col.isNew ? (
                        <span class="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
                          New — choose
                        </span>
                      ) : col.extra ? (
                        <span class="ml-2 text-xs font-normal text-muted">added column</span>
                      ) : null}
                    </td>
                    <td class={`${CELL} text-right tabular-nums text-ink`}>{col.employees}</td>
                    <td class={`${CELL} text-right tabular-nums text-ink`}>{money(col.total)}</td>
                    <td class={CELL}>
                      <select
                        name={`map_${i}`}
                        required={col.isNew}
                        aria-label={`AltomateHR pay item for ${col.label}`}
                        class="w-full max-w-md rounded-xl border border-white/70 bg-white/60 px-3 py-1.5 text-sm text-ink outline-none transition focus:border-brand focus:bg-white focus:ring-4 focus:ring-brand/15"
                      >
                        {col.isNew ? (
                          <option value="" disabled selected>
                            Choose what this column is…
                          </option>
                        ) : null}
                        <option value="skip" selected={!col.isNew && col.selected == null}>
                          {col.extra ? "Don't import (not pay — e.g. hours, days, notes)" : "Don't import"}
                        </option>
                        {GROUPS.map((g) => (
                          <optgroup label={g.label}>
                            {categories
                              .filter((c) => c.group === g.group)
                              .map((c) => (
                                <option value={c.code} selected={col.selected === c.code}>
                                  {c.label}
                                  {c.code === col.defaultCategory ? " (suggested)" : ""}
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                      {col.earning ? (
                        <label class="mt-2 flex items-center gap-2 text-xs text-muted">
                          <input
                            type="checkbox"
                            name={`normal_${i}`}
                            value="1"
                            checked={col.taxedAsNormal}
                            class="size-4 accent-[#4c1a86]"
                          />
                          Taxed as normal monthly pay (PCB) — only changes overtime, commission
                          and bonus items
                        </label>
                      ) : null}
                    </td>
                  </tr>
                ))}
                <tr class="border-t border-slate-200/70">
                  <td class={`${CELL} font-semibold text-ink`}>Total Gross</td>
                  <td class={`${CELL} text-right text-muted`}>—</td>
                  <td class={`${CELL} text-right text-muted`}>—</td>
                  <td class={`${CELL} text-muted`}>
                    Not posted — shown on the review for comparison
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="mt-6 flex justify-end">
          <button
            type="submit"
            class="press inline-flex items-center gap-2 rounded-2xl bg-brand hover:bg-[#3f1670] px-5 py-2.5 text-sm font-semibold text-white shadow-lg shadow-brand/30"
          >
            Save &amp; review →
          </button>
        </div>
      </form>
    </div>
  )
}
