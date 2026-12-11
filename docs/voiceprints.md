# Recognize known voices

Speakers come back week after week, but every transcript starts again at "Speaker 1, Speaker 2". With
**Recognize known voices** on, the app remembers a stakeholder's voice, **with that person's consent**, and
suggests their name the next time a transcription hears it. It runs fully offline with the speaker model the
app already downloads for **Tell speakers apart**. Design and discussion: issue #287.

The rule that shapes everything below: **a voice only ever suggests a name. It never names anyone.** A wrong
name is worse than none, because it would land quietly in records, tasks and deliverables.

## How it works for the user

1. **Settings > Transcription > Recognize known voices.** Off by default. It needs the speaker model and
   Tell speakers apart.
2. **Name a speaker with a stakeholder** (or yourself) as today. Next to the name, **Remember voice** asks
   for that person's consent: "Kim Park agreed that their voice is remembered on this computer…". Nothing is
   saved until the box is ticked.
3. **Later meetings** show "Sounds like Kim Park" next to the speaker, with **Use** (names them, through the
   same step as naming by hand) and **Not them** (hides the hint for that recording; nothing about the voice is
   learned from it). A hint still open when the meeting goes into a digest (automatic or made by hand) goes with
   it: the analysis reads it as evidence in `materials/meetings.md` ("Speaker 2 sounds like Kim Park (STK-0002),
   strong match"; strong from a score of 0.85, likely below) and may propose that person in the record, and the
   reviewed meeting's **Names on this transcript** shows it again with Use and Not them. Only while it can still
   name someone: Recognize known voices is on, the person's voice is still remembered and they are still a
   stakeholder; a hint for a voice forgotten (or with the setting off) is not handed to the analysis, not shown and
   not used. Recordings that share one transcript file give the analysis no hints (it could not tell whose Speaker 1
   is meant); each still shows its own on its panel.
4. Each later confirmation of a remembered person (naming them, or Use) adds that recording's speech to their
   voice, only the stretches that sound like them (each scoring 0.5 or more against the voice), so a speaker
   diarization merged with someone else does not mix that person in. Correcting or removing a name takes back
   what it added.
5. **The stakeholder's page is where a voice is managed**: its **Voice** section shows how it stands, the consent
   (the wording, who recorded it and when), and every sample with the meeting and speaker it came from. Remove one
   sample there (the last one forgets the voice, consent and all), or **Forget voice**. Settings lists every voice,
   linking each to its stakeholder, with **Forget all**; your own voice (`me`) is managed there. Deleting a stakeholder in the
   dashboard forgets their voice. A stakeholder deleted by editing files is never suggested again and stays
   listed in Settings, to be forgotten.

Stakeholders with a remembered voice carry a **Voice remembered** tag in the list and on their page.

## Where voices are kept

```
~/.gtd/voiceprints/<binding>/binding.json   the workspace folder these voices belong to
~/.gtd/voiceprints/<binding>/STK-0001.json  one person's voice
```

- **Outside the workspace.** `stakeholders/` goes to git and workspaces often sync to OneDrive or Dropbox: not
  acceptable for biometric data. Same precedent as the workspace picture.
- **Private.** Folders `0700`, files `0600`. Written with `atomicWrite`, one change at a time across dashboards
  (`.lock` in the binding).
- **Never part of anything else.** Not in `update.md`, the digest, the meeting sources, run packages, exports or
  search. Agents never see it. The API lists voices without their samples. What a digest's analysis may see is
  only a suggestion's wording (speaker, stakeholder, strong or likely match), never a voice or a score.
- **Each file holds** the speaker model's id and SHA-256 (a print made with another model is stale and never
  compared), the consent (wording version, the person, who recorded it and when), and up to 20 samples, each the
  mean embedding of one confirmed speaker of one recording, with where it came from (meeting, file or version,
  audio and transcript SHA-256, label, date).
- **Moving a workspace.** A binding is named after the folder's path. A moved workspace finds its voices under
  the old path; Settings offers **Use them here** only when the old folder is gone (a move) and this workspace
  remembers no voice yet. A copy never gets them by itself: it may hold other stakeholders under the same ids.
- **Backups.** System backups (Time Machine and the like) include `~/.gtd`, so a forgotten voice may still be in
  an older backup.

## Which speech is used

Transcript lines are not clean samples: each decoded part gets one speaker even with a minority second voice,
voices are renumbered as the transcript meets them, and the times are padded for recognition. So samples come
from the **diarizer's own turns**:

- the transcription job reports which diarized voice became which `Speaker N` (`labels`);
- a sample is a stretch where that voice speaks and no other sound of the diarization does, with 0.2 s taken off
  each edge, at least 1.5 s long, cut into pieces of at most 10 s, up to 60 s and 20 pieces per speaker
  (`cleanIntervals` in `server/src/services/transcription/voices.ts`);
- the recording stores these **times only** (`speaker_voices`), never a voice. Remembering a voice reads those
  stretches from the recording again (a format other than WAV is converted again to a temporary file).

A recording without audio (an imported transcript, or a meeting whose recording was not kept) cannot be used.

## Matching

`server/src/services/voiceprints/matching.ts`. For each speaker of a new transcript, the mean of its clean speech
is compared (cosine) with every usable remembered voice:

| Rule | Starting value |
|---|---|
| A suggestion needs at least this score | 0.70 |
| …and this lead over the second-best voice (judged before anything is assigned) | 0.15 |
| Someone the meeting did not expect needs at least | 0.85 |
| A remembered voice needs this much clean speech before it suggests anything | 10 s |
| A speaker needs this much clean speech to be compared | 3 s |
| …and at least this share of it, sample by sample, must score 0.5 or more with that person | 75% |

The expected people are the queued meeting's participants; for Transcribe again, the record's attendees and
speakers and anyone named in the meeting's versions. Your own voice (`me`) always counts as expected. Two labels
can get the same suggestion: diarization sometimes splits one person in two. The opposite also happens: diarization
can merge two people into one speaker, whose mean then half-resembles one of them. The last rule catches that: each
clean stretch is also scored on its own, and a speaker whose speech is not mostly that person gets no suggestion.

The voice means are computed in the worker only when the setting is on and at least one voice is remembered,
compared at once, and dropped. Only `speaker_suggestions` (`{ label, ref, score }`, the transcript's hash and the
speaker model's hash) are kept.

### Measured so far

With the real speaker model, sherpa-onnx-node 2.0.1 and synthetic macOS voices (fictional speech):

- the same voice, other sentences: 0.84 to 0.96; other voices: 0.09 to 0.66 (the closest pair, two US female
  voices, 0.63);
- the CI real-model test: a remembered voice found again in a two-voice recording at 1.00, the voice never
  remembered at 0.48;
- diarization (the existing speaker detection) can merge two voices into one speaker. In the desktop app, a
  remembered voice's own stretches scored 0.91 and 0.93 while a merged guest's scored 0.23 and 0.26 against it:
  the consistency rule withholds that suggestion. A voice remembered from such a speaker still mixes two people;
  check who a label really is before remembering it.

Synthetic voices are clean studio speech. **Calibrate on real meetings before changing the values**:
`node scripts/voiceprint-calibration.mjs <manifest.json>` runs locally and prints only score distributions.

## The two confirm paths

- **A recording in the queue**: `PUT /api/meeting-queue/:id/recordings/:file/speakers` as before, and the
  suggestion actions under `/api/voiceprints/suggestions/…`, all under the queue lock.
- **A Transcribe again version of a kept meeting** (`meetingVersions.ts`): its speakers belong to that version
  (`versions[].speakers` in `meeting.json`), never to the meeting, since a new transcription numbers speakers
  anew. `PUT /api/meetings/:id/versions/:version/speakers` names them under the meeting's lock; the reviewed
  record keeps its own names. A click is refused when the version's transcript, the suggestion or the speaker
  model changed since the page showed it.

### A reviewed meeting's original transcripts

Once a meeting's review is done, its text lives in its own folder (`meetings/<id>/meeting.json`). The reviewed
version (`v1`) keeps, per recording, the speakers of its original transcript (`versions[0].originals[]`): the
recording as it was queued (name and hash), its kept audio (or null), the transcript and its hash, the names, and the
clean stretches (times only). They come from the queue: when a digest chooses its meetings, it pins the names and
stretches confirmed for the very transcript it takes in its batch file (`.situation-board/routines/`), and writes them
to a file of its update (`context-updates/<id>/.meeting-speakers.json`, never `update.md` or `materials/`) before the
update can be reviewed; no meeting leaves the queue until that file is checked to hold them. That file holds only the
speaker names (already in `update.md`), the stretch times and the suggestions still open (label, stakeholder id,
score, and the speaker model's hash), never a voice or consent, and it is removed once
the meeting's folder is written. It is inside the update's folder, so an agent working on the update could read it;
that is accepted, since it holds nothing biometric. When the folder is written, the stretches are copied into `v1` only
when the audio, the queued recording and the copied audio have the same hash, every stretch lies within the recording's
length and each label is one the copied transcript really has. The length is read from the copied audio's own header
when it is a WAV; for other formats it is the length the transcription measured, as handed over.

- **Naming**: `PUT /api/meetings/:id/versions/v1/speakers` with `recording` (its name as queued) names that recording's
  transcript under the meeting's lock, after checking the transcript's bytes and labels. A recording is chosen by its
  name, never by a label or a hash: two recordings may both have a "Speaker 1", and even the same transcript.
- **Remember voice** uses the folder source with the same `recording`, and needs its audio kept and its stretches.
- **The record is separate**: these names never change the confirmed record, its hash, the transcript files or
  search. Changing the record goes through a correction (**Suggest corrections** on the Record tab).
- **Retraction** removes only samples of that exact recording (its kept audio, by name and hash), transcript and
  label, decided under the same lock as naming. A sample taken from the same recording while it was queued is the same
  speech: it is replaced, never counted twice, and goes with a correction. Since this is per transcript (also in the
  queue and for Transcribe again versions), a sample taken from an older transcript of the same recording stays when
  a name on the current one is changed; remove it on the stakeholder's page if it is wrong.
- **Remember voice** also reads the original transcript itself: one edited or removed on disk is refused, also when
  that happens while the voice is being read.
- **Meetings reviewed earlier** have no stretches: naming starts once from the names given in the queue (as their
  update saved them); remembering a voice needs Transcribe again while the recording is kept.
- **Names from the confirmed record** (name each speaker once): a speaker the confirmed record names with a
  stakeholder (or you) becomes that label's name on the recording's original transcript, so it need not be named
  again. Only a label with no name yet: a name given in the queue or on the page always stays. Only when the
  record's saved evidence (`speakers_evidence`) is the very transcript `v1` lists with that hash, the label is in
  its text, and no other recording shares that transcript file; never a name without a stakeholder, nor someone who
  is no longer one. It happens when the folder is written, and for a folder that exists already (one written
  before, or a correction that finished later) under the meeting's lock, which record counts being decided again
  under that lock. Nothing is taken while anything it needs cannot be read (an update, the stakeholders, a
  transcript the record names): a later try takes it then. Each record version is taken once
  (`versions[0].record_fills`), so a name removed afterwards is not given back. A correction counts only once it is
  finished, never while it is in review. Taking a name never remembers a voice: Remember voice still asks for consent.
- **Suggestions**: the open ones handed over are kept per recording (`originals[].suggestions`, with the speaker
  model's hash) for that transcript only. The page shows them only while that model is the one in use; **Use** and
  **Not them** send the folder source with `recording`, and are refused when the transcript, the suggestion or the
  model changed.

### Recordings kept for a while to remember voices

With Keep recordings off, a recording used to leave with the queue once its transcript was in a digest, so on the
automatic path there was hardly a moment to remember a voice. With Recognize known voices on, the user can choose to
keep each recording for a limited time instead (`keep_recordings_for_voices` in the transcription settings: days, 14
when the user says yes; 0 for no; null until asked). It is a separate choice from Keep recordings (for good) and from an
update's kept files (`voiceRetention.ts`, `voiceRecordings.ts`):

- **Decided per recording when the digest is made**, the same way for scheduled, after-meeting, Make digest now and
  one-meeting digests: a complete recording whose transcript goes into the digest, and that would otherwise leave
  with the queue, goes into the digest's `materials/` as a recording only (`recordings[].file`, never one of its kept
  `files`), with its deadline (`audio_until`) and the moment it left the queue (`audio_since`). Its clean stretches go
  with the speaker handoff as for a kept recording. Only with meeting text kept: naming after review needs the
  transcript. Each needs room: the total of such recordings still on disk (kept, waiting for removal, in the trash or
  in a draft) stays within 20 GB, two copies of it take at most a quarter of the free space, and the disk keeps at
  5% of its size free afterwards, at least 2 GB (a small disk keeps room for the system) and at most 10 GB (5% of a
  large disk would otherwise refuse a small recording with plenty of space free). Without room the recording leaves with the queue as before
  (`audio_not_kept: no_room`), and the digest's result, the review and the meeting's page say so. If the disk still
  fills while the digest copies it, the digest is made again keeping none, and says so.
- **Carried with its deadline**: when the review is done, the meeting's folder lists it in `audio` with `until` and
  `since`; it never stays among the update's kept files. A copy that would need room the disk no longer has is not
  installed (`audio_removed` with `no_room`); the meeting gets its text. A copy left in materials by an install cut
  short is removed by the next cleanup, and abandoned folder drafts by the regular check. Before the queue copy goes,
  the digest's copy must be there with the recording's bytes, unless keeping it ended meanwhile. The deadline goes with the folder through versions, the
  trash and a restore.
- **Unusable once its time is up** (or once temporary keeping was stopped after it was kept:
  `voice_recordings_revoked_at`, set when Recognize known voices or the choice is turned off, and recorded with the
  workspace too in `.situation-board/voice-recordings.json`, so it holds wherever the workspace goes; settings that
  exist but cannot be read count as stopped), before its file is
  removed: as `meeting.json` is read, such a recording moves from `audio` to `audio_removed` (marked `pending`), so
  Listen, opening the file, Remember voice (also an extraction in flight, which checks again before saving) and
  Transcribe again stop, and a waiting Transcribe again of it is dropped. Its update's materials are gated the same way,
  and so is every other file route: the workspace file route, @-mentions and task packages, the materials list, and
  the trash, decided by the file's real path.
- **Removed** at start and every ten minutes after (with the routines check), at once after turning it off, and with
  **Remove now** on the meeting's page (which also takes any copy left in materials): under the corrections lock and
  the meeting's lock, `meeting.json` first records the recording as going, then its file is removed, then the record
  is marked done; a removal cut short is finished on the next check. Only a plain file with the recorded bytes is
  removed: one replaced by hand stays (and is reported), one that cannot be read stays pending. Each check works on
  one workspace from start to end. A restore removes what ran out in the trash before the meeting shows again. In an
  update's materials and in the trash the deadline in `update.md` or `meeting.json` is that record. Naming every
  speaker or remembering every voice does not end the time early. Names, transcripts and remembered voices stay, and
  turning it on again never brings a removed recording back.

## The lifecycle, and what is checked when

Remembering a voice is bound to what the user confirmed: the person comes from the name on the label, never from
the request. Before anything is read, the source, the transcript hash, the name and the setting are checked; the
recording's bytes are checked against its hash. Then, **under the store's lock, right before saving**:

- the label must still be named that person, on the same transcript and recording;
- nothing may have been forgotten in that workspace since the extraction started (a counter in `binding.json`);
- the person's voice must be the revision the extraction started from.

So an extraction that started before a Forget, a correction or another sample can never bring a voice back.

## Remaining risks

- The open set: someone never remembered who sounds like someone who was. The margin and the expected-people rule
  lower it; the user's click is the guard.
- The values come from synthetic voices; real meetings (laptop mics, compressed calls, overlap) will score lower.
- A voice remembered from a speaker diarization merged with another person carries both.
- Local processes and other users with access to this account can read `~/.gtd`, like the rest of the app's data.
- Recognising voices in the live transcript, people who are not stakeholders, and sharing voices between
  computers are out of scope.

## Privacy and the law

A voiceprint used to recognise someone is biometric data: special-category data under the GDPR (Art. 9), named
explicitly by Illinois' BIPA, and sensitive data under Brazil's LGPD. That is why the feature is off by default,
asks for consent per person and keeps the wording version, stays on this computer outside the workspace, is never
shared, and is easy to forget. Offline and local lowers the risk; it does not remove the duty to ask.

### Consent and moved-store concurrency

A consent submission includes the person shown in the dialog (`consent_ref`). If another window
renames the speaker before submission, the API refuses it and asks the user to reopen the dialog.
Moved-store relinking and deletion share a lock and also lock the source binding; a successful
forget cannot be followed by an already-running relink publishing those voices. Relinking validates
all source prints before copying any, and refuses damaged prints without removing their files.
These locks do not make copying multiple files a crash-atomic transaction: interruption or a write
failure can still leave copies in both bindings. Preserve the source until recovery is complete.
