import assert from 'node:assert/strict';
// Catalogs imported statically: loading them by language at run time breaks under tsx on Node 20.
import { translator } from '../../../server/src/i18n/messages';
import { en } from '../../../server/src/i18n/en';
import * as jaModule from '../../../server/src/i18n/ja';
import { canFindSpeakersAgain, findSpeakersBlocked, findSpeakersBody, speakersFailure, stopToasts, stopTranscriptionUrl, transcriptionBody, transcriptionTitle, versionLine } from './meetingVersions';
import type { MeetingDetail } from '@/types';
import type { Catalog } from '../../../server/src/i18n/messages';

// tsx may hand the default export over wrapped once more, depending on the module format it loads it in.
const jaRaw = (jaModule as unknown as { default: Catalog | { default: Catalog } }).default;
const ja: Catalog = 'default' in jaRaw ? (jaRaw as { default: Catalog }).default : jaRaw;

const t = translator(en);
const detail = { versions: [{ id: 'v1', at: '', made_from: 'review', model: null, correction: null, current: true }] } as unknown as Pick<MeetingDetail, 'versions'>;

// Offered only where the transcript shown was made from the recording, on a meeting with versions, never when deleted.
assert.equal(canFindSpeakersAgain({ retranscribable: true, speakers_again: true }, detail, false), true);
assert.equal(canFindSpeakersAgain({ retranscribable: true, speakers_again: false }, detail, false), false, 'a transcript from elsewhere');
assert.equal(canFindSpeakersAgain({ retranscribable: false, speakers_again: true }, detail, false), false, 'no kept recording');
assert.equal(canFindSpeakersAgain({ retranscribable: true, speakers_again: true }, { versions: [] }, false), false, 'no folder');
assert.equal(canFindSpeakersAgain({ retranscribable: true, speakers_again: true }, detail, true), false, 'deleted');

// Stop and Dismiss name the request the page showed.
assert.equal(stopTranscriptionUrl('MQ-2026-0003', { request: 'a b' }), '/api/meetings/MQ-2026-0003/transcriptions?request=a%20b');
assert.equal(stopTranscriptionUrl('MQ-2026-0003', null), '/api/meetings/MQ-2026-0003/transcriptions', 'nothing shown: the plain path');
assert.equal(stopTranscriptionUrl('MQ-2026-0003', null), '/api/meetings/MQ-2026-0003/transcriptions');

// A version made by Find speakers again says so instead of naming a transcription model.
assert.equal(versionLine(t, { made_from: 'transcription', model: 'speaker-detection', correction: null, only_speakers: true }, {}, '12 Dec'), 'Speakers found again, 12 Dec');
assert.equal(versionLine(t, { made_from: 'transcription', model: 'base', correction: null, only_speakers: false }, { base: 'Whisper Base' }, '12 Dec'), 'Whisper Base, 12 Dec');
assert.equal(versionLine(t, { made_from: 'review', model: null, correction: null }, {}, '1 Dec'), 'As reviewed, 1 Dec');
assert.equal(versionLine(t, { made_from: 'transcription', model: 'speaker-detection', correction: null }, {}, '12 Dec'), 'Speakers found again, 12 Dec', 'saved without its mark by an older dashboard');

// A run on the transcript shown says so; one waiting says when it starts.
assert.match(transcriptionBody(t, { status: 'running', only_speakers: true }), /transcript shown now stays in use/);
assert.match(transcriptionBody(t, { status: 'running', only_speakers: false }), /transcript you reviewed/);
assert.equal(transcriptionBody(t, { status: 'pending', only_speakers: true }), t('meetingVersions.itStartsWhenTheMeetings'));

// Shown but not possible yet: the reason in plain words.
assert.equal(findSpeakersBlocked(t, { speakers_again_blocked: 'speaker_model' }), 'Download the speaker model in Settings > Transcription first.');
assert.equal(findSpeakersBlocked(t, { speakers_again_blocked: 'too_long' }), 'This recording is too long for speaker detection.');
assert.equal(findSpeakersBlocked(t, { speakers_again_blocked: null }), null);

// Stop and Dismiss speak the interface language.
assert.deepEqual(stopToasts(t, { status: 'failed' }), { done: 'Dismissed.', failed: 'Could not stop it. Try again.' });
assert.equal(stopToasts(translator(ja, 'ja'), { status: 'running' }).done, '停止しました。途中の結果は残していません。');

// The notice says what runs.
assert.equal(transcriptionTitle(t, { status: 'running', only_speakers: true }, 'speaker-detection', ' 40%'), 'Finding speakers again 40%');
assert.equal(transcriptionTitle(t, { status: 'pending', only_speakers: true }, 'speaker-detection', ''), 'Waiting to find speakers again');
assert.equal(transcriptionTitle(t, { status: 'failed', only_speakers: true }, 'speaker-detection', ''), 'The speakers were not found again.');
assert.equal(transcriptionTitle(t, { status: 'running', only_speakers: false }, 'Whisper Base', ''), 'Transcribing again with Whisper Base');
assert.equal(transcriptionTitle(translator(ja, 'ja'), { status: 'pending', only_speakers: true }, '', ''), '話者の再検出を待っています', 'in the interface language');

// Find speakers again names the version shown, so one chosen elsewhere meanwhile is refused.
assert.deepEqual(findSpeakersBody('call.wav', [{ id: 'v1', current: false }, { id: 'v2', current: true }]), { file: 'call.wav', only: 'speakers', version: 'v2' });
assert.deepEqual(findSpeakersBody('call.wav', []), { file: 'call.wav', only: 'speakers' });

// A failure is worded from its reason, in the interface language; an older request keeps its own words.
assert.equal(speakersFailure(t, { reason: 'no_clear_voice', error: 'x' }), 'No voice was clear enough to tell the speakers apart.');
assert.equal(speakersFailure(translator(ja, 'ja'), { reason: 'no_clear_voice', error: 'No voice was clear enough' }), '話者を区別できるほどはっきりした声がありませんでした。');
assert.equal(speakersFailure(t, { reason: 'failed', error: 'stopped (/Users/fictional/x)' }), 'Speaker detection failed. Try again.');
assert.equal(speakersFailure(t, { reason: null, error: 'Older words.' }), 'Older words.');

// Every catalog has the new words.
for (const key of ['meetingVersions.findSpeakersAgain', 'meetingVersions.findSpeakersAgainHint', 'meetingVersions.speakersFoundAgain', 'meetingVersions.whenItIsDoneSpeakers', 'meetingVersions.downloadTheSpeakerModelFirst', 'meetingVersions.tooLongForSpeakerDetection', 'meetingVersions.stoppedNothingKept', 'meetingVersions.reasonNoClearVoice', 'meetingVersions.reasonChanged', 'meetingVersions.reasonNotThisRecording', 'meetingVersions.reasonFailed', 'meetingVersions.findSpeakersAgainConfirmMessage'] as const) assert.ok(en[key] && ja[key], key);

console.log('meetingVersions: ok');
