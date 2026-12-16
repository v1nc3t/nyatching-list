import { defineManifest } from '@crxjs/vite-plugin'
import packageData from '../package.json' with { type: 'json' }

const isFirefox = process.env.TARGET_BROWSER === 'firefox'

// Only the release workflow builds with the store add-on id. Local builds get their own id
// and storage: removing a temporary add-on in about:debugging deletes the stored data of
// whatever id it used, so a local build must never share the store copy's id.
const isRelease = process.env.RELEASE_BUILD === 'true'

export default defineManifest({
  name: isRelease ? packageData.name : `${packageData.name} (dev)`,
  description: packageData.description,
  version: packageData.version,
  homepage_url: 'https://github.com/v1nc3t/nyatching-list',
  manifest_version: 3,
  icons: {
    16: 'img/logo-16.png',
    32: 'img/logo-32.png',
    48: 'img/logo-48.png',
    128: 'img/logo-128.png',
  },
  action: {
    default_popup: 'src/popup/popup.html',
    default_icon: 'img/logo-128.png',
  },
  background: isFirefox
    ? {
        scripts: ['src/background/background.ts'],
        type: 'module',
      }
    : {
        service_worker: 'src/background/background.ts',
        type: 'module',
      },
  web_accessible_resources: [
    {
      resources: ['img/logo-16.png', 'img/logo-32.png', 'img/logo-48.png', 'img/logo-128.png'],
      matches: ['https://www.imdb.com/*'],
    },
  ],
  options_ui: {
    page: 'src/dashboard/dashboard.html',
    open_in_tab: true,
  },
  // activeTab + scripting read the open page's headings when the popup opens. Neither adds an install warning.
  permissions: ['storage', 'alarms', 'notifications', 'activeTab', 'scripting'],
  host_permissions: [
    'https://api.themoviedb.org/3/*',
    'https://www.imdb.com/*',
  ],
  ...(isFirefox && {
    browser_specific_settings: {
      gecko: {
        id: isRelease ? 'nyatching-list@v1nc3t.github.io' : 'nyatching-list-dev@v1nc3t.github.io',
        strict_min_version: '112.0',
        data_collection_permissions: {
          required: ['none'],
        },
      },
      // CRXJS types omit gecko_android; it is valid Firefox and kept at runtime.
      gecko_android: {
        strict_min_version: '113.0',
      },
    } as {
      gecko: {
        id: string
        strict_min_version: string
        data_collection_permissions: { required: ['none'] }
      }
    },
  }),
})