This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Recitation follow-along (Quran page)

The Quran reader (`/quran`) has a Tarteel-style follow-along mode: press the
mic button, recite, and the reader detects the ayah being recited, jumps to
its page, highlights it word-by-word and keeps scrolling with the reciter.

- Speech capture uses the browser's Web Speech API (Chrome/Edge/Safari, and
  Firefox 160+ including forks like Zen; Arabic `ar-SA`). No audio leaves the
  app besides the browser's own speech service, unless the reader agrees to
  share recordings (see "Follow-along recordings" below). Firefox recognizes
  on-device only, so the first press asks the browser to download its speech
  model (`SpeechRecognition.install()`) before the microphone prompt appears.
- **Chromium forks can't follow along.** Arc, Brave and Vivaldi expose
  `webkitSpeechRecognition` but are built without Google's speech API keys:
  recognition captures audio, then fails with a `network` error on every
  attempt. The session detects this and tells the user to switch browsers
  instead of blaming their microphone or connection.
- Matching runs entirely client-side: the loaded mushaf data (per qiraat) is
  indexed word-by-word (`app/quran/recitation/indexer.ts`), speech is
  normalized to a diacritic-free skeleton that bridges Uthmani script and
  recognizer orthography (`arabic.ts`), and a tracker locks onto and follows
  the recitation, tolerating recognition noise, isti'adha/basmallah, and the
  Quran's many repeated phrases (`engine.ts`).
- The page turns `PAGE_TURN_LEAD_WORDS` words before the reciter reaches the
  end of it (`followPage` in `indexer.ts`), so the next page is already under
  the reader's eyes while they finish the last line instead of after it.
- Staying with the reciter is mostly a matter of distrusting the recognizer.
  It replays and rewrites its own final transcript (restart boundaries,
  re-segmentation), so the tracker applies only the words that actually
  changed and treats a word matching just behind the anchor as a repeat
  rather than chasing the next occurrence of the phrase ahead — without that,
  repeated passages such as Ar-Rahman's refrain drift the reader forward an
  ayah at a time. Volatile interim text may follow along but may never
  relocate an established position, and when the follow window does lose the
  reciter the engine re-aligns within a couple of pages before considering a
  global search, so a recovery lands near them rather than in another surah.
- The engine and indexer are covered by a test suite that runs against the
  real mushaf data:

```bash
pnpm test:recitation
```

For manual testing without a microphone, set `window.__qhFakeSpeechCtor` to a
scripted `SpeechRecognition` substitute before pressing the mic button (see
`app/quran/recitation/speech.ts`).

## Follow-along recordings (opt-in)

To improve follow-along with real-world data, sessions can be recorded: the
reciter's audio plus a timestamped trace of what the recognizer heard, what
the tracker decided and which page was on screen. Nothing is recorded without
the reader's agreement:

- The first press of **Follow along** asks once per browser ("Help improve
  follow-along?"). Dismissing the prompt starts following without recording
  and asks again next time. The choice can be changed in Settings, and
  **Stop sharing** in the listening pill ends recording immediately while
  following continues.
- When what is collected or how it is used changes materially, bump
  `CONSENT_VERSION` in `app/quran/recitation/recordingConsent.ts` so earlier
  answers stop counting and readers are asked again.

**Off until configured.** The prompt never appears until the server has
private storage. To turn it on:

1. Create a Cloudflare R2 bucket for recordings (e.g. `qiraathub-follow-recordings`)
   with public access **disabled**. Do not reuse the audio-library bucket: it is
   publicly readable.
2. Create an R2 API token with **Object Read & Write** scoped to that bucket only.
3. Set these where production runs, then redeploy: Netlify site `qiraathub-net`
   (Site configuration > Environment variables). Their scope must include
   **Functions**, which the default "all scopes" does. If the Vercel project
   should record too, set them there as well. `R2_ENDPOINT` is already set and
   is shared.

```
R2_RECORDINGS_BUCKET_NAME
R2_RECORDINGS_ACCESS_KEY_ID
R2_RECORDINGS_SECRET_ACCESS_KEY
```

**Stored layout** (one folder per session, ids sort by UTC start time):

```
follow-sessions/<id>/manifest.json         qiraat, font, start page, client; server adds
                                           receivedAt, userAgent, commit (no IP address)
follow-sessions/<id>/audio/000000.webm ... 10 s Opus chunks (.m4a on Safari)
follow-sessions/<id>/trace/000000.jsonl... events, one JSON object per line
follow-sessions/<id>/end.json              reason, duration, part counts
```

Concatenating the audio chunks in order gives one playable file
(`cat audio/*.webm > session.webm`). Trace events carry `t`, milliseconds since
the session started; the `audio` `start` event's `t` is where audio time 0
falls. Event types (`TraceEvent` in `app/quran/recitation/sessionRecorder.ts`):

- `asr`: one recognition event. The final transcript is stored as a diff,
  `final = previousFinal.slice(0, keep) + add`, so recognizer revisions are
  preserved exactly; `interim` is the volatile tail.
- `track`: tracker output whenever it changes (phase, surah:ayah, word `seq`,
  the word's page and the page shown).
- `view`: the page on screen changed, `by: "follow"` or `by: "user"`. A reader
  turning pages themselves mid-session is the clearest sign tracking failed.
- `speech`: recognizer lifecycle (`start`/`end` per instance, `error` codes).
  Restart boundaries matter: recognizers replay text across them.
- `audio`, `session`: recording and session start/stop, with reasons.

If the tab closes mid-session, `end.json` (`reason: "pagehide"`) can be sent
before the browser delivers the last audio chunk, so count audio from the
`audio/` listing rather than `end.json`.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
