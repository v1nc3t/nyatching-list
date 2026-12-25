# Nyatching List

[![Manifest V3](https://img.shields.io/badge/Manifest-MV3-blue?style=flat-square)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![Vue.js](https://img.shields.io/badge/Vue.js-3.x-4fc08d?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-Build-646cff?style=flat-square&logo=vite&logoColor=white)](https://vitejs.dev/)
[![TMDB API](https://img.shields.io/badge/API-TMDB-01b4e4?style=flat-square&logo=themoviedatabase&logoColor=white)](https://www.themoviedb.org/)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square)](https://www.gnu.org/licenses/gpl-3.0)

A browser extension to keep track of the shows, anime and movies you are watching, and know when the next episode is out.

**Website:** [v1nc3t.github.io/nyatching-list](https://v1nc3t.github.io/nyatching-list/)

<img src="./docs/img/nyatching-list-dashboard-dark.png" alt="Dashboard in dark mode" width="100%" />

<img src="./docs/img/nyatching-list-dashboard-light.png" alt="Dashboard in light mode" width="100%" />

<p>
  <img src="./docs/img/nyatching-list-popup-dark.png" alt="Popup add form with search results in dark mode" width="32%" />
  <img src="./docs/img/nyatching-list-page-dark.png" alt="Popup On this page tab with titles found on the open page" width="32%" />
  <img src="./docs/img/nyatching-list-alerts-dark.png" alt="Popup notifications tab with new episode alerts" width="32%" />
</p>

---

## Installation

| Platform | Link |
| --- | --- |
| **Chrome / Brave / Edge** | [Chrome Web Store](https://chromewebstore.google.com/detail/nyatching-list/lfclngikmpcnhmgmakapkcmlpkbgjcna) |
| **Firefox (desktop and Android)** | [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/nyatching-list/) |

Not available on iOS. Firefox and Chrome on iPhone cannot run this add-on.

---

## Features

- **Watchlist:** Save shows and movies with a status: watching, waiting, next up, completed, or dropped
- **Progress tracking:** Track season/episode for shows, and minutes watched for movies
- **Search:** Find titles with autocomplete powered by [TMDB](https://www.themoviedb.org/)
- **On this page:** Open the popup on any page (a Wikipedia article, a streaming or review site) and it suggests the titles it finds there, ready to add. The page is read only when you open the popup
- **Anime seasons:** Anime use [AniList](https://anilist.co/) seasons, so each cour or sequel is its own season. New episodes still come from TMDB. TMDB also calls an anime ended between seasons, so one only counts as over when AniList has no sequel or film on the way and the manga or novel suggests nothing is left to adapt. That last part is a guess, made for three years after the anime last aired. Anime already in your list switch over on their own and keep their progress. An anime AniList has too few episodes for keeps its TMDB seasons
- **IMDb quick add:** Open the extension on an IMDb title page to pre-fill the form
- **IMDb import:** Load the ratings or watchlist CSV you export from IMDb, pick which titles to add, and set each status or one status for a whole group. Ratings split into movies, ended shows and ongoing shows (completed by default); a watchlist splits into movies and shows (next up by default). Titles already in your list are shown but left alone
- **Dashboard:** Browse, filter, and manage your full list in a dedicated tab
- **Notifications:** Desktop alerts when a new episode or season is out
- **Dark / light theme:** Switch themes from the popup or dashboard
- **Mobile:** Works in Firefox for Android, with larger buttons on touch screens
- **Local storage:** Your list stays on your device
- **Backup:** Export your list, settings, or notification history to JSON and import it back, from the Import / Export button in the dashboard top bar. Pick titles by type and status (all, only some, or all except some), leave out fields you don't need, and choose what to import

---

## How to use

### Add something to your list

1. Click the Nyatching List icon in your browser toolbar
2. Open the add form
3. Search for a title, or type the details yourself
4. Set the status and starting progress, then save. Next up starts at 0, and changing that progress switches the title to watching.

If you are already on an IMDb title page, the form can fill itself in for you.

### Track progress

- **Shows:** Update the current season and episode from the dashboard. Reaching the last aired episode moves the show to waiting while more is to come, or to completed once it has ended. A season that has not started yet can be picked too: the show waits for its first episode
- **Movies:** Update how many minutes you have watched
- **Notify:** Turn reminders and new-episode alerts on or off

### Dashboard

Open the dashboard from the popup to:

- Search and filter by status or type
- Update progress and status
- Review notification history
- Change notification settings

### Notifications

Waiting shows with **Notify** on can send a desktop alert when TMDB has a new episode or season. A waiting show with a new episode moves to watching. With **Notify** off, this happens without an alert. A next up show sends one alert when episodes start airing, not one per episode. Watching shows and movies with **Notify** on can send a reminder after they go unchanged for the interval set in settings. At most 2 episode alerts and 2 reminders are sent to the desktop per day; further waiting shows still move to watching and are listed in the notification history. Click a toast to open your watching link, or the dashboard if none is set. Completed and dropped titles are not notified.

New episodes are checked **every time the browser starts**, then at the interval set in settings (1 hour to 1 year) while it stays open. If TMDB or AniList cannot be reached, the check is tried again within the hour. Reminders run at **12:00 PM**, or when the browser next opens if it was closed then.

In settings you can set how often to look up waiting shows on TMDB, how long before a watching reminder, or turn either off (`Never`).

---

## Privacy

- Your watchlist and settings are stored **locally** in your browser
- The extension does **not** create an account
- Title search and season checks use the public [TMDB API](https://www.themoviedb.org/)
- Anime seasons use the public [AniList API](https://anilist.co/); a show's TMDB id and its AniList ids are sent to [ARM](https://arm.haglund.dev/) to match its anime entries to TMDB seasons
- When you open the popup, the open page's title and main headings are read and searched on TMDB to suggest titles to add. Nothing is read when the popup is closed
- No personal watchlist data is uploaded to a Nyatching List server

---

## Permissions

| Permission | Why it is needed |
| --- | --- |
| `storage` | Save your watchlist and settings |
| `alarms` | Run periodic episode and season checks |
| `notifications` | Show desktop alerts for new episodes or seasons |
| `activeTab` | Read the open tab's title and headings, only when you open the popup |
| `scripting` | Run that one read in the open tab |
| `api.themoviedb.org` | Search titles and check for new seasons |
| `imdb.com` | Detect the current IMDb title page for quick add |

AniList and ARM need no permission: both allow requests from any extension.

---

## Tech stack

- Vue 3
- TypeScript
- Vite
- Manifest V3
- [webextension-polyfill](https://github.com/mozilla/webextension-polyfill)

---

## Development

Title search and season checks need a TMDB API Read Access Token. Copy the example env file and add yours from [TMDB API settings](https://www.themoviedb.org/settings/api):

```bash
cp .env.example .env
```

```bash
npm install
npm run dev          # Chrome (HMR via Vite)
npm run dev:firefox  # Firefox (build --watch)
npm test             # also runs before every build, so a release stops when one fails
```

```bash
npm run build          # Chrome + Firefox
npm run build:chrome   # → build/
npm run build:firefox  # → build-firefox/
```

- **Chrome:** run `npm run dev`, then load `build/` as an unpacked extension.
- **Firefox:** run `npm run dev:firefox`, then load `build-firefox/manifest.json` from `about:debugging`. Firefox MV3 blocks scripts from localhost, so HMR is not available. Use watch mode and click **Reload** on the temporary add-on after changes.

Local builds are named **nyatching-list (dev)** and use their own Firefox add-on ID, so they keep separate storage and can't touch the list in the store version. Removing a temporary add-on deletes the data stored under its ID, which is why a local build must never share the store ID. To test with your real list, export it from the store version and import it into the dev build. Only the release workflow builds with the store ID (`RELEASE_BUILD=true`).

### Firefox for Android

Shrinking desktop Firefox only checks layout. It does not run the Android extension host.

To test the real mobile add-on on a PC:

1. Install Android Studio, create a phone emulator (AVD), and start it.
2. Install Firefox (or Nightly) in the emulator.
3. Install `adb` if it is not on your PATH (`sudo apt install adb` on Debian/Kali, or use `Android/Sdk/platform-tools/adb` from Android Studio).
4. Confirm the emulator shows up, then build and load:

```bash
adb devices
npm run build:firefox
npx web-ext run -t firefox-android --source-dir build-firefox --adb-device emulator-5554 --firefox-apk org.mozilla.firefox
```

Use the id from `adb devices` if it is not `emulator-5554`. Use `org.mozilla.fenix` for Nightly. If `web-ext` still cannot find `adb`, pass `--adb-bin /path/to/adb`.

Open the add-on from the Firefox menu under Add-ons. Inspect it from desktop Firefox at `about:debugging`.

---

## Release Process

Releases are built by the **Release** GitHub Actions workflow. It injects `VITE_TMDB_READ_TOKEN` from a repository secret of the same name. Set that secret once under **Settings → Secrets and variables → Actions**.

To cut a new release:

1. Merge your changes into `main`.
2. Open **Actions → Release → Run workflow** on `main` and pick the bump: `patch` for fixes, `minor` for new features, `major` for breaking changes.
3. The workflow bumps `package.json`, builds Chrome and Firefox, commits `chore: release vX.Y.Z`, tags it, and attaches `nyatching-chrome.zip`, `nyatching-firefox.zip` and `source-code.zip` to a GitHub release.
4. Upload the zips to the Chrome Web Store and Firefox Add-ons. Firefox also asks for `source-code.zip`.

---

## Contributing

Bug reports and pull requests are welcome. Please keep changes focused and describe what you changed and why.

---

## Credits

This product uses the TMDB API but is not endorsed or certified by TMDB.

Movie and TV metadata and posters come from [The Movie Database (TMDB)](https://www.themoviedb.org/).

Anime seasons come from [AniList](https://anilist.co/). TMDB to AniList id mapping comes from [ARM](https://github.com/BeeeQueue/arm-server).

---

## Support

- GitHub: [v1nc3t/nyatching-list](https://github.com/v1nc3t/nyatching-list)
- Support the developer: [ko-fi.com/v1nc3t](https://ko-fi.com/v1nc3t)

---

## License

GNU General Public License v3.0 (GPL-3.0-only). You can use, change and share this code; if you share a modified version, it must be released under the same license with its source. See [LICENSE](LICENSE).
