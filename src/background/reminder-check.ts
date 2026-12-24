import { TrackedMedia, isNotifyEnabled, isShow } from '../types'
import type { ReleaseNotice } from './release-check'

export const REMINDERS_PER_DAY = 2
export const RELEASES_PER_DAY = 2

export const activityAt = (media: TrackedMedia): number =>
  media.lastActivityAt ?? media.updatedAt ?? media.createdAt

export const isReminderDue = (
  media: TrackedMedia,
  intervalHours: number,
  now: number = Date.now()
): boolean => {
  if (intervalHours <= 0) return false
  if (media.status !== 'watching' || !isNotifyEnabled(media)) return false
  const intervalMs = intervalHours * 60 * 60 * 1000
  if (now - activityAt(media) < intervalMs) return false
  return now - (media.lastRemindedAt ?? 0) >= intervalMs
}

const startOfLocalDay = (now: number): number => {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  return start.getTime()
}

export const countSentToday = (timestamps: Array<number | undefined>, now: number = Date.now()): number => {
  const from = startOfLocalDay(now)
  return timestamps.filter((ts) => (ts ?? 0) >= from).length
}

export const remindersSentToday = (items: TrackedMedia[], now: number = Date.now()): number =>
  countSentToday(
    items.map((item) => item.lastRemindedAt),
    now
  )

export const releasesSentToday = (items: TrackedMedia[], now: number = Date.now()): number =>
  countSentToday(
    items.filter(isShow).map((item) => item.lastReleaseNotifiedAt),
    now
  )

export const takeDaily = <T>(items: T[], alreadySent: number, limit: number): T[] =>
  items.slice(0, Math.max(0, limit - alreadySent))

/** Oldest activity first. Stops at the daily cap, including reminders already sent today. */
export const pickReminders = (
  due: TrackedMedia[],
  alreadySent: number,
  limit: number = REMINDERS_PER_DAY
): TrackedMedia[] =>
  takeDaily(
    [...due].sort((a, b) => activityAt(a) - activityAt(b) || a.id.localeCompare(b.id)),
    alreadySent,
    limit
  )

export const buildReminderNotice = (item: TrackedMedia): ReleaseNotice => {
  const url = item.watchingUrl?.trim()
  const link = url && /^https?:\/\//i.test(url) ? url : undefined
  const text = `Have you forgotten about ${item.title}? Or forgot to update progress?`
  return {
    title: item.title,
    message: text,
    logTitle: item.title,
    logMessage: text,
    watchingUrl: link,
  }
}
