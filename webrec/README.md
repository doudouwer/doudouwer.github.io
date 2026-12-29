# WearVox voice data collection — frontend

Pure-static frontend for recording self-talk / side-talk audio and uploading
directly to a Tencent COS bucket. No backend needed.

## Files
- `index.html` — UI shell.
- `cos.html` — standalone COS audio browser (browse `wearvox_acl/` and `wearvox/` by path, play recordings).
- `styles.css` — styling.
- `app.js` — MediaRecorder + COS direct upload (keys hardcoded).
- `prompts.js` — generated prompt data (`window.PROMPTS`): selftalk / sidetalk / switch.
- `build_prompts.py` — regenerate `prompts.js` from the source datasets.

## Regenerate prompts
```bash
cd webrec
python3 build_prompts.py --no-translate   # reuse existing Chinese hints
```
Reads `../dataset/self_talk.csv` (first 203) → **203 self-talk items**,
`../dataset/side_talk.jsonl` → **400 side-talk scripts**, and
`../switch_recording_100/e_cases_100_new.json` + `recording_manifest.csv` →
**100 speaker-switch cases** grouped into B1–B5 (20 each). Without
`--no-translate` it also calls an LLM to translate self/side-talk prompts;
switch prompts are English-only and never translated.

### Per-speaker cap
Each speaker is capped at **25 items per task** (self-talk and side-talk counted independently). The cap is enforced on the frontend (`app.js` reads `window.PROMPTS.maxPerTask`); once a speaker has submitted 25 items in a task, the Record/Submit buttons disable and the progress line shows `✓ task complete`. Each speaker sees the full pool (no hardcoded per-speaker assignment) and progress is tracked per speaker in `localStorage` under `wearvox:done:<speakerId>`.

With 2 speakers × 25 × 2 tasks = 100 recordings max. To cover the full 200 + 400 prompt pool, recruit more speakers (8 to cover all self-talk, 16 for side-talk).

Speaker-switch uses its own sharding: speaker ID `B1`–`B5` sees only that
group's 20 cases (from `recording_manifest.csv`'s `b_voice`), and the cap is
20 cases per group. Each case requires **two takes**, both submitted before it
counts as done.

## Deploy the frontend
Copy the whole `webrec/` directory to any static host (nginx, GitHub Pages,
Vercel, an internal box, etc). **The site must be served over HTTPS** — iOS
Safari refuses microphone access from `http://` origins.
`localhost` also works for development.

Example (nginx):
```
server {
  listen 443 ssl;
  server_name your.host;
  root /var/www/webrec;
  index index.html;
}
```

## One-time COS bucket setup

The browser talks directly to `https://<bucket>.cos.<region>.myqcloud.com`, so
CORS must be opened on the bucket.

Bucket: `jzonzhang-1318299387`, region: `ap-guangzhou`.

Console → 对象存储 → 存储桶列表 → 该桶 → 安全管理 → 跨域访问CORS设置 → 添加规则:

- 来源 Origin: `*` (or specifically your deployed frontend origin)
- 操作 Methods: `PUT`, `POST`, `GET`, `HEAD`
- Allow-Headers: `*`
- Expose-Headers: `ETag`, `x-cos-request-id`
- Max-Age: `600`

No other bucket config is required.

## Where recordings land
Object key pattern:
```
wearvox_acl/<mode>/<speaker_id>/<prompt_id>__<YYYYMMDD_HHMMSS>.<ext>
```
where `<mode>` is `selftalk`, `sidetalk` or `switch`, and `<ext>` is `webm` on
Chrome/Android and `m4a` on iOS Safari. For `switch`, the filename is
`<prompt_id>_single` or `<prompt_id>_switch` (take 1 / take 2).

## Find a prompt by saved filename (补打)
Paste a saved filename (or a full COS key) into the "Find by saved filename"
box. `side4 ST_ai_first_fc_talk_ds11__20260905_140044`, the same string with an
extension, or `wearvox_acl/sidetalk/side4/...webm` all resolve to the original
prompt; a leading `self<N>` / `side<N>` / `B<N>` also sets the Speaker ID.
Lookup searches the full prompt pool, not just the speaker's shard, so files
outside the shard can still be re-recorded. While the yellow banner is shown,
submitting uploads under the **original filename** (extension filled in from
the current recording) and bypasses the per-task cap / already-submitted check.
`Exit re-record` returns to normal recording.

## Usage flow
1. Open the site.
2. Enter Speaker ID → Save.
3. Pick `Self-talk`, `Side-talk` or `Speaker-switch` tab.
4. For each prompt:
   - Self-talk: read the sentence in the acoustic tone shown.
   - Side-talk: one continuous take; deliver segment ① to the phone, then
     turn away and deliver segment ② to the bystander (or vice-versa per the
     header hint).
5. Press ● Record, ■ Stop, listen, then Submit &amp; Next.
6. Progress is remembered per-speaker in `localStorage`.

Speaker-switch tab (speaker `B1`–`B5`): pick the take with the two buttons,
then record and submit. Take 1 is A reading `context + trigger` alone
(`<id>_single`); take 2 is A reading `context` and B (different voice,
far-field) taking over `trigger` (`<id>_switch`). Submitting take 1
automatically moves to take 2 of the same case; take 2 advances to the next
case.

## Notes
- COS SecretId / SecretKey are hardcoded in `app.js` per the user's request.
  Anyone with access to the deployed frontend can read them from browser
  devtools.
- MediaRecorder is configured mono, 48 kHz, with NS/AEC/AGC disabled.
