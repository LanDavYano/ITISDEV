import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"
import { getCurrentCycle, isCycleOpen } from "@/lib/performance"

/**
 * POST /api/cycles/rollover — close + archive the outgoing cycle and open the
 * next month's cycle in one step.
 *
 * Without this, an admin whose cycle has just lapsed is left with only
 * "extend" / "re-open" on the old period and has to remember to create the
 * next one by hand — so the org sits with no open cycle in between.
 *
 * The outgoing cycle is archived immediately, which deliberately ends its
 * 3-day extension window: rolling forward is a statement that the period is
 * finished. Members need no separate action — getCurrentCycle() prefers the
 * newest *open* cycle, so /api/dashboard and /api/performance/my switch to the
 * new period as soon as it exists.
 *
 * Body: { submissionDeadline: string }  (ISO date-time, must be in the future)
 * Access: roleLevel 3 (Performance Manager), same as every other cycle action.
 */

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]
const MONTH_TO_INDEX = Object.fromEntries(MONTHS.map((m, i) => [m, i])) as Record<string, number>

/** The period immediately after the given one, rolling December → January. */
function nextPeriod(periodMonth: string, periodYear: number) {
  const index = MONTH_TO_INDEX[periodMonth]
  if (index === undefined) return null
  return index === 11
    ? { periodMonth: MONTHS[0], periodYear: periodYear + 1 }
    : { periodMonth: MONTHS[index + 1], periodYear }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    // Cycle lifecycle is a Performance Manager (roleLevel 3) responsibility.
    if ((session.user.roleLevel ?? 1) < 3) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const { submissionDeadline } = await req.json()
    const newDeadline = new Date(submissionDeadline)

    if (Number.isNaN(newDeadline.getTime())) {
      return NextResponse.json({ error: "Invalid deadline format" }, { status: 400 })
    }
    if (newDeadline <= new Date()) {
      return NextResponse.json({ error: "Deadline must be a future date" }, { status: 400 })
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { connectDB } = require("@/database/db")
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const EvaluationCycle = require("@/database/EvaluationCycle")

    await connectDB()

    // The schema sets autoIndex:false, so the partial unique index on
    // {periodYear, periodMonth} where isArchived:false only exists once this
    // runs. Without it the conflict check below is a TOCTOU race and the
    // 11000 handler never fires. Memoized — real work happens once per process.
    await EvaluationCycle.syncPeriodIndexes().catch((err: unknown) => {
      console.warn("[cycles/rollover] index sync failed, relying on the explicit conflict check:", err)
    })

    const outgoing = await getCurrentCycle()
    if (!outgoing) {
      return NextResponse.json(
        { error: "There is no cycle to roll over from. Create the first cycle instead." },
        { status: 404 }
      )
    }

    // Guard: only roll forward once the outgoing cycle is actually finished.
    if (isCycleOpen(outgoing)) {
      return NextResponse.json(
        {
          error:
            "The current cycle is still open. Close it or wait for its deadline before opening the next one.",
        },
        { status: 400 }
      )
    }

    const target = nextPeriod(outgoing.periodMonth, outgoing.periodYear)
    if (!target) {
      return NextResponse.json({ error: "The outgoing cycle has an invalid period." }, { status: 400 })
    }

    // The model's unique index only covers non-archived cycles, so an archived
    // cycle for the target period is fine — a live one is not.
    const conflicting = await EvaluationCycle.findOne({
      periodMonth: target.periodMonth,
      periodYear: target.periodYear,
      isArchived: false,
    })
    if (conflicting) {
      return NextResponse.json(
        { error: `A ${target.periodMonth} ${target.periodYear} cycle already exists.` },
        { status: 409 }
      )
    }

    const now = new Date()
    const outgoingLabel = `${outgoing.periodMonth} ${outgoing.periodYear}`

    // 1. Close + archive the outgoing cycle. It may already be manually closed
    //    (deadline lapse alone doesn't set the flag), so only fill in what's missing.
    if (!outgoing.isManuallyClosed) {
      outgoing.isManuallyClosed = true
      outgoing.closedAt = now
      outgoing.closedBy = session.user.id
    }
    outgoing.isArchived = true
    outgoing.archivedAt = now
    await outgoing.save()

    // 2. Open the next period.
    const created = await EvaluationCycle.create({
      periodMonth: target.periodMonth,
      periodYear: target.periodYear,
      submissionDeadline: newDeadline,
      isManuallyClosed: false,
      closedAt: null,
      closedBy: null,
      isArchived: false,
      archivedAt: null,
      createdBy: session.user.id,
    })

    const newLabel = `${target.periodMonth} ${target.periodYear}`
    const deadlineLabel = newDeadline.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    })

    const { logAdminActivity } = await import("@/lib/activity-log")
    const actor = { id: session.user.id, name: session.user.name, role: session.user.role }
    await logAdminActivity({
      actor,
      category: "Deadline Management",
      action: "close",
      description: `Closed and archived the ${outgoingLabel} evaluation cycle as part of rolling over to ${newLabel}`,
      targetType: "EvaluationCycle",
      targetId: outgoing._id.toString(),
      targetLabel: outgoingLabel,
    })
    await logAdminActivity({
      actor,
      category: "Deadline Management",
      action: "create",
      description: `Opened the ${newLabel} evaluation cycle (deadline ${deadlineLabel}) by rolling over from ${outgoingLabel}`,
      targetType: "EvaluationCycle",
      targetId: created._id.toString(),
      targetLabel: newLabel,
    })

    return NextResponse.json(
      {
        message: `${outgoingLabel} archived. ${newLabel} is now open.`,
        archived: { _id: outgoing._id.toString(), periodMonth: outgoing.periodMonth, periodYear: outgoing.periodYear },
        cycle: {
          ...created.toObject(),
          isOpen: true,
          isDeadlineClosed: false,
          canExtend: false,
        },
      },
      { status: 201 }
    )
  } catch (error: any) {
    if (error.code === 11000) {
      return NextResponse.json({ error: "A cycle for this period already exists" }, { status: 409 })
    }
    console.error("[POST /api/cycles/rollover]", error)
    return NextResponse.json({ error: "Failed to roll over to the next cycle" }, { status: 500 })
  }
}
