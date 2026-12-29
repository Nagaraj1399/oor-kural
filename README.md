<p align="center"><img src="public/icon.svg" width="80" alt="Oor Kural microphone"></p>
<h1 align="center">Oor Kural · ஊர் குரல்</h1>
<p align="center"><strong>Speak in your language. Review the facts. Take the next step.</strong></p>
<p align="center"><a href="https://oor-kural.ai.studio/"><strong>Open the app</strong></a> · <a href="https://oor-kural.ai.studio/#/s/sample-madurai">Explore the Madurai sample</a> · <a href="docs/guide.md">Technical guide</a></p>

**Sarvam Year-End Hackathon 2026 · Open Initiative · Nagarajan R**

A family can describe a water shortage in Tamil, a neighbour can add details in Telugu, and both can review the same petition. Oor Kural helps people turn spoken accounts into drafts they can check, listen to and submit themselves.

**23 input languages** · **11 read-aloud languages** · **28 states and 8 union territories** · **Installable web app**

## Try it in a minute

1. Open the [sample street](https://oor-kural.ai.studio/#/s/sample-madurai) to see a shared water petition without creating a public report.
2. Compare the residents’ accounts with the number of days and approvals in the draft. Try **Hear it in my language**.
3. Return home and try “எங்கள் தெருவில் மூன்று நாட்களாகக் குடிநீர் வரவில்லை.” The app suggests a path and asks you to confirm. Stop before saving a test report.

## Three ways to use Oor Kural

| Path | What you can do | What you receive |
| --- | --- | --- |
| **My street** | Join neighbours describing the same issue, attach photos and check whether it was fixed. | A printable petition, approval count and follow-up reminder. |
| **An unsafe place** | Describe a public place without names or photos. Individual accounts stay out of the public view. | A joint draft after three confirmations. The 112 and 181 call buttons are always available on this path. |
| **I lost money to fraud** | Start with the 1930 call button. Organise the facts you know and answer missing details by voice. | An editable checklist, amount and time readback, a call script and a complaint draft. |

> **You decide what to submit.** The app does not send reports to the government or police. Review the place, time, amount and meaning before relying on any draft. For testing, use fictional details.

## How the voice flow works

| Sarvam product | Role |
| --- | --- |
| Saaras v4 | Transcribes recorded speech and detects the language. |
| Prism | Suggests a path, checks for immediate danger, groups similar issues and interprets follow-up votes. |
| Sarvam 105B | Extracts structured facts and drafts letters from confirmed accounts. |
| Sarvam Translate | Localises prompts and renders petitions in the chosen language. |
| Bulbul v4 Flash | Reads confirmations and letters aloud. Hindi and English playback are available for the 12 languages without a direct voice. |

The server calculates counts, elapsed days and vote results. The speaker can reject the suggested path or record again.

## Run locally

Use Node.js 24 or newer and npm. The sample street works without a key. Live speech and translation require a Sarvam API key.

```sh
git clone https://github.com/Nagaraj1399/oor-kural.git
cd oor-kural
npm ci
npm run dev
```

Open [localhost:3000](http://localhost:3000). For live features, copy `.env.example` to `.env`, set `SARVAM_API_KEY` and restart the server. Keep the key on the server. Use HTTPS when testing microphone access on a phone.

| Command | Checks |
| --- | --- |
| `npm test` | 15 mocked journeys, including privacy thresholds, numeric checks, approval changes and service failures. Also checks Tamil safety negation, source-only amount and time extraction, 13 Telugu translation cases and three Hindi petition addresses. No API credits required. |
| `npm run lint` | TypeScript validation. |
| `npm run build` | Production client and offline assets. |

## Data and limitations

- The React client sends recordings to Express for processing with Sarvam. Online AI features need a connection. The server stores street and safety records on local disk. Use persistent storage for deployment.
- Public safety views hide individual transcripts. The server retains confirmed text. Avoid names and identifying details.
- The dedicated fraud path keeps its offline recording in memory. The home microphone can queue audio on the device while offline. Use the dedicated fraud screen for financial details.
- Automatic translations can change meaning, including negation. [Read the testing notes and limitations](docs/guide.md#limits--honest-boundaries) before using a draft.

[Technical guide](docs/guide.md) · [Server routes](server/unifiedRoutes.ts) · [Sarvam integration](server/sarvam.ts) · [Journey tests](scripts/test-journey.ts)
