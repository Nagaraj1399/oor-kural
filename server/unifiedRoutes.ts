import type { Express, RequestHandler, Response } from 'express';
import {
  allNumbersSurvivedTranslation,
  buildFraud1930ScriptEn,
  buildFraudComplaintEn,
  buildUnsafePlaceFallbackEn,
  computeUnsafePlaceStats,
  EMPTY_FRAUD_FACTS,
  extractSingleVerifiedCurrencyAmount,
  extractSpokenRelativeTime,
  FRAUD_FACT_KEYS,
  isTtsSupported,
  isValidLanguageCode,
  isValidStateCode,
  maskSensitiveFinancialSecrets,
  NEUTRAL_POLICE_EN,
  NEUTRAL_POLICE_TA,
  sanitizeFraudFacts,
  STATE_BY_CODE,
  stripPhoneNumbers,
  UNSAFE_PLACE_MIN_PEOPLE,
  type ComplaintPath,
  type FraudComplaintResult,
  type FraudFactKey,
  type FraudFacts,
  type LanguageCode,
  type PetitionHeaders,
  type UnsafePlacePetition,
  type UnsafePlaceRecord,
  type UnsafePlaceVoiceEntry,
} from '../shared/constants.ts';
import {
  isSarvamConfigured,
  sarvamChatJson,
  sarvamPrism,
  sarvamSpeechToText,
  sarvamTextToSpeech,
  sarvamTranslate,
  sarvamTranslateFaithfulToEnglish,
  type PrismChoiceAnswer,
  type PrismNoulAnswer,
} from './sarvam.ts';
import {
  findMatchingUnsafePlaces,
  generateEntryId,
  generateOwnerSecret,
  generateStreetId,
  getUnsafePlaceById,
  listPublicUnsafePlaces,
  saveUnsafePlace,
  toPublicUnsafePlaceView,
  verifyOwnerSecret,
} from './store.ts';

interface BilingualError {
  ta: string;
  en: string;
  code?: string;
}

export interface UnifiedRoutesDeps {
  voiceLimiter: RequestHandler;
  sendError: (res: Response, status: number, err: BilingualError) => void;
  handleVoiceError: (res: Response, err: unknown) => Promise<void>;
  isValidWavBuffer: (buf: Buffer) => boolean;
  sanitizeShortText: (input: unknown, maxLen: number) => string;
  dangerPrismQuestion: { type: 'noul'; instructions: string };
}

const VALID_PATHS = new Set<ComplaintPath>(['street', 'unsafe_place', 'cyber_fraud', 'unclear']);

function containsUnrequestedMeasure(
  draftEn: string,
  measures: { lighting: boolean; patrols: boolean; cameras: boolean }
): boolean {
  const lower = draftEn.toLowerCase();
  if (!measures.lighting && /\b(street\s*light|lighting|lamp\s*post|flood\s*light|lights?)\b/.test(lower)) {
    return true;
  }
  if (!measures.patrols && /\b(patrol|patrolling|beat\s+constable|police\s+round)\b/.test(lower)) {
    return true;
  }
  if (!measures.cameras && /\b(cctv|camera|cameras|surveillance\s+camera)\b/.test(lower)) {
    return true;
  }
  return false;
}

async function buildPolicePetitionHeaders(targetLang: LanguageCode): Promise<PetitionHeaders> {
  const fallback: PetitionHeaders = {
    toLabel: 'To',
    collectorLine: NEUTRAL_POLICE_EN,
    fromLabel: 'From',
    residentsLabel: 'Residents and commuters using',
    subjectLabel: 'Subject',
    problemLabel: 'Joint safety petition regarding an unsafe public place',
    closingLine: 'Yours faithfully, Concerned residents (identities withheld for safety)',
    speakersLabel: 'Confirmed voices',
  };

  if (targetLang === 'en-IN') {
    return fallback;
  }
  if (targetLang === 'ta-IN') {
    return {
      toLabel: 'பெறுநர்',
      collectorLine: NEUTRAL_POLICE_TA,
      fromLabel: 'அனுப்புநர்',
      residentsLabel: 'குடியிருப்பாளர்கள் மற்றும் பயணிகள்',
      subjectLabel: 'பொருள்',
      problemLabel: 'பாதுகாப்பற்ற பொது இடம் குறித்த கூட்டு பாதுகாப்பு மனு',
      closingLine: 'இப்படிக்கு, பாதுகாப்பு கோரும் பொதுமக்கள் (பெயர்கள் பாதுகாப்பிற்காக வெளியிடப்படவில்லை)',
      speakersLabel: 'உறுதிப்படுத்திய குரல்கள்',
    };
  }

  if (!isSarvamConfigured()) return fallback;

  const items = [
    fallback.toLabel,
    fallback.collectorLine,
    fallback.fromLabel,
    fallback.residentsLabel,
    fallback.subjectLabel,
    fallback.problemLabel,
    fallback.closingLine,
    fallback.speakersLabel,
  ];
  try {
    const joined = await sarvamTranslate(items.join('\n'), 'en-IN', targetLang);
    const lines = joined.split(/\r?\n/).map((l) => l.trim());
    if (lines.length === items.length && lines.every(Boolean)) {
      return {
        toLabel: lines[0],
        collectorLine: lines[1],
        fromLabel: lines[2],
        residentsLabel: lines[3],
        subjectLabel: lines[4],
        problemLabel: lines[5],
        closingLine: lines[6],
        speakersLabel: lines[7],
      };
    }
  } catch {
    // Fall back to English headers cleanly
  }
  return fallback;
}

async function generateUnsafePlacePetition(
  record: UnsafePlaceRecord
): Promise<UnsafePlacePetition | null> {
  const stats = computeUnsafePlaceStats(record.voices);
  // Strict privacy rule: never produce or expose a joint letter below 3 confirmed people
  if (stats.peopleCount < UNSAFE_PLACE_MIN_PEOPLE) {
    return null;
  }

  const stateInfo = STATE_BY_CODE[record.stateCode];
  const targetLang = record.petitionLanguageCode;

  const fallbackEn = stripPhoneNumbers(
    buildUnsafePlaceFallbackEn({
      placeName: record.placeName,
      townName: record.townName,
      stateNameEn: stateInfo.nameEn,
      peopleCount: stats.peopleCount,
      languageCount: stats.languageCount,
      requestedMeasures: stats.requestedMeasures,
    })
  );

  let chosenEn = fallbackEn;
  let usedFallbackTemplate = true;

  if (isSarvamConfigured()) {
    const allowedMeasures: string[] = [];
    if (stats.requestedMeasures.lighting) allowedMeasures.push('street lighting');
    if (stats.requestedMeasures.patrols) allowedMeasures.push('police patrols');
    if (stats.requestedMeasures.cameras) allowedMeasures.push('CCTV cameras');

    const forbiddenMeasures: string[] = [];
    if (!stats.requestedMeasures.lighting) forbiddenMeasures.push('street lighting / lamps');
    if (!stats.requestedMeasures.patrols) forbiddenMeasures.push('police patrols');
    if (!stats.requestedMeasures.cameras) forbiddenMeasures.push('CCTV / cameras');

    // Feed generalized bullet notes (already phone-stripped) to 105B, instructing it to generalize strictly
    const anonymizedNotes = record.voices.map((v, idx) => `Report ${idx + 1}: ${stripPhoneNumbers(v.englishText)}`);

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['body_en'],
      properties: {
        body_en: { type: 'string' },
      },
    };

    const userPrompt = [
      `Write ONE formal, anonymized joint safety petition body (100-170 words) addressed to ${NEUTRAL_POLICE_EN}.`,
      `Place: ${record.placeName}, ${record.townName}, ${stateInfo.nameEn}.`,
      `Exact verified counts: ${stats.peopleCount} people speaking ${stats.languageCount} languages.`,
      `Measures requested by speakers: ${allowedMeasures.length > 0 ? allowedMeasures.join(', ') : 'general safety inspection only'}.`,
      `Measures NOT requested (DO NOT mention or ask for these): ${forbiddenMeasures.length > 0 ? forbiddenMeasures.join(', ') : 'none'}.`,
      'STRICT PRIVACY & GENERALISATION RULES:',
      '1. Generalize the safety concerns into a single calm collective statement. NEVER quote any individual speaker.',
      '2. NEVER include any person name, gender, phone number, house number, shop name, vehicle number, or any detail that identifies a speaker or an accused person.',
      '3. NEVER invent statistics, dates, times, or numbers beyond the verified people/language counts.',
      '4. Do NOT add headers like To/From/Subject — return only the petition body paragraphs in body_en.',
      '',
      'Internal anonymized inputs (do not quote directly):',
      ...anonymizedNotes,
    ].join('\n');

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await sarvamChatJson<{ body_en: string }>(
          [
            {
              role: 'system',
              content:
                'You write anonymized joint public safety petitions for Indian communities. Never quote speakers, never include names, gender, phone numbers, or identifying details, and only request lighting, patrols, or cameras if explicitly listed as requested.',
            },
            { role: 'user', content: userPrompt },
          ],
          'unsafe_place_petition',
          schema
        );

        const cleaned = stripPhoneNumbers((res.body_en ?? '').trim());
        const noUnrequested = !containsUnrequestedMeasure(cleaned, stats.requestedMeasures);
        if (cleaned.length >= 60 && cleaned.length <= 1800 && noUnrequested) {
          chosenEn = cleaned;
          usedFallbackTemplate = false;
          break;
        }
      } catch {
        // Retry once then fall back safely
      }
    }
  }

  let bodyLocal = chosenEn;
  if (isSarvamConfigured() && targetLang !== 'en-IN') {
    try {
      const translated = await sarvamTranslate(chosenEn, 'en-IN', targetLang);
      bodyLocal = stripPhoneNumbers(translated || chosenEn);
    } catch {
      bodyLocal = chosenEn;
    }
  }

  const headersLocal = await buildPolicePetitionHeaders(targetLang);

  return {
    languageCode: targetLang,
    bodyLocal,
    bodyEn: chosenEn,
    headersLocal,
    usedFallbackTemplate,
    updatedAt: new Date().toISOString(),
  };
}

export function registerUnifiedRoutes(app: Express, deps: UnifiedRoutesDeps): void {
  const {
    voiceLimiter,
    sendError,
    handleVoiceError,
    isValidWavBuffer,
    sanitizeShortText,
    dangerPrismQuestion,
  } = deps;

  function parseAudioUpload(body: unknown, res: Response): Buffer | null {
    const raw =
      body && typeof body === 'object' ? (body as Record<string, unknown>).audioBase64 : undefined;
    if (typeof raw !== 'string' || !raw.trim()) {
      sendError(res, 400, {
        ta: 'ஒலிப் பதிவு கோப்பு கிடைக்கவில்லை.',
        en: 'Audio recording payload is missing.',
      });
      return null;
    }
    const buf = Buffer.from(raw.trim(), 'base64');
    if (!isValidWavBuffer(buf)) {
      sendError(res, 400, {
        ta: 'சரியான WAV ஒலிப் பதிவு தேவை.',
        en: 'A valid 16 kHz WAV audio recording is required.',
      });
      return null;
    }
    return buf;
  }

  // ==========================================================================
  // 1. HOME VOICE TRIAGE: Prism suggests one of street / unsafe_place / cyber_fraud / unclear
  //    Never opens a path automatically; the user confirms on screen.
  // ==========================================================================
  app.post('/api/triage/understand', voiceLimiter, async (req, res) => {
    try {
      const audioBuf = parseAudioUpload(req.body, res);
      if (!audioBuf) return;

      const body = req.body as Record<string, unknown>;
      const rawLang = typeof body.languageCode === 'string' ? body.languageCode : 'unknown';
      const sttLang: LanguageCode | 'unknown' =
        rawLang === 'unknown' ? 'unknown' : isValidLanguageCode(rawLang) ? rawLang : 'unknown';

      const stt = await sarvamSpeechToText(audioBuf, sttLang);
      const detectedLang: LanguageCode = isValidLanguageCode(stt.language_code)
        ? stt.language_code
        : sttLang !== 'unknown'
        ? sttLang
        : 'en-IN';

      // Mask any OTP / PIN / CVV / password / 16-digit card BEFORE translating or sending to Prism
      const transcriptMask = maskSensitiveFinancialSecrets(stt.transcript);
      const transcript = transcriptMask.masked.trim();
      let sensitiveMasked = transcriptMask.didMask;

      let englishText = transcript;
      if (detectedLang !== 'en-IN' && transcript) {
        const translated = await sarvamTranslateFaithfulToEnglish(transcript, detectedLang);
        const enMask = maskSensitiveFinancialSecrets(translated);
        englishText = enMask.masked.trim();
        if (enMask.didMask) sensitiveMasked = true;
      }

      const prismState =
        detectedLang !== 'en-IN' && transcript && transcript !== englishText
          ? `Original speaker text (${detectedLang}): ${transcript}\nEnglish translation: ${englishText}`
          : englishText;

      const prismAnswers = await sarvamPrism(prismState, {
        path: {
          type: 'choice',
          instructions:
            'Read BOTH the original Indian-language text and the English translation carefully. If the English translation misses or alters meaning from the original text, trust the original speaker text. Choose unsafe_place when the speaker describes personal safety fear, harassment, stalking, being followed, eve-teasing, or intimidation in a public place (such as a bus stop, road, or route), including when combined with missing lights or darkness. Choose street for ordinary civic infrastructure faults (water supply, road repair, garbage, drainage, pension, ration, or ordinary broken/missing street lights with NO harassment, stalking, or personal safety fear). Choose cyber_fraud for money lost or fraudulently debited via scam, UPI, bank, or cyber fraud. Choose unclear only if too short or genuinely ambiguous.',
          criteria: {
            street:
              'A neighbourhood civic infrastructure or public service issue such as drinking water, road repair, garbage or drainage, pension, ration, or ordinary broken/missing street lights or power outages WITHOUT harassment, stalking, or personal safety fear.',
            unsafe_place:
              'A public place, bus stop, street, or route that feels unsafe or scary due to harassment, being followed, stalking, eve-teasing, intimidation, or darkness combined with personal safety fear, or requests for lighting, police patrols, or CCTV for personal safety.',
            cyber_fraud:
              'Money lost or fraudulently debited/withdrawn due to a financial scam, UPI fraud, bank fraud, fake link, fake KYC call, card debit, or cybercrime.',
            unclear: 'Too short or genuinely does not fit street, unsafe_place, or cyber_fraud.',
          },
        },
        danger_to_life: dangerPrismQuestion,
      });

      const pathAns = prismAnswers.path as PrismChoiceAnswer | undefined;
      const rawChoice = pathAns?.choice ?? 'unclear';
      const suggestedPath: ComplaintPath = VALID_PATHS.has(rawChoice as ComplaintPath)
        ? (rawChoice as ComplaintPath)
        : 'unclear';
      const dangerProb = (prismAnswers.danger_to_life as PrismNoulAnswer | undefined)?.noul ?? 0;

      res.json({
        languageCode: detectedLang,
        transcript,
        englishText,
        suggestedPath,
        pathProbabilities: pathAns?.probabilities ?? {},
        dangerToLife: dangerProb >= 0.6,
        dangerProbability: dangerProb,
        sensitiveMasked,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // ==========================================================================
  // 2. PATH 2: AN UNSAFE PLACE (STRICT PRIVACY ISOLATION)
  // ==========================================================================

  // Understand an unsafe-place voice (preview ONLY for the speaker; nothing stored yet)
  app.post('/api/unsafe/understand', voiceLimiter, async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      let transcript = '';
      let detectedLang: LanguageCode = 'en-IN';
      let englishText = '';

      // Support carrying an already-spoken voice from Home triage without making the person speak again
      if (typeof body.prefilledTranscript === 'string' && body.prefilledTranscript.trim()) {
        const preLang = typeof body.languageCode === 'string' && isValidLanguageCode(body.languageCode)
          ? body.languageCode
          : 'en-IN';
        detectedLang = preLang;
        transcript = stripPhoneNumbers(body.prefilledTranscript.trim()).slice(0, 1200);
        englishText =
          typeof body.prefilledEnglish === 'string' && body.prefilledEnglish.trim()
            ? stripPhoneNumbers(body.prefilledEnglish.trim()).slice(0, 1200)
            : detectedLang === 'en-IN'
            ? transcript
            : stripPhoneNumbers(await sarvamTranslateFaithfulToEnglish(transcript, detectedLang));
      } else {
        const audioBuf = parseAudioUpload(req.body, res);
        if (!audioBuf) return;

        const rawLang = typeof body.languageCode === 'string' ? body.languageCode : 'unknown';
        const sttLang: LanguageCode | 'unknown' =
          rawLang === 'unknown' ? 'unknown' : isValidLanguageCode(rawLang) ? rawLang : 'unknown';

        const stt = await sarvamSpeechToText(audioBuf, sttLang);
        detectedLang = isValidLanguageCode(stt.language_code)
          ? stt.language_code
          : sttLang !== 'unknown'
          ? sttLang
          : 'en-IN';
        transcript = stripPhoneNumbers(stt.transcript.trim());
        englishText =
          detectedLang === 'en-IN'
            ? transcript
            : stripPhoneNumbers(await sarvamTranslateFaithfulToEnglish(transcript, detectedLang));
      }

      const unsafePrismState =
        detectedLang !== 'en-IN' && transcript && transcript !== englishText
          ? `Original speaker text (${detectedLang}): ${transcript}\nEnglish translation: ${englishText}`
          : englishText;

      const prismAnswers = await sarvamPrism(unsafePrismState, {
        asked_lighting: {
          type: 'noul',
          instructions:
            'Read both the original text and English translation. Did the speaker mention missing/broken lights, darkness, no lights, or ask for street lighting at this place?',
        },
        asked_patrols: {
          type: 'noul',
          instructions:
            'Read both the original text and English translation. Did the speaker ask for police patrols, police rounds, or police presence at this place?',
        },
        asked_cameras: {
          type: 'noul',
          instructions:
            'Read both the original text and English translation. Did the speaker ask for CCTV or security cameras at this place?',
        },
        danger_to_life: dangerPrismQuestion,
      });

      const lightingProb = (prismAnswers.asked_lighting as PrismNoulAnswer | undefined)?.noul ?? 0;
      const patrolsProb = (prismAnswers.asked_patrols as PrismNoulAnswer | undefined)?.noul ?? 0;
      const camerasProb = (prismAnswers.asked_cameras as PrismNoulAnswer | undefined)?.noul ?? 0;
      const dangerProb = (prismAnswers.danger_to_life as PrismNoulAnswer | undefined)?.noul ?? 0;

      res.json({
        languageCode: detectedLang,
        transcript,
        englishText,
        requestedLighting: lightingProb >= 0.55,
        requestedPatrols: patrolsProb >= 0.55,
        requestedCameras: camerasProb >= 0.55,
        dangerToLife: dangerProb >= 0.6,
        dangerProbability: dangerProb,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // List unsafe places (strictly aggregate counts & place names — NEVER individual voices)
  app.get('/api/unsafe', (req, res) => {
    const stateParam = typeof req.query.stateCode === 'string' ? req.query.stateCode.toUpperCase() : '';
    const filterState = stateParam && isValidStateCode(stateParam) ? stateParam : undefined;
    res.json({ places: listPublicUnsafePlaces(filterState) });
  });

  // Match existing unsafe places in same state by place name (NEVER returns any voice words)
  app.post('/api/unsafe/match', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const stateCode = sanitizeShortText(body.stateCode, 8).toUpperCase();
      const placeName = sanitizeShortText(body.placeName, 120);
      const townName = sanitizeShortText(body.townName, 80);

      if (!isValidStateCode(stateCode) || !placeName || !townName) {
        sendError(res, 400, {
          ta: 'மாநிலம், இடம் மற்றும் ஊர் பெயர் தேவை.',
          en: 'State, place name, and town are required.',
        });
        return;
      }

      let placeNameEn = placeName;
      let townNameEn = townName;
      if (isSarvamConfigured()) {
        const maybeLang =
          typeof body.languageCode === 'string' && isValidLanguageCode(body.languageCode)
            ? body.languageCode
            : 'en-IN';
        if (maybeLang !== 'en-IN') {
          try {
            placeNameEn = (await sarvamTranslate(placeName, maybeLang, 'en-IN')) || placeName;
            townNameEn = (await sarvamTranslate(townName, maybeLang, 'en-IN')) || townName;
          } catch {
            // Keep typed names
          }
        }
      }

      const matches = findMatchingUnsafePlaces(
        stateCode,
        placeName,
        townName,
        placeNameEn,
        townNameEn
      );
      res.json({ matches });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Get one unsafe place (STRICT: NO individual voices, text, translation, time, or per-person lang;
  // joint petition ONLY returned when peopleCount >= 3)
  app.get('/api/unsafe/:id', (req, res) => {
    const id = sanitizeShortText(req.params.id, 32);
    const place = getUnsafePlaceById(id);
    if (!place) {
      sendError(res, 404, {
        ta: 'இந்தப் பாதுகாப்பற்ற இடத்தின் பக்கம் கிடைக்கவில்லை.',
        en: 'This unsafe place page was not found.',
      });
      return;
    }
    res.json({ place: toPublicUnsafePlaceView(place) });
  });

  // Create a new unsafe place with the first confirmed anonymous voice (no name, no gender, no photos)
  app.post('/api/unsafe', voiceLimiter, async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const stateCode = sanitizeShortText(body.stateCode, 8).toUpperCase();
      const placeName = sanitizeShortText(body.placeName, 120);
      const townName = sanitizeShortText(body.townName, 80);
      const voiceLang = sanitizeShortText(body.languageCode, 16);
      const transcript = stripPhoneNumbers(sanitizeShortText(body.transcript, 1200));
      const englishText = stripPhoneNumbers(sanitizeShortText(body.englishText, 1200));

      if (!isValidStateCode(stateCode) || !placeName || !townName) {
        sendError(res, 400, {
          ta: 'மாநிலம், இடம் மற்றும் ஊர் பெயர் தேவை.',
          en: 'State, place name, and town are required.',
        });
        return;
      }
      if (!isValidLanguageCode(voiceLang) || !transcript || !englishText) {
        sendError(res, 400, {
          ta: 'உறுதிப்படுத்தப்பட்ட குரல் விவரங்கள் தேவை.',
          en: 'Confirmed voice details are required.',
        });
        return;
      }

      const requestedPetitionLang = sanitizeShortText(body.petitionLanguageCode, 16);
      const petitionLanguageCode: LanguageCode = isValidLanguageCode(requestedPetitionLang)
        ? requestedPetitionLang
        : STATE_BY_CODE[stateCode].suggestedPetitionLang;

      let placeNameEn = placeName;
      let townNameEn = townName;
      if (isSarvamConfigured() && voiceLang !== 'en-IN') {
        try {
          placeNameEn = (await sarvamTranslate(placeName, voiceLang, 'en-IN')) || placeName;
          townNameEn = (await sarvamTranslate(townName, voiceLang, 'en-IN')) || townName;
        } catch {
          // Keep typed names
        }
      }

      const { secret, hash } = generateOwnerSecret();
      const voiceId = generateEntryId();
      const now = new Date().toISOString();

      const voiceEntry: UnsafePlaceVoiceEntry = {
        id: voiceId,
        languageCode: voiceLang,
        transcript,
        englishText,
        requestedLighting: Boolean(body.requestedLighting),
        requestedPatrols: Boolean(body.requestedPatrols),
        requestedCameras: Boolean(body.requestedCameras),
        createdAt: now,
        ownerSecretHash: hash,
      };

      const record: UnsafePlaceRecord = {
        id: `u_${generateStreetId()}`,
        stateCode,
        petitionLanguageCode,
        placeName,
        townName,
        placeNameEn,
        townNameEn,
        createdAt: now,
        updatedAt: now,
        voices: [voiceEntry],
        petition: null, // Always null at 1 person (< 3 threshold)
      };

      await saveUnsafePlace(record);
      res.status(201).json({
        place: toPublicUnsafePlaceView(record),
        voiceId,
        ownerSecret: secret,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Add another anonymous confirmed voice to an existing unsafe place
  app.post('/api/unsafe/:id/voices', voiceLimiter, async (req, res) => {
    try {
      const id = sanitizeShortText(req.params.id, 32);
      const record = getUnsafePlaceById(id);
      if (!record) {
        sendError(res, 404, {
          ta: 'இந்தப் பாதுகாப்பற்ற இடத்தின் பக்கம் கிடைக்கவில்லை.',
          en: 'This unsafe place page was not found.',
        });
        return;
      }

      const body = req.body as Record<string, unknown>;
      const voiceLang = sanitizeShortText(body.languageCode, 16);
      const transcript = stripPhoneNumbers(sanitizeShortText(body.transcript, 1200));
      const englishText = stripPhoneNumbers(sanitizeShortText(body.englishText, 1200));

      if (!isValidLanguageCode(voiceLang) || !transcript || !englishText) {
        sendError(res, 400, {
          ta: 'உறுதிப்படுத்தப்பட்ட குரல் விவரங்கள் தேவை.',
          en: 'Confirmed voice details are required.',
        });
        return;
      }

      const { secret, hash } = generateOwnerSecret();
      const voiceId = generateEntryId();
      const now = new Date().toISOString();

      const voiceEntry: UnsafePlaceVoiceEntry = {
        id: voiceId,
        languageCode: voiceLang,
        transcript,
        englishText,
        requestedLighting: Boolean(body.requestedLighting),
        requestedPatrols: Boolean(body.requestedPatrols),
        requestedCameras: Boolean(body.requestedCameras),
        createdAt: now,
        ownerSecretHash: hash,
      };

      const updated: UnsafePlaceRecord = {
        ...record,
        voices: [...record.voices, voiceEntry],
        updatedAt: now,
      };

      updated.petition = await generateUnsafePlacePetition(updated);
      await saveUnsafePlace(updated);

      res.status(201).json({
        place: toPublicUnsafePlaceView(updated),
        voiceId,
        ownerSecret: secret,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Remove the speaker's own voice from an unsafe place using ownerSecret
  app.delete('/api/unsafe/:id/voices/:voiceId', async (req, res) => {
    try {
      const id = sanitizeShortText(req.params.id, 32);
      const voiceId = sanitizeShortText(req.params.voiceId, 32);
      const record = getUnsafePlaceById(id);
      if (!record) {
        sendError(res, 404, {
          ta: 'இந்தப் பாதுகாப்பற்ற இடத்தின் பக்கம் கிடைக்கவில்லை.',
          en: 'This unsafe place page was not found.',
        });
        return;
      }

      const ownerSecret =
        typeof req.headers['x-owner-secret'] === 'string'
          ? req.headers['x-owner-secret'].trim()
          : typeof (req.body as Record<string, unknown> | undefined)?.ownerSecret === 'string'
          ? String((req.body as Record<string, unknown>).ownerSecret).trim()
          : '';

      const target = record.voices.find((v) => v.id === voiceId);
      if (!target) {
        sendError(res, 404, {
          ta: 'இந்தக் குரல் கிடைக்கவில்லை.',
          en: 'Voice entry not found.',
        });
        return;
      }

      if (!verifyOwnerSecret(ownerSecret, target.ownerSecretHash)) {
        sendError(res, 403, {
          ta: 'இந்தக் குரலை நீக்க அனுமதி இல்லை.',
          en: 'You do not have permission to remove this voice.',
        });
        return;
      }

      const remaining = record.voices.filter((v) => v.id !== voiceId);
      const updated: UnsafePlaceRecord = {
        ...record,
        voices: remaining,
        updatedAt: new Date().toISOString(),
        petition: null,
      };
      if (remaining.length >= UNSAFE_PLACE_MIN_PEOPLE) {
        updated.petition = await generateUnsafePlacePetition(updated);
      }
      await saveUnsafePlace(updated);

      res.json({ place: toPublicUnsafePlaceView(updated) });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Read the unsafe-place joint petition aloud (only when >= 3 people; enforces 11-lang Bulbul guard)
  app.post('/api/unsafe/:id/speak', voiceLimiter, async (req, res) => {
    try {
      const id = sanitizeShortText(req.params.id, 32);
      const record = getUnsafePlaceById(id);
      if (!record || record.voices.length < UNSAFE_PLACE_MIN_PEOPLE || !record.petition) {
        sendError(res, 404, {
          ta: 'கூட்டு மனு இன்னும் திறக்கப்படவில்லை.',
          en: 'The joint safety petition is not unlocked yet.',
        });
        return;
      }

      const body = req.body as Record<string, unknown>;
      const targetLang = sanitizeShortText(body.languageCode, 16);
      const speakOverride = sanitizeShortText(body.speakLanguageCode, 16);

      if (!isValidLanguageCode(targetLang)) {
        sendError(res, 400, { ta: 'தவறான மொழி.', en: 'Invalid language code.' });
        return;
      }

      let textInTarget = record.petition.bodyEn;
      if (targetLang === record.petition.languageCode) {
        textInTarget = record.petition.bodyLocal;
      } else if (targetLang !== 'en-IN') {
        textInTarget = stripPhoneNumbers(
          await sarvamTranslate(record.petition.bodyEn, 'en-IN', targetLang)
        );
      }

      if (speakOverride === 'hi-IN' || speakOverride === 'en-IN') {
        const spokenText =
          speakOverride === 'en-IN'
            ? record.petition.bodyEn
            : stripPhoneNumbers(await sarvamTranslate(record.petition.bodyEn, 'en-IN', 'hi-IN'));
        const audios = await sarvamTextToSpeech(spokenText, speakOverride);
        res.json({
          languageCode: targetLang,
          speakLanguageCode: speakOverride,
          ttsSupported: false,
          text: textInTarget,
          audios,
        });
        return;
      }

      if (!isTtsSupported(targetLang)) {
        res.json({
          languageCode: targetLang,
          ttsSupported: false,
          text: textInTarget,
          audios: [],
        });
        return;
      }

      const audios = await sarvamTextToSpeech(textInTarget, targetLang);
      res.json({
        languageCode: targetLang,
        speakLanguageCode: targetLang,
        ttsSupported: true,
        text: textInTarget,
        audios,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // ==========================================================================
  // 3. PATH 3: I LOST MONEY TO FRAUD — 100% STATELESS, ZERO SERVER SAVE
  //    Masks OTP/PIN/CVV/password/16-digit card BEFORE any model or response.
  //    Verifies every number in extracted facts was actually spoken/typed.
  // ==========================================================================

  app.post('/api/fraud/extract', voiceLimiter, async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      let detectedLang: LanguageCode = 'en-IN';
      let rawSpoken = '';

      if (typeof body.textInput === 'string' && body.textInput.trim()) {
        rawSpoken = body.textInput.trim().slice(0, 2000);
        detectedLang =
          typeof body.languageCode === 'string' && isValidLanguageCode(body.languageCode)
            ? body.languageCode
            : 'en-IN';
      } else {
        const audioBuf = parseAudioUpload(req.body, res);
        if (!audioBuf) return;

        const rawLang = typeof body.languageCode === 'string' ? body.languageCode : 'unknown';
        const sttLang: LanguageCode | 'unknown' =
          rawLang === 'unknown' ? 'unknown' : isValidLanguageCode(rawLang) ? rawLang : 'unknown';

        const stt = await sarvamSpeechToText(audioBuf, sttLang);
        detectedLang = isValidLanguageCode(stt.language_code)
          ? stt.language_code
          : sttLang !== 'unknown'
          ? sttLang
          : 'en-IN';
        rawSpoken = stt.transcript.trim();
      }

      // CRITICAL: Mask OTP, PIN, CVV, password, and 16-digit card numbers BEFORE any further model or response
      const initialMask = maskSensitiveFinancialSecrets(rawSpoken);
      const transcriptMasked = initialMask.masked;
      let sensitiveMasked = initialMask.didMask;

      let englishMasked = transcriptMasked;
      if (typeof body.prefilledEnglish === 'string' && body.prefilledEnglish.trim()) {
        const preEnMask = maskSensitiveFinancialSecrets(body.prefilledEnglish.trim().slice(0, 2000));
        englishMasked = preEnMask.masked.trim();
        if (preEnMask.didMask) sensitiveMasked = true;
      } else if (detectedLang !== 'en-IN' && transcriptMasked) {
        const translated = await sarvamTranslateFaithfulToEnglish(transcriptMasked, detectedLang);
        const enMask = maskSensitiveFinancialSecrets(translated);
        englishMasked = enMask.masked.trim();
        if (enMask.didMask) sensitiveMasked = true;
      }

      // Collect prior facts & spoken history (strictly from request payload — never saved on server)
      const existingRaw =
        body.existingFacts && typeof body.existingFacts === 'object'
          ? (body.existingFacts as Partial<FraudFacts>)
          : {};
      const priorHistory: string[] = Array.isArray(body.spokenHistory)
        ? body.spokenHistory
            .filter((x): x is string => typeof x === 'string')
            .slice(0, 20)
            .map((s) => {
              const m = maskSensitiveFinancialSecrets(s);
              if (m.didMask) sensitiveMasked = true;
              return m.masked;
            })
        : [];

      const existingFactsText: string[] = [];
      for (const k of FRAUD_FACT_KEYS) {
        const val = existingRaw[k];
        if (typeof val === 'string' && val.trim()) {
          const m = maskSensitiveFinancialSecrets(val.trim());
          if (m.didMask) sensitiveMasked = true;
          existingFactsText.push(k === 'amount' ? `Amount lost: ${m.masked}` : m.masked);
        }
      }

      const targetField: FraudFactKey | null =
        typeof body.targetField === 'string' &&
        (FRAUD_FACT_KEYS as string[]).includes(body.targetField)
          ? (body.targetField as FraudFactKey)
          : null;

      // Run danger-to-life check with both original script and English translation
      const fraudPrismState =
        detectedLang !== 'en-IN' && transcriptMasked && transcriptMasked !== englishMasked
          ? `Original speaker text (${detectedLang}): ${transcriptMasked}\nEnglish translation: ${englishMasked}`
          : englishMasked;
      const prismAnswers = await sarvamPrism(fraudPrismState, {
        danger_to_life: dangerPrismQuestion,
      });
      const dangerProb = (prismAnswers.danger_to_life as PrismNoulAnswer | undefined)?.noul ?? 0;

      // Ask 105B to extract structured fraud facts strictly from masked text — null for anything not stated
      const schema = {
        type: 'object',
        additionalProperties: false,
        required: FRAUD_FACT_KEYS,
        properties: {
          what_happened: { type: ['string', 'null'] },
          amount: { type: ['string', 'null'] },
          date: { type: ['string', 'null'] },
          time: { type: ['string', 'null'] },
          bank_or_wallet: { type: ['string', 'null'] },
          transaction_id: { type: ['string', 'null'] },
          fraudster_contact: { type: ['string', 'null'] },
          how_contacted: { type: ['string', 'null'] },
        },
      };

      const cleanExisting: FraudFacts = { ...EMPTY_FRAUD_FACTS };
      for (const k of FRAUD_FACT_KEYS) {
        const v = existingRaw[k];
        if (typeof v === 'string' && v.trim()) {
          cleanExisting[k] = maskSensitiveFinancialSecrets(v.trim()).masked;
        }
      }

      const extractPrompt = [
        'Extract factual details from this person’s masked financial fraud report into the JSON schema.',
        'RULES:',
        '- Put null for ANY field that was NOT explicitly stated. NEVER guess, infer, or invent amounts, dates, clock times, transaction IDs, bank names, or phone numbers.',
        '- amount: Extract the exact money lost if stated in digits, Indian digits, or spoken words (e.g. "₹15,000", "15,000 रुपये", "१५,०००", "पंद्रह हज़ार", "fifteen thousand rupees"). NEVER guess an amount from a UTR, account number, phone number, or duration (like "10 minutes").',
        '- time: Preserve spoken clock time OR spoken relative time verbatim (e.g. "10 minutes ago", "about half an hour ago", "3:30 PM"). NEVER convert a relative time like "10 minutes ago" into a clock time.',
        '- date: Put null unless an explicit date or day (e.g. "12 March", "yesterday", "today") was spoken. NEVER invent a calendar date from "10 minutes ago".',
        '- bank_or_wallet: Put null if the speaker only said generic "my bank account" without naming a specific bank, UPI app, or wallet.',
        '- Preserve already-known facts unless the person corrected them.',
        '- NEVER include any OTP, PIN, CVV, password, or full card number (leave them redacted if mentioned).',
        targetField ? `- The person was specifically answering a question about: ${targetField}.` : '',
        `Already known facts: ${JSON.stringify(cleanExisting)}`,
        `New spoken report (English, masked): ${englishMasked}`,
        detectedLang !== 'en-IN' ? `Original script (masked): ${transcriptMasked}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const rawExtracted = await sarvamChatJson<Partial<FraudFacts>>(
        [
          {
            role: 'system',
            content:
              'You extract structured cyber-fraud facts strictly from user statements. Return null for any detail not explicitly stated. Preserve spoken relative times (like "10 minutes ago") in time, never invent clock times or calendar dates, and never guess amounts from UTR, account, phone, or duration numbers.',
          },
          { role: 'user', content: extractPrompt },
        ],
        'fraud_facts',
        schema
      );

      // Merge: keep valid existing facts if the model returned null for them
      const mergedCandidate: Partial<FraudFacts> = { ...cleanExisting };
      for (const k of FRAUD_FACT_KEYS) {
        const nextVal = rawExtracted[k];
        if (typeof nextVal === 'string' && nextVal.trim() && nextVal.trim().toLowerCase() !== 'null') {
          mergedCandidate[k] = nextVal.trim();
        }
      }

      // CRITICAL: Code verifies EVERY number in the facts actually appeared in spoken/typed inputs
      const allSourceTexts = [
        transcriptMasked,
        englishMasked,
        ...priorHistory,
        ...existingFactsText,
      ];

      // Evidence-backed deterministic safeguard if 105B omitted an explicit relative time or single unambiguous currency amount
      if (!mergedCandidate.time) {
        const spokenRelTime = extractSpokenRelativeTime([englishMasked, transcriptMasked]);
        if (spokenRelTime) {
          mergedCandidate.time = spokenRelTime;
        }
      }
      if (!mergedCandidate.amount) {
        const singleAmount = extractSingleVerifiedCurrencyAmount([transcriptMasked, englishMasked]);
        if (singleAmount) {
          mergedCandidate.amount = singleAmount;
        }
      }

      const verified = sanitizeFraudFacts(mergedCandidate, allSourceTexts);
      if (verified.didMask) sensitiveMasked = true;

      // Return strictly stateless response — nothing stored anywhere on server
      res.json({
        languageCode: detectedLang,
        transcriptMasked,
        englishMasked,
        facts: verified.facts,
        droppedNumberFields: verified.rejectedFields,
        sensitiveMasked,
        dangerToLife: dangerProb >= 0.6,
        dangerProbability: dangerProb,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Generate stateless fraud complaint & "What to say to 1930" script in state's language + English
  app.post('/api/fraud/complaint', voiceLimiter, async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const stateCode = sanitizeShortText(body.stateCode, 8).toUpperCase();
      if (!isValidStateCode(stateCode)) {
        sendError(res, 400, {
          ta: 'உங்கள் மாநிலம் அல்லது யூனியன் பிரதேசத்தைத் தேர்ந்தெடுக்கவும்.',
          en: 'Please select your State or Union Territory before generating the complaint.',
        });
        return;
      }
      const validState = stateCode;
      const reqLang = sanitizeShortText(body.petitionLanguageCode, 16);
      const targetLang: LanguageCode = isValidLanguageCode(reqLang)
        ? reqLang
        : STATE_BY_CODE[validState].suggestedPetitionLang;

      const rawFacts =
        body.facts && typeof body.facts === 'object' ? (body.facts as Partial<FraudFacts>) : {};

      // Always mask any sensitive OTP/PIN/CVV/password/card number even if manually typed
      let sensitiveMasked = false;
      const safeFacts: FraudFacts = { ...EMPTY_FRAUD_FACTS };
      for (const k of FRAUD_FACT_KEYS) {
        const val = rawFacts[k];
        if (typeof val === 'string' && val.trim()) {
          const m = maskSensitiveFinancialSecrets(val.trim());
          if (m.didMask) sensitiveMasked = true;
          safeFacts[k] = m.masked.slice(0, 300);
        }
      }

      const complaintEn = buildFraudComplaintEn(safeFacts, STATE_BY_CODE[validState].nameEn);
      const script1930En = buildFraud1930ScriptEn(safeFacts);

      let complaintLocal = complaintEn;
      let script1930Local = script1930En;
      let usedEnglishFallback = targetLang !== 'en-IN';

      if (isSarvamConfigured() && targetLang !== 'en-IN') {
        try {
          const [tComplaint, tScript] = await Promise.all([
            sarvamTranslate(complaintEn, 'en-IN', targetLang),
            sarvamTranslate(script1930En, 'en-IN', targetLang),
          ]);
          const maskedComplaint = maskSensitiveFinancialSecrets(tComplaint).masked;
          const maskedScript = maskSensitiveFinancialSecrets(tScript).masked;
          const complaintNumsOk =
            Boolean(maskedComplaint) && allNumbersSurvivedTranslation(complaintEn, maskedComplaint);
          const scriptNumsOk =
            Boolean(maskedScript) && allNumbersSurvivedTranslation(script1930En, maskedScript);

          if (complaintNumsOk && scriptNumsOk) {
            complaintLocal = maskedComplaint;
            script1930Local = maskedScript;
            usedEnglishFallback = false;
          }
        } catch {
          usedEnglishFallback = true;
        }
      } else if (targetLang === 'en-IN') {
        usedEnglishFallback = false;
      }

      const result: FraudComplaintResult = {
        languageCode: usedEnglishFallback ? 'en-IN' : targetLang,
        complaintLocal,
        complaintEn,
        script1930Local,
        script1930En,
        usedEnglishFallback,
      };

      // Strictly stateless: nothing persisted to disk or shared by link
      res.json({
        complaint: result,
        facts: safeFacts,
        sensitiveMasked,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });

  // Stateless TTS reader for Path 3 (masks secrets first + strict 11-language Bulbul guard)
  app.post('/api/fraud/speak', voiceLimiter, async (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const rawText = sanitizeShortText(body.text, 2400);
      const targetLang = sanitizeShortText(body.languageCode, 16);
      const speakOverride = sanitizeShortText(body.speakLanguageCode, 16);

      if (!rawText || !isValidLanguageCode(targetLang)) {
        sendError(res, 400, {
          ta: 'வாசிக்க வேண்டிய உரை மற்றும் மொழி தேவை.',
          en: 'Text and valid language code are required.',
        });
        return;
      }

      const safeText = maskSensitiveFinancialSecrets(rawText).masked;

      if (speakOverride === 'hi-IN' || speakOverride === 'en-IN') {
        const spokenText =
          speakOverride === targetLang
            ? safeText
            : maskSensitiveFinancialSecrets(
                await sarvamTranslate(safeText, targetLang, speakOverride)
              ).masked;
        const audios = await sarvamTextToSpeech(spokenText, speakOverride);
        res.json({
          languageCode: targetLang,
          speakLanguageCode: speakOverride,
          ttsSupported: false,
          text: safeText,
          audios,
        });
        return;
      }

      if (!isTtsSupported(targetLang)) {
        res.json({
          languageCode: targetLang,
          ttsSupported: false,
          text: safeText,
          audios: [],
        });
        return;
      }

      const audios = await sarvamTextToSpeech(safeText, targetLang);
      res.json({
        languageCode: targetLang,
        speakLanguageCode: targetLang,
        ttsSupported: true,
        text: safeText,
        audios,
      });
    } catch (err) {
      await handleVoiceError(res, err);
    }
  });
}
