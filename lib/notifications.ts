/**
 * Notification fan-out (server only).
 *
 * When a Performance Manager publishes or edits a system announcement, every
 * other user gets a bell entry so it surfaces without waiting for them to open
 * the announcements modal.
 *
 * Like lib/activity-log.ts, fan-out must never break the action that triggered
 * it: all failures are swallowed after a console warning. An announcement that
 * saved but failed to notify is far better than a failed announcement.
 */

/** Truncate an announcement body to a bell-sized preview. */
function preview(content: string, max = 180): string {
  const clean = content.replace(/\s+/g, " ").trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

export async function notifyAllOfAnnouncement(opts: {
  announcement: { _id: any; title: string; content: string }
  actor: { id: string }
  action: "create" | "edit"
}): Promise<number> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { connectDB, User, Notification } = require("@/database")
    await connectDB()

    // Everyone except the author — they just wrote it, so it isn't news to them.
    const recipients = await User.find({ _id: { $ne: opts.actor.id } })
      .select("_id")
      .lean()
    if (recipients.length === 0) return 0

    const title =
      opts.action === "create" ? "New Announcement" : "Announcement Updated"
    const message =
      opts.action === "create"
        ? `${opts.announcement.title} — ${preview(opts.announcement.content)}`
        : `"${opts.announcement.title}" was updated — ${preview(opts.announcement.content)}`

    const now = new Date()
    const docs = recipients.map((u: any) => ({
      type: "announcement",
      recipient: u._id,
      sender: opts.actor.id,
      announcement: opts.announcement._id,
      title,
      message,
      read: false,
      readAt: null,
      createdAt: now,
      updatedAt: now,
    }))

    // ordered:false so one bad row can't abort the whole batch.
    await Notification.insertMany(docs, { ordered: false })
    return docs.length
  } catch (err) {
    console.warn("[notifications] announcement fan-out failed:", err)
    return 0
  }
}
