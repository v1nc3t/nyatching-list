import { watch, type Ref } from 'vue'
import browser from 'webextension-polyfill'

/** A storage key, the ref it fills, and a check that a saved value is still usable. */
export type PersistedField = [key: string, ref: Ref<any>, valid: (value: unknown) => boolean]

export const oneOf =
  <T>(values: readonly T[]) =>
  (value: unknown): boolean =>
    values.includes(value as T)

export const isString = (value: unknown): boolean => typeof value === 'string'

/**
 * Loads each ref's saved value, then saves the ref on every change,
 * so UI state survives closing the popup or dashboard. Resolves once loaded.
 */
export async function persistRefs(fields: PersistedField[]): Promise<void> {
  try {
    const saved = await browser.storage.local.get(fields.map(([key]) => key))
    for (const [key, ref, valid] of fields) {
      if (valid(saved[key])) ref.value = saved[key]
    }
  } catch {
    // Storage unavailable (e.g. plain browser preview): keep the defaults
  }
  for (const [key, ref] of fields) {
    watch(ref, (value) => {
      browser.storage.local.set({ [key]: value }).catch(() => {})
    })
  }
}
