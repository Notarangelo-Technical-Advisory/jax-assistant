// MAISIE's ElevenLabs voices, the model that speaks them, and the daily check
// that warns Jack before ElevenLabs takes a voice away.
//
// A voice and a model are separate in ElevenLabs: any voice ID works with any
// model named in the request. So a new model needs only TTS_MODEL changed here.
//
// The voices come from the ElevenLabs Voice Library. Their creators can stop
// sharing them at any time; MAISIE then keeps a voice only until its notice
// period ends (`sharing.disable_at_unix` on the Get Voice answer).

import * as admin from "firebase-admin";
import {ET_ZONE, etDateKey} from "./et-time";

/**
 * The model for every speech request. ElevenLabs lists the Turbo v2.5 model
 * MAISIE used before as deprecated, and names this one as its replacement.
 */
export const TTS_MODEL = "eleven_flash_v2_5";

/** MAISIE's voice choices. `female-british` is Sally Ford, the default. */
export const ELEVENLABS_VOICE_ID: Record<string, string> = {
  "female-american": "WyFXw4PzMbRnp8iLMJwY",
  "male-american": "ZoiZ8fuDWInAcwPXaVeq",
  "female-british": "kBag1HOZlaVBH7ICPE8x",
  "male-british": "onwK4e9ZLuTAKqWW03F9",
};

/** How the dashboard's voice choice names each key. */
const VOICE_LABEL: Record<string, string> = {
  "female-american": "American female voice",
  "male-american": "American male voice",
  "female-british": "British female voice",
  "male-british": "British male voice",
};

const CHECK_FAILED_ID = "voice-check-failed";

/** "January 3, 2027", in Eastern time. */
function etLongDate(d: Date): string {
  return d.toLocaleDateString("en-US", {
    timeZone: ET_ZONE, month: "long", day: "numeric", year: "numeric",
  });
}

/**
 * Writes an alert unless one with this ID was already written today, so a
 * dismissal holds for the rest of the day. A new day raises it again.
 */
async function raiseAlert(
  db: admin.firestore.Firestore,
  id: string,
  type: string,
  message: string,
  today: string
): Promise<void> {
  const ref = db.collection("alerts").doc(id);
  const existing = await ref.get();
  if (existing.exists && existing.data()?.["briefingDate"] === today) return;
  await ref.set({
    type,
    message,
    dismissed: false,
    briefingDate: today,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

/**
 * Reads each MAISIE voice from the ElevenLabs Get Voice API and raises a
 * dashboard alert for any voice that is scheduled for removal or already gone.
 * When the API key cannot read voices, it says so on the dashboard instead.
 * Any other failure is logged and changes nothing.
 */
export async function checkVoiceRemovals(
  db: admin.firestore.Firestore,
  apiKey: string,
  now: Date
): Promise<void> {
  const today = etDateKey(now);
  let checked = 0;

  for (const [key, voiceId] of Object.entries(ELEVENLABS_VOICE_ID)) {
    const label = VOICE_LABEL[key] ?? key;
    const alertId = `voice-removal-${key}`;
    let response: Response;
    try {
      response = await fetch(`https://api.elevenlabs.io/v1/voices/${voiceId}`, {
        headers: {"xi-api-key": apiKey},
      });
    } catch (err) {
      console.error(`[voiceRemovalCheck] ${key}: request failed:`, err);
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      await raiseAlert(db, CHECK_FAILED_ID, "voice-check-failed",
        "MAISIE cannot check whether ElevenLabs is removing her voices: " +
        "the ElevenLabs API key has no permission to read voices.", today);
      return;
    }

    // ElevenLabs may report a missing voice as `voice_not_found` in the body
    // under a status other than 404, so either one means the voice is gone.
    const body = response.ok ? "" : await response.text().catch(() => "");
    if (response.status === 404 || body.includes("voice_not_found")) {
      await raiseAlert(db, alertId, "voice-removal",
        `ElevenLabs no longer has MAISIE's ${label} (voice ID ${voiceId}). ` +
        "Choose a replacement voice.", today);
      checked++;
      continue;
    }

    if (!response.ok) {
      console.error(`[voiceRemovalCheck] ${key}: ElevenLabs ${response.status}`);
      continue;
    }

    const voice = await response.json() as {
      name?: string;
      sharing?: {disable_at_unix?: number | null} | null;
    };
    checked++;
    const disableAt = voice.sharing?.disable_at_unix;
    if (typeof disableAt === "number") {
      const name = voice.name || voiceId;
      await raiseAlert(db, alertId, "voice-removal",
        `ElevenLabs will remove the voice ${name}, MAISIE's ${label}, ` +
        `on ${etLongDate(new Date(disableAt * 1000))}. Choose a replacement voice before then.`,
        today);
    } else {
      await db.collection("alerts").doc(alertId).delete();
    }
  }

  // The key can read voices again: clear an old warning that it could not.
  if (checked > 0) await db.collection("alerts").doc(CHECK_FAILED_ID).delete();
}
