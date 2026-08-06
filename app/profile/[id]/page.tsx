"use client"

import { useState, useEffect } from "react"
import { useParams, useRouter } from "next/navigation"
import { useSession } from "next-auth/react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { ArrowLeft, Loader2, BarChart3, User, Shield, AlertCircle } from "lucide-react"

const MONTH_ABBRS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const MONTH_NAMES = [
  'January','February','March','April','May','June',
  'July','August','September','October','November','December',
]

/**
 * PerformanceRecord.personalRating is stored on a 0–100 scale
 * (see database/PerformanceRecord.js), matching the admin submission views.
 */
const RATING_MAX = 100

interface MemberProfile {
  _id: string
  firstName: string
  lastName: string
  email: string
  profilePicture?: string
  role?: string
  department?: string
  subDepartment?: string
  idNumber?: string
  birthdate?: string
  isProbationary?: boolean
}

/**
 * The two profile endpoints return different shapes:
 *   /api/users/profile        — refs already flattened to display strings
 *   /api/admin/members/[id]   — refs populated as objects ({ title }, { name })
 * Normalise both to flat strings so they can never be rendered as React children.
 */
function normaliseMember(raw: any): MemberProfile {
  const name = (v: any): string | undefined =>
    !v ? undefined : typeof v === "string" ? v : (v.title ?? v.name ?? undefined)

  return {
    _id: (raw._id ?? raw.id ?? "").toString(),
    firstName: raw.firstName ?? "",
    lastName: raw.lastName ?? "",
    email: raw.email ?? "",
    profilePicture: raw.profilePicture,
    role: name(raw.role),
    department: name(raw.department),
    subDepartment: name(raw.subDepartment),
    idNumber: raw.idNumber,
    birthdate: raw.birthdate,
    isProbationary: raw.isProbationary ?? false,
  }
}

interface HistoryRecord {
  _id: string
  periodMonth: string
  periodYear: number
  personalRating: number | null
  professionalRating: number | null
  deliverablesPct: number | null
  meetingsPct: number | null
  submitted: boolean
  passedKpi: boolean
  isFlagged: boolean
}

interface ChartBar {
  month: string
  value: number | null
  max: number
  isCurrent: boolean
}

function buildEmptyBars(year: number): ChartBar[] {
  const now = new Date()
  return MONTH_ABBRS.map((month, i) => ({
    month,
    value: null,
    max: RATING_MAX,
    isCurrent: year === now.getFullYear() && i === now.getMonth(),
  }))
}

const MoSChart: React.FC<{ bars: ChartBar[] }> = ({ bars }) => {
  const max = Math.max(...bars.map((b) => b.max)) || 1
  return (
    <div className="flex items-end gap-3 h-44 pt-6">
      {bars.map((bar) => {
        const isEmpty = bar.value === null
        // Clamp so an out-of-range rating can never overflow the chart container.
        const heightPct = isEmpty
          ? 8
          : Math.min(100, Math.max(0, Math.round(((bar.value ?? 0) / max) * 100)))
        return (
          <div key={bar.month} className="flex-1 flex flex-col items-center gap-2 h-full justify-end group">
            <span className="text-xs font-bold text-gray-400 dark:text-gray-500 opacity-0 group-hover:opacity-100 transition-opacity">
              {bar.value ?? '--'}
            </span>
            <div
              className={`w-full max-w-[40px] rounded-t-xl transition-colors ${
                bar.isCurrent
                  ? 'bg-blue-600 dark:bg-blue-500'
                  : isEmpty
                  ? 'bg-gray-100 dark:bg-gray-700 border border-dashed border-gray-300 dark:border-gray-600'
                  : 'bg-blue-100 dark:bg-blue-900/40 group-hover:bg-blue-600 dark:group-hover:bg-blue-500'
              }`}
              style={{ height: `${heightPct}%` }}
            />
            <span className={`text-xs font-medium ${
              bar.isCurrent ? 'text-gray-900 dark:text-white font-bold' : 'text-gray-400 dark:text-gray-500'
            }`}>{bar.month}</span>
          </div>
        )
      })}
    </div>
  )
}

export default function ProfileDetailPage() {
  const params = useParams()
  const router = useRouter()
  const { data: session, status } = useSession()

  const [member, setMember] = useState<MemberProfile | null>(null)
  const [loadingMember, setLoadingMember] = useState(true)
  const [memberError, setMemberError] = useState<string | null>(null)

  // Performance history chart
  const currentYear = new Date().getFullYear()
  const [chartYear, setChartYear] = useState(currentYear)
  const [availableYears, setAvailableYears] = useState<number[]>([currentYear])
  const [historyBars, setHistoryBars] = useState<ChartBar[]>(buildEmptyBars(currentYear))
  const [historyRecords, setHistoryRecords] = useState<HistoryRecord[]>([])
  const [chartLoading, setChartLoading] = useState(true)

  const memberId = params.id as string

  // ── Fetch member profile from DB ──────────────────────────────────
  useEffect(() => {
    if (!memberId || status === 'loading') return
    setLoadingMember(true)
    setMemberError(null)

    // Own profile works for every role via the self endpoint; viewing someone
    // else needs the admin/TL read (roleLevel >= 2).
    const isOwnProfile = session?.user?.id === memberId
    const memberUrl = isOwnProfile
      ? '/api/users/profile'
      : `/api/admin/members/${memberId}`

    fetch(memberUrl)
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({}))
          throw new Error(body.error ?? `HTTP ${r.status}`)
        }
        return r.json()
      })
      .then((data) => {
        // /api/admin/members/[id] wraps in { member }, /api/users/profile does not.
        setMember(normaliseMember(data.member ?? data))
      })
      .catch((err) => {
        console.error('[profile/[id]] fetch member:', err)
        setMemberError(
          err.message === 'Forbidden'
            ? "You don't have permission to view this member's profile."
            : "Could not load this member's profile."
        )
      })
      .finally(() => setLoadingMember(false))
  }, [memberId, session?.user?.id, status])

  // ── Fetch performance history per year ───────────────────────────
  useEffect(() => {
    if (!memberId || !session) return
    setChartLoading(true)

    // If viewing own profile use the member endpoint; otherwise use team records (TL access)
    const isOwnProfile = session?.user?.id === memberId
    const historyUrl = isOwnProfile
      ? `/api/performance/history?limit=36&year=${chartYear}`
      : `/api/team/records/${memberId}?year=${chartYear}`

    fetch(historyUrl)
      .then((r) => r.json())
      .then((data: { history?: HistoryRecord[]; years?: number[]; error?: string }) => {
        if (data.error || !data.history) return

        if (data.years && data.years.length > 0) {
          setAvailableYears(data.years)
        }

        setHistoryRecords(data.history)

        const bars = buildEmptyBars(chartYear)
        data.history.forEach((rec) => {
          const monthIdx = MONTH_NAMES.indexOf(rec.periodMonth)
          if (monthIdx === -1) return
          const rating = typeof rec.personalRating === 'number' ? rec.personalRating : null
          bars[monthIdx] = { ...bars[monthIdx], value: rating }
        })
        setHistoryBars(bars)
      })
      .catch(console.error)
      .finally(() => setChartLoading(false))
  }, [memberId, chartYear, session?.user?.id])

  // ── Loading / error states ────────────────────────────────────────
  if (status === 'loading' || loadingMember) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="w-6 h-6 animate-spin text-gray-400 mr-2" />
        <p className="text-gray-500">Loading profile…</p>
      </div>
    )
  }

  if (memberError || !member) {
    return (
      <div className="flex flex-col items-center justify-center p-12 gap-3">
        <AlertCircle className="w-8 h-8 text-red-400" />
        <p className="text-gray-600 dark:text-gray-400">{memberError ?? 'Member not found.'}</p>
        <Button variant="outline" size="sm" onClick={() => router.back()}>
          <ArrowLeft className="w-4 h-4 mr-2" /> Go back
        </Button>
      </div>
    )
  }

  const fullName = `${member.firstName} ${member.lastName}`
  const initials = `${member.firstName?.[0] ?? ''}${member.lastName?.[0] ?? ''}`.toUpperCase()

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">

      {/* Header */}
      <div className="flex items-center justify-between">
        <Button variant="ghost" size="sm" onClick={() => router.back()}>
          <ArrowLeft className="w-4 h-4 mr-2" /> Back
        </Button>
        <div className="text-right">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{fullName}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {[member.department, member.subDepartment].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>

      {/* Profile Card */}
      <Card className="bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700">
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-xl font-bold flex items-center gap-2">
            <User className="w-5 h-5 text-gray-400" />
            Member Profile
            {member.isProbationary && (
              <Badge variant="outline" className="ml-2 border-amber-400 text-amber-600 dark:text-amber-400">
                Probationary
              </Badge>
            )}
          </CardTitle>
          {member.role && (
            <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-1 rounded-full bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300">
              <Shield className="w-3 h-3" /> {member.role}
            </span>
          )}
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-5 mb-6">
            {/* Avatar */}
            <div className="w-20 h-20 rounded-full bg-blue-600 flex items-center justify-center text-white text-2xl font-bold flex-shrink-0 overflow-hidden ring-4 ring-blue-100 dark:ring-blue-900/30">
              {member.profilePicture ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={member.profilePicture} alt={fullName} className="w-full h-full object-cover" />
              ) : initials}
            </div>
            <div>
              <p className="text-xl font-semibold text-gray-900 dark:text-white">{fullName}</p>
              <p className="text-sm text-gray-500 dark:text-gray-400">{member.email}</p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Personal Details */}
            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Personal Details</h3>
              {[
                { label: 'Email', value: member.email },
                { label: 'ID Number', value: member.idNumber || '—' },
                { label: 'Birthdate', value: member.birthdate ? new Date(member.birthdate).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : '—' },
              ].map(({ label, value }) => (
                <div key={label} className="flex justify-between items-start">
                  <span className="text-sm text-gray-500 dark:text-gray-400">{label}</span>
                  <span className="text-sm font-medium text-gray-900 dark:text-white text-right max-w-[55%]">{value}</span>
                </div>
              ))}
            </div>

            {/* Organization */}
            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Organization</h3>
              {[
                { label: 'Role', value: member.role || '—' },
                { label: 'Department', value: member.department || '—' },
                { label: 'Sub-Department', value: member.subDepartment || '—' },
              ].map(({ label, value }) => (
                <div key={label} className="flex justify-between items-start">
                  <span className="text-sm text-gray-500 dark:text-gray-400">{label}</span>
                  <span className="text-sm font-medium text-gray-900 dark:text-white text-right max-w-[55%]">{value}</span>
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Historical Performance Chart */}
      <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-3xl p-6 shadow-sm">
        <div className="flex items-center justify-between mb-1">
          <h3 className="font-bold text-gray-900 dark:text-white flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-gray-400" />
            MoS Achievement Trend
          </h3>
          <select
            value={chartYear}
            onChange={(e) => setChartYear(Number(e.target.value))}
            className="text-xs text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-1.5 rounded-lg outline-none cursor-pointer hover:border-gray-400 dark:hover:border-gray-500 transition-colors"
            aria-label="Select year for performance chart"
          >
            {availableYears.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
        <p className="text-xs text-gray-400 dark:text-gray-500 mb-2">
          {chartLoading
            ? 'Loading performance data…'
            : `Personal rating per month · ${chartYear} (scale 0–${RATING_MAX})`}
        </p>
        <MoSChart bars={historyBars} />
      </div>

      {/* Performance History Table */}
      {historyRecords.length > 0 && (
        <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-3xl p-6 shadow-sm">
          <h3 className="font-bold text-gray-900 dark:text-white mb-4">Past Cycle Breakdown</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700">
                  <th className="text-left pb-3 font-semibold">Month</th>
                  <th className="text-center pb-3 font-semibold">Personal</th>
                  <th className="text-center pb-3 font-semibold">Professional</th>
                  <th className="text-center pb-3 font-semibold">Deliverables</th>
                  <th className="text-center pb-3 font-semibold">Meetings</th>
                  <th className="text-center pb-3 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50 dark:divide-gray-700/50">
                {historyRecords.map((rec) => (
                  <tr key={rec._id} className="hover:bg-gray-50 dark:hover:bg-gray-700/30 transition-colors">
                    <td className="py-3 font-medium text-gray-900 dark:text-white">
                      {rec.periodMonth} {rec.periodYear}
                    </td>
                    <td className="py-3 text-center">{rec.personalRating ?? '—'}</td>
                    <td className="py-3 text-center">{rec.professionalRating ?? '—'}</td>
                    <td className="py-3 text-center">
                      {rec.deliverablesPct !== null ? `${rec.deliverablesPct}%` : '—'}
                    </td>
                    <td className="py-3 text-center">
                      {rec.meetingsPct !== null ? `${rec.meetingsPct}%` : '—'}
                    </td>
                    <td className="py-3 text-center">
                      {!rec.submitted ? (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-500">Not submitted</span>
                      ) : rec.isFlagged ? (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400">Flagged</span>
                      ) : rec.passedKpi ? (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400">Passed</span>
                      ) : (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">At Risk</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
