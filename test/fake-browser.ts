// The parts of the extension API the background and storage use, kept in memory.
type Listener = (...args: any[]) => unknown
const event = () => {
  const listeners: Listener[] = []
  return { addListener: (l: Listener) => listeners.push(l), removeListener: () => {}, listeners }
}

export const store: Record<string, unknown> = {}
export const alarms = new Map<string, { name: string; delayInMinutes: number }>()
export const toasts: { id: string; title: string; message: string }[] = []

const clone = <T>(value: T): T => structuredClone(value)
// Storage answers later, so writes that do not wait for each other really overlap
const later = () => new Promise((resolve) => setTimeout(resolve, 0))

export default {
  storage: {
    local: {
      get: async (key: string) => (await later(), key in store ? { [key]: clone(store[key]) } : {}),
      set: async (data: Record<string, unknown>) => (await later(), void Object.assign(store, clone(data))),
      remove: async (key: string) => void delete store[key],
    },
    onChanged: event(),
  },
  alarms: {
    get: async (name: string) => alarms.get(name),
    clear: async (name: string) => alarms.delete(name),
    create: async (name: string, o: { delayInMinutes: number }) => void alarms.set(name, { name, ...o }),
    onAlarm: event(),
  },
  notifications: {
    create: async (id: string, o: { title: string; message: string }) => void toasts.push({ id, ...o }),
    clear: async () => true,
    onClicked: event(),
  },
  runtime: {
    getURL: (path: string) => path,
    onInstalled: event(),
    onStartup: event(),
    onMessage: event(),
    sendMessage: async () => ({ status: 'success' }),
  },
  tabs: { create: async () => ({}) },
}
