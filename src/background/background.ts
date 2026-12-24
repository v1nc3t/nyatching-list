// Safe polyfill for CRXJS HMR client worker in ServiceWorker scope
if (typeof self !== 'undefined' && typeof (self as any).__LIVE_RELOAD__ === 'undefined') {
  ;(self as any).__LIVE_RELOAD__ = true
}

import browser from 'webextension-polyfill'
import { getMediaById, getSettings } from '../storage'
import { checkReminders, checkShowReleases, parseReleaseNotificationShowId } from './release-poll'
import { linkAnimeShows, repairAnimeShows } from '../services/anime'
import {
  ALARM_NAME,
  isReleaseCheckDue,
  isReminderCheckDue,
  scheduleReleaseCheckAlarm,
} from './alarm-schedule'

/** Browser start, install and update: always poll, whatever the interval says. */
const setupAlarm = async (): Promise<void> => {
  // First, so a background stopped halfway through the poll still has an alarm to wake it
  await scheduleReleaseCheckAlarm()
  // Runs on update too: moves anime already in the list to AniList seasons
  try {
    await linkAnimeShows()
    await repairAnimeShows()
  } catch (error) {
    console.error('[Nyatching Background] Anime link failed:', error)
  }
  try {
    await checkShowReleases()
  } catch (error) {
    console.error('[Nyatching Background] Startup episode check failed:', error)
  }
  try {
    if (isReminderCheckDue(await getSettings())) {
      console.log('[Nyatching Background] Missed reminder check; running now.')
      await checkReminders()
    }
  } catch (error) {
    console.error('[Nyatching Background] Catch-up reminder check failed:', error)
  }
  await scheduleReleaseCheckAlarm()
}

const openDashboard = async (): Promise<void> => {
  try {
    await browser.runtime.openOptionsPage()
  } catch {
    await browser.tabs.create({
      url: browser.runtime.getURL('src/dashboard/dashboard.html'),
    })
  }
}

const openWatchingLinkOrDashboard = async (showId: string | null): Promise<void> => {
  if (showId) {
    const media = await getMediaById(showId)
    const url = media?.watchingUrl?.trim()
    if (url && /^https?:\/\//i.test(url)) {
      await browser.tabs.create({ url })
      return
    }
  }
  await openDashboard()
}

if (browser.notifications?.onClicked) {
  browser.notifications.onClicked.addListener(async (notificationId) => {
    const mediaId = parseReleaseNotificationShowId(notificationId)
    const isLegacy =
      notificationId.startsWith('nyatching_show_') || notificationId.startsWith('nyatching_episode_')
    if (!mediaId && !isLegacy) return
    await openWatchingLinkOrDashboard(mediaId)
    await browser.notifications.clear(notificationId)
  })
}

browser.runtime.onInstalled.addListener(() => setupAlarm())
browser.runtime.onStartup.addListener(() => setupAlarm())

// Turning the extension off and on drops its alarms without firing either event above
browser.alarms
  .get(ALARM_NAME)
  .then((alarm) => (alarm ? undefined : scheduleReleaseCheckAlarm()))
  .catch((error) => console.error('[Nyatching Background] Failed to restore the alarm:', error))

browser.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return
  try {
    // The alarm fires once. Set again before the check, in case the browser stops the background halfway
    await scheduleReleaseCheckAlarm()
    if (isReleaseCheckDue(await getSettings())) {
      try {
        await checkShowReleases()
      } catch (error) {
        console.error('[Nyatching Background] Scheduled episode check failed:', error)
      }
    }
    if (isReminderCheckDue(await getSettings())) {
      try {
        await checkReminders()
      } catch (error) {
        console.error('[Nyatching Background] Scheduled reminder check failed:', error)
      }
    }
  } finally {
    try {
      await scheduleReleaseCheckAlarm()
    } catch (error) {
      console.error('[Nyatching Background] Failed to reschedule:', error)
    }
  }
})

const handleRuntimeMessage = async (message: unknown): Promise<{ status: string }> => {
  const type = (message as { type?: string }).type
  if (type === 'SETTINGS_UPDATED') {
    // An overdue check runs from the alarm within a minute, so saving settings never waits for it
    await scheduleReleaseCheckAlarm()
    return { status: 'success' }
  }
  return { status: 'ignored' }
}

const chromeRuntime = (globalThis as typeof globalThis & { chrome?: typeof chrome }).chrome?.runtime
const isFirefox = typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent)

if (!isFirefox && chromeRuntime?.onMessage) {
  chromeRuntime.onMessage.addListener((message, _sender, sendResponse) => {
    handleRuntimeMessage(message)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error('[Nyatching Background] Message handler failed:', error)
        sendResponse({ status: 'error' })
      })
    return true
  })
} else {
  browser.runtime.onMessage.addListener((message: unknown) => handleRuntimeMessage(message))
}
