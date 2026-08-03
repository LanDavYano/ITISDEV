import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth"
import { authOptions } from "@/lib/auth"

const MS_3_DAYS = 3 * 24 * 60 * 60 * 1000
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]
const MONTH_TO_INDEX = Object.fromEntries(MONTHS.map((m, i) => [m, i])) as Record<string, number>

function isPastPeriod(cycle: any) {
  const now = new Date()
  const monthIndex = MONTH_TO_INDEX[cycle.periodMonth]
  const nowMonth = now.getMonth()
  const nowYear = now.getFullYear()
  return cycle.periodYear < nowYear || (cycle.periodYear === nowYear && monthIndex < nowMonth)
}

function isCycleOpen(cycle: any) {
  if (cycle.isArchived) return false
  if (cycle.isManuallyClosed) return false
  return new Date() <= new Date(cycle.submissionDeadline)
}

function isDeadlineClosed(cycle: any) {
  if (cycle.isArchived) return false
  if (cycle.isManuallyClosed) return false
  return new Date() > new Date(cycle.submissionDeadline)
}

function canExtendCycle(cycle: any) {
  if (!isDeadlineClosed(cycle)) return false
  const now = new Date().getTime()
  const deadline = new Date(cycle.submissionDeadline).getTime()
  return now <= deadline + MS_3_DAYS
}

export async function GET() {
  try {
    // Cycle history exposes createdBy names/emails — admin-level read (2+),
    // matching /api/admin/submissions and /api/admin/activity.
    const session = await getServerSession(authOptions)
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    if ((session.user.roleLevel ?? 1) < 2) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { connectDB } = require("@/database/db")
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const EvaluationCycle = require("@/database/EvaluationCycle")

    await connectDB()

    const now = new Date()
    const archiveCutoff = new Date(now.getTime() - MS_3_DAYS)
    await EvaluationCycle.updateMany(
      {
        isArchived: false,
        isManuallyClosed: false,
        submissionDeadline: { $lt: archiveCutoff },
      },
      {
        $set: {
          isArchived: true,
          archivedAt: now,
        },
      }
    )

    const cycles = await EvaluationCycle.find()
      .sort({ periodYear: -1, submissionDeadline: -1 })
      .populate("createdBy", "firstName lastName email")
      .lean()

    return NextResponse.json(
      cycles.map((c: any) => ({
        ...c,
        isOpen: isCycleOpen(c),
        isDeadlineClosed: isDeadlineClosed(c),
        canExtend: canExtendCycle(c),
        isPastPeriod: isPastPeriod(c),
      }))
    )
  } catch {
    return NextResponse.json({ error: "Failed to fetch cycles" }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    // Cycle lifecycle is a Performance Manager (roleLevel 3) responsibility.
    if ((session.user.roleLevel ?? 1) < 3) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 })
    }

    const { periodMonth, periodYear, submissionDeadline } = await req.json()

    // APMP-61: Deadline must be in the future
    if (new Date(submissionDeadline) <= new Date()) {
      return NextResponse.json({ error: "Deadline must be a future date" }, { status: 400 })
    }

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { connectDB } = require("@/database/db")
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const EvaluationCycle = require("@/database/EvaluationCycle")

    await connectDB()

    // The schema sets autoIndex:false, so the partial unique index on
    // {periodYear, periodMonth} where isArchived:false only exists once this
    // runs — and without it the 11000 handler below can never fire.
    // Memoized, so the real work happens once per process.
    await EvaluationCycle.syncPeriodIndexes().catch((err: unknown) => {
      console.warn("[cycles] index sync failed, relying on the explicit conflict check:", err)
    })

    const existingCycle = await EvaluationCycle.findOne({
      periodMonth,
      periodYear,
      isArchived: false,
    })

    if (existingCycle) {
      return NextResponse.json({ error: "A cycle for this period already exists" }, { status: 409 })
    }

    const cycle = await EvaluationCycle.create({
      periodMonth,
      periodYear,
      submissionDeadline: new Date(submissionDeadline),
      isManuallyClosed: false,
      closedAt: null,
      closedBy: null,
      isArchived: false,
      archivedAt: null,
      createdBy: session.user.id,
    })

    const { logAdminActivity } = await import("@/lib/activity-log")
    await logAdminActivity({
      actor: { id: session.user.id, name: session.user.name, role: session.user.role },
      category: "Deadline Management",
      action: "create",
      description: `Created the ${periodMonth} ${periodYear} evaluation cycle (deadline ${new Date(submissionDeadline).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })})`,
      targetType: "EvaluationCycle",
      targetId: cycle._id.toString(),
      targetLabel: `${periodMonth} ${periodYear}`,
    })

    return NextResponse.json(
      {
        ...cycle.toObject(),
        isOpen: isCycleOpen(cycle),
        isDeadlineClosed: false,
        canExtend: false,
        isPastPeriod: isPastPeriod(cycle),
      },
      { status: 201 }
    )
  } catch (error: any) {
    if (error.code === 11000) {
      return NextResponse.json({ error: "A cycle for this period already exists" }, { status: 409 })
    }
    return NextResponse.json({ error: "Failed to create cycle" }, { status: 500 })
  }
}
