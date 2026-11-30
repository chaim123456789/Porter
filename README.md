# Porter

> Porter in your pocket: your full arrival plan, online or offline.

Porter prepares a traveller's arrival before they fly and keeps working with no signal. It compares taxis, public transport and car rental for an airport and address, answers questions with hybrid AI, and shows a driver card in the driver's language.

## Features
- Upload a booking (up to 2 files), speak it or type it; Porter flags missing details and saves a trip bundle on the device
- Three boxes (taxis, public transport, rental) with filters, "Official" or "Estimated" labels, tips, sources and Call or Website buttons
- Chat and per-option questions, by typing or voice
- Instant answers for common worries (2am safety, fake taxi check, phone dies)
- Driver card in English, German, French, Italian or Spanish (works offline)

## Firebase AI Logic (hybrid inference)
Porter uses the Firebase AI Logic web SDK (`getAI` with the Gemini Developer API backend). All inference is in `src/engine/firebaseEngine.ts`.
1. **Online:** Cloud Gemini (gemini-3.5-flash-lite, with gemini-3.6-flash as a fallback) answers typed and spoken questions and reads uploaded bookings.
2. **Offline, on desktop Chrome:** on-device Gemini Nano (after a one-time model download) answers.
3. **Saved plan:** if neither is available, Porter shows the saved trip text. Suggestion chips always use fixed saved answers, so prices and times are exact.

Answers must come from the saved trip, and amounts must appear in the saved data. A badge under each answer names the engine that produced it. Firebase App Check protects the AI calls. Phones have no Nano in the browser, so phones use Cloud plus the saved trip.

## Honest limits
- Live Google Search research is built in but switched off in this demo (it needs a paid Google tier).
- The two example trips (Zurich, London) were researched in advance from official sources; estimates are labelled.
- New typed or uploaded trips show estimates. Taxi licensing is not verified.
- The cloud model is Google Gemini. The demo video mentions "Claude" by mistake; Porter does not use Claude.

## Run it
1. Enable Firebase AI Logic (Gemini Developer API) in the Firebase console and create a web app.
2. Copy `.env.example` to `.env` and fill in the Firebase values. Never commit `.env`.
3. Create an App Check reCAPTCHA Enterprise key and set `VITE_APPCHECK_SITE_KEY`. For local testing set `VITE_APPCHECK_DEBUG=true` and register the debug token printed in the browser console.
4. `npm install`, then `npm run dev`.

## Repo rules
`firebase/ai` and `getAI` are used in `src/firebase.ts` and `src/engine/firebaseEngine.ts`. `.env.example` has variable names only.

## Licence
Apache-2.0
