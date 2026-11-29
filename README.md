# Teleglass

Telegram on Even G2 glasses: new message → context → reply options from an LLM →
pick with a gesture → confirm → send. One WebView serves both surfaces: the
phone (login and settings) and the glasses (a render target driven by Even Hub
containers).

## What it is

Notifications on glasses stop at "read". Replying means finding the phone,
unlocking it, opening the chat. Teleglass closes that loop: the message appears on
the glasses with its context, an LLM offers one or two options that differ by
intent (agree, decline with another time, ask back), a tap sends one. When typing
is wrong for the moment, hold and speak — the answer goes as a voice note.

- **A real Telegram client, not a bot.** The backend speaks MTProto (`teleproto`),
  so it sees the same chats, unread counts and history a person does; any account
  works, not only bots.
- **Any OpenAI-compatible model.** The model list and vision support come from the
  provider's own `/models`; the request dialect (thinking / JSON mode / token cap)
  is three env variables. DeepSeek Flash is the default.
- **Calendar-aware answers.** A question about time gets the week's busy slots and
  the titles of that window, so an option reads "I have a class at 12, let's do
  15:30", not "busy". A meeting named in a reply becomes a Google Calendar event
  in two taps.
- **Photos as context, privacy by default.** A vision model puts a one-line
  description on CHAT ("Photo of a sheet that says GRADIENT-57") with the author's
  caption under it; holding opens the picture itself, converted to the display's
  4-bit grey. Spoilers and view-once photos are never downloaded and never sent to
  a model.
- **Local by default.** Sessions and keys are encrypted at rest, speech is
  recognised by a whisper server on the same machine, the prompt carries message
  text and an in/out mark — no names, titles or phone numbers.

Tracks: **Messaging & News** (primary) and **AI Assistants & Work** (calendar and
reply drafting).

## What existed before the hackathon

Nothing. The first commit in this repository is `8ba0037`, 24 November 2026 —
the project was written from scratch during the hackathon window. No part of the
application, the backend, the prompt, the Telegram layer or the glasses UI
existed before it; the only third-party code is in `node_modules` (Even Hub SDK,
`teleproto`, React and the build tooling), and the only borrowed design is the
official Even Hub container model, which the SDK documents.

Groups are listed and selectable in the chat picker, but a message from a group
carries no author yet: the contract has no sender field. Sender names, group
threads and per-sender context are the next step, not a hidden feature.

## Run

```bash
npm install
npm run dev            # phone WebView (393 px mockup, fills the viewport)
npm run dev            # + ?dev=1: glasses preview and gesture buttons
npm run build          # dictionaries + types + bundle
npm run simulate       # Even Hub simulator with automation API on :9898
                       # (the dev server must already run on :5173)
npm run qr             # QR for the phone app (Local Testing on hardware)
npm run pack           # .ehpk with the SDK floor pinned (--sdk-ver)
```

On hardware the phone cannot reach `localhost`, so pin the HMR host to the
laptop's LAN address (docs `03-test/03-local-testing.md`):

```bash
HMR_HOST=192.168.1.10 npm run dev
```

Inside Even App the phone shows `PhoneApp`; the glasses show the containers. The
`?dev=1` page is the browser remote: the same buttons drive the same logic as the
gestures on the temple, plus the 576×288 preview.

## Release notes

**v0.8.3 — where it is free.** The second call no longer leaves the model to
guess: it gets `Free from 15:35` (the first 15-minute gap of the week at or after
the window) or `No free time this week`, and the system prompt allows an
alternative only from that line. A 14-minute gap is not a slot. A window past
the 7-day cache, up to 60 days ahead, is asked for by its own day instead of
being dropped.

Options are answers, not promises: on a time question the first wave offers a yes
and a no with another time, never «I'll check my calendar». The calendar wave
**replaces** the set instead of appending — «yes, 12 is fine» is wrong once the
calendar says the person has a class at 12 — and an empty second answer leaves the
first options untouched. Options must differ by intent (agree, decline with
another time, ask), not by wording.

**v0.8.2 — a meeting from a reply.** When the first answer names a time window
(`calendar: {from,to}`), REPLY gets a `Create event` row: tap → `CREATE EVENT?`
with the chat and the window → `POST /google/event` inserts it into the primary
Google Calendar and the glasses say `EVENT CREATED`. The time is never parsed
from the option text; the event carries no attendees; the same message and
window are one event (`iCalUID`), so a second tap returns the existing one.

**v0.8.1 - the Google block in T3.** Settings shows the grant (`Подключено · до
05.12` / `Не подключено` / `Нужно разрешить заново`), hands out the consent link as
text with `Копировать` (Google's sign-in does not work inside the Even WebView),
and can revoke it. The status is re-asked on open and when the window regains
focus. Reconnecting is the only way to refresh the 7-day Testing token.

**v0.8 - the calendar as context.** With Google Calendar connected, a
conversation about time is answered with the week's busy slots in the prompt:
the first options stay calendar-free, a second call replaces them with a set that
uses
the free time and the names of the events in that window ("I have a class"), so
the answer is "I'm busy with my class", not "busy". An event marked private
travels as its time only. Voice from v0.7 is unchanged.

**v0.7 — voice.** The glasses microphone records, whisper.cpp on our backend
turns the recording into text, and the text goes out through `SEND?` like a typed
reply. The same recording can go out as a Telegram voice note (swipe ↑ on
`HEARD`), and an incoming voice message opens as its transcript. Recognition is
local: no audio leaves the machine, and one voice message is recognized once.
The phone microphone is not used at all.

What is real in this version:

- the glasses list is live: unread dialogs from Telegram with their real texts
  and times, `1/N` pages through the unread messages of a chat, and the list
  refreshes on start and when the WebView comes back to the foreground;
- a recording made on the glasses is recognized by whisper.cpp (16 kHz PCM →
  WAV → `/stt`), `HEARD` shows the text, and a tap sends it through `SEND?`;
- an incoming voice message is transcribed in the background as soon as it appears
  in the feed, three at a time (Telegram download → ffmpeg → whisper) and cached
  in SQLite by `chatId + messageId`;
- swipe ↑ on `HEARD` uploads the same recording as a voice note: PCM → ffmpeg →
  Ogg Opus 48 kHz mono ~24 kbps → `messages.sendMedia` with the voice attribute;
  the temp file is removed after the upload, and the note has its own stable
  `random_id` — the text one would be deduplicated by Telegram into the text
  message sent from the same pair;
- the reply options screen opens at once: `Say it (text)` and `Say it (voice
  message)` are available before the model answers, the options are appended as
  they arrive (with a disabled `thinking…` row while the first wave is in
  flight), and `Just read` stays at the bottom; five rows live in the native
  4-row list and scroll;
- phone sign-in (number + code + 2FA), disconnect and delete-all run against
  the backend; the session and the keys stay there, the WebView holds only a
  bearer token;
- the backend speaks MTProto through `teleproto`: `GET /chats`,
  `GET /chats/:id/messages`, `POST /chats/:id/send`, `POST /chats/:id/read`,
  `POST /chats/:id/voice`, sessions in SQLite under `backend/data/`;
- a reply picked on the glasses is sent for real: `SENT` shows the send time and
  the chat, a retry reuses `random_id` so it cannot become a second message, and a
  refusal is an honest `OFFLINE` with a retry, never a fake receipt;
- read marks are server-side too: a reply or `SKIP?` marks up to that message in
  Telegram, a `QUICK REPLY` marks the whole chat, and opening a chat marks
  nothing; a failed mark comes back on the glasses instead of hiding an unread;
- the LLM speaks an OpenAI-compatible API configured by `.env`: one or two reply
  options and a summary for the message being answered, in the language of that
  message, with the tone from T3, cached for 24 hours; a failure is an honest
  empty list under the actions, never invented text;
- with Google Calendar connected (OAuth through the backend), a conversation
  about time gets a second, calendar-aware wave: the week's busy slots, rendered
  in Moscow time, are added to the same prompt and may add one more option; a
  Google failure is `busy: null` and no guess, never "free";
- the full glasses UI from v0.1 (20 screens, gestures, native scrolling,
  microphone level) and its measured 27/40 px geometry;
- one state for both surfaces: `Save` in `Chats` filters the glasses list, the
  quick reply and the language reach the glasses immediately, a disconnect
  sends the glasses back to `Connect Telegram on your phone.`;
- persistence in `localStorage` (survives the Android WebView being killed);
  the API facade switches to the real backend as soon as it answers, and a
  saved link keeps the real API even when the backend is down.

## Architecture

```text
src/state/   pure glasses logic: types, reducer, mock data, text layout
src/view/    pure screen assembly: (state, dictionary) → containers
src/even/    bridge: adapter (glasses SDK or browser) + page (orchestrator)
src/api/     backend contract: client (HTTP) + demo, one facade with a health probe
src/store/   phone settings, persisted in localStorage
src/phone/   React phone surface: auth, chats, agent, settings, shared controls
src/dev/     the ?dev=1 glasses panel
src/i18n/    en/ru dictionary on i18next + react-i18next
```

- The logic knows nothing about the SDK: `reduce(state, event) → state`,
  `buildView(state, t) → containers`. Both are pure and testable without hardware.
- The same set of containers → `textContainerUpgrade` (no flicker);
  layout or list changes → `rebuildPageContainer`. `menuObject` is passed on
  every rebuild.
- Exactly one container with `isEventCapture: 1` per screen.
- A double tap on the root page calls `shutDownPageContainer(1)` —
  the system exit dialog (an Even Hub QA requirement).
- Every page is checked with the SDK's own `validateEvenHubPageContainer` before
  it is sent; menu items go through `isValidMenuItemID` / `isMenuNameWithinLimit`.
- If `createStartUpPageContainer` reports `invalid` (a page from a previous
  WebView session is still on the host), the same payload is sent as
  `rebuildPageContainer`.
- Line breaks and truncation use `@evenrealities/pretext` — the official pixel
  measurement of the firmware font. Fitting text to a fixed-height body is by
  pixels: 50 wide glyphs are 800 px, not 536. Character and byte budgets are used
  only where the platform itself caps them: 1000 characters per text container,
  63 UTF-8 bytes and 64 characters per list item.
- UI strings live in the dictionary only, and the dictionary runs on i18next:
  React screens read it through `useT()` (`react-i18next`), the glasses page
  through `makeT(lang)` (`getFixedT`, so a redraw cannot pick a language the
  phone has not applied). `{name}` is an argument, `{count}` drives the plural
  forms stored as `key_one` / `key_few` / `key_many` / `key_other`. en/ru base-key
  parity, plural categories per language, argument parity and per-key pixel
  budgets are checked by `scripts/check-i18n.mjs` (also with `pretext`) and by
  the library itself, wired into `npm run build`. Phone labels have their own
  rule: the glasses font metrics do not describe FK Grotesk Neue (its files are
  not in the repository), so a phone button is limited to 24 characters and long
  sentences are allowed to wrap.
- The glasses language is stored with `setLocalStorage` / `getLocalStorage`;
  phone settings live in `localStorage`. They are reconciled on boot, and the
  phone copy is the user's choice.

## Phone screens

`ux-webview.md` is the spec, `POLISH.md` lists what was already wrong in the
mockup. The implementation follows the spec, except where `POLISH.md` says the
mockup is a defect: the code step has a heading, the landing is one centred block
instead of a button near the top, and selected chat rows have a gap between them.

| Screen | States |
| --- | --- |
| A1 sign-in | landing, number (masked), code + resend countdown, 2FA password, link waiting + 30 s countdown, link expired, busy/connecting, five errors |
| T1 Chats | loading skeletons, empty, error + Retry, none selected, N selected, search, “select all unread” |
| T2 Agent | honest empty state, no input and no date promises |
| T3 Settings | quick reply (120 chars), tone, language, LLM (API key sent to the backend, model picker), Google Calendar (status, consent link as text with copy, disconnect), status with words next to the dots, disconnect and delete-all sheets |

## Backend API

The WebView never talks to Telegram. The backend owns MTProto (teleproto), the
Telegram session and the LLM keys. The contract is `src/api/types.ts`; the HTTP
implementation is `src/api/client.ts`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | `{ backend, llm, checkedAt }`; also the probe that decides demo mode |
| `GET` | `/api/auth` | current step: idle / code / password / link / connected |
| `POST` | `/api/auth/phone` | `{ phone }` → code step, sets `resendAt` |
| `POST` | `/api/auth/code` | `{ phone, code }` → password or connected |
| `POST` | `/api/auth/password` | `{ password }` → connected |
| `POST` | `/api/auth/link` | fresh one-time link `{ step, url, expiresAt }` |
| `GET` | `/api/auth/link` | `pending` / `connected` / `expired` |
| `POST` | `/api/auth/logout` | drop the Telegram session |
| `DELETE` | `/api/data` | remove the session and stored data |
| `GET` | `/api/chats` | `[{ id, title, preview, unread }]` for T1 and the glasses feed |
| `GET` | `/api/chats/wait?version=<n>` | long-poll for the feed: held up to 25 s until Telegram reports a change, answers `{ changed, version }`; the version is a counter the caller sends back, never a clock; the list itself comes from `/api/chats`; a second concurrent wait on the same session answers at once, and a closed socket releases the hold |
| `GET` | `/api/chats/:id/messages` | last messages of one dialog, oldest first: `[{ id, at, text, out, media?, voice? }]`; `voice: true` marks a voice note to transcribe |
| `POST` | `/api/chats/:id/send` | `{ messageId, text }` → `{ id, at }`; `random_id` comes from the pair, so a retry does not duplicate; a refusal is 502 `{ error: "send" }` |
| `POST` | `/api/chats/:id/voice` | `{ messageId, audio }` (base64 PCM) → `{ id, at }`, a voice note; its own stable `random_id` from the pair (the text one collides); a refusal is 502 `{ error: "send" }` |
| `POST` | `/api/chats/:id/messages/:messageId/transcribe` | transcript of an incoming voice message, cached by chat + message: `{ text }` |
| `POST` | `/api/stt` | `{ audio, format: "pcm" \| "wav" }` → `{ text, durationMs }`; a dead whisper, an empty transcript or no model is 502 `{ error: "stt" }` |
| `POST` | `/api/chats/:id/read` | `{ messageId }` marks one message (and older) read, `{}` marks the chat; both 204 and idempotent |
| `PUT` | `/api/settings` | mirror `{ lang, quickReply, tone, selectedChats, llmModel }` for the LLM |
| `POST` | `/api/llm/key` | `{ apiKey }` — the backend stores the key; the WebView never keeps it |
| `POST` | `/api/llm/replies` | `{ chatId, messageId }` → `{ summary, replies: [1..2], calendar: { from, to } \| null }`; a failure is 502 `{ error: "llm" }`, one request in flight per chat and 20 a minute per session is 429 `{ error: "llm" }` |
| `POST` | `/api/llm/replies/calendar` | the second, calendar-aware wave: `{ chatId, messageId }` → `{ replies: [0..2] }`; `[]` means the busy data changed nothing and the first options stay, the page replaces the set otherwise; no Google, no claim or a window past 60 days is an empty list, never an error |
| `GET` | `/api/llm/models` | `{ models: [{ id, label }], current }` for the T3 picker |
| `GET` | `/api/google/start` | `302` to Google's consent page; the one-time `state` lasts 30 minutes and is bound to the session. The WebView (which sends `Accept: application/json`) gets `{ url }` instead: a browser tab cannot carry our bearer header |
| `GET` | `/api/google/callback` | the browser lands here with the code; stores the refresh token AES-GCM-encrypted and answers an HTML «Готово» page. No bearer |
| `GET` | `/api/google/status` | `{ connected, expiresAt, scopes, needsAuth? }`, never a token |
| `GET` | `/api/google/freebusy?from&to` | `{ busy: [{ from, to }] \| null }` for the week; `null` means "Google did not answer" |
| `POST` | `/api/google/event` | `{ chatId, messageId, title, from, to }` → `{ id, htmlLink }`; inserted into `primary`, no attendees, the same pair and start is one event (`iCalUID`), so a retry returns the existing one |
| `DELETE` | `/api/google` | revoke at Google and drop the stored refresh token |

The session token comes back as `token` and is kept in `localStorage` under
`teleglass.token`; it goes to our backend only, never to Telegram. Errors are
`{ "error": "wrongCode" | "expiredCode" | "tooMany" | "wrongPassword" | "send" | "stt" | ... }`.

The LLM API key is one-way: it goes to the backend through `/api/llm/key`, the
field is cleared immediately, and nothing about the key lands in `localStorage`.
The backend keeps it AES-256-GCM-encrypted (the same key as the Telegram
session) and never returns it. A key saved from T3 wins over `LLM_API_KEY` in
`app/.env`; without either, `/api/health` says `llm: "off"` and no request is
made. The provider, the default model and an optional model list come from
`.env`:

```
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=...
LLM_MODEL=deepseek-flash
LLM_MODELS=deepseek-flash,deepseek-v4-pro
```

The body is not DeepSeek-only any more. Three variables describe the endpoint's
dialect; their defaults are DeepSeek's and send exactly the same request as
before, so a `.env` written for DeepSeek needs none of them:

```
# deepseek (default) | none
LLM_THINKING=deepseek
# json (default) | none
LLM_JSON_MODE=json
# max_tokens (default) | max_completion_tokens
LLM_TOKENS_FIELD=max_tokens
```

- `LLM_THINKING` — `deepseek` (default) sends `thinking: {"type":"disabled"}`,
  a DeepSeek field; `none` leaves it out for a stricter gateway that answers
  `400` to unknown keys;
- `LLM_JSON_MODE` — `json` (default) sends
  `response_format: {"type":"json_object"}`; `none` leaves it out, and the
  answer is parsed and validated the same way;
- `LLM_TOKENS_FIELD` — `max_tokens` (default) or `max_completion_tokens`, the
  field the newer OpenAI models expect for the same 400-token cap.

An empty or unknown value falls back to the default. On start the backend logs
one `llm.dialect` line with these three and the model source, so the mode the
process came up in is visible without a failed request.

`LLM_MODELS` empty means autoload: the backend asks the endpoint's
`GET {LLM_BASE_URL}/models` (four-second timeout, cached ten minutes) and offers
what it finds; both `{data:[{id}]}` (OpenAI) and `{models:[{id}]}` are read.
`LLM_MODEL`, when set, stays first in the list. If the provider does not answer,
the list is empty, and `/api/llm/models` also says `[]` — the phone keeps its
own fallback. `LLM_MODEL` is optional: with an empty `LLM_MODELS` the model the
phone picked from the discovered list is the one that answers, and a request
made before anything was picked is refused (`502 llm`) instead of being sent
without a model. `/api/health` stays `off` only while no model is known at all
(no `LLM_MODEL`, nothing discovered, nothing chosen yet). Which models see
pictures is not probed (a probe costs money and can lie): an explicit
`LLM_VISION_MODELS` wins, then the provider's own `input_modalities` from
`GET /models` (`"image"` present — it sees), and the table in
`backend/src/llm/vision.ts` is the fallback for providers that say nothing.

Google Calendar needs its own OAuth client, also in `app/.env`:

```
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=http://localhost:8787/google/callback
```

The redirect URI must be the one registered in Google Cloud; the refresh token
is stored encrypted and never returned. Any of the three missing turns the
calendar block off — the glasses keep working without it.

Three scopes are asked for: `calendar.freebusy` (busy slots only),
`calendar.calendarlist.readonly` (the list of calendars — without it Google
answers `403`, measured 28.11.2026) and `calendar.events` (the names in the
window and the event insert). Full `calendar` is not requested: sharing and
deleting calendars are out of scope.

The base URL is `VITE_API_BASE` (default: same-origin `/api`). A remote backend
needs two things: CORS headers for the WebView origin and its domain in
`app.json` → `network` (the whitelist is an Even permission check, not a CORS
bypass).

## Demo mode

On the first API call the app probes `/api/health`. If the backend does not
answer (or answers non-JSON), it switches to the labelled demo: screens work,
nothing leaves the phone, and the sign-in code is printed on screen.

- demo phone number: any 10–15 digits; code `123456`; `000000` shows the
  expired-code error; three wrong codes show "too many attempts"; any non-empty
  password passes;
- the link expires in 30 s and never fakes a confirmation. `?demo=link-connected`
  simulates the confirmation after 2 s for a screenshot;
- QA flags (never rendered in the product): `?demo=chats-empty`,
  `?demo=chats-error`, `?demo=chats-loading`, `?demo=network`,
  `?demo=status-error`, `?demo=send-error`, `?demo=link-connected`,
  `?demo=connected` (opens the tabs without the fake sign-in, for screenshots and
  quick checks); several combine as `?demo=a,b`;
- `?demo=demo` forces demo mode even when a backend answers (the same switch is
  `VITE_DEMO=1` at build time); a bare `?demo` does nothing.

## Speech to text (whisper.cpp)

Recognition runs locally: the glasses send raw microphone PCM to our backend,
the backend talks to a whisper.cpp server on `127.0.0.1:8081`. No audio leaves
the machine. Binaries and the model live in `backend/vendor/whisper/` and are
**not in git** (`.gitignore`), so a fresh clone has to install them:

1. **Binaries** — an official `whisper.cpp` Windows x64 build
   (`whisper-bin-x64.zip`) from
   <https://github.com/ggml-org/whisper.cpp/releases>. The binaries in `vendor/`
   report `whisper.cpp version: 1.9.6`. Unpack it so that
   `backend/vendor/whisper/Release/whisper-server.exe` and the DLLs next to it
   exist.
2. **Model** — `ggml-small.bin` (465 MB) from
   <https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin>
   (the file is in the `ggerganov/whisper.cpp` repository). Put it at
   `backend/vendor/whisper/ggml-small.bin`. `medium` was measured and rejected:
   three times slower on the same phrase, no better text.
3. **ffmpeg** must be in `PATH` (``ffmpeg -version``). It converts Telegram's
   Ogg/Opus into WAV for recognition and the glasses' PCM into an Ogg/Opus voice
   note. Nothing is installed by npm.
4. **Start the server** before the backend (it keeps the model in memory; the
   CLI reloads it on every call and costs 3–4 s per phrase):

   ```bash
   cd backend/vendor/whisper/Release
   ./whisper-server.exe -m ../ggml-small.bin -t 8 --host 127.0.0.1 --port 8081
   ```

5. **Backend settings** (optional, the defaults are the paths above):

   ```
   WHISPER_URL=http://127.0.0.1:8081
   WHISPER_MODEL=./vendor/whisper/ggml-small.bin
   ```

If the model is missing the backend logs `stt.modelMissing` and answers
`502 {"error":"stt"}`; if the server is not running — `stt.unavailable` and the
same `502`. The backend never crashes because of speech, and the glasses show
`HEARD — Didn't catch that.` instead of an empty screen. A transcript is never
logged; the logs carry milliseconds, audio seconds and `cached: true/false`.

Measured on this machine (Core Ultra 7 258V, 8 threads, `ggml-small.bin`):
Russian 12.8 s → 2.61 s, Russian 3.3 s → 2.14 s, English 8.6 s → 2.30 s. On a
loaded desktop the same phrases took 5.2–6.3 s, so the recognition budget scales
with the recording (12–25 s) and the screen waits with `Recognizing…` instead of
pretending to be stuck.

## Context menu (glasses demo levers)

A long press of the glasses' system menu opens the v0.1 levers — they are
mirrored by buttons on the `?dev=1` panel: language, backend down, Telegram
connected, "phone read the chat". All of them are demo-only and are removed
before release, together with the `demo.*` keys.

## Voice

`LISTENING` opens the **glasses** microphone with the official `audioControl`
(only `AudioInputSource.Glasses`: the phone microphone is never requested) and
draws the level of the incoming PCM chunks (16 kHz, signed 16-bit LE, mono) as
the official block ramp `▁▂▃▄▅▆▇█`. The recording stops when the finger is lifted,
after 2 s of silence, or at 45 s for dictation (120 s for a voice note).

- After a dictation the screen stays `LISTENING`: the microphone is closed, the
  frozen wave stays, and the footer says `recognizing…` (2–6 s). A blank screen
  is not an option; no gesture works until the answer arrives. Then `HEARD`
  shows the text: `tap` sends it through `SEND?`; `hold` records again;
  `swipe ↑` sends the same recording as a Telegram voice note. A long transcript
  scrolls with the firmware's own swipe, so there the swipe is a scroll and the
  footer says so.
- `REPLIES` opens with two actions — `Say it (text)` and `Say it (voice message)` —
  before the model answers; the LLM options are appended as they arrive (a disabled
  `thinking…` row sits where they will appear), and `Just read` is the last row. Six
  rows at most live in the native 4-row list and scroll. The voice entry records and
  sends the note without recognition and without the `HEARD` screen; a recording
  under 0.8 s returns to the options. `Just read` marks the message read (up to it,
  as `SKIP?` does) and goes back to the chats.
- A failed LLM or a missing key no longer empties the screen: the actions above are
  always there, so voice and text stay reachable.
- Didn't catch it: `swipe ↑` still sends the recording as a voice note,
  `hold` records again, `tap` goes back to the replies.
- The 2 s silence stop belongs to dictation only: a pause inside a voice message
  is part of it, so there the recording ends on the tap (or at 120 s).
- An incoming voice message is transcribed in the background as soon as it
  appears in the feed (three at a time), so CHAT already shows the words when the
  message is opened; the header marks the text as a transcript (`· ГС` / `· voice`).
  The second opening is read from the SQLite cache, not recognized again. The
  reply options for a voice message are built from that transcript when it
  exists; when recognition failed, the message keeps the word `Voice message` and
  the badge, and the model is told those words honestly instead of being fed an
  invented transcript. The LLM never fetches or recognizes audio itself.
- The recording goes out as Ogg Opus (mono 48 kHz, ~24 kbps, voice profile).
  The temporary file lives in the system temp directory and is removed after the
  upload.

## What's next

- every screen is checked in the **Even Hub Simulator** (SDK 0.0.16); there are no
  G2 glasses here, so nothing has been verified on the device: Cyrillic, line
  height, borders, the divider, the keyboard over the sign-in form, WebView
  suspension during link login, the glasses microphone level and the 2 s silence
  stop are all simulator-only;
- the demo levers stay as a labelled fallback: the settings screen says `Demo` and
  the code screen prints the demo code, so a dead backend never looks like a real
  account.

The spec and the screen map live in the team repository's `specs/` folder
(`ux-flow.md` for the glasses, `ux-webview.md` for the phone).
