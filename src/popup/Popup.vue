<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import browser from 'webextension-polyfill'
import { MediaStatus, TrackedMedia, Show, NotificationItem, isShow } from '../types'
import {
  getAllMedia,
  addMedia,
  onMediaStorageChange,
  AddMediaInput,
  getNotificationLog,
  deleteNotificationLogItem,
  clearAllNotificationLogs,
} from '../storage'
import { useTheme } from '../utils/theme'
import { startTitleMarquee, stopTitleMarquee } from '../utils/marquee'
import { formatTimestamp, formatMinutes } from '../utils/time'
import { persistRefs, oneOf, isString } from '../utils/persisted'
import {
  searchTMDB,
  getTMDBDetails,
  getTMDBShowInfo,
  fetchTmdbByImdbId,
  completedProgressFromShowInfo,
  TMDBSuggestion,
  TMDBShowInfo,
} from '../services/tmdb'
import { firstEpisodeOf, isUnairedStart, lastAiredIn, statusAfterShowProgress } from '../services/show-info'
import { stepSeason, stepEpisode, stepMinutes, changeStatus, syncEpisodeCaps } from '../services/progress'
import { findAnimeByTmdbId, type AnimeLink } from '../services/anime'
import { suggestFromActiveTab } from '../services/page-scan'
import StatusSelect from '../dashboard/StatusSelect.vue'
import DurationInput from '../dashboard/DurationInput.vue'

// Theme (Shared via extension storage)
const { theme, toggleTheme } = useTheme()

const openDashboard = async () => {
  try {
    await browser.runtime.openOptionsPage()
  } catch {
    await browser.tabs.create({
      url: browser.runtime.getURL('src/dashboard/dashboard.html'),
    })
  }
  window.close()
}

// State
const allMedia = ref<TrackedMedia[]>([])
const mediaCount = computed(() => allMedia.value.length)
const isModalOpen = ref(false)
const errorMessage = ref('')
const githubLink = ref('https://github.com/v1nc3t/nyatching-list')
const supportLink = ref('https://ko-fi.com/v1nc3t')
const year = new Date().getFullYear()
const isImdbPage = ref(false)
const imdbInList = ref(false)

// Form State
const formType = ref<'show' | 'movie'>('show')
const formTitle = ref('')
const formUrl = ref('')
const formStatus = ref<MediaStatus>('watching')
const isStatusOpen = ref(false)
const formSeason = ref(1)
const formEpisode = ref(1)
const formMinutes = ref(0)
const formRuntimeMinutes = ref('')
const formTotalSeasons = ref('')
const formTotalEpisodes = ref('')
const formReleaseYear = ref('')
const selectedPosterPath = ref<string | undefined>(undefined)
const selectedTmdbId = ref<number | undefined>(undefined)
const selectedTmdbMediaType = ref<'show' | 'movie' | undefined>(undefined)
const tmdbShowInfo = ref<TMDBShowInfo | null>(null)
// AniList seasons for an anime; null when the lookup says it is not one, undefined when unknown
const selectedAnime = ref<AnimeLink | null | undefined>(undefined)

// TMDB Auto-complete State
const suggestions = ref<TMDBSuggestion[]>([])
const showSuggestions = ref(false)
const activeSuggestion = ref(0)
const suggestionsEl = ref<HTMLElement | null>(null)
const isSelectingSuggestion = ref(false)
let debounceTimer: ReturnType<typeof setTimeout>

// Prefill the form from the active IMDb title page; the user opens the form themselves
const detectImdbActiveTab = async () => {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true })
    const tab = tabs[0] ?? (await browser.tabs.query({ active: true }))[0]
    if (!tab?.url) return

    const imdbMatch = tab.url.match(/\/title\/(tt\d+)/i)
    if (imdbMatch && imdbMatch[1]) {
      isImdbPage.value = true
      const imdbId = imdbMatch[1]
      
      const tmdbData = await fetchTmdbByImdbId(imdbId)

      if (tmdbData) {
        // Check if media is already saved in local storage
        const currentList = await getAllMedia()
        const canonicalUrl = `https://www.imdb.com/title/${imdbId}/`

        const exists = currentList.some(
          (item) =>
            (tmdbData.tmdbId && item.tmdbId === tmdbData.tmdbId) ||
            (item.watchingUrl && item.watchingUrl.toLowerCase().includes(imdbId.toLowerCase()))
        )

        if (exists) {
          // No banner: it arrived after the popup opened, resized it, and Firefox painted it glitched
          imdbInList.value = true
          isModalOpen.value = false
          return
        }

        isSelectingSuggestion.value = true
        formTitle.value = tmdbData.title
        formType.value = tmdbData.mediaType
        formUrl.value = ''
        selectedPosterPath.value = tmdbData.posterPath
        selectedTmdbId.value = tmdbData.tmdbId
        selectedTmdbMediaType.value = tmdbData.mediaType

        if (tmdbData.releaseYear) {
          formReleaseYear.value = tmdbData.releaseYear.toString()
        }
        if (tmdbData.mediaType === 'show') {
          selectedAnime.value = await findAnimeByTmdbId(tmdbData.tmdbId)
          tmdbShowInfo.value = selectedAnime.value?.info ?? tmdbData.showInfo ?? null
          if (tmdbData.totalSeasons) {
            formTotalSeasons.value = tmdbData.totalSeasons.toString()
          }
          applyShowProgressFromTmdb()
        } else if (tmdbData.mediaType === 'movie' && tmdbData.runtimeMinutes) {
          formRuntimeMinutes.value = tmdbData.runtimeMinutes.toString()
          applyLatestProgress()
        }

      }
    } else {
      isImdbPage.value = false
    }
  } catch (err) {
    console.error('Failed to detect IMDb tab:', err)
  }
}

let skipProgressStatus = false

// Completed jumps to the end; waiting (shows only) jumps to the latest aired episode
const applyLatestProgress = () => {
  const waitingShow = formStatus.value === 'waiting' && formType.value === 'show'
  if (formStatus.value !== 'completed' && !waitingShow) return
  // Nothing aired yet, so a waiting show has no latest episode to jump to
  if (waitingShow && tmdbShowInfo.value && !tmdbShowInfo.value.latestAired) return
  if (formType.value === 'show') {
    skipProgressStatus = true
    void nextTick(() => {
      skipProgressStatus = false
    })
  }

  if (formType.value === 'show') {
    if (tmdbShowInfo.value) {
      const progress = completedProgressFromShowInfo(tmdbShowInfo.value)
      formSeason.value = progress.currentSeason
      formEpisode.value = progress.currentEpisode
      formTotalSeasons.value = progress.totalSeasons.toString()
      formTotalEpisodes.value = progress.totalEpisodes.toString()
      return
    }

    const totalSeasons = Number(formTotalSeasons.value)
    if (formTotalSeasons.value !== '' && !isNaN(totalSeasons) && totalSeasons > 0) {
      formSeason.value = totalSeasons
    }
    const totalEpisodes = Number(formTotalEpisodes.value)
    if (formTotalEpisodes.value !== '' && !isNaN(totalEpisodes) && totalEpisodes > 0) {
      formEpisode.value = totalEpisodes
    }
    return
  }

  const runtime = Number(formRuntimeMinutes.value)
  if (formRuntimeMinutes.value !== '' && !isNaN(runtime) && runtime > 0) {
    formMinutes.value = runtime
  }
}

const applyShowProgressFromTmdb = () => {
  const info = tmdbShowInfo.value
  if (!info) return

  formTotalSeasons.value = info.totalSeasons.toString()

  if (formStatus.value === 'completed' || (formStatus.value === 'waiting' && info.latestAired)) {
    applyLatestProgress()
    return
  }

  if (formStatus.value === 'next') {
    formSeason.value = 0
    formEpisode.value = 0
  } else {
    formSeason.value = 1
    formEpisode.value = 1
  }
  const seasonOneAired = lastAiredIn(info, 1)
  formTotalEpisodes.value = seasonOneAired ? seasonOneAired.toString() : ''
  // Only waiting shows are checked, so one with nothing more out yet starts there
  if (formStatus.value !== 'watching') return
  const at = { season: 1, episode: 1, nextSeason: 1, nextEpisode: 1 }
  if (statusAfterShowProgress({ status: 'watching', ...at, info }) === 'waiting') formStatus.value = 'waiting'
}

// Clamp season against total seasons and sync episode count for the selected season
watch(formTotalSeasons, () => {
  const total = Number(formTotalSeasons.value)
  if (formTotalSeasons.value !== '' && !isNaN(total) && total > 0 && formSeason.value > total) {
    formSeason.value = total
  }
})

watch(formSeason, (newSeason) => {
  // Empty is a mid-edit state (backspace before the next digit). Clamping it
  // puts the minimum back immediately, so the field cannot be retyped.
  if (typeof newSeason !== 'number' || !Number.isFinite(newSeason)) return

  const total = Number(formTotalSeasons.value)
  if (formTotalSeasons.value !== '' && !isNaN(total) && total > 0) {
    if (newSeason > total) {
      formSeason.value = total
      return
    }
  }
  if (newSeason < 1) {
    if (formStatus.value !== 'next') formSeason.value = 1
    else if (newSeason < 0) formSeason.value = 0
    return
  }

  const info = tmdbShowInfo.value
  if (info) {
    const airedCount = lastAiredIn(info, newSeason)
    const first = firstEpisodeOf(info.seasons, newSeason)
    if (formEpisode.value < first) formEpisode.value = first
    formTotalEpisodes.value = airedCount ? airedCount.toString() : ''
    if (airedCount && formEpisode.value > airedCount) {
      formEpisode.value = airedCount
    }
  }
})

watch(formEpisode, (episode) => {
  if (typeof episode !== 'number' || !Number.isFinite(episode)) return
  if (formStatus.value === 'next') {
    if (episode < 0) formEpisode.value = 0
    return
  }
  if (episode < 1) formEpisode.value = 1
})

watch(formTotalEpisodes, () => {
  const total = Number(formTotalEpisodes.value)
  if (formTotalEpisodes.value !== '' && !isNaN(total) && total > 0 && formEpisode.value > total) {
    formEpisode.value = total
  }
})

watch(formType, () => {
  if (formStatus.value === 'completed' || formStatus.value === 'waiting') {
    applyLatestProgress()
  }
})

watch([formSeason, formEpisode, formMinutes], ([season, episode, minutes], previous) => {
  if (skipProgressStatus) {
    skipProgressStatus = false
    return
  }
  if (formType.value !== 'show') {
    if (formStatus.value !== 'next' || minutes <= 0) return
    formStatus.value = 'watching'
    return
  }
  if (!previous) return
  if (typeof season !== 'number' || typeof episode !== 'number') return
  if (!Number.isFinite(season) || !Number.isFinite(episode)) return
  if (formStatus.value === 'next' && season === 0 && episode === 0) return

  const [prevSeason, prevEpisode] = previous
  const nextStatus = statusAfterShowProgress({
    status: formStatus.value,
    season: typeof prevSeason === 'number' && Number.isFinite(prevSeason) ? prevSeason : season,
    episode: typeof prevEpisode === 'number' && Number.isFinite(prevEpisode) ? prevEpisode : episode,
    nextSeason: season,
    nextEpisode: episode,
    info: tmdbShowInfo.value,
  })
  if (nextStatus === formStatus.value) return
  formStatus.value = nextStatus
  if (nextStatus === 'watching' && season < 1 && episode > 0) formSeason.value = 1
})

const clearTmdbDetails = () => {
  selectedPosterPath.value = undefined
  selectedTmdbId.value = undefined
  selectedTmdbMediaType.value = undefined
  tmdbShowInfo.value = null
  selectedAnime.value = undefined
  formTotalSeasons.value = ''
  formTotalEpisodes.value = ''
  formRuntimeMinutes.value = ''
  formReleaseYear.value = ''
  formSeason.value = formStatus.value === 'next' ? 0 : 1
  formEpisode.value = formStatus.value === 'next' ? 0 : 1
  formMinutes.value = 0
}

const setFormType = (nextType: 'show' | 'movie') => {
  if (formType.value === nextType) return
  formType.value = nextType

  if (selectedTmdbId.value !== undefined || selectedTmdbMediaType.value !== undefined) {
    isSelectingSuggestion.value = true
    formTitle.value = ''
    clearTmdbDetails()
    suggestions.value = []
    showSuggestions.value = false
  }

  if (formStatus.value === 'completed') {
    applyLatestProgress()
  }
}

// Completed only: a season change updates Released Episodes, so waiting would snap the season back
watch([formTotalSeasons, formTotalEpisodes, formRuntimeMinutes], () => {
  if (formStatus.value === 'completed') {
    applyLatestProgress()
  }
})

// Watch Title Input for Live Suggestions
watch(formTitle, (newVal) => {
  if (isSelectingSuggestion.value) {
    isSelectingSuggestion.value = false
    return
  }

  clearTimeout(debounceTimer)

  if (!newVal || newVal.trim().length < 2) {
    suggestions.value = []
    showSuggestions.value = false
    return
  }

  debounceTimer = setTimeout(async () => {
    suggestions.value = await searchTMDB(newVal)
    activeSuggestion.value = 0
    showSuggestions.value = suggestions.value.length > 0
  }, 300)
})

const moveSuggestion = (delta: number) => {
  const count = suggestions.value.length
  if (!count) return
  activeSuggestion.value = (activeSuggestion.value + delta + count) % count
  suggestionsEl.value?.children[activeSuggestion.value]?.scrollIntoView({ block: 'nearest' })
}

const onTitleKeydown = (event: KeyboardEvent) => {
  if (!showSuggestions.value || !suggestions.value.length) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    moveSuggestion(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    moveSuggestion(-1)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    const item = suggestions.value[activeSuggestion.value]
    if (item) selectSuggestion(item)
  }
}

const selectSuggestion = async (item: TMDBSuggestion) => {
  isSelectingSuggestion.value = true
  showSuggestions.value = false
  suggestions.value = []
  clearTimeout(debounceTimer)

  formTitle.value = item.title
  formType.value = item.mediaType
  selectedPosterPath.value = item.posterPath
  selectedTmdbId.value = item.id
  selectedTmdbMediaType.value = item.mediaType

  if (item.year) {
    formReleaseYear.value = item.year.toString()
  }

  // Never keep the last pick's seasons: a slow or failed lookup would save them on this title
  tmdbShowInfo.value = null
  selectedAnime.value = undefined
  const isStale = () => selectedTmdbId.value !== item.id || selectedTmdbMediaType.value !== item.mediaType

  if (item.mediaType === 'show') {
    const [info, anime] = await Promise.all([
      getTMDBShowInfo(item.id).catch(() => null),
      findAnimeByTmdbId(item.id),
    ])
    if (isStale()) return
    selectedAnime.value = anime
    tmdbShowInfo.value = anime?.info ?? info
    applyShowProgressFromTmdb()
  } else {
    const details = await getTMDBDetails(item.id, 'movie').catch(() => null)
    if (isStale()) return
    formRuntimeMinutes.value = details?.runtime ? details.runtime.toString() : ''
    applyLatestProgress()
  }
}

const handleBlur = () => {
  setTimeout(() => {
    showSuggestions.value = false
  }, 200)
}

// Quick list: the most recent items in the chosen status, or search results within it
const RECENT_LIMIT = 4
const MOVIE_STEP_MINUTES = 10
type QuickFilter = MediaStatus | 'all'
const QUICK_FILTERS: QuickFilter[] = ['all', 'watching', 'waiting', 'next', 'completed', 'dropped']
const quickQuery = ref('')
const quickFilter = ref<QuickFilter>('watching')
const isQuickFilterOpen = ref(false)
const failedPosters = ref<Record<string, boolean>>({})

const setQuickFilter = (filter: QuickFilter) => {
  quickFilter.value = filter
  isQuickFilterOpen.value = false
}

const formatFilter = (filter: QuickFilter) => (filter === 'all' ? 'All' : formatStatus(filter))

// Order and the status filter use values from when the popup opened,
// so a row never jumps or disappears right after a +/- click
const frozen = new Map<string, { status: MediaStatus; at: number }>()

const setMedia = (list: TrackedMedia[]) => {
  for (const item of list) {
    if (!frozen.has(item.id)) {
      frozen.set(item.id, { status: item.status, at: item.lastActivityAt ?? item.updatedAt })
    }
  }
  allMedia.value = list
}

const quickList = computed(() => {
  const q = quickQuery.value.trim().toLowerCase()
  const at = (item: TrackedMedia) => frozen.get(item.id)?.at ?? 0
  const filter = quickFilter.value
  const matches = allMedia.value.filter(
    (item) =>
      (filter === 'all' || frozen.get(item.id)?.status === filter) &&
      (!q || item.title.toLowerCase().includes(q)),
  )
  const sorted = [...matches].sort((a, b) => at(b) - at(a))
  return q ? sorted : sorted.slice(0, RECENT_LIMIT)
})

const episodeFloor = (show: Show) => (show.status === 'next' ? 0 : 1)

const runStep = (step: Promise<void>) => {
  step.catch((err) => console.error('Failed to update progress:', err))
}

const setItemStatus = (item: TrackedMedia, status: MediaStatus) => {
  if (status !== item.status) runStep(changeStatus(item, status))
}

// Tabs: recent titles, the notification log the background writes, or titles found on the open page
const popupTab = ref<'recent' | 'notifications' | 'page'>('recent')
const pageSuggestions = ref<TMDBSuggestion[]>([])
// Titles already in the list are not suggested
const pageSuggestionsToAdd = computed(() =>
  pageSuggestions.value.filter(
    (s) => !allMedia.value.some((m) => m.tmdbId === s.id && m.mediaType === s.mediaType)
  )
)

// The tab hides once everything on the page is in the list
watch(pageSuggestionsToAdd, (list) => {
  if (!list.length && popupTab.value === 'page') popupTab.value = 'recent'
})

const addFromPage = (item: TMDBSuggestion) => {
  errorMessage.value = ''
  isModalOpen.value = true
  void selectSuggestion(item)
}
const notifications = ref<NotificationItem[]>([])
const NOTIFICATION_LOG_KEY = 'nyatching_notification_log'

const watchNotifications = () => {
  getNotificationLog().then((list) => (notifications.value = list)).catch(() => {})
  try {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[NOTIFICATION_LOG_KEY]) {
        notifications.value = (changes[NOTIFICATION_LOG_KEY].newValue as NotificationItem[]) ?? []
      }
    })
  } catch {
    // Storage events are unavailable outside the extension.
  }
}

const dismissNotification = async (id: string) => {
  notifications.value = await deleteNotificationLogItem(id)
}

const clearNotifications = async () => {
  await clearAllNotificationLogs()
  notifications.value = []
}

const closeSelects = (event: MouseEvent) => {
  const target = event.target as HTMLElement
  if (!target.closest('.dropdown-group')) isStatusOpen.value = false
  if (!target.closest('.quick-filter')) isQuickFilterOpen.value = false
}

onMounted(() => {
  // Filter, search and tab come back as they were when the popup last closed
  const restoreState = persistRefs([
    ['nyatching_popup_filter', quickFilter, oneOf(QUICK_FILTERS)],
    ['nyatching_popup_query', quickQuery, isString],
    ['nyatching_popup_tab', popupTab, oneOf(['recent', 'notifications'])],
  ])
  Promise.all([getAllMedia(), restoreState]).then(([list]) => {
    setMedia(list)
    // The + button stops at the last known episode; more may be out since that was saved
    const stopped = list.filter(
      (item): item is Show =>
        isShow(item) && item.status === 'watching' && !!item.totalEpisodes && item.currentEpisode >= item.totalEpisodes
    )
    if (stopped.length) syncEpisodeCaps(stopped).catch(() => {})
  })
  detectImdbActiveTab()
  suggestFromActiveTab().then((list) => (pageSuggestions.value = list))
  watchNotifications()
  onMediaStorageChange(setMedia)
  document.addEventListener('click', closeSelects)
})

onUnmounted(() => {
  document.removeEventListener('click', closeSelects)
})

const closeModal = () => {
  isModalOpen.value = false
  formTitle.value = ''
  formUrl.value = ''
  formStatus.value = 'watching'
  formSeason.value = 1
  formEpisode.value = 1
  formMinutes.value = 0
  formRuntimeMinutes.value = ''
  formTotalSeasons.value = ''
  formTotalEpisodes.value = ''
  formReleaseYear.value = ''
  selectedPosterPath.value = undefined
  selectedTmdbId.value = undefined
  selectedTmdbMediaType.value = undefined
  tmdbShowInfo.value = null
  selectedAnime.value = undefined
  suggestions.value = []
  showSuggestions.value = false
  isSelectingSuggestion.value = false
  isStatusOpen.value = false
  errorMessage.value = ''
}

const openModal = async () => {
  errorMessage.value = ''
  // Closing the form clears the prefill, so fetch it again
  if (isImdbPage.value && selectedTmdbId.value === undefined) await detectImdbActiveTab()
  if (!imdbInList.value) isModalOpen.value = true
}

const setStatus = (status: MediaStatus) => {
  formStatus.value = status
  isStatusOpen.value = false
  if (status === 'completed') {
    applyLatestProgress()
    return
  }
  if (status === 'next') {
    void nextTick(() => {
      formSeason.value = 0
      formEpisode.value = 0
      formMinutes.value = 0
    })
    return
  }
  // Jumps a show to the latest episode; the clamp below covers anything it leaves under 1
  if (status === 'waiting') applyLatestProgress()
  if (formSeason.value < 1 || formEpisode.value < 1) {
    skipProgressStatus = true
    void nextTick(() => {
      skipProgressStatus = false
    })
    if (formSeason.value < 1) formSeason.value = 1
    if (formEpisode.value < 1) formEpisode.value = 1
  }
}

const formatStatus = (s: string) => (s === 'next' ? 'Next up' : s.charAt(0).toUpperCase() + s.slice(1))

const progressMin = () => (formStatus.value === 'next' ? 0 : 1)

// The first digit after focus replaces the value. Click again to edit in place.
const replaceOnType = new WeakSet<HTMLInputElement>()

const selectOnFocus = (event: FocusEvent) => {
  const input = event.target
  if (input instanceof HTMLInputElement) replaceOnType.add(input)
}

const placeCaret = (event: Event) => {
  const input = event.target
  if (input instanceof HTMLInputElement && document.activeElement === input) {
    replaceOnType.delete(input)
  }
}

const typeOverProgress = (event: KeyboardEvent) => {
  const input = event.target
  if (!(input instanceof HTMLInputElement) || !replaceOnType.has(input)) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (event.key.length !== 1 || !/\d/.test(event.key)) {
    replaceOnType.delete(input)
    return
  }
  event.preventDefault()
  replaceOnType.delete(input)
  // Assigning the same characters leaves a number input's selection in place.
  input.value = ''
  input.value = event.key
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const commitSeason = () => {
  if (typeof formSeason.value === 'number' && Number.isFinite(formSeason.value)) return
  formSeason.value = progressMin()
}

const commitEpisode = () => {
  if (typeof formEpisode.value === 'number' && Number.isFinite(formEpisode.value)) return
  formEpisode.value = progressMin()
}

const finiteNumber = (value: number | string, fallback: number) => {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

const handleNumberWheel = (
  event: WheelEvent,
  current: number | string,
  assign: (value: number) => void,
  opts: { min?: number; max?: number; step?: number } = {},
) => {
  if (document.activeElement !== event.currentTarget) return
  event.preventDefault()

  const { min = 0, step = 1 } = opts
  const parsed = typeof current === 'string' ? Number(current) : current
  const base = Number.isFinite(parsed) ? parsed : min
  const delta = event.deltaY < 0 ? step : -step
  let next = base + delta
  if (next < min) next = min
  if (opts.max !== undefined && Number.isFinite(opts.max) && next > opts.max) {
    next = opts.max
  }
  assign(next)
}

const handleAddMediaSubmit = async () => {
  errorMessage.value = ''

  if (
    selectedTmdbId.value !== undefined &&
    selectedTmdbMediaType.value &&
    selectedTmdbMediaType.value !== formType.value
  ) {
    errorMessage.value = 'This TMDB result does not match the selected type. Search again or switch type to start over.'
    return
  }

  let payload: AddMediaInput

  if (formType.value === 'show') {
    const totalSeasonsNum = Number(formTotalSeasons.value)
    const totalEpisodesNum = Number(formTotalEpisodes.value)

    payload = {
      mediaType: 'show',
      title: formTitle.value,
      status: formStatus.value,
      watchingUrl: formUrl.value,
      currentSeason: finiteNumber(formSeason.value, progressMin()),
      currentEpisode: finiteNumber(formEpisode.value, progressMin()),
      posterPath: selectedPosterPath.value,
      tmdbId: selectedTmdbId.value,
      ...(selectedAnime.value
        ? { anilistIds: selectedAnime.value.anilistIds, malId: selectedAnime.value.malId }
        : { animeChecked: selectedAnime.value === null || undefined }),
      awaitingRelease:
        (formStatus.value === 'waiting' &&
          isUnairedStart({ season: formSeason.value, episode: formEpisode.value }, tmdbShowInfo.value)) ||
        undefined,
      ...(formTotalSeasons.value !== '' && !isNaN(totalSeasonsNum)
        ? { totalSeasons: totalSeasonsNum }
        : {}),
      ...(formTotalEpisodes.value !== '' && !isNaN(totalEpisodesNum)
        ? { totalEpisodes: totalEpisodesNum }
        : {}),
    }
  } else {
    const releaseYearNum = Number(formReleaseYear.value)
    const runtimeMinutesNum = Number(formRuntimeMinutes.value)

    payload = {
      mediaType: 'movie',
      title: formTitle.value,
      status: formStatus.value,
      watchingUrl: formUrl.value,
      currentMinutes: Math.max(0, finiteNumber(formMinutes.value, 0)),
      posterPath: selectedPosterPath.value,
      tmdbId: selectedTmdbId.value,
      ...(formRuntimeMinutes.value !== '' && !isNaN(runtimeMinutesNum)
        ? { runtimeMinutes: runtimeMinutesNum }
        : {}),
      ...(formReleaseYear.value !== '' && !isNaN(releaseYearNum)
        ? { releaseYear: releaseYearNum }
        : {})
    }
  }

  try {
    await addMedia(payload)
    closeModal()
  } catch (err) {
    errorMessage.value = (err as Error).message
  }
}
</script>

<template>
  <main class="popup-root" :class="{ 'is-adding': isModalOpen }">
    <header class="navbar">
      <div class="brand">
        <button
          type="button"
          class="title-btn"
          @click="openDashboard"
          title="Open Dashboard"
        >
          <img class="brand-logo" src="/img/logo-32.png" alt="" width="22" height="22" />
          <h1>NYATCHING LIST</h1>
        </button>
      </div>

      <div class="header-actions">
        <button
          type="button"
          class="icon-btn"
          @click="openDashboard"
          aria-label="Open Dashboard"
          title="Open Dashboard"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"
            />
          </svg>
        </button>

        <button
          type="button"
          class="icon-btn"
          data-theme-toggle
          @click="toggleTheme"
          :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
          :title="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
        >
          <svg v-if="theme === 'dark'" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <circle cx="12" cy="12" r="4.5" fill="currentColor" />
            <g stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
              <line x1="12" y1="1.5" x2="12" y2="4" />
              <line x1="12" y1="20" x2="12" y2="22.5" />
              <line x1="1.5" y1="12" x2="4" y2="12" />
              <line x1="20" y1="12" x2="22.5" y2="12" />
              <line x1="4.5" y1="4.5" x2="6.2" y2="6.2" />
              <line x1="17.8" y1="17.8" x2="19.5" y2="19.5" />
              <line x1="4.5" y1="19.5" x2="6.2" y2="17.8" />
              <line x1="17.8" y1="6.2" x2="19.5" y2="4.5" />
            </g>
          </svg>
          <svg v-else viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              fill="currentColor"
              d="M20.7 14.9A8.5 8.5 0 0 1 9.1 3.3a.75.75 0 0 0-.9-1 10 10 0 1 0 13.4 13.5.75.75 0 0 0-1-.9Z"
            />
          </svg>
        </button>
      </div>
    </header>

    <div class="content">
      <!-- Summary view -->
      <div v-if="!isModalOpen" class="home">
        <div class="count-card accent">
          <div class="count-display">
            <span class="count-label">Media in Watchlist</span>
            <span class="count-number">{{ mediaCount }}</span>
          </div>
          <button
            class="primary-btn"
            :disabled="imdbInList"
            :title="imdbInList ? 'Already in your watchlist' : undefined"
            @click="openModal"
          >
            {{ imdbInList ? 'In watchlist' : isImdbPage ? '+ from IMDb' : '+ Media' }}
          </button>
        </div>

        <section v-if="mediaCount > 0 || notifications.length > 0 || pageSuggestionsToAdd.length > 0" class="quick">
          <div class="popup-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="popup-tab"
              :class="{ active: popupTab === 'recent' }"
              :aria-selected="popupTab === 'recent'"
              @click="popupTab = 'recent'"
            >
              Recent
            </button>
            <button
              type="button"
              role="tab"
              class="popup-tab"
              :class="{ active: popupTab === 'notifications' }"
              :aria-selected="popupTab === 'notifications'"
              @click="popupTab = 'notifications'"
            >
              Notifications
              <span v-if="notifications.length" class="tab-count">{{ notifications.length }}</span>
            </button>
            <button
              v-if="pageSuggestionsToAdd.length"
              type="button"
              role="tab"
              class="popup-tab"
              :class="{ active: popupTab === 'page' }"
              :aria-selected="popupTab === 'page'"
              title="Titles found on the open page"
              @click="popupTab = 'page'"
            >
              On this page
              <span class="tab-count">{{ pageSuggestionsToAdd.length }}</span>
            </button>
            <button
              v-if="popupTab === 'notifications' && notifications.length"
              type="button"
              class="tab-action"
              @click="clearNotifications"
            >
              Clear
            </button>
          </div>

          <template v-if="popupTab === 'recent'">
            <div class="quick-bar">
              <input
                v-model="quickQuery"
                type="search"
                class="quick-search"
                placeholder="Search your list"
                aria-label="Search your list"
                autocomplete="off"
              />
              <div class="select quick-filter" :class="{ 'is-open': isQuickFilterOpen }">
                <div
                  class="selected"
                  title="Choose which status to show"
                  @click.stop="isQuickFilterOpen = !isQuickFilterOpen"
                >
                  <span>{{ formatFilter(quickFilter) }}</span>
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    height="1em"
                    viewBox="0 0 512 512"
                    class="arrow"
                  >
                    <path
                      d="M233.4 406.6c12.5 12.5 32.8 12.5 45.3 0l192-192c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L256 338.7 86.6 169.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l192 192z"
                    ></path>
                  </svg>
                </div>
                <div class="options">
                  <label
                    v-for="f in QUICK_FILTERS"
                    :key="f"
                    class="option-item"
                    :class="{ active: quickFilter === f }"
                    @click="setQuickFilter(f)"
                  >
                    {{ formatFilter(f) }}
                  </label>
                </div>
              </div>
            </div>
            <span v-if="quickQuery.trim()" class="quick-label">{{ quickList.length }} found</span>
            <ul v-if="quickList.length" class="quick-list">
              <li v-for="item in quickList" :key="item.id" class="quick-row">
                <img
                  v-if="item.posterPath && !failedPosters[item.id]"
                  class="quick-poster"
                  :src="item.posterPath"
                  alt=""
                  loading="lazy"
                  @error="failedPosters[item.id] = true"
                />
                <span v-else class="quick-poster" aria-hidden="true"></span>
                <div class="quick-info">
                  <a
                    v-if="item.watchingUrl"
                    class="quick-title"
                    :href="item.watchingUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    :title="item.title"
                  >
                    <span class="title-marquee" @mouseenter="startTitleMarquee" @mouseleave="stopTitleMarquee">
                      <span class="title-track">{{ item.title }}</span>
                    </span>
                  </a>
                  <span v-else class="quick-title" :title="item.title">
                    <span class="title-marquee" @mouseenter="startTitleMarquee" @mouseleave="stopTitleMarquee">
                      <span class="title-track">{{ item.title }}</span>
                    </span>
                  </span>
                  <div class="quick-controls">
                    <StatusSelect
                      compact
                      class="quick-status"
                      :model-value="item.status"
                      :label="`Status for ${item.title}`"
                      @update:model-value="setItemStatus(item, $event)"
                    />
                    <div v-if="isShow(item)" class="quick-steps">
                      <div class="stepper" :title="item.totalSeasons ? `Season ${item.currentSeason} of ${item.totalSeasons}` : `Season ${item.currentSeason}`">
                        <span class="stepper-val">S {{ item.currentSeason }}</span>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="item.currentSeason <= episodeFloor(item)"
                          aria-label="Back one season"
                          @click="runStep(stepSeason(item, -1))"
                        >−</button>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="!!item.totalSeasons && item.currentSeason >= item.totalSeasons"
                          aria-label="Forward one season"
                          @click="runStep(stepSeason(item, 1))"
                        >+</button>
                      </div>
                      <div class="stepper" :title="item.totalEpisodes ? `Episode ${item.currentEpisode} of ${item.totalEpisodes}` : `Episode ${item.currentEpisode}`">
                        <span class="stepper-val">Ep {{ item.currentEpisode }}</span>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="item.currentEpisode <= episodeFloor(item)"
                          aria-label="Back one episode"
                          @click="runStep(stepEpisode(item, -1))"
                        >−</button>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="!!item.totalEpisodes && item.currentEpisode >= item.totalEpisodes"
                          aria-label="Forward one episode"
                          @click="runStep(stepEpisode(item, 1))"
                        >+</button>
                      </div>
                    </div>
                    <div v-else class="quick-steps">
                      <div class="stepper" title="Watched">
                        <span class="stepper-val">{{ item.runtimeMinutes ? `${formatMinutes(item.currentMinutes)} / ${formatMinutes(item.runtimeMinutes)}` : formatMinutes(item.currentMinutes) }}</span>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="item.currentMinutes <= 0"
                          :aria-label="`Back ${MOVIE_STEP_MINUTES} minutes`"
                          @click="runStep(stepMinutes(item, -MOVIE_STEP_MINUTES))"
                        >−</button>
                        <button
                          type="button"
                          class="step-btn"
                          :disabled="!!item.runtimeMinutes && item.currentMinutes >= item.runtimeMinutes"
                          :aria-label="`Forward ${MOVIE_STEP_MINUTES} minutes`"
                          @click="runStep(stepMinutes(item, MOVIE_STEP_MINUTES))"
                        >+</button>
                      </div>
                    </div>
                  </div>
                </div>
              </li>
            </ul>
            <p v-else class="quick-empty">
              {{ quickQuery.trim() ? 'No matches' : 'Nothing here yet' }}
            </p>
          </template>

          <template v-else-if="popupTab === 'page' && pageSuggestionsToAdd.length">
            <ul class="quick-list">
              <li v-for="s in pageSuggestionsToAdd" :key="`${s.mediaType}:${s.id}`" class="quick-row">
                <img
                  v-if="s.posterPath && !failedPosters[`page:${s.id}`]"
                  class="quick-poster"
                  :src="s.posterPath"
                  alt=""
                  loading="lazy"
                  @error="failedPosters[`page:${s.id}`] = true"
                />
                <span v-else class="quick-poster" aria-hidden="true"></span>
                <div class="quick-info">
                  <span class="quick-title" :title="s.title">
                    <span class="title-marquee" @mouseenter="startTitleMarquee" @mouseleave="stopTitleMarquee">
                      <span class="title-track">{{ s.title }}</span>
                    </span>
                  </span>
                  <span class="notif-time">{{ s.mediaType === 'show' ? 'TV' : 'Movie' }}{{ s.year ? ` · ${s.year}` : '' }}</span>
                </div>
                <button
                  type="button"
                  class="tab-action page-add"
                  :aria-label="`Add ${s.title}`"
                  @click="addFromPage(s)"
                >+ Add</button>
              </li>
            </ul>
          </template>

          <template v-else>
            <ul v-if="notifications.length" class="quick-list">
              <li v-for="n in notifications" :key="n.id" class="quick-row notif-row">
                <img
                  v-if="n.posterPath && !failedPosters[n.id]"
                  class="quick-poster"
                  :src="n.posterPath"
                  alt=""
                  loading="lazy"
                  @error="failedPosters[n.id] = true"
                />
                <span v-else class="quick-poster" aria-hidden="true"></span>
                <div class="quick-info">
                  <div class="notif-head">
                    <span class="quick-title" :title="n.title">
                      <span class="title-marquee" @mouseenter="startTitleMarquee" @mouseleave="stopTitleMarquee">
                        <span class="title-track">{{ n.title }}</span>
                      </span>
                    </span>
                    <span class="notif-time">{{ formatTimestamp(n.timestamp) }}</span>
                  </div>
                  <p class="notif-msg">{{ n.message }}</p>
                  <a
                    v-if="n.watchingUrl"
                    class="notif-link"
                    :href="n.watchingUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                  >Open watching link</a>
                </div>
                <button
                  type="button"
                  class="notif-dismiss"
                  :aria-label="`Dismiss notification for ${n.title}`"
                  title="Dismiss"
                  @click="dismissNotification(n.id)"
                >&times;</button>
              </li>
            </ul>
            <p v-else class="quick-empty">No notifications</p>
          </template>
        </section>
      </div>

    <!-- Add-media view -->
    <div v-else class="add-panel">
      <div class="add-panel-header">
        <h4>Add</h4>
        <div class="segmented" role="group" aria-label="Type">
          <button
            type="button"
            class="segment-btn"
            :class="{ active: formType === 'show' }"
            @click="setFormType('show')"
          >
            Show
          </button>
          <button
            type="button"
            class="segment-btn"
            :class="{ active: formType === 'movie' }"
            @click="setFormType('movie')"
          >
            Movie
          </button>
        </div>
        <button type="button" class="icon-btn" @click="closeModal" aria-label="Close">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              d="M5 5l14 14M19 5L5 19"
            />
          </svg>
        </button>
      </div>

      <!-- Auto-detected IMDb Badge Notification -->
      <div v-if="selectedTmdbId && isImdbPage" class="imdb-auto-badge">
        <span>Detected from IMDb page</span>
      </div>

      <div v-if="errorMessage" class="error-banner">{{ errorMessage }}</div>

      <form @submit.prevent="handleAddMediaSubmit">
        <!-- Title Input with Auto-complete -->
        <div class="form-group autocomplete-group">
          <label for="title-input">Title *</label>
          <input
            id="title-input"
            v-model="formTitle"
            type="text"
            placeholder="e.g. Breaking Bad"
            autocomplete="off"
            required
            @focus="showSuggestions = suggestions.length > 0"
            @blur="handleBlur"
            @keydown="onTitleKeydown"
          />

          <!-- Auto-complete Suggestions Dropdown -->
          <div v-if="showSuggestions" ref="suggestionsEl" class="suggestions-dropdown">
            <div
              v-for="(item, index) in suggestions"
              :key="item.id"
              class="suggestion-item"
              :class="{ 'is-active': index === activeSuggestion }"
              @mouseenter="activeSuggestion = index"
              @click="selectSuggestion(item)"
            >
              <img
                v-if="item.posterPath && !failedPosters[`search:${item.id}`]"
                :src="item.posterPath"
                class="suggestion-poster"
                alt=""
                @error="failedPosters[`search:${item.id}`] = true"
              />
              <div v-else class="suggestion-poster-placeholder"></div>

              <div class="suggestion-info">
                <span class="suggestion-title">{{ item.title }}</span>
                <span class="suggestion-meta">
                  <span class="badge" :class="item.mediaType">{{ item.mediaType }}</span>
                  <span v-if="item.year" class="year">{{ item.year }}</span>
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label for="url-input">Watching URL</label>
          <input
            id="url-input"
            v-model="formUrl"
            type="url"
            placeholder="https://site.com/watch/..."
          />
        </div>

        <div class="form-group dropdown-group">
          <label>Initial Status</label>
          <div class="select" :class="{ 'is-open': isStatusOpen }">
            <div class="selected" @click.stop="isStatusOpen = !isStatusOpen">
              <span>{{ formatStatus(formStatus) }}</span>
              <svg
                xmlns="http://www.w3.org/2000/svg"
                height="1em"
                viewBox="0 0 512 512"
                class="arrow"
              >
                <path
                  d="M233.4 406.6c12.5 12.5 32.8 12.5 45.3 0l192-192c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L256 338.7 86.6 169.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l192 192z"
                ></path>
              </svg>
            </div>
            <div class="options">
              <label
                v-for="st in (['watching', 'waiting', 'next', 'completed', 'dropped'] as MediaStatus[])"
                :key="st"
                class="option-item"
                :class="{ active: formStatus === st }"
                :title="
                  st === 'waiting'
                    ? 'Waiting: notify when a new episode or season is out'
                    : st === 'next'
                      ? 'Next up: one alert when episodes start airing'
                      : st === 'watching'
                        ? 'Watching: remind you to update progress'
                        : undefined
                "
                @click="setStatus(st)"
              >
                {{ formatStatus(st) }}
              </label>
            </div>
          </div>
        </div>

        <div class="field-section">

          <template v-if="formType === 'show'">
            <div class="form-row">
              <div class="form-group">
                <label for="season-input">Season</label>
                <input
                  id="season-input"
                  v-model.number="formSeason"
                  type="number"
                  :min="formStatus === 'next' ? 0 : 1"
                  :max="formTotalSeasons ? Number(formTotalSeasons) : undefined"
                  title="Type a number, or scroll to adjust"
                  @focus="selectOnFocus"
                  @pointerdown="placeCaret"
                  @keydown="typeOverProgress"
                  @blur="commitSeason"
                  @wheel.prevent="
                    handleNumberWheel($event, formSeason, (n) => (formSeason = n), {
                      min: formStatus === 'next' ? 0 : 1,
                      max: formTotalSeasons ? Number(formTotalSeasons) : undefined,
                    })
                  "
                />
              </div>
              <div class="form-group">
                <label for="episode-input">Episode</label>
                <input
                  id="episode-input"
                  v-model.number="formEpisode"
                  type="number"
                  :min="formStatus === 'next' ? 0 : 1"
                  :max="formTotalEpisodes ? Number(formTotalEpisodes) : undefined"
                  title="Type a number, or scroll to adjust"
                  @focus="selectOnFocus"
                  @pointerdown="placeCaret"
                  @keydown="typeOverProgress"
                  @blur="commitEpisode"
                  @wheel.prevent="
                    handleNumberWheel($event, formEpisode, (n) => (formEpisode = n), {
                      min: formStatus === 'next' ? 0 : 1,
                      max: formTotalEpisodes ? Number(formTotalEpisodes) : undefined,
                    })
                  "
                />
              </div>
            </div>
            <div class="form-row">
              <div class="form-group">
                <label for="total-seasons-input">Total Seasons</label>
                <input
                  id="total-seasons-input"
                  v-model="formTotalSeasons"
                  type="number"
                  min="1"
                  placeholder="e.g. 5"
                  title="Type a number, or scroll to adjust"
                  @focus="selectOnFocus"
                  @pointerdown="placeCaret"
                  @keydown="typeOverProgress"
                  @wheel.prevent="
                    handleNumberWheel($event, formTotalSeasons, (n) => (formTotalSeasons = String(n)), {
                      min: 1,
                    })
                  "
                />
              </div>
              <div class="form-group">
                <label for="total-episodes-input">Released Episodes</label>
                <input
                  id="total-episodes-input"
                  v-model="formTotalEpisodes"
                  type="number"
                  min="1"
                  placeholder="e.g. 10"
                  title="Type a number, or scroll to adjust"
                  @focus="selectOnFocus"
                  @pointerdown="placeCaret"
                  @keydown="typeOverProgress"
                  @wheel.prevent="
                    handleNumberWheel($event, formTotalEpisodes, (n) => (formTotalEpisodes = String(n)), {
                      min: 1,
                    })
                  "
                />
              </div>
            </div>
          </template>

          <template v-else>
            <div class="form-row">
              <div class="form-group">
                <label for="minutes-input">Watched</label>
                <DurationInput
                  id="minutes-input"
                  :model-value="formMinutes"
                  :max="formRuntimeMinutes ? Number(formRuntimeMinutes) : undefined"
                  @update:model-value="formMinutes = $event ?? 0"
                />
              </div>
              <div class="form-group">
                <label for="runtime-minutes-input">Runtime</label>
                <DurationInput
                  id="runtime-minutes-input"
                  :model-value="formRuntimeMinutes === '' ? undefined : Number(formRuntimeMinutes)"
                  :min="1"
                  optional
                  placeholder="e.g. 2h 5m"
                  @update:model-value="formRuntimeMinutes = $event === undefined ? '' : String($event)"
                />
              </div>
            </div>
            <div class="form-group">
              <label for="release-year-input">Release Year</label>
              <input
                id="release-year-input"
                v-model="formReleaseYear"
                type="number"
                min="1900"
                max="2100"
                placeholder="e.g. 2023"
                title="Type a number, or scroll to adjust"
                @focus="selectOnFocus"
                @pointerdown="placeCaret"
                @keydown="typeOverProgress"
                @wheel.prevent="
                  handleNumberWheel($event, formReleaseYear, (n) => (formReleaseYear = String(n)), {
                    min: 1900,
                    max: 2100,
                  })
                "
              />
            </div>
          </template>
        </div>

        <div class="modal-actions">
          <button type="button" class="secondary-btn" @click="closeModal">
            Cancel
          </button>
          <button type="submit" class="primary-btn">Save Item</button>
        </div>
      </form>
    </div>
    </div>

    <!-- Footer -->
    <footer class="site-footer">
      <span class="footer-copy">© {{ year }} v1nc3t</span>
      <span class="footer-divider" aria-hidden="true">|</span>
      <a :href="githubLink" target="_blank" rel="noopener noreferrer" class="footer-link">
        source
      </a>
      <span class="footer-divider" aria-hidden="true">|</span>
      <a :href="supportLink" target="_blank" rel="noopener noreferrer" class="footer-link">
        support
      </a>
    </footer>
  </main>
</template>

<style>
html,
body {
  margin: 0;
  padding: 0;
  width: 320px;
  max-width: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-width: none;
  background-color: var(--bg);
  color: var(--text-primary);
  font-size: 16px;
}

html::-webkit-scrollbar,
body::-webkit-scrollbar {
  display: none;
  width: 0;
  height: 0;
}

/* Firefox Android opens the action popup as a full-screen overlay. */
@media (min-width: 321px) {
  html,
  body {
    width: 100%;
    min-height: 100%;
  }
}
</style>

<style scoped>
.popup-root {
  /* Same height in both views so Firefox never resizes the popup window */
  --popup-height: 31.5rem;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  height: var(--popup-height);
  min-height: 100%;
  padding: 0;
  background-color: var(--bg);
  color: var(--text-primary);
  transition: background-color 0.15s ease, color 0.15s ease;
}

.popup-root * {
  box-sizing: border-box;
}

.navbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  padding: 0.75rem 0.85rem;
  background: var(--bg-card);
  border-bottom: 1px solid var(--border);
}

.brand {
  min-width: 0;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-shrink: 0;
}

.title-btn {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  cursor: pointer;
  text-align: left;
  min-width: 0;
}

.brand-logo {
  width: 22px;
  height: 22px;
  flex-shrink: 0;
}

.brand h1 {
  margin: 0;
  font-size: 0.78rem;
  font-weight: 500;
  color: var(--text-primary);
  letter-spacing: 0.12em;
  text-transform: uppercase;
  line-height: 1.1;
  transition: color 0.15s ease;
}

.title-btn:hover h1 {
  color: var(--accent-hover);
}

.icon-btn {
  position: relative;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: 50%;
  border: none;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  padding: 0;
  transition: color 0.15s ease;
}

.icon-btn:hover {
  color: var(--accent);
}

.content {
  padding: 0.75rem 0.85rem 0.1rem;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: none;
}

.content::-webkit-scrollbar {
  display: none;
  width: 0;
  height: 0;
}

.popup-root.is-adding .content {
  padding: 0.45rem 0.75rem 0;
}

.popup-root.is-adding .site-footer {
  padding: 0.35rem 0 0.45rem;
}

/* ---------- Summary View ---------- */
.home {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  height: 100%;
}

/* ---------- Tabs ---------- */
.popup-tabs {
  display: flex;
  align-items: center;
  gap: 0.9rem;
  border-bottom: 1px solid var(--border);
}

.popup-tab {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  margin-bottom: -1px;
  padding: 0.3rem 0;
  background: none;
  border: none;
  border-bottom: 1px solid transparent;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 0.66rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  cursor: pointer;
  transition: color 0.12s ease, border-color 0.12s ease;
}

.popup-tab:hover {
  color: var(--text-primary);
}

.popup-tab.active {
  color: var(--text-primary);
  border-bottom-color: var(--accent);
}

.tab-count {
  min-width: 1rem;
  padding: 0 0.25rem;
  background: var(--accent);
  color: var(--accent-contrast);
  font-size: 0.58rem;
  line-height: 0.95rem;
  text-align: center;
}

.tab-action {
  margin-left: auto;
  padding: 0;
  background: none;
  border: none;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 0.62rem;
  cursor: pointer;
}

.tab-action:hover {
  color: var(--text-primary);
  text-decoration: underline;
}

.page-add {
  flex-shrink: 0;
  color: var(--accent);
}

/* ---------- Quick List ---------- */
.quick {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  flex: 1;
  min-height: 0;
}

.quick-bar {
  display: flex;
  align-items: center;
  gap: 0.4rem;
}

.quick-search {
  flex: 1;
  min-width: 0;
  height: 1.7rem;
  padding: 0 0.5rem;
  border: none;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--text-primary) 9%, var(--bg));
  color: var(--text-primary);
  font-size: 0.74rem;
  font-family: inherit;
}

.quick-search::placeholder {
  color: var(--text-muted);
}

.quick-search:focus {
  outline: none;
  border-color: var(--accent);
}

.quick-label {
  margin-top: 0.15rem;
  font-family: var(--font-mono);
  font-size: 0.62rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}

/* .select sets width: 100% later in the file */
.select.quick-filter {
  flex-shrink: 0;
  width: 6.5rem;
  z-index: 50;
}

.quick-filter .selected {
  height: 1.7rem;
  padding: 0 0.5rem;
  font-size: 0.72rem;
}

.quick-filter .option-item {
  padding: 0.32rem 0.5rem;
  font-size: 0.75rem;
}

.quick-list {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  scrollbar-width: none;
}

.quick-list::-webkit-scrollbar {
  display: none;
}

.quick-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.4rem 0;
  border-bottom: 1px solid var(--border);
}

.quick-row:last-child {
  border-bottom: none;
}

.quick-poster {
  flex-shrink: 0;
  width: 26px;
  height: 39px;
  object-fit: cover;
  background: var(--accent-soft);
}

.quick-info {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  flex: 1;
  min-width: 0;
}

.quick-title {
  display: block;
  min-width: 0;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text-primary);
  text-decoration: none;
}

a.quick-title:hover {
  color: var(--accent-hover);
  text-decoration: underline;
}

.quick-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.3rem 0.5rem;
}

/* .select sets width: 100% later in the file */
.select.quick-status {
  width: auto;
}

.quick-steps {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-left: auto;
}

.stepper {
  display: flex;
  align-items: center;
  gap: 0.15rem;
}

.stepper-val {
  margin-right: 0.15rem;
  font-family: var(--font-mono);
  font-size: 0.66rem;
  color: var(--text-secondary);
  white-space: nowrap;
}

.step-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.35rem;
  height: 1.35rem;
  padding: 0;
  background: transparent;
  border: 1px solid var(--border);
  color: var(--accent);
  font-family: var(--font-mono);
  font-size: 0.8rem;
  font-weight: 700;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.step-btn:hover:not(:disabled) {
  background: var(--accent);
  color: var(--accent-contrast);
}

.step-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.notif-row {
  align-items: flex-start;
}

.notif-head {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
}

.notif-head .quick-title {
  flex: 1;
}

.notif-time {
  flex-shrink: 0;
  font-family: var(--font-mono);
  font-size: 0.6rem;
  color: var(--text-muted);
}

.notif-msg {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.35;
  color: var(--text-secondary);
}

.notif-link {
  align-self: flex-start;
  font-size: 0.68rem;
  font-weight: 600;
  color: var(--accent);
  text-decoration: none;
}

.notif-link:hover {
  text-decoration: underline;
}

.notif-dismiss {
  flex-shrink: 0;
  width: 1.2rem;
  height: 1.2rem;
  padding: 0;
  background: none;
  border: none;
  color: var(--text-muted);
  font-size: 1rem;
  line-height: 1;
  cursor: pointer;
}

.notif-dismiss:hover {
  color: var(--text-primary);
}

.quick-empty {
  margin: 0.2rem 0 0;
  font-size: 0.72rem;
  color: var(--text-muted);
}

.count-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  background: transparent;
  border: none;
  border-radius: 12px;
  padding: 1rem 1.1rem;
  box-shadow: 0 2px 6px var(--shadow);
  transition: border-color 0.15s ease;
}

.count-card:hover {
  color: var(--text-primary);
}

.count-display {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

.count-number {
  font-size: 1.85rem;
  font-weight: 700;
  color: var(--text-primary);
  line-height: 1;
  margin-top: 0.2rem;
}

.count-card.accent .count-number {
  color: var(--accent);
}

.count-label {
  font-size: 0.7rem;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  font-weight: 600;
}

.primary-btn,
.secondary-btn {
  font-size: 0.82rem;
  font-weight: 600;
  padding: 0.45rem 0.9rem;
  border-radius: 8px;
  cursor: pointer;
  outline: none;
  white-space: nowrap;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.primary-btn {
  background-color: var(--accent);
  color: var(--accent-contrast);
  border: none;
}

.primary-btn:hover:not(:disabled) {
  background-color: var(--accent-hover);
  border-color: var(--accent-hover);
}

.primary-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.secondary-btn {
  background-color: transparent;
  color: var(--text-primary);
  border: 1px solid var(--border);
}

.secondary-btn:hover {
  background-color: transparent;
  color: var(--text-primary);
}

/* ---------- Add-media View ---------- */
.add-panel {
  width: 100%;
  text-align: left;
  background: transparent;
  border: none;
  border-radius: 12px;
  padding: 0.55rem 0.7rem 0.6rem;
  box-shadow: 0 2px 8px var(--shadow);
}

.add-panel-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.4rem;
}

.add-panel-header h4 {
  margin: 0;
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--accent);
}

.add-panel-header .icon-btn {
  width: 1.75rem;
  height: 1.75rem;
  margin-left: auto;
}

.imdb-auto-badge {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  background: color-mix(in srgb, var(--green) 14%, transparent);
  color: var(--green);
  border: none;
  padding: 0.28rem 0.5rem;
  border-radius: 8px;
  font-size: 0.68rem;
  font-weight: 600;
  margin-bottom: 0.45rem;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  margin-bottom: 0.85rem;
}

.dropdown-group {
  position: relative;
  z-index: 50;
}

.form-group label {
  font-size: 0.62rem;
  color: var(--text-muted);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.form-group input {
  padding: 0.32rem 0.55rem;
  border-radius: 8px;
  border: none;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--text-primary) 9%, var(--bg));
  color: var(--text-primary);
  font-size: 0.78rem;
  font-family: inherit;
  width: 100%;
}

.form-group input::placeholder {
  color: var(--text-muted);
}

.form-group input:focus {
  outline: none;
  border-color: var(--accent);
}

.form-group input[type='number'] {
  appearance: textfield;
  -moz-appearance: textfield;
}

.form-group input[type='number']::-webkit-outer-spin-button,
.form-group input[type='number']::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

/* Title Auto-Complete Styling */
.autocomplete-group {
  position: relative;
  z-index: 60;
}

.suggestions-dropdown {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 4px 14px var(--shadow);
  max-height: 160px;
  overflow-y: auto;
  margin-top: 0.25rem;
  padding: 0.3rem;
}

.suggestion-item {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.4rem 0.5rem;
  cursor: pointer;
  border-radius: 6px;
  transition: background-color 0.12s ease;
}

.suggestion-item:hover,
.suggestion-item.is-active {
  background-color: var(--bg-input);
}

.suggestion-poster {
  width: 22px;
  height: 32px;
  object-fit: cover;
  border-radius: 4px;
  flex-shrink: 0;
}

.suggestion-poster-placeholder {
  width: 22px;
  height: 32px;
  background: var(--bg-input);
  border: none;
  border-radius: 4px;
  flex-shrink: 0;
}

.suggestion-info {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  text-align: left;
  min-width: 0;
}

.suggestion-title {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.suggestion-meta {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.suggestion-meta .badge {
  font-size: 0.62rem;
  text-transform: uppercase;
  font-weight: 800;
  letter-spacing: 0.05em;
  padding: 0.15rem 0.4rem;
  border-radius: 6px;
  background: transparent;
  border: none;
}

.suggestion-meta .badge.show {
  color: var(--show-text);
}

.suggestion-meta .badge.movie {
  color: var(--movie-text);
}

.suggestion-meta .year {
  font-size: 0.68rem;
  color: var(--text-muted);
}

/* Custom Interactive Select — matches dashboard */
.select {
  cursor: pointer;
  position: relative;
  color: var(--text-primary);
  width: 100%;
}

.select::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 100%;
  height: 6px;
}

.selected {
  background-color: color-mix(in srgb, var(--text-primary) 9%, var(--bg));
  border: none;
  border-bottom: 1px solid var(--border);
  padding: 0.32rem 0.55rem;
  border-radius: 8px;
  font-size: 0.78rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  transition: border-color 0.2s ease;
}

.arrow {
  height: 8px;
  width: 12px;
  transform: rotate(-90deg);
  fill: var(--text-primary);
  transition: transform 200ms ease;
}

.options {
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  padding: 0.3rem;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: 0 4px 14px var(--shadow);
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 150ms ease, transform 150ms ease;
  transform: translateY(-2px);
  z-index: 100;
}

.select.is-open > .options {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateY(0);
}

.select.is-open > .selected .arrow {
  transform: rotate(0deg);
}

.option-item {
  border-radius: 5px;
  padding: 0.4rem 0.55rem;
  transition: background-color 150ms ease, color 150ms ease;
  font-size: 0.82rem;
  font-weight: 500;
  color: var(--text-primary);
  cursor: pointer;
}

.option-item:hover {
  background-color: var(--bg-input);
  color: var(--accent);
}

.option-item.active {
  background-color: var(--accent);
  color: var(--accent-contrast);
  font-weight: 700;
}

.form-row {
  display: flex;
  gap: 0.45rem;
  margin-bottom: 0.85rem;
}

.form-row .form-group {
  flex: 1;
  margin-bottom: 0;
}

.field-section {
  padding-top: 0.7rem;
  margin-top: 0.15rem;
  border-top: 1px solid var(--border);
}

.segmented {
  display: flex;
  width: 7.5rem;
  background: color-mix(in srgb, var(--text-primary) 9%, var(--bg));
  border: none;
  border-radius: 8px;
  padding: 0.18rem;
  gap: 0.18rem;
  height: 1.75rem;
  box-sizing: border-box;
  align-items: center;
}

.segment-btn {
  flex: 1;
  background: transparent;
  border: none;
  color: var(--text-secondary);
  padding: 0.25rem 0.5rem;
  border-radius: 6px;
  font-size: 0.75rem;
  font-weight: 500;
  cursor: pointer;
  height: 100%;
  font-family: inherit;
}

.segment-btn.active {
  background: var(--accent);
  color: var(--accent-contrast);
  font-weight: 600;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  margin-top: 0.45rem;
}

.popup-root.is-adding .primary-btn,
.popup-root.is-adding .secondary-btn {
  font-size: 0.75rem;
  padding: 0.35rem 0.75rem;
}

.error-banner {
  background: var(--error-bg);
  color: var(--error-text);
  padding: 0.45rem 0.65rem;
  border-radius: 8px;
  font-size: 0.78rem;
  margin-bottom: 0.65rem;
  text-align: center;
}

.site-footer {
  padding: 0.65rem 0 0.8rem;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 0.25rem 0.75rem;
  flex-shrink: 0;
}

.footer-copy {
  font-size: 0.75rem;
  color: var(--text-muted);
}

.footer-link {
  font-size: 0.75rem;
  color: var(--text-muted);
  text-decoration: none;
  transition: color 0.2s ease, text-decoration-color 0.2s ease;
}

.footer-link:hover {
  color: var(--accent);
  text-decoration: underline;
  text-decoration-color: var(--accent);
}

.footer-divider {
  font-size: 0.75rem;
  color: var(--border);
}

@media (min-width: 321px) {
  .popup-root {
    height: auto;
    min-height: 100dvh;
    max-width: 28rem;
    margin: 0 auto;
  }
}

/* Touch screens: controls about 36-40px so a finger hits the right one */
@media (pointer: coarse) {
  .step-btn {
    width: 2.25rem;
    height: 2.25rem;
    font-size: 1rem;
  }

  .notif-dismiss,
  .page-add,
  .tab-action {
    min-width: 2.5rem;
    min-height: 2.5rem;
  }
}
</style>