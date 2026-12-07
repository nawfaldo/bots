# AGENTS.md

Guidance for AI coding agents working on this repo.

## What this is

**bots** â€” a personal, single-user chat assistant. A SvelteKit web app whose brain is a local model
(Qwen3.5-9B) served by llama.cpp on the owner's GPU â€” no cloud API. It remembers facts about
the user over time. Runs on the owner's Windows PC and is exposed publicly at https://bots.ariyanto.cloud via the named Cloudflare tunnel "ariyanto" (shared with quant.ariyanto.cloud).
The assistant has no persona name (never call it Hermes). Message roles are `user` / `assistant`.

**November Rain** is a built-in bot conversation (id `november-rain`): at 9:00 and 17:00 Jakarta time it reads
Gmail (the accounts in `GMAIL_ACCOUNTS` in the gitignored `.env`, comma-separated; see `.env.example`) through headless Chrome and posts the important
emails. If the owner is gaming or the PC is busy, it holds and re-checks every 30 minutes. It must never
interrupt the owner: headless only, no windows or focus changes, Chrome closed when done. A slot missed because
the app was off runs as soon as it starts (once the model has loaded), up to 6 hours late.

**Miracle and Sleeper** (id `miracle-and-sleeper`) works the same way for campus tasks: at 9:00 and 17:00 Jakarta
time it reads the Timeline of Telkom University's Moodle LMS (lms.telkomuniversity.ac.id, Microsoft sign-in) and
posts the tasks due in the next 7 days. If nothing is due it posts nothing.

**Roleplay characters** are built-in conversations like the two above, where the roleplay model plays a fixed
character (like Janitor AI): Iochi Mari (Blue Archive, id `iochi-mari`). The cards are `CHARACTERS` in `src/lib/server/roleplay.ts`, set in code by the owner and kept
canon (there is no UI for characters, and no new chats). Each conversation is created with the character's first
message. They use the roleplay model with thinking on, never touch the assistant's memory (MEMORY.md) and are left
out of recall. Each character has its own `memory/roleplay-<id>.md` (facts it learns about the owner and the
story; after each reply a separate quick call picks them as `<remember>`/`<forget>` tags) and
`data/roleplay-<id>.json` (a "story so far" summary, dated by story day; when the history passes ~24k chars, its
oldest messages are summarized into it).

**Story calendar:** a card with a `storyStart` also has `data/roleplay-<id>-calendar.json` (`calendar.ts`): the
in-story date and time, a diary per story day, milestones ("moments", remembered on anniversaries), promises/plans
with due dates, yearly dates learned in the story (birthdays), and the story time of every exchange (keyed by the
owner's message's createdAt). After each reply a quick call (`roleplayClock` in `llm.ts`) answers in lines (TIME,
EVENT, MOMENT, PLAN, MOVE, DONE, CANCEL, YEARLY) that `applyClock` checks before saving: time never goes back,
repeated plans are dropped, a plan restated at a new time counts as moved, a kept timed plan moves the clock to its
time, a plan 3+ days overdue goes in the diary as missed. Daylight, weather (seeded by date, so it never changes),
the school year and special days (holidays, the card's `yearly`) are computed, not stored. It also keeps the
`scene` (CONTACT: in person, phone call or MomoTalk; PLACE: where the character is) and the `heart`: MOOD, closeness
and trust (0-100; gains are small, shrink as closeness grows and are capped per story day, losses count in full, a
REFUSED exchange never gains, missed promises cost trust), the stage of the relationship (STAGES, by closeness: a
hard limit on what the character agrees to) and dating status (only past set closeness and trust). The `body` follows
the card's `rhythm` (wake, bed, meals, bath times): skips of 90 minutes or more pass the usual meals, bath and night
off-screen; ATE, BATHED, SWEATY and SLEPT from the clock call count for scenes; asleep after 45 quiet minutes past
bedtime. Hunger, energy and freshness are derived from those times (`bodyNow`), never stored.
The prompt gets it in two parts: the fixed rules and the card's `routine` in the system prompt (`calendarRules`), and
everything that changes in a notes block on the owner's latest message (`calendarNow`, via `withStoryTime`; older
messages get [story time] stamps). Keep it that way: anything that changes every turn in the system prompt makes
llama-server re-read the whole chat each reply. Memory facts are dated, and dated promises stay out of the memory.
In the chat, a roleplay story with a calendar shows story-date lines where the day changes instead of real-time
stamps; a chevron in the header's name pill opens a right bar of iOS-style inset grouped
lists (time and date; Now: place, contact, mood, hunger, energy, bath; Relationship in plain words, no numbers;
Coming up; Moments; Recently) (open state in the `calendar` cookie). Unreadable calendar files are
reported, never reset. Delete all three files to start that relationship over.
**Home:** a card's `home` ({ place, about }) describes where the character lives (building, room, neighbours,
house rules) in the system prompt, and gives the story clock one name for it (PLACE), so home stays the same.
**Scripture:** a card with `scripture: true` (and a calendar) gets `scriptureRules` in the system prompt and, in the
latest message's notes, passages that fit the owner's words (hand-picked THEMES first, then a search of the quotable
books) and the prayers of the hour (wake, Angelus, meals, dusk, bedtime, by the card's `rhythm`). The model quotes only
from the notes, so it never has to recall a verse. Psalms use the Vulgate numbering (Psalm 23 is "Psalms 22").

**Voice:** a character with a `voice` in its card speaks its replies (Mari does). Only the "quoted" lines are
spoken, never *actions*. `/api/tts/plan` asks the roleplay model (quick non-thinking call, `deliveryMoods` in
`llm.ts`) to pick each line's mood and, for a Japanese voice, write the line in the character's Japanese; the page
then fetches each sentence from `/api/tts` and plays them in order (the next one is made while one plays). Long
sentences are split at their commas for the plan (`clauses` in `tts.ts`), with the Japanese split to match; each
sentence is still made as one clip, and `/api/tts` says when each clause starts (`x-part-starts`, from the pauses
in the clip) so the blue highlight follows her clause by clause. It plays
by itself when a reply finishes. Under each of her replies: an EN/JP switch (shows the whole reply in Japanese,
`/api/tts/japanese`, its speech word for word what she says) and a play button that turns into stop while she speaks.
Plans and translations are kept in memory by message text. The voice is
GPT-SoVITS v5 (Windows package in `~/bot-voice/GPT-SoVITS-v5-20261006`): `tts.ts` starts its `api_v2.py` on
127.0.0.1:9880 when needed, and stops it after 5 idle minutes to free VRAM for games. While a reply to a voiced
character is being written it is stopped and its work waits (`holdVoice`): beside it, Goetia reads its prompt ~4x
slower (VRAM full), and a reply took minutes to start. Mari: v5dev with a GPT fine-tuned on her 185 game voice lines, 4 sampling
steps; her files (weights and one real reference clip per mood: GPT-SoVITS copies the tone of the reference) are
in `~/bot-voice/voices/iochi-mari/`. `bun scripts/tts-test.ts` speaks her first message end to end and times it.
The training data, scripts and evaluation (listen.html) are in `~/bot-voice`.

## Stack

- **Bun** for package management and scripts (not npm/pnpm)
- **SvelteKit 3 + Svelte 5** (runes only), TypeScript strict
- **Tailwind CSS 4** via `@tailwindcss/vite` â€” utility classes only, no custom CSS (exception: `Locked.svelte`, a pixel copy of a Cloudflare page)
- **SQLite + Drizzle ORM** via `@libsql/client` (`data/bots.db`)
- **llama.cpp `llama-server`** (CUDA build in `%LOCALAPPDATA%\Programs\llama.cpp`) in **router mode**: two
  models, one in VRAM at a time, picked by each request's `model` field (models in `%LOCALAPPDATA%\llama.cpp\models`).
  `qwen` (assistant and bots): `Qwen3.5-9B-Q4_K_M.gguf` (unsloth), 64k context, q8_0 KV cache, flash attention on.
  `goetia` (the Roleplay conversation): Naphula's Goetia-26B-A4B-v1.3-Absolute-Heretic-ARA i1-IQ3_M (mradermacher),
  a Gemma 4 MoE merge of roleplay finetunes with refusals removed (top runnable model on the UGI leaderboard's
  writing score, Nov 2026); 16k context, the expert weights of the first layers
  kept in system RAM (`n-cpu-moe`), reasoning capped at 1024 tokens. Each model unloads after 5 idle minutes to
  free VRAM for games (all set in `start_llm.bat`).
  RTX 4060 Ti 8 GB â€” keep VRAM in mind when changing model/context.

## Commands

```sh
bun install
bun run dev           # http://localhost:7477 (fixed port â€” other apps use 5173)
bun run check         # svelte-check type check â€” must pass with 0 errors
bun run db:generate   # generate a migration after editing the schema
bun run db:studio     # browse the database
bun run gmail:login   # one-time: sign in to Gmail in November Rain's own Chrome profile
bun run briefing      # run a November Rain email check now (needs llama-server)
bun run lms:login     # one-time: sign in to the LMS (Microsoft, "Stay signed in") in its own Chrome profile
bun run lms:check     # run a Miracle and Sleeper check now (--dry: just print the tasks)
```

`start_web.bat` starts the LLM (`start_llm.bat`, http://127.0.0.1:8080), the dev server and the Cloudflare
tunnel (only if it is not already running) as tabs of one Windows Terminal window ("bots"). The tunnel's routes live in `~/.cloudflared/config.yml`.

## Layout

```
src/lib/server/llm.ts            calls llama-server (OpenAI-compatible, SSE), builds the system prompt
src/lib/server/memory.ts         memory/MEMORY.md: read (numbered), <remember>/<forget> tags, replace + backup
src/lib/server/memoryCleanup.ts  daily idle-time memory cleanup
src/lib/server/conversations.ts  all DB queries
src/lib/server/db/schema.ts      Drizzle schema (conversations, messages)
src/lib/server/db/index.ts       DB client; runs migrations from drizzle/ on startup
src/lib/text.ts                  stripMemoryTags (shared client/server)
src/routes/+page.svelte          chat UI
src/routes/+page.server.ts       loads the conversation named by the `c` cookie (URL stays at /; old ?c= links redirect)
src/routes/api/chat/+server.ts   POST chat endpoint, streams NDJSON
src/routes/api/conversations/+server.ts  GET sidebar list with unread counts (the page polls it every 10s)
src/lib/sound.ts                 incoming-message chime (Web Audio, no asset)
src/hooks.server.ts              starts the bots' schedules and the memory cleanup; login guard (logged out: APIs 401)
src/lib/server/auth.ts           login against Quant's users (../Quant/web/data/auth.db, read only), sessions in bots.db
src/lib/components/Locked.svelte fake Cloudflare 522 page shown while logged out; type name, Enter, password, Enter
src/lib/slide.ts                 login transition (six bands slide off left), same as Quant
src/lib/server/schedule.ts       shared 9:00/17:00 WIB schedule with hold-while-busy (state in data/<bot-id>.json)
src/lib/server/chrome.ts         shared headless Chrome via DevTools; one-time visible login window
src/lib/server/novemberRain.ts   November Rain: triage, posts the briefing
src/lib/server/gmail.ts          Gmail Atom feed (profile data/chrome-profile)
src/lib/server/lms.ts            LMS timeline via Moodle's core_calendar_get_action_events_by_timesort (profile data/lms-profile)
src/lib/server/miracleAndSleeper.ts  Miracle and Sleeper: formats and posts due tasks (no LLM)
src/lib/server/roleplay.ts       roleplay characters (CHARACTERS), their conversations, memory and story files; llm.ts roleplay() writes the turns
src/lib/server/scripture.ts      a `scripture` card's Bible, prayers and hymns: per-turn notes (topics + BM25 search, prayers of the hour)
sources/douay-rheims.json        the Douay-Rheims Bible (public domain), made by scripts/import-bible.ts from Gutenberg #1581
src/lib/server/tts.ts            roleplay voices: starts/stops the GPT-SoVITS server, speaks one line in a mood
src/routes/api/tts/              POST plan (moods + Japanese per line), POST (one line as WAV), POST japanese (whole reply)
src/lib/server/busy.ts           fullscreen app/game (SHQueryUserNotificationState), CPU and GPU load
scripts/                         gmail-login.ts, briefing.ts, lms-login.ts, lms-check.ts, tts-test.ts, import-bible.ts
memory/   data/                  personal data â€” gitignored, never commit or delete
```

## How chat works

1. `POST /api/chat` with `{ message, conversationId? }`. A conversation is created if no id is given.
2. The server sends the system prompt (persona + `MEMORY.md`) plus the conversation's stored
   messages (newest that fit ~160k chars, error rows skipped) to `POST /v1/chat/completions` with
   `stream: true`, using Qwen's recommended sampling per mode (`SAMPLING` in `llm.ts`).
   - A quick non-thinking call first decides THINK or CHAT, so small talk skips reasoning.
   - Thinking is capped at `THINK_BUDGET` reasoning tokens (Qwen3.5-9B can loop). Past it, the server
     renders the prompt via `/apply-template`, appends the reasoning so far plus `</think>`, and streams
     the answer from `/completion`.
   - Reasoning itself is never shown; a `{type:"thinking"}` event shows "Thinkingâ€¦" under the typing bubble.
3. The response is NDJSON: `{type:"start",conversationId}`, optionally `{type:"thinking"}`, `{type:"text",text}`â€¦, then `{type:"done"}`
   or `{type:"error",message}`.
4. Memory (Grok-style): the prompt shows `memory/MEMORY.md` as a numbered list. The model ends replies with
   `<remember>fact</remember>` (one fact per tag) and `<forget>N</forget>` (forget or correct fact N).
   `applyMemoryTags` applies them; the reply is stored without tags and the UI hides them while streaming.
5. Recall: `searchMessages` (FTS5 table `messages_fts`, migration 0003, kept in sync by triggers) finds
   past messages from other conversations matching the new message; the best few go into the prompt.
6. Once a day when idle (`memoryCleanup.ts`), the model rewrites MEMORY.md: merges duplicates, keeps the
   newest of conflicting facts, drops trivia. The previous version is kept as `memory/MEMORY.bak.md`;
   a rewrite that loses most facts is rejected. November Rain reads the memory too, so email preferences
   stated in any chat ("Stockbit statements matter") shape its briefings.

Unread: `conversations.read_at` (migration 0004). Assistant messages newer than it are unread. Opening a
conversation (page load) and finishing a chat reply mark it read. The page polls `/api/conversations`, chimes
when the unread total goes up, and reloads if the open conversation got a bot message.

## Conventions

- Import from lib with the `#lib/...` subpath alias **including the `.ts` extension**
  (e.g. `#lib/server/llm.ts`); relative imports also use `.ts`.
- Server-only code lives in `src/lib/server/`.
- Svelte 5 runes (`$state`, `$props`, `$effect`), `onclick=` style events, `PageProps`/`PageServerLoad` types.
- Schema changes: edit `schema.ts` â†’ `bun run db:generate` â†’ commit the generated SQL in `drizzle/`.
  Never hand-edit applied migrations.
- Keep it simple â€” this is a one-person app. Don't add dependencies or abstractions without a clear need.
- Run `bun run check` after changes.

## Constraints

- **VRAM:** Goetia and the voice server share the 8 GB GPU (measured peak 7.9 GB together); don't raise Goetia's
  GPU share or the voice's batch size without checking.
- **Chat only:** the chat has no tool calling. November Rain's Gmail reading and Miracle and Sleeper's LMS reading are
  the sanctioned automations; don't add more tools without the owner asking.
- **Login like Quant:** logged out, every page is a fake Cloudflare 522 page with a hidden blind-typed login
  (same users/passwords as quant.ariyanto.cloud). No logout or user management here; manage users in Quant.
- llama-server listens on 127.0.0.1 only â€” never expose it through the tunnel.
- Windows host: shell examples should work in PowerShell / cmd; `.bat` files for launchers.
