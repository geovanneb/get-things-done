# Recognize known voices

Speakers come back week after week, but every transcript starts again at "Speaker 1, Speaker 2". With
**Recognize known voices** on, the app remembers a stakeholder's voice, **with that person's consent**, and
suggests their name the next time a transcription hears it. It runs fully offline with the speaker model the
app already downloads for **Tell speakers apart**. Design and discussion: issue #287.

The rule that shapes everything below: **a voice only ever suggests a name. It never names anyone.** A wrong
name is worse than none, because it would land quietly in records, tasks and deliverables.

## How it works for the user

1. **Settings > Voices > Recognize known voices** (`/settings/voices`). Off by default. It needs the speaker
   model and Tell speakers apart (Settings > Transcription).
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

### Voices to learn

While Recognize known voices is on, a **Voices to learn** card (on the Meetings page, with **Manage voices**, and at the top of
Settings > Voices) lists people named in recent meetings whose voice can be learned there: one row per person,
from their newest such meeting ("also in 2 other meetings"), with **Listen** and **Remember voice** (the same consent
dialog), or **Add this meeting to their voice** for a voice remembered with too little speech (no consent asked again,
with the seconds it still needs). The row acts only once its transcript was read and verified, so the voice can be
checked first; otherwise it points to the meeting. A voice learned leaves the list. **Not now** hides a person, per
workspace and in this browser, until a newer meeting of theirs comes in (the same recording moved, transcribed again,
or an older one coming first never brings them back). The rows share one read of the people and voices, and one clip
plays at a time. The card shows nothing when there is nothing to learn.

`GET /api/voiceprints/to-learn` lists one item per person (at most 20, those with the newest meetings first), from
their newest recording where all of these hold, so that Remember voice would be accepted there, and counts the other
meetings that qualify too:

- the person is a stakeholder (or `me`) named on that transcript; a typed name never counts;
- the transcript can still be named: a queued recording's final transcript (present on disk with the hash its names
  were given on) of a meeting no digest holds, or, for a kept meeting that is not deleted, the current Transcribe again
  version's speakers or a recording's original transcript that the current version shows (the source is the same one
  the meeting page's naming sends);
- the recording is still there (listed and present; never read), and the speaker has clean speech of their own;
- no sample of the person's voice came from that meeting's same recording;
- the person has no remembered voice yet (a first voice, with their consent), or one with too little speech to suggest
  their name (`adding: true`, with `seconds_needed`): the row then reads **Add this meeting to Kim Park's voice** and
  asks no consent again, as for any later confirmation. A ready voice learns from each later naming by itself, and a
  damaged voice or one made with another speaker model is never listed.

Remember voice from a queued recording is refused while a digest is being made from its meeting, also when the digest
starts while the voice is being read (checked again under the store's lock, before saving).

It reads the queue, the meetings list and each meeting's folder manifest (and an original's transcript, to check its
labels, as Remember does), and changes nothing. Each row reuses that meeting's own naming row, bound to its source,
so the stale-write checks and consent are the same path as on the meeting page.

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

## Which speakers are shown

Speaker detection, set to tell similar voices apart, also splits one person into many voices, most of them a
"yes" or one word (#481). After it, the worker joins them (`server/src/services/transcription/merge.ts`): each
detected voice's clean stretches (the rules below, up to 30 per voice) are embedded with the same model, and the two
groups that sound most alike are joined, again and again, while their mean voices are at least 0.55 alike. Two groups
that talk over each other for 5 s or more, and for at least a tenth of the smaller one's speech, are two people and are
never joined, also after either of them has joined others (a group is checked again each time it grows), unless
their voices are at least 0.85 alike: then the detection heard one voice twice over the same stretch, and the
dashboard's log says so for each such join (its similarity and overlap only). In the
measurements below, of the pairs of detected voices with 20 s or more each, two different people were at most 0.59
alike (rooms with a speakerphone, reverb or a heavy codec were not measured and may bring voices closer). When the
meeting says how many people it expected (a queued meeting's participants, or for **Transcribe again** the attendees
of its record, plus you), only that count goes to the worker, never who; a group among them makes the count unknown,
and none is sent. If at least two more labels than expected are left, the smallest, if heard less than 60 s, joins
the remaining speaker it sounds most like, when they are at least 0.5 alike and do not talk over each other; one alike
with nobody keeps its label, and anyone with more speech is never joined this way. The app cannot tell which label is
a guest: a guest who spoke briefly may share someone else's label. Such a joined part keeps the label in the
transcript but is never used as that voice's sample: not for suggestions, and not when you remember the voice. A
voice with no clean stretch, and a group heard for less than 20 s (or a tenth of all speech, in a short recording),
get no label. So a voice heard only in short sounds or backchannels usually gets no label of its own; a
short fragment may also join a speaker it sounds like, and a guest who says very little may be left unlabeled. Where
two joined parts overlap, that stretch is never a clean sample. If joining fails, or there is no clean speech to
compare, the speakers stay as the detection found them.

Measured on six public AMI meetings with four people each, on the detection's turns (not transcript lines), run through
the worker: 25.5 labels per meeting before, 4.0 after; speech under a label whose main person is someone else 2.1%
before and after; speech with no label 4.1% before, 6.0% after. The later rules were measured by replaying the joining
on the detection's turns and embeddings saved once per recording (which gave the same numbers as above for the earlier
rules). Joining one voice heard twice: 3.8 labels (the one meeting where a person overlapped themselves now has them
once), the same 2.1% and 6.0%. On 30 public VoxConverse recordings (CC BY 4.0, two or three people each): 1.9 labels
per recording for 2.4 people, 17 of 30 exact and none with too many, 6.5% under the wrong person (mostly where the
detection itself heard two people as one), 4.0% unlabeled, unchanged by that rule. The expected count changed nothing
on either set, with the true count or one more (someone who did not come): no recording had more than one label too
many. With a count one to three below the truth it joined only one 24 s fragment, rightly; without the 60 s limit,
two below, wrong speech rose from 2.1% to 3.5% on AMI. Suggestions and remembered samples use the joined speakers, so they
match the labels shown.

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

The expected people are the queued meeting's participants; for Transcribe again, the current record's attendees and
speakers (a finished, confirmed correction's once one counts; an open one changes nothing) and anyone named in the
meeting's versions. Your own voice (`me`) always counts as expected. Two labels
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

### The speaker model

Since Dec 2026 the voice model is 3D-Speaker CAM++ trained on Chinese and English speech (Apache-2.0, 28 MB, pinned by
URL, size and SHA-256 in `transcriptionModels.ts`), replacing 3D-Speaker ERes2Net base (Chinese only). Compared on
public data with the app's own pipeline (6 AMI meetings, 30 VoxConverse recordings, the Japanese JVNV corpus for
voices alone; ten candidates, each licence checked): fewer mistakes telling two voices apart (3.2% / 1.3% / 6.8%
against 4.5% / 6.1% / 12.7%), the same person found in another meeting more surely (0.7% against 1.5% of single
stretches), voices embedded twice as fast and about 0.7 GB of memory instead of 1 GB while finding speakers. Measured
again on the speaker steps as they ship (Find speakers again, a voice heard twice, moved lines), speech under the
wrong person: VoxConverse 2.16% against 4.83%, AMI 1.73% against 1.67% (one meeting's noise). The thresholds were
measured for it: `SAME_SPEAKER` 0.85 (`voices.ts`), `JOIN_SIMILAR` 0.65 and `EXPECTED_JOIN` 0.55 (`merge.ts`, with the
numbers); `DUPLICATE_SIMILAR` stays 0.85 and the suggestion rules above stay. No public Japanese meeting recordings were
available, so Japanese was measured on voices only.

When the app moves to another speaker model:

- **Settings > Transcription** says a better speaker model is available and offers its download. Until it is
  downloaded the earlier one is not used, so transcripts have no speakers (the record of the earlier install is how
  the page knows).
- **Remembered voices** of the earlier model are stale: never compared, marked "Made with an older speaker model"
  on the person's page, and never deleted. A print keeps only the means of the speakers that were confirmed, not
  where in the recording each one spoke, so it cannot be converted. Instead:
  - **By itself**, once the new model is here (a minute after the dashboard starts, and after transcription changes,
    at most every few minutes): for each stale voice, the recordings still kept where the user named that person
    (a queued meeting, or a reviewed one kept for remembering voices) are read again, newest first, through
    Remember's own checks, until the voice is ready. The person consented already and every stretch is a naming the
    user confirmed, so nothing is asked; no new person is ever learned this way.
  - **Voices to learn** lists the rest: a stale voice with a recording to learn from shows **Remember again** (no
    consent asked, theirs stands); one without says it is remembered again from the next meeting where they are named,
    which naming does by itself as for any remembered voice.

## The two confirm paths

- **A recording in the queue**: `PUT /api/meeting-queue/:id/recordings/:file/speakers` as before, and the
  suggestion actions under `/api/voiceprints/suggestions/…`, all under the queue lock.
- **A Transcribe again version of a kept meeting** (`meetingVersions.ts`): its speakers belong to that version
  (`versions[].speakers` in `meeting.json`), never to the meeting, since a new transcription numbers speakers
  anew. `PUT /api/meetings/:id/versions/:version/speakers` names them under the meeting's lock; the reviewed
  record keeps its own names. A click is refused when the version's transcript, the suggestion or the speaker
  model changed since the page showed it.

### A meeting whose update waits for its review

Between the queue and the meeting's own folder, a digest meeting is held by its context update (`ready`, `analyzing`,
`in_review`, `approved` or `applying`). Its recordings can be named there too (`reviewSpeakers.ts`):

- **The source** is `{ kind: 'review', update, meeting, recording, transcript_sha256 }`: one recording as queued, of one
  queued meeting the update holds, with its transcript in the update's `materials/`. The transcript's bytes are hashed
  on every read and must be the hash the digest recorded and the page showed; another update holding the meeting, a
  done update or a deleted meeting is refused.
- **Naming**: `PUT /api/meetings/:id/review-speakers` writes the names into the update's `.meeting-speakers.json` entry
  for that recording (one is added, with no stretches, for a recording that had none), under the update's lock. The
  meeting's folder takes its names from that entry when the review is done, as it does for names given in the queue;
  an entry's names win also when empty, so a name taken back during review stays taken back. `update.md`,
  `materials/` and the meeting records are not touched: agents see the names the digest gave them, and the record's
  speakers are still confirmed on their own.
- **While an analysis or apply runs**: allowed. Agents never write that file and are not pointed at it (it holds no voice), nothing they read changes, and
  the lock keeps naming apart from the approval and cleanup that write the folder and retire the file. Refused while
  the digest is still moving its meetings in, since that writes the same file.
- **Done**: the source is refused; the meeting names on its own folder (the folder source above). A Remember that is
  reading the voice when the update becomes done saves nothing and says so.
- **What the page is told**: `folder_expected` (the update keeps meeting text or recordings, or Meetings keep
  transcripts; otherwise the names go with the materials at done unless that changes first), and `editable: false`
  with `blocked` (`damaged`: the speakers file cannot be read and is never written over; `digest`: the digest is still
  moving its meetings in) when a save would be refused.
- **Remember voice and Listen** only while the update still holds the recording (**Keep recordings**) with the hash
  the digest recorded, and with the stretches the digest handed over (checked as at installation); otherwise naming
  only. The recording's bytes are checked before reading, and consent, the setting and the speaker model as anywhere.
  A sample is stored as the recording as queued (`kind: 'queue'`, its name there and its hash), so it is the same speech
  as one taken in the queue or later on the reviewed original, and retracting a name during review takes it back.
- **No suggestions** are carried into review yet: "Sounds like" stays with the queue and Transcribe again.
- **Lines moved in the queue** still count during review (the handoff entry keeps its `moves`); no line can be moved there.

### Lines moved to another speaker

A user can move one line of a transcript to another speaker (`…/lines`, see docs/api.md). The move is kept next to
that source's names, bound to its transcript hash (`speaker_moves` in the queue, `moves` in a version's speakers or a
reviewed original, and in the handoff), and never edits the transcript. Every reader of clean stretches applies it
(`voicesWithMoves` in `speakerData.ts`): the moved line's time, one second wider on each side because the transcript
clock is in whole seconds, is cut out of the old label's stretches, and pieces shorter than a sample are dropped;
nothing is added to the new label, since nobody knows that time is one voice alone. A queued transcript is read only
when its bytes still have the hash the moves are bound to.

When a line first leaves a label, `afterLineMove` looks for samples that label gave from this very source (for a
reviewed original, also the sample taken while it was queued). None: nothing happens, and nothing is added. When the
label's clean stretches are known and the line's time does not touch them, nothing happens either. Otherwise (they
touch, or the coverage is unknown: no stretches kept, a transcript that is not its bytes) the sample is taken again
from what is left for the person the label is named with now and replaces exactly the sample it was made from, or,
when that cannot be done, exactly that sample goes. The samples are named by person, source and the time they were
taken (`swapSamples` in `store.ts`), so a sample removed meanwhile is never put back and a newer one is never removed.

Every save of a sample (Remember voice and these retakes) happens under the source's lock, then the store's, and
checks that the label's stretches are still the ones the voice was read from: a line moved during the extraction makes
it save nothing (or take it again). "Sounds like" suggestions are not made again; one for a label a moved line touches
is not offered, and Use refuses it.

Moves belong to one transcript of one version. **Find speakers again** makes a new version: the base version's words
with new labels from speaker detection, so the old labels and their moves mean nothing there. It starts with no names
and no moved lines (a line still wrong is moved again on it), and the base version keeps its own moves and names as
they were.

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
