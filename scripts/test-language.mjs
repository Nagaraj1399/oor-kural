import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.ts';
import { guardTeluguSafetyTranslation } from '../server/sarvam.ts';
import { configureStoreDirForTest } from '../server/store.ts';
import { SAMPLE_STREET_RECORD as sample } from '../shared/sampleStreet.ts';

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

