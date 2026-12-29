import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.ts';
import { guardTamilSafety, reconcileFraud } from '../server/unifiedRoutes.ts';
import { EMPTY_FRAUD_FACTS } from '../shared/constants.ts';
import { guardTeluguSafetyTranslation } from '../server/sarvam.ts';
import { configureStoreDirForTest } from '../server/store.ts';
import { SAMPLE_STREET_RECORD as sample } from '../shared/sampleStreet.ts';

const negative = 'மக்கள் என்னைப் பின்தொடர்வதால் நான் பாதுகாப்பாக உணரவில்லை.';
assert.equal(guardTamilSafety(negative, 'I feel safest when people follow me. Please install streetlights.'),
  'I do not feel safe when people follow me. Please install streetlights.');
assert.equal(guardTamilSafety('நான் பாதுகாப்பாக உணர்கிறேன்.', 'I feel safe.'), 'I feel safe.');
assert.equal(guardTamilSafety(negative, 'I feel unsafe.'), 'I feel unsafe.');
assert.equal(guardTamilSafety('பாதுகாப்பா உணரல', 'I feel very safe.'), 'I do not feel safe.');
assert.doesNotMatch(guardTamilSafety(negative, 'This place is safe.'), /\bis safe\b/);

function extract(source, target = null, prior = {}) {
  // Intentionally inject conflicting values as if supplied by a mistranslation.
  const checked = { facts: { ...EMPTY_FRAUD_FACTS, amount: '10,000', time: '24 hours ago' }, rejectedFields: [] };
  reconcileFraud(source, target, { ...EMPTY_FRAUD_FACTS, ...prior }, checked);
  return [checked.facts.amount, checked.facts.time];
}
for (const text of [
  '10 நிமிடங்களுக்கு முன்பு ₹15,000 இழந்தேன்.',
  'பத்து நிமிஷத்துக்கு முன்னாடி பதினைந்தாயிரம் ரூபாய் போச்சு.',
  '௧௦ நிமிடங்களுக்கு முன்பு ₹௧௫,௦௦௦',
  '10 నిమిషాల క్రితం పదిహేను వేల రూపాయలు',
  'दस मिनट पहले पंद्रह हज़ार रुपये',
  '10 minutes ago I lost fifteen thousand rupees',
]) assert.deepEqual(extract(text), ['₹15,000', '10 minutes ago'], text);
assert.deepEqual(extract('10 நிமிஷத்துக்கு முன்னாடி எவ்வளவு தெரியவில்லை.'), [null, '10 minutes ago']);
assert.deepEqual(extract('UTR 9876543210, 10 minutes ago'), [null, '10 minutes ago']);
assert.deepEqual(extract('₹15,000 இல்ல, ₹50,000'), [null, null]);
assert.deepEqual(extract('₹1,50,000 5:30 PM'), ['₹1,50,000', '5:30 PM']);
assert.deepEqual(extract('fraud on 10 Dec'), [null, null]);
assert.deepEqual(extract('மாலை 4 மணிக்கு ₹12,000 இழந்தேன்'), ['₹12,000','4 PM']);
assert.deepEqual(extract('10 நிமிஷம் இல்ல, 2 மணி நேரம் முன்னாடி'), [null, '2 hours ago']);
assert.deepEqual(extract('21500', 'amount', { time: '10 minutes ago' }), ['₹21,500', '10 minutes ago']);
assert.deepEqual(extract('5 minutes ago', 'time', { amount: '₹21,500' }), ['₹21,500', '5 minutes ago']);
assert.deepEqual(extract('எனக்கு தெரியவில்லை'), [null, null]);
assert.deepEqual(extract('I lost money. I do not know the amount or when.'), [null, null]);
assert.deepEqual(extract('I do not know how much I lost 10 minutes ago'), [null, '10 minutes ago']);
assert.deepEqual(extract('A teen sent me one message about money.'), [null, null]);
assert.deepEqual(extract('Three calls about money, I lost 25000'), ['₹25,000', null]);
assert.deepEqual(extract('I lost money in two payments'), [null, null]);
console.log('Tamil safety and source-only fraud checks passed');

// Compare the source speaker with a simulated English translation.
const te='బస్ స్టాప్ దగ్గర రోజు సాయంత్రం కొందరు అబ్బాయిలు వెంట పడుతున్నారు.';
const cases=[ [te, 'Some boys are following me to the bus stop every evening.', 'Some boys are following someone near the bus stop every evening.'],
 ['బస్ స్టాప్ వరకు నన్ను వెంట పడుతున్నారు.', 'Boys are following me to the bus stop.', 'Boys are following me to the bus stop.'],
 ['స్కూల్ దగ్గర వాళ్ళు నన్ను వెంట పడుతున్నారు.', 'They are following me to school.', 'They are following me near school.'],
 ['బస్ స్టాప్ దగ్గర నన్ను వెంట పడుతున్నారు.', 'They are following me to the station.', 'They are following me to the station.'],
 [te,'Some boys are seen chasing a girl near the bus stop every evening.', 'Some boys are seen following someone near the bus stop every evening.'],
 [te,'Some boys are following me every evening near the bus stop.', 'Some boys are following someone every evening near the bus stop.'],
 [te+' అక్కడ లైట్లు కూడా లేవు. భయంగా ఉంది.', 'Some boys are following a girl. No lights. Scared.', 'Some boys are following someone. No lights. Scared.'],
 ['అబ్బాయిలు నన్ను వెంటపడుతున్నారు','Boys are following me','Boys are following me'],
 ['వాళ్ళు మమ్మల్ని వేధిస్తున్నారు','They are harassing a woman','They are harassing us'],
 ['ఒక అమ్మాయిని వెంటపడుతున్నారు','They are following a girl','They are following a girl'],
 ['అతన్ని వెంటపడుతున్నారు','They are following him','They are following him'],
 ['దీపాలు వెలగడం లేదు','No lights','No lights'],
 [te,'A girl is being followed near the bus stop','Someone is being followed near the bus stop']
];
for (const [source, english, expected] of cases) {
  assert.equal(guardTeluguSafetyTranslation(source, english), expected, source);
}
console.log('Telugu subject and location checks passed:', cases.length);

// The provider should never have to translate the street and town names.
const dir = await mkdtemp(join(tmpdir(), 'oor-kural-test-'));
configureStoreDirForTest(dir);
process.env.SARVAM_API_KEY = 'mock-only';
const app = await createApp({ attachFrontend: false });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const request = globalThis.fetch;
let submitted = '';
globalThis.fetch = async (url, options) => {
  assert.equal(new URL(url).pathname, '/translate');
  submitted = JSON.parse(options.body).input;
  return Response.json({ translated_text: 'पेयजल की समस्या 8 से 9 दिनों से है।' });
};
const places = [
  [sample.streetName, sample.townName, sample.streetNameEn, sample.townNameEn],
  ['A+B (East)', 'K. Nagar', 'A+B (East)', 'K. Nagar'],
  ['புது தெரு', 'சேலம்', 'New Street', 'Salem'],
];
try {
  for (const [streetName, townName, streetNameEn, townNameEn] of places) {
    submitted = '';
    Object.assign(sample, { streetName, townName, streetNameEn, townNameEn });
    sample.petition.bodyEn = 'We live on ' + streetNameEn + ', ' + townNameEn +
      '. We also write ' + streetName + ' and ' + townName + '.';
    const response = await request('http://127.0.0.1:' + server.address().port + '/api/tts/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Test petition', sourceLanguageCode: 'ta-IN', languageCode: 'hi-IN',
        petitionStreetId: sample.id, translateOnly: true,
      }),
    });
    const { text } = await response.json();
    assert.ok(response.ok && text.startsWith('सेवा में:'));
    assert.ok(text.includes('प्रेषक: ' + streetName + ', ' + townName));
    assert.ok(text.indexOf('प्रेषक:') < text.indexOf('विषय:'));
    assert.ok(text.includes('हम ' + streetName + ', ' + townName + ' में रहते हैं।'));
    assert.ok(submitted);
    for (const name of [streetName, townName, streetNameEn, townNameEn]) {
      assert.ok(!submitted.includes(name), submitted);
    }
  }
  console.log('Hindi petition address checks passed:', places.length);
} finally {
  globalThis.fetch = request;
  server.close();
  await rm(dir, { recursive: true, force: true });
}

