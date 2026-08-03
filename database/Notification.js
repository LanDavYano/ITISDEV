/**
 * Notification model — a persisted inbox entry rendered by the bell.
 *
 * Two kinds, distinguished by `type`:
 *
 *  "deliverable-item" (the original) — a member telling their team leader
 *    "I've finished this deliverable/meeting" via POST /api/performance/notify.
 *    `itemName`/`periodMonth`/`periodYear` are denormalized snapshots so a
 *    notification still reads sensibly even if the source item is later
 *    edited, completed, or removed.
 *
 *  "announcement" — fanned out to every user when a Performance Manager
 *    publishes or edits a system announcement (see lib/notifications.ts).
 *    Carries `title` + `message` snapshots for the same reason.
 *
 * The item-specific fields are required only for "deliverable-item" entries,
 * and `announcement` only for "announcement" ones, so a single collection (and
 * a single unread count) backs both.
 */

const { mongoose } = require("./db")

const NOTIFICATION_TYPES = ["deliverable-item", "announcement"]

/** Required only for the given notification type. */
const requiredForType = (type) =>
  function requiredWhen() {
    return this.type === type
  }

const notificationSchema = new mongoose.Schema(
  {
    // Defaulted so pre-existing rows (written before announcements shared this
    // collection) keep validating and rendering as deliverable updates.
    type: {
      type: String,
      required: true,
      enum: NOTIFICATION_TYPES,
      default: "deliverable-item",
      index: true,
    },

    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    // ── "deliverable-item" only ────────────────────────────────────────────
    record: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PerformanceRecord",
      required: requiredForType("deliverable-item"),
      default: null,
    },
    itemType: {
      type: String,
      enum: ["deliverable", "meeting", null],
      required: requiredForType("deliverable-item"),
      default: null,
    },
    itemId: {
      type: mongoose.Schema.Types.ObjectId,
      required: requiredForType("deliverable-item"),
      default: null,
    },
    itemName: {
      type: String,
      required: requiredForType("deliverable-item"),
      default: null,
    },
    periodMonth: {
      type: String,
      required: requiredForType("deliverable-item"),
      default: null,
    },
    periodYear: {
      type: Number,
      required: requiredForType("deliverable-item"),
      default: null,
    },

    // ── "announcement" only ────────────────────────────────────────────────
    announcement: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Announcement",
      required: requiredForType("announcement"),
      default: null,
    },

    // ── Shared ─────────────────────────────────────────────────────────────
    // Heading shown above the message. Deliverable entries derive theirs from
    // itemType at render time, so this is only set for announcements.
    title: { type: String, trim: true, maxlength: 200, default: null },
    message: { type: String, required: true },
    read: { type: Boolean, default: false },
    readAt: { type: Date, default: null },
  },
  { timestamps: true }
)

notificationSchema.index({ recipient: 1, createdAt: -1 })

module.exports =
  mongoose.models.Notification || mongoose.model("Notification", notificationSchema)

module.exports.NOTIFICATION_TYPES = NOTIFICATION_TYPES
