<script setup lang="ts">
import { ref, onMounted, computed, onUnmounted } from 'vue'
import { AppSettings } from '../types'
import { getSettings, saveSettings } from '../storage'
import { notifySettingsUpdated } from '../background/alarm-schedule'

const emit = defineEmits<{
  (e: 'close'): void
}>()

const isSaving = ref(false)
type SettingKey = 'episode' | 'reminder'

const openMenu = ref<SettingKey | null>(null)
const helpFor = ref<SettingKey | null>(null)

type HelpSection = { heading: string; points: string[] }

const helpContent: Record<SettingKey, { title: string; sections: HelpSection[] }> = {
  episode: {
    title: 'New episodes',
    sections: [
      {
        heading: 'Where the dates come from',
        points: [
          'Air dates come from TMDB (The Movie Database), a community-edited catalogue. Only shows linked to TMDB are checked.',
          'If TMDB has a date wrong or missing, the check is wrong too. A fix on TMDB reaches the extension at the next check.',
          'Anime come from AniList instead. Each cour or sequel there is its own season, so season numbers can differ from TMDB.',
        ],
      },
      {
        heading: 'When it checks',
        points: [
          'Every time the browser starts, then once per chosen interval while it stays open.',
          'If TMDB or AniList cannot be reached, it tries again within the hour.',
          'An episode counts as out once its air date is today or earlier on your calendar.',
        ],
      },
      {
        heading: 'What it does',
        points: [
          'Waiting: when the next episode or season is out, the show moves to Watching. This happens even with Notify off; with Notify on you also get a notification.',
          'Next up: with Notify on, one notification when the show starts airing. It stays in Next up.',
          'At most 2 desktop notifications for new episodes a day. Other waiting shows still move to Watching and are listed under notifications; other next up shows notify at a later check.',
        ],
      },
      {
        heading: 'Airing and your region',
        points: [
          'TMDB keeps one air date per episode: the first broadcast, usually in the country the show comes from. The date is not adjusted for your country.',
          'If a season airs in the US in March but reaches Italy in June, you are notified in March, and a waiting show moves to Watching then.',
          'Dubs, regional streaming releases and later broadcasts in other countries are not known.',
          'Only the date counts, not the hour. A show that airs late in the evening in the US is usually counted on the next day in Europe, which is when it is available there.',
        ],
      },
    ],
  },
  reminder: {
    title: 'Reminders',
    sections: [
      {
        heading: 'What it does',
        points: [
          'Reminds you about Watching titles (shows and movies) with Notify on that you have not updated for the chosen time.',
          'Any progress update resets the timer. Without one, the reminder comes again after every interval.',
        ],
      },
      {
        heading: 'When it checks',
        points: [
          'Every day at 12:00 your local time. If the browser was closed then, it checks when the browser opens again.',
          'At most 2 reminders a day, the titles left alone longest first.',
        ],
      },
      {
        heading: 'Airing and your region',
        points: [
          'Reminders do not use air dates or TMDB. They only count the time since your last update, so your region does not change them.',
        ],
      },
    ],
  },
}

const settings = ref<AppSettings>({
  newSeasonCheckIntervalHours: 24,
  reminderIntervalHours: 168,
})

const intervalOptions = [
  { label: 'Never', value: -1 },
  { label: '1 Day', value: 24 },
  { label: '2 Days', value: 48 },
  { label: '1 Week', value: 168 },
  { label: '2 Weeks', value: 336 },
  { label: '1 Month', value: 720 },
  { label: '2 Months', value: 1440 },
  { label: '6 Months', value: 4320 },
  { label: '1 Year', value: 8760 },
]

// Reminders run once a day, so hours only make sense for episode checks
const episodeIntervalOptions = [
  intervalOptions[0],
  { label: '1 Hour', value: 1 },
  { label: '6 Hours', value: 6 },
  { label: '12 Hours', value: 12 },
  ...intervalOptions.slice(1),
]

const intervalLabel = (value: number) =>
  episodeIntervalOptions.find((opt) => opt.value === value)?.label ?? 'Select interval'

const settingFields = computed(() => [
  {
    key: 'episode' as SettingKey,
    label: 'New episodes',
    hint: 'Checked when the browser starts, then at this interval. A waiting show with a new episode / season moves to watching, and notifies if Notify is on. A next up show notifies once when it starts airing. Never turns this off.',
    options: episodeIntervalOptions,
    value: settings.value.newSeasonCheckIntervalHours,
  },
  {
    key: 'reminder' as SettingKey,
    label: 'Reminders',
    hint: 'Notifies when the set time passes since you updated a watching title.',
    options: intervalOptions,
    value: settings.value.reminderIntervalHours,
  },
])

const handleClickOutside = (event: MouseEvent) => {
  if (!(event.target as HTMLElement).closest('.select')) openMenu.value = null
}

onMounted(async () => {
  document.addEventListener('click', handleClickOutside)
  settings.value = await getSettings()
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
})

const selectInterval = (key: SettingKey, val: number) => {
  if (key === 'episode') settings.value.newSeasonCheckIntervalHours = val
  else settings.value.reminderIntervalHours = val
  openMenu.value = null
}

// ---------- Save ----------

const handleSave = async () => {
  isSaving.value = true
  try {
    // Only what this page edits: a check may have run since it opened
    const { newSeasonCheckIntervalHours, reminderIntervalHours } = settings.value
    const saved = await saveSettings({ newSeasonCheckIntervalHours, reminderIntervalHours })
    await notifySettingsUpdated(saved)
    emit('close')
  } catch (error) {
    console.error('[Nyatching List] Failed to save settings:', error)
  } finally {
    isSaving.value = false
  }
}
</script>

<template>
  <div class="modal-overlay" @click.self="emit('close')">
    <div class="modal-card">
      <div class="modal-header">
        <h4>Settings</h4>
        <button type="button" class="close-btn" aria-label="Close settings" @click="emit('close')">✕</button>
      </div>

      <div class="modal-body">
        <div v-for="field in settingFields" :key="field.key" class="form-group">
          <div class="label-row">
            <label>{{ field.label }}</label>
            <button
              type="button"
              class="help-btn"
              :aria-label="`About ${field.label}`"
              title="How this works"
              @click="helpFor = field.key"
            >
              ?
            </button>
          </div>
          <p class="form-hint">{{ field.hint }}</p>
          <div class="select" :class="{ 'is-open': openMenu === field.key }">
            <div class="selected" @click.stop="openMenu = openMenu === field.key ? null : field.key">
              <span>{{ intervalLabel(field.value) }}</span>
              <svg xmlns="http://www.w3.org/2000/svg" height="1em" viewBox="0 0 512 512" class="arrow">
                <path d="M233.4 406.6c12.5 12.5 32.8 12.5 45.3 0l192-192c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L256 338.7 86.6 169.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3l192 192z"></path>
              </svg>
            </div>
            <div v-show="openMenu === field.key" class="options">
              <label
                v-for="opt in field.options"
                :key="opt.value"
                class="option-item"
                :class="{ active: field.value === opt.value }"
                @click="selectInterval(field.key, opt.value)"
              >
                {{ opt.label }}
              </label>
            </div>
          </div>
        </div>
      </div>

      <div class="modal-actions">
        <button type="button" class="secondary-btn" @click="emit('close')">Cancel</button>
        <button type="button" class="primary-btn" :disabled="isSaving" @click="handleSave">
          {{ isSaving ? 'Saving...' : 'Save' }}
        </button>
      </div>
    </div>

    <div v-if="helpFor" class="modal-overlay help-overlay" @click.self="helpFor = null">
      <div class="modal-card help-card" role="dialog" aria-modal="true" :aria-label="helpContent[helpFor].title">
        <div class="modal-header">
          <h4>{{ helpContent[helpFor].title }}</h4>
          <button type="button" class="close-btn" aria-label="Close help" @click="helpFor = null">✕</button>
        </div>
        <div class="help-body">
          <section v-for="section in helpContent[helpFor].sections" :key="section.heading">
            <h5>{{ section.heading }}</h5>
            <ul>
              <li v-for="point in section.points" :key="point">{{ point }}</li>
            </ul>
          </section>
        </div>
        <div class="modal-actions">
          <button type="button" class="primary-btn" @click="helpFor = null">Got it</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: none;
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
}

.modal-card {
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 1.25rem 1.4rem;
  width: 380px;
  max-width: calc(100vw - 2rem);
  max-height: calc(100vh - 2rem);
  overflow-y: auto;
  box-sizing: border-box;
  color: var(--text-primary);
  box-shadow: 0 8px 24px var(--shadow);
}

.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 1.2rem;
}

.modal-header h4 {
  margin: 0;
  font-size: 1.15rem;
  font-weight: 700;
  color: var(--accent);
}

.close-btn {
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: 1.1rem;
  cursor: pointer;
  padding: 0.2rem;
  line-height: 1;
  border-radius: 4px;
  transition: color 0.15s ease;
}

.close-btn:hover {
  color: var(--text-primary);
}

.modal-body {
  display: flex;
  flex-direction: column;
  gap: 1.1rem;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}

.form-group label {
  font-size: 0.8rem;
  color: var(--text-secondary);
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.help-btn {
  width: 1.3rem;
  height: 1.3rem;
  padding: 0;
  flex-shrink: 0;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  font-size: 0.75rem;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.help-btn:hover,
.help-btn:focus-visible {
  color: var(--accent);
  border-color: var(--accent);
}

.help-overlay {
  z-index: 210;
}

.help-card {
  width: 440px;
}

.help-body {
  display: flex;
  flex-direction: column;
  gap: 0.9rem;
}

.help-body h5 {
  margin: 0 0 0.35rem;
  font-size: 0.8rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-secondary);
}

.help-body ul {
  margin: 0;
  padding-left: 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.help-body li {
  font-size: 0.82rem;
  line-height: 1.4;
  color: var(--text-primary);
}

.form-hint {
  margin: 0;
  font-size: 0.75rem;
  line-height: 1.35;
  color: var(--text-muted);
  font-weight: 500;
  text-transform: none;
  letter-spacing: 0;
}

.select {
  position: relative;
  color: var(--text-primary);
  width: 100%;
  user-select: none;
}

.selected {
  background-color: transparent;
  border: none;
  border-bottom: 1px solid var(--border);
  padding: 0.55rem 0;
  border-radius: 8px;
  font-size: 0.9rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  transition: border-color 0.2s ease;
}

.select.is-open .selected,
.selected:hover {
  border-color: var(--accent);
}

.arrow {
  height: 10px;
  width: 14px;
  transform: rotate(-90deg);
  fill: var(--text-primary);
  transition: transform 200ms ease;
}

.select.is-open .arrow {
  transform: rotate(0deg);
}

.options {
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  padding: 0.35rem;
  background-color: var(--bg-card);
  border: 1px solid var(--border);
  box-shadow: 0 6px 18px var(--shadow);
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  z-index: 100;
  max-height: 180px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--border) transparent;
}

.options::-webkit-scrollbar {
  width: 6px;
}

.options::-webkit-scrollbar-thumb {
  background: var(--border);
  border-radius: 4px;
}

.option-item {
  border-radius: 6px;
  padding: 0.5rem 0.75rem;
  transition: background-color 150ms ease, color 150ms ease;
  font-size: 0.88rem;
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

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.65rem;
  margin-top: 1.4rem;
}

.primary-btn,
.secondary-btn {
  font-size: 0.88rem;
  font-weight: 600;
  padding: 0.55rem 1.1rem;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
}

.primary-btn {
  background-color: var(--accent);
  color: var(--accent-contrast);
  border: none;
}

.primary-btn:hover {
  background-color: var(--accent-hover);
  border-color: var(--accent-hover);
}

.primary-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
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

.primary-btn:active,
.secondary-btn:active {
  transform: scale(0.98);
}
</style>
