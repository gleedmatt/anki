# Flashcards

A small, mobile-friendly, Anki-style spaced repetition app. Plain HTML/CSS/JS, no build step, hosted for free on GitHub Pages. Installable on your phone's home screen and works offline.

## Features

- Decks, cards with front/back (line breaks kept), optional auto-reversed cards
- Two-answer reviews like Mochi: **got it** or **didn't know**. Swipe right/left on a phone, or use the buttons, which show the next interval
- Spaced repetition tuned for pass/fail: new cards go 1m → 10m → 1d; "got it" multiplies the interval (×2.5, less for cards you often miss); "didn't know" brings the card back in 10m, again tomorrow, then at half its old interval. The day rolls over at 4am
- **Practice mode** (deck page → Practice, or "Keep practising" when you're done for the day): extra rounds of 20 cards you've already studied, weakest first. Misses come back a few cards later. Practice never changes when cards are next due
- Stats page: streak, recall rate, answers per day, 14-day forecast, most-forgotten cards
- New-cards-per-day limit, undo, search and edit cards
- Import from Anki ("Notes in Plain Text") or any tab/semicolon/comma separated list; export back in an Anki-importable format
- Sync between devices through a secret GitHub gist (optional); full JSON backup and restore
- Keyboard on desktop: `Space` show answer, `→`/`2` got it, `←`/`1` didn't know, `U` / `Ctrl+Z` undo

## Run locally

```sh
npx serve .            # or: python -m http.server 8000
```

Then open http://localhost:3000 (or :8000). Opening `index.html` straight from disk mostly works too, but the offline service worker needs http(s).

## Deploy to GitHub Pages

1. Create a new repo on GitHub (e.g. `flashcards`). On a free account it must be **public**. That's fine: your cards are never stored in the repo.
2. Push these files to the `main` branch:
   ```sh
   git init && git add . && git commit -m "Flashcards app"
   git branch -M main
   git remote add origin https://github.com/<you>/flashcards.git
   git push -u origin main
   ```
3. In the repo: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, branch `main`, folder `/ (root)`. Save.
4. After a minute it's live at `https://<you>.github.io/flashcards/`.
5. On your phone, open that URL and **Add to Home Screen** (Safari share menu / Chrome ⋮ menu).

When you push updates, an installed app picks them up the next time it's opened online. If you ever see a stale version, bump `CACHE` in `sw.js`.

## Sync between phone and PC

Each browser keeps its own copy of your cards (localStorage). To share them:

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
   Under **Account permissions** set **Gists: Read and write**. No repository access is needed. (A classic token with only the `gist` scope also works.)
2. In the app: **⚙︎ Settings → Sync**. Paste the token and press **Save & sync**. Do this on every device.
   The first device creates a secret gist called `flashcards-data.json`. The other devices find it automatically.

The app syncs when it opens, when you leave the study screen or finish a session, when you switch away from it, every 5 minutes at most during a long session, 30 seconds after other edits, and whenever you tap the sync status in the top bar. It only writes to the gist when something actually changed. Every gist update counts towards GitHub's limit on writes (roughly 80 per minute and 500 per hour). If GitHub asks it to slow down, it pauses syncing for as long as asked. Your changes stay on the device and go up afterwards. Changes merge per card; if the same card changed on two devices before they synced, the newer change wins.

The token only lives in that browser's storage. Anyone with access to the device's browser could read it, so use a fine-grained token limited to gists and give it an expiry.

## Files

| File | What it is |
|---|---|
| `index.html` | App shell |
| `app.js` | Everything: storage, scheduler, views, import/export, gist sync |
| `styles.css` | Mobile-first styles, automatic dark mode |
| `sw.js` | Service worker for offline use |
| `manifest.webmanifest`, `icons/` | Home-screen install |
| `.nojekyll` | Tells GitHub Pages to serve files as-is |
