// Tests for the daily check that warns Jack before ElevenLabs removes one of
// MAISIE's voices. fetch is replaced with fixed answers, so nothing reaches
// api.elevenlabs.io; alerts are written to the Firestore emulator.

import { afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setUp, reset, read, seed } from './helpers.mjs';

const fromFunctions = createRequire(new URL('../../functions/package.json', import.meta.url));
const admin = fromFunctions('firebase-admin');
const { checkVoiceRemovals, ELEVENLABS_VOICE_ID, TTS_MODEL } = fromFunctions('./lib/voice.js');

const NOW = new Date('2026-12-02T12:15:00Z'); // 07:15 ET
const TODAY = '2026-12-02';
const SALLY = ELEVENLABS_VOICE_ID['female-british'];

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/**
 * Answers ElevenLabs Get Voice requests: `answers[voiceId]` is a status or a
 * voice body; any voice not named answers 200 with no removal date. Requests to
 * the Firestore emulator go through untouched.
 */
function serve(answers = {}) {
  const requested = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.elevenlabs.io/')) return realFetch(url, init);
    requested.push({ url: String(url), key: init?.headers?.['xi-api-key'] });
    const id = String(url).split('/').pop();
    const answer = answers[id] ?? { name: 'Some voice', sharing: { disable_at_unix: null } };
    if (typeof answer === 'number') return new Response('{"detail":"no"}', { status: answer });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return requested;
}

const db = () => admin.firestore();

before(setUp);
beforeEach(reset);

describe('The speech model', () => {
  it('is Flash v2.5, the replacement ElevenLabs names for Turbo v2.5', () => {
    assert.equal(TTS_MODEL, 'eleven_flash_v2_5');
  });
});

describe('Voice removal check', () => {
  it('reads all four voices with the API key', async () => {
    const requested = serve();
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.deepEqual(
      requested.map(r => r.url).sort(),
      Object.values(ELEVENLABS_VOICE_ID).map(id => `https://api.elevenlabs.io/v1/voices/${id}`).sort(),
    );
    assert.ok(requested.every(r => r.key === 'test-key'));
  });

  it('raises an alert naming the voice and its removal date', async () => {
    serve({ [SALLY]: { name: 'Sally Ford', sharing: { disable_at_unix: 1799000000 } } });
    await checkVoiceRemovals(db(), 'test-key', NOW);

    const alert = await read('alerts/voice-removal-female-british');
    assert.equal(alert.type, 'voice-removal');
    assert.equal(alert.dismissed, false);
    assert.equal(alert.briefingDate, TODAY);
    assert.match(alert.message, /Sally Ford/);
    assert.match(alert.message, /British female voice/);
    assert.match(alert.message, /January 3, 2027/);
    assert.equal(await read('alerts/voice-removal-female-american'), undefined);
  });

  it('writes no alert, and clears an old one, when no removal is scheduled', async () => {
    await seed('alerts/voice-removal-female-british', { type: 'voice-removal', message: 'old', dismissed: false, briefingDate: '2026-12-01' });
    serve({ [SALLY]: { name: 'Sally Ford', sharing: { disable_at_unix: null } } });
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.equal(await read('alerts/voice-removal-female-british'), undefined);
  });

  it('treats a voice with no sharing block as not being removed', async () => {
    serve({ [SALLY]: { name: 'Sally Ford' } });
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.equal(await read('alerts/voice-removal-female-british'), undefined);
  });

  it('raises an alert when ElevenLabs no longer has the voice', async () => {
    serve({ [SALLY]: 404 });
    await checkVoiceRemovals(db(), 'test-key', NOW);

    const alert = await read('alerts/voice-removal-female-british');
    assert.equal(alert.type, 'voice-removal');
    assert.match(alert.message, /no longer has/);
  });

  it('treats voice_not_found under another status as a voice that is gone', async () => {
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith('https://api.elevenlabs.io/')) return realFetch(url, init);
      if (String(url).endsWith(SALLY)) {
        return new Response(JSON.stringify({ detail: { status: 'voice_not_found', message: 'not found' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ name: 'Some voice', sharing: null }), { status: 200 });
    };
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.match((await read('alerts/voice-removal-female-british')).message, /no longer has/);
  });

  it('says so when the API key cannot read voices', async () => {
    serve(Object.fromEntries(Object.values(ELEVENLABS_VOICE_ID).map(id => [id, 401])));
    await checkVoiceRemovals(db(), 'test-key', NOW);

    const alert = await read('alerts/voice-check-failed');
    assert.equal(alert.type, 'voice-check-failed');
    assert.match(alert.message, /permission to read voices/);
  });

  it('clears the "cannot check" alert once the key works again', async () => {
    await seed('alerts/voice-check-failed', { type: 'voice-check-failed', message: 'old', dismissed: false, briefingDate: '2026-12-01' });
    serve();
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.equal(await read('alerts/voice-check-failed'), undefined);
  });

  it('changes nothing on any other ElevenLabs error', async () => {
    await seed('alerts/voice-removal-female-british', { type: 'voice-removal', message: 'kept', dismissed: false, briefingDate: '2026-12-01' });
    serve({ [SALLY]: 500 });
    await checkVoiceRemovals(db(), 'test-key', NOW);

    assert.equal((await read('alerts/voice-removal-female-british')).message, 'kept');
  });

  it('keeps a dismissal for the rest of the day, and raises the alert again the next day', async () => {
    serve({ [SALLY]: { name: 'Sally Ford', sharing: { disable_at_unix: 1799000000 } } });
    await checkVoiceRemovals(db(), 'test-key', NOW);
    await db().doc('alerts/voice-removal-female-british').update({ dismissed: true });

    await checkVoiceRemovals(db(), 'test-key', NOW);
    assert.equal((await read('alerts/voice-removal-female-british')).dismissed, true);

    await checkVoiceRemovals(db(), 'test-key', new Date('2026-12-03T12:15:00Z'));
    const next = await read('alerts/voice-removal-female-british');
    assert.equal(next.dismissed, false);
    assert.equal(next.briefingDate, '2026-12-03');
  });
});
