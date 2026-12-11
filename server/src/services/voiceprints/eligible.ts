import { SPEAKER_MODEL, TranscriptionModelService } from '../transcriptionModels';
import { StakeholderService } from '../stakeholderService';
import { VoiceprintStore } from './store';

/**
 * Who a "sounds like" suggestion may still name, now: Recognize known voices is on (with Tell speakers apart), and the
 * person's voice is still remembered here, made with the speaker model in use, and they are still a stakeholder (or
 * `me`). A suggestion made before the user turned recognition off, forgot the voice or deleted the stakeholder is
 * never shown, handed to an analysis or used. Empty whenever any of it cannot be read: then no suggestion counts.
 *
 * Apart from voiceprints/service.ts, which imports the digest: the digest needs this too.
 */
export async function suggestibleRefs(workspace: string, deps: {
  models?: TranscriptionModelService; store?: VoiceprintStore; stakeholders?: StakeholderService;
} = {}): Promise<Set<string>> {
  try {
    const settings = await (deps.models ?? new TranscriptionModelService()).readSettings();
    if (settings.recognize_voices !== true || settings.speakers !== true) return new Set();
    const people = new Set((await (deps.stakeholders ?? new StakeholderService()).listStakeholders('people')).map((p) => p.id));
    const model = SPEAKER_MODEL.files[1]!.sha256;
    return new Set((await (deps.store ?? new VoiceprintStore()).list(workspace)).flatMap((p) => (
      'damaged' in p || p.model.sha256 !== model || (p.ref !== 'me' && !people.has(p.ref)) ? [] : [p.ref]
    )));
  } catch {
    return new Set();
  }
}
