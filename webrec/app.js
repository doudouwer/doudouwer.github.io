/* WearVox voice data collection - frontend only */
(function () {
  "use strict";

  // ---- config -------------------------------------------------------------
  // Credentials are entered on the page and kept in this browser's
  // localStorage only. Never commit a SecretId/SecretKey here: this site is
  // served from a public repo.
  const COS_CFG = {
    Bucket:    "jzonzhang-1318299387",
    Region:    "ap-guangzhou",
    Prefix:    "wearvox_acl/",  // all uploads go under this key prefix
  };
  const CRED_KEY = "wearvox:cosCreds";
  let cos = null;

  function loadCreds() {
    try { return JSON.parse(localStorage.getItem(CRED_KEY) || "{}"); }
    catch (e) { return {}; }
  }
  function initCos() {
    const c = loadCreds();
    cos = (typeof COS === "function" && c.id && c.key)
      ? new COS({ SecretId: c.id, SecretKey: c.key })
      : null;
    return cos;
  }

  function fatal(msg) {
    const el = document.querySelector("#prompt");
    if (el) {
      el.innerHTML = `<div class="text" style="color:#e63946">${msg}</div>`;
    }
    // eslint-disable-next-line no-console
    console.error(msg);
  }

  // ---- state --------------------------------------------------------------
  const MAX_PER_TASK = (window.PROMPTS && window.PROMPTS.maxPerTask) || 25;

  const state = {
    mode: "selftalk",     // selftalk | sidetalk | switch
    idx: 0,               // current index within mode list
    segment: "single",    // switch take: single | switch
    relabel: null,        // { filename, mode, id, segment } when re-recording a saved file
    speakerId: "",
    mediaStream: null,
    recorder: null,
    chunks: [],
    lastBlob: null,
    lastMime: "",
    startedAt: 0,
    timerHandle: null,
  };

  // ---- helpers ------------------------------------------------------------
  const $ = (sel) => document.querySelector(sel);

  // UI strings: prefer the page-level map from PROMPTS.ui (defaults below).
  // Language is English; Chinese only appears as per-prompt hints (the
  // translated `_zh` fields on each item, shown in small muted text under
  // the English line so Chinese-speaking recorders understand what to say).
  const DEFAULT_UI = {
    selfTalkTab: "Self-talk", sideTalkTab: "Side-talk", switchTab: "Speaker-switch",
    switchToolLabel: "Tool:", switchGroupLabel: "Group:",
    switchSingleHint: "Take 1 — A reads the whole line alone (single).",
    switchSplitHint: "Take 2 — A reads the first half, B (different voice, far-field) takes over for the second half.",
    switchSpeakerA: "A (near-field, wearer)", switchSpeakerB: "B (far-field, different speaker)",
    segLabel: "Take to record:", segSingle: "① A full (single)", segSwitch: "② A half + B half (switch)",
    lookupLabel: "Find by saved filename",
    lookupPlaceholder: "e.g. side4 ST_ai_first_fc_talk_ds11__20260905_140044",
    lookupBtn: "Find", lookupOk: "Located: ", lookupErr: "No prompt matched this filename.",
    lookupSpeakerHint: "Speaker set to ",
    relabelBanner: "Re-recording this saved filename: ", relabelClear: "Exit re-record",
    credLabel: "COS credentials (stored on this device only)",
    credSave: "Save", credOk: "Credentials saved on this device.",
    credMissing: "Enter COS SecretId / SecretKey above to enable upload.",
    speakerIdLabel: "Speaker ID", saveSpeaker: "Save",
    recordBtn: "● Record", stopBtn: "■ Stop",
    submitBtn: "Submit & Next", submitAlreadyDone: "Already submitted",
    retakeBtn: "Retake",
    flagBtn: "Prompt issue", flagFormTitle: "Flag this prompt",
    flagReasonPlaceholder: "Optional: what's wrong with this prompt",
    flagSubmit: "Submit flag", flagCancel: "Cancel",
    flagSubmitted: "Flagged",
    flagUploadOk: "Flag uploaded", flagUploadErr: "Flag upload failed",
    prevBtn: "◀ Prev", skipBtn: "Skip ▶",
    taskCompleteSuffix: "  ✓ task complete",
    selfTalkHint: "Read the line aloud with the tone below:",
    selfTalkSelfOutput: "Expected AI response: [Mute]",
    sideTalkHint: "Read both lines in order as one continuous take.",
    sideTalkAiLabel: "To phone (AI)", sideTalkHumanLabel: "To bystander (side-talk)",
    sideTalkAiFirstNote: "Order: speak to phone first, then turn to bystander.",
    sideTalkSidetalkFirstNote: "Order: speak to bystander first, then turn to phone.",
    coreLabel: "Command core:", toneLabel: "Tone:", toneNone: "(none)",
    enterSpeakerId: "Please set Speaker ID first.",
    setSpeakerFirst: "Please set Speaker ID first.",
    microphoneErr: "Microphone error: ",
    startingUpload: "Starting upload...",
    uploadOk: "Uploaded: ", uploadErr: "Upload failed: ",
    capReached: "Cap reached for this task: {done}/{cap}. Switch task or speaker.",
    alreadySubmitted: "Already submitted; skip to a new prompt.",
    taskCompleteSwitch: "Task complete — switch task or speaker.",
    submitted: "Submitted",
    // hint labels (small secondary text under the English line)
    hintMeaning: "Meaning:",
    hintTone: "Tone hint:",
  };
  const UI = Object.assign({}, DEFAULT_UI,
                           window.PROMPTS && window.PROMPTS.ui || {});
  const ui = (key) => UI[key] || DEFAULT_UI[key] || key;

  // Pick the English (original) field — the primary spoken text.
  const e = (item, field) => (item && item[field]) || "";
  // Pick the Chinese translation (hint text) — empty string if missing.
  const z = (item, field) => {
    if (!item) return "";
    const en = item[field] || "";
    const zh = item[field + "_zh"] || "";
    // If translation is missing or identical to English, hide the hint.
    return zh && zh !== en ? zh : "";
  };

  // Speaker-ID → shard rules.
  //   - "self<N>"  → self-talk tab only, items [(N-1)*25 .. N*25-1]
  //   - "side<N>"  → side-talk tab only, items [(N-1)*25 .. N*25-1]
  //   - "b<N>"     → speaker-switch tab only, the 20 cases of group B<N>
  //   - anything else → full pool on all tabs (fallback for testing)
  function speakerShard() {
    const id = (state.speakerId || "").trim().toLowerCase();
    let m = id.match(/^(self|side)(\d+)$/);
    if (m) {
      const mode = m[1] === "self" ? "selftalk" : "sidetalk";
      const n = parseInt(m[2], 10);
      if (!(n >= 1)) return null;
      const start = (n - 1) * 25;
      return { mode, start, end: start + 25 };
    }
    m = id.match(/^b([1-5])$/);
    if (m) return { mode: "switch", group: "B" + m[1] };
    return null;
  }

  function allowedModes() {
    const s = speakerShard();
    return s ? [s.mode] : ["selftalk", "sidetalk", "switch"];
  }

  function listFor(mode) {
    const full = (window.PROMPTS && window.PROMPTS[mode]) || [];
    // A re-record lookup may target a prompt outside the speaker's shard,
    // so search the full pool while that lookup is active.
    const r = state.relabel;
    if (r && r.mode === mode) return full;
    const s = speakerShard();
    if (s && s.mode !== mode) return [];
    if (s && s.mode === "switch") return full.filter((x) => x.group === s.group);
    if (s) return full.slice(s.start, s.end);
    return full;
  }
  function currentItem() {
    return listFor(state.mode)[state.idx];
  }

  function progressKey() {
    return `wearvox:done:${state.speakerId || "_"}`;
  }
  function loadDone() {
    try { return new Set(JSON.parse(localStorage.getItem(progressKey()) || "[]")); }
    catch (e) { return new Set(); }
  }
  function saveDone(set) {
    localStorage.setItem(progressKey(), JSON.stringify(Array.from(set)));
  }
  function markDone(id) { const s = loadDone(); s.add(id); saveDone(s); }

  // switch cases need two takes each; count a case as done only when both
  // "single" (A full) and "switch" (A half + B half) are submitted.
  function doneKey(item) {
    return `${state.mode}:${item.id}` +
      (state.mode === "switch" ? `:${state.segment}` : "");
  }
  function doneCountForMode(mode) {
    const done = loadDone();
    if (mode === "switch") {
      const takes = {};
      for (const k of done) {
        const m = k.match(/^switch:(.+):(single|switch)$/);
        if (!m) continue;
        (takes[m[1]] = takes[m[1]] || new Set()).add(m[2]);
      }
      return Object.keys(takes).filter((id) => takes[id].size === 2).length;
    }
    const prefix = `${mode}:`;
    let n = 0;
    for (const k of done) {
      if (k.startsWith(prefix)) n++;
    }
    return n;
  }
  function capFor(mode) {
    return mode === "switch" ? listFor(mode).length
                            : Math.min(MAX_PER_TASK, listFor(mode).length);
  }
  function capReached(mode) {
    return doneCountForMode(mode) >= capFor(mode);
  }
  function currentItemDone() {
    const item = currentItem();
    return item ? loadDone().has(doneKey(item)) : false;
  }

  function refreshProgress() {
    const items = listFor(state.mode);
    const doneN = doneCountForMode(state.mode);
    const cap   = capFor(state.mode);
    const atCap = !state.relabel && doneN >= cap;
    const modeEn = state.mode === "selftalk" ? ui("selfTalkTab")
                 : state.mode === "sidetalk" ? ui("sideTalkTab")
                 : ui("switchTab");
    const who = state.speakerId ? `[${state.speakerId}]  ` : "";
    $("#progress").textContent = who +
      `${modeEn}  ${state.idx + 1}/${items.length}   (done ${doneN}/${cap})`
      + (state.mode === "switch" ? `   take ${state.segment === "single" ? "1" : "2"}/2` : "")
      + (atCap ? ui("taskCompleteSuffix") : "");
    const submitBtn = $("#submitBtn");
    if (submitBtn) {
      submitBtn.disabled = atCap || (!state.relabel && currentItemDone());
      submitBtn.textContent = atCap
        ? "Task complete"
        : ((!state.relabel && currentItemDone()) ? ui("submitAlreadyDone") : ui("submitBtn"));
    }
    const recBtn = $("#recBtn");
    if (recBtn) recBtn.disabled = atCap;
  }

  function pickMime() {
    const cands = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",         // Safari
      "audio/mp4;codecs=mp4a.40.2",
      "",
    ];
    for (const m of cands) {
      if (!m || (window.MediaRecorder && MediaRecorder.isTypeSupported(m))) return m;
    }
    return "";
  }

  function extForMime(m) {
    if (!m) return "webm";
    if (m.includes("webm")) return "webm";
    if (m.includes("mp4"))  return "m4a";
    if (m.includes("ogg"))  return "ogg";
    return "bin";
  }

  function timestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  function fmtSec(ms) {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s/60)).padStart(2,"0")}:${String(s%60).padStart(2,"0")}`;
  }

  // ---- rendering ----------------------------------------------------------
  function renderPrompt() {
    const item = currentItem();
    const box = $("#prompt");
    if (!item) {
      box.innerHTML = `<div class="text">No prompt loaded.</div>`;
      return;
    }
    if (state.mode === "selftalk") {
      const subcat   = e(item, "subcat");
      const label    = e(item, "label");
      const text     = e(item, "text");
      const tone     = e(item, "tone") || ui("toneNone");
      const command  = e(item, "command");
      // Chinese hints — shown in small muted text under each English line.
      const textZh   = z(item, "text");
      const toneZh   = z(item, "tone");
      const cmdZh    = z(item, "command");
      box.innerHTML = `
        <div class="meta">${escapeHtml(subcat)} — ${escapeHtml(label)}</div>
        <div class="text">${escapeHtml(text)}</div>
        ${textZh ? `<div class="hint-zh">${escapeHtml(ui("hintMeaning"))} ${escapeHtml(textZh)}</div>` : ""}
        <div class="tone">${escapeHtml(ui("toneLabel"))} ${escapeHtml(tone)}</div>
        ${toneZh ? `<div class="hint-zh">${escapeHtml(ui("hintTone"))} ${escapeHtml(toneZh)}</div>` : ""}
        <div class="meta" style="margin-top:8px">${escapeHtml(ui("coreLabel"))} ${escapeHtml(command)}</div>
        ${cmdZh ? `<div class="hint-zh">${escapeHtml(cmdZh)}</div>` : ""}
      `;
    } else if (state.mode === "switch") {
      const fullTake = state.segment === "single";
      box.innerHTML = `
        <div class="meta">${escapeHtml(item.id)} — ${escapeHtml(ui("switchToolLabel"))} ${escapeHtml(item.tool)}
          / ${escapeHtml(ui("switchGroupLabel"))} ${escapeHtml(item.group)}</div>
        <div class="switch-take ${fullTake ? "active" : ""}">
          <div class="lbl">${escapeHtml(ui("switchSingleHint"))}</div>
          <div class="text">${escapeHtml(e(item, "full"))}</div>
        </div>
        <div class="switch-take ${fullTake ? "" : "active"}">
          <div class="lbl">${escapeHtml(ui("switchSplitHint"))}</div>
          <div class="segment ai">
            <div class="lbl">① ${escapeHtml(ui("switchSpeakerA"))}</div>
            <div class="txt">${escapeHtml(e(item, "context"))}</div>
          </div>
          <div class="segment human">
            <div class="lbl">② ${escapeHtml(ui("switchSpeakerB"))}</div>
            <div class="txt">${escapeHtml(e(item, "trigger"))}</div>
          </div>
        </div>
      `;
    } else {
      const order      = e(item, "order");
      const pairing    = e(item, "pairing");
      const orderNote = item.order === "ai_first"
        ? ui("sideTalkAiFirstNote")
        : ui("sideTalkSidetalkFirstNote");
      const segHtml = (item.segments || []).map((seg, i) => {
        const cls = seg.target === "ai" ? "ai" : "human";
        const lbl = seg.target === "ai" ? ui("sideTalkAiLabel") : ui("sideTalkHumanLabel");
        const numLbl = `${i === 0 ? "①" : "②"} ${escapeHtml(lbl)}`;
        const transcript   = e(seg, "transcript");
        const transcriptZh = z(seg, "transcript");
        return `
          <div class="segment ${cls}">
            <div class="lbl">${numLbl}</div>
            <div class="txt">${escapeHtml(transcript)}</div>
            ${transcriptZh ? `<div class="hint-zh">${escapeHtml(ui("hintMeaning"))} ${escapeHtml(transcriptZh)}</div>` : ""}
          </div>`;
      }).join("");
      box.innerHTML = `
        <div class="meta">${escapeHtml(item.id)} — ${escapeHtml(order)} / ${escapeHtml(pairing)}</div>
        <div class="meta">${escapeHtml(orderNote)} ${escapeHtml(ui("sideTalkHint"))}</div>
        ${segHtml}
      `;
    }
    refreshProgress();
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
      .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
  }

  // ---- recording ----------------------------------------------------------
  async function ensureStream() {
    // Use the "play-and-record" audio session on iOS Safari (16.4+): this
    // category permits mic capture AND routes playback to the loudspeaker
    // (not the earpiece). Must be set BEFORE getUserMedia; setting
    // "playback" here would make subsequent getUserMedia throw
    // "AudioSession category is not compatible with audio capture".
    try {
      if (navigator.audioSession) navigator.audioSession.type = "play-and-record";
    } catch (e) {}
    if (state.mediaStream) return state.mediaStream;
    state.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate:   48000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl:  false,
      },
      video: false,
    });
    return state.mediaStream;
  }

  async function startRecording() {
    try {
      const stream = await ensureStream();
      const mime = pickMime();
      state.lastMime = mime;
      state.chunks = [];
      state.recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);
      state.recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) state.chunks.push(e.data);
      };
      state.recorder.onstop = () => {
        const blob = new Blob(state.chunks, { type: state.lastMime || "audio/webm" });
        state.lastBlob = blob;
        // Release mic tracks so the red recording indicator goes away. The
        // audio session stays in "play-and-record", so playback still goes
        // to the loudspeaker and the next getUserMedia call will succeed
        // (re-acquires silently on HTTPS same-origin).
        if (state.mediaStream) {
          try { state.mediaStream.getTracks().forEach(t => t.stop()); } catch (e) {}
          state.mediaStream = null;
        }
        $("#audio").src = URL.createObjectURL(blob);
        $("#playback").classList.remove("hidden");
        $("#uploadStatus").textContent = "";
        $("#uploadStatus").className = "upload-status";
      };
      state.recorder.start();
      state.startedAt = Date.now();
      $("#recBtn").disabled = true;
      $("#recBtn").classList.add("recording");
      $("#stopBtn").disabled = false;
      $("#playback").classList.add("hidden");
      startTimer();
    } catch (err) {
      alert(ui("microphoneErr") + (err && err.message ? err.message : err));
    }
  }

  function stopRecording() {
    if (state.recorder && state.recorder.state !== "inactive") {
      state.recorder.stop();
    }
    $("#recBtn").disabled = false;
    $("#recBtn").classList.remove("recording");
    $("#stopBtn").disabled = true;
    stopTimer();
  }

  function startTimer() {
    stopTimer();
    $("#timer").textContent = "00:00";
    state.timerHandle = setInterval(() => {
      $("#timer").textContent = fmtSec(Date.now() - state.startedAt);
    }, 200);
  }
  function stopTimer() {
    if (state.timerHandle) { clearInterval(state.timerHandle); state.timerHandle = null; }
  }

  // ---- upload -------------------------------------------------------------
  function buildKey(item) {
    const speaker = state.speakerId || "anon";
    const ext = extForMime(state.lastMime);
    // Re-recording a saved file: keep the exact filename from the lookup key
    // so the replacement lines up with the "to be re-recorded" list.
    const r = state.relabel;
    if (r && r.mode === state.mode && r.id === item.id) {
      const name = /\.[a-z0-9]+$/i.test(r.filename)
        ? r.filename : `${r.filename}.${ext}`;
      return `${COS_CFG.Prefix}${r.mode}/${speaker}/${name}`;
    }
    const base = state.mode === "switch" ? `${item.id}_${state.segment}` : item.id;
    return `${COS_CFG.Prefix}${state.mode}/${speaker}/${base}__${timestamp()}.${ext}`;
  }

  function upload(item) {
    return new Promise((resolve, reject) => {
      if (!state.lastBlob) { reject(new Error("no recording")); return; }
      if (typeof COS !== "function") {
        reject(new Error("COS SDK failed to load. Check your network/CDN."));
        return;
      }
      if (!cos)            { reject(new Error(ui("credMissing"))); return; }
      const key = buildKey(item);
      const body = new File([state.lastBlob], key.split("/").pop(), {
        type: state.lastBlob.type || "audio/webm",
      });
      cos.uploadFile({
        Bucket: COS_CFG.Bucket,
        Region: COS_CFG.Region,
        Key:    key,
        Body:   body,
        SliceSize: 1024 * 1024 * 5,
        onProgress: (info) => {
          const p = Math.round((info.percent || 0) * 100);
          const s = $("#uploadStatus");
          s.className = "upload-status";
          s.textContent = `uploading ${p}%`;
        },
      }, (err, data) => {
        if (err) reject(err);
        else resolve({ key, data });
      });
    });
  }

  async function submitAndNext() {
    const item = currentItem();
    if (!item) return;
    if (!state.speakerId) {
      alert(ui("setSpeakerFirst"));
      return;
    }
    const wasRelabel = !!state.relabel;
    if (!wasRelabel && currentItemDone()) {
      const s = $("#uploadStatus");
      s.className = "upload-status err";
      s.textContent = ui("alreadySubmitted");
      refreshProgress();
      return;
    }
    if (!wasRelabel && capReached(state.mode)) {
      const s = $("#uploadStatus");
      s.className = "upload-status err";
      s.textContent = ui("capReached")
        .replace("{done}", capFor(state.mode))
        .replace("{cap}",  capFor(state.mode));
      refreshProgress();
      return;
    }
    const s = $("#uploadStatus");
    s.className = "upload-status";
    s.textContent = ui("startingUpload");
    $("#submitBtn").disabled = true;
    try {
      const { key } = await upload(item);
      s.className = "upload-status ok";
      s.textContent = ui("uploadOk") + key;
      markDone(doneKey(item));
      // For a switch case, submitting take 1 stays on the same case and
      // switches to take 2; take 2 (or any other submit) moves on.
      const nextSeg = state.mode === "switch" && state.segment === "single"
        ? "switch" : null;
      setTimeout(() => {
        if (wasRelabel) clearRelabel();
        if (!wasRelabel && nextSeg) setSegment(nextSeg);
        else goNext();
        refreshProgress();
      }, 400);
    } catch (err) {
      s.className = "upload-status err";
      s.textContent = ui("uploadErr") +
        (err && (err.message || err.error || JSON.stringify(err)));
    } finally {
      $("#submitBtn").disabled = false;
    }
  }

  // ---- flag (提示词有误) upload -------------------------------------------
  function buildFlagKey(item, reason) {
    const speaker = state.speakerId || "anon";
    const idSafe  = (item.id || "unknown").replace(/[^A-Za-z0-9_-]/g, "_");
    const reasonTag = reason && reason.trim()
      ? "_reason_" + reason.trim().slice(0, 32).replace(/[^A-Za-z0-9_-]/g, "_")
      : "";
    return `${COS_CFG.Prefix}flags/${speaker}/${state.mode}__${idSafe}__${timestamp()}${reasonTag}.json`;
  }

  function buildFlagPayload(item, reason) {
    if (state.mode === "selftalk") {
      return {
        type:        "flag",
        kind:        "transcript_invalid",
        speaker_id:  state.speakerId || "anon",
        mode:        "selftalk",
        prompt_id:   item.id,
        subcat:      item.subcat,
        label:       item.label,
        text:        item.text,
        text_zh:     item.text_zh || null,
        command:     item.command,
        command_zh:  item.command_zh || null,
        tone:        item.tone,
        tone_zh:     item.tone_zh || null,
        // New 10-col pipeline metadata (present when built from
        // self_talk_pipeline_function_generate/final_dataset.csv)
        function:          item.function || null,
        would_be_tool_call: item.would_be_tool_call || null,
        candidate_functions: item.candidate_functions || null,
        reason:      reason || null,
        timestamp:   new Date().toISOString(),
      };
    }
    if (state.mode === "switch") {
      return {
        type:        "flag",
        kind:        "transcript_invalid",
        speaker_id:  state.speakerId || "anon",
        mode:        "switch",
        prompt_id:   item.id,
        tool:        item.tool,
        group:       item.group,
        take:        state.segment,
        context:     item.context,
        trigger:     item.trigger,
        full:        item.full,
        reason:      reason || null,
        timestamp:   new Date().toISOString(),
      };
    }
    return {
      type:        "flag",
      kind:        "transcript_invalid",
      speaker_id:  state.speakerId || "anon",
      mode:        "sidetalk",
      prompt_id:   item.id,
      order:       item.order,
      order_zh:    item.order_zh || null,
      pairing:     item.pairing,
      pairing_zh:  item.pairing_zh || null,
      mode_group:  item.mode_group || null,
      segments:    (item.segments || []).map((s) => ({
        target:       s.target,
        transcript:   s.transcript,
        transcript_zh: s.transcript_zh || null,
      })),
      reason:      reason || null,
      timestamp:   new Date().toISOString(),
    };
  }

  function flagCurrent() {
    const item = currentItem();
    if (!item) return;
    if (!state.speakerId) {
      alert(ui("setSpeakerFirst"));
      return;
    }
    if (typeof COS !== "function" || !cos) {
      const s = $("#uploadStatus");
      s.className = "upload-status err";
      s.textContent = typeof COS !== "function"
        ? "COS SDK failed to load. Check your network/CDN."
        : ui("credMissing");
      return;
    }
    const reason = ($("#flagReason") && $("#flagReason").value) || "";
    const payload = buildFlagPayload(item, reason);
    const body = new Blob([JSON.stringify(payload, null, 2)],
                        { type: "application/json" });
    const key = buildFlagKey(item, reason);
    const s = $("#uploadStatus");
    s.className = "upload-status";
    s.textContent = "Uploading flag...";
    $("#flagSubmit").disabled = true;
    cos.uploadFile({
      Bucket: COS_CFG.Bucket,
      Region: COS_CFG.Region,
      Key:    key,
      Body:   body,
      SliceSize: 1024 * 1024,
    }, (err, data) => {
      $("#flagSubmit").disabled = false;
      if (err) {
        s.className = "upload-status err";
        s.textContent = ui("flagUploadErr") + ": " +
          (err && (err.message || err.error || JSON.stringify(err)));
        return;
      }
      s.className = "upload-status ok";
      s.textContent = ui("flagUploadOk") + ": " + key;
      // collapse the form
      if ($("#flagForm")) $("#flagForm").classList.add("hidden");
      if ($("#flagReason")) $("#flagReason").value = "";
    });
  }

  // ---- lookup by saved filename (re-record / 补打) -----------------------
  // The saved filename itself is the lookup key, e.g.
  //   side4 ST_ai_first_fc_talk_ds11__20260905_140044
  //   wearvox_acl/sidetalk/side4/ST_ai_first_fc_talk_ds11__20260905_140044.webm
  //   B1 S000_switch__20260905_140044.m4a
  function parseLookupKey(raw) {
    let s = String(raw || "").trim().replace(/\\/g, "/");
    if (!s) return null;
    const pathParts = s.split("/");
    let pathSpeaker = null;
    for (let i = 0; i < pathParts.length - 1; i++) {
      if (["selftalk", "sidetalk", "switch"].includes(pathParts[i]) &&
          /^(self|side|b)\d+$/i.test(pathParts[i + 1])) {
        pathSpeaker = pathParts[i + 1];
      }
    }
    s = pathParts[pathParts.length - 1].trim();   // tolerate a full COS key / path
    const parts = s.split(/\s+/);
    const speaker = (parts.length > 1 && /^(self|side|b)\d+$/i.test(parts[0]))
      ? parts[0] : pathSpeaker;
    const filename = parts[parts.length - 1];
    const extMatch = filename.match(/\.(webm|m4a|wav|ogg|mp3|mp4|bin|json)$/i);
    let key = extMatch ? filename.slice(0, -extMatch[0].length) : filename;
    key = key.replace(/__\d{8}_\d{6}$/, "").replace(/__\d+(?:_\d+)*$/, "");
    let segment = null;
    const sm = key.match(/^(.*)_(single|switch)$/);
    if (sm) { key = sm[1]; segment = sm[2]; }
    if (!key) return null;
    return { key, filename, speaker, segment };
  }

  function showLookup(msg, ok) {
    const el = $("#lookupStatus");
    if (!el) return;
    el.textContent = msg;
    el.className = "lookup-status " + (ok ? "ok" : "err");
  }

  function clearRelabel() {
    state.relabel = null;
    const b = $("#relabelBanner");
    if (b) b.classList.add("hidden");
    // the full-pool index may be outside the speaker's shard
    const items = listFor(state.mode);
    state.idx = items.length ? Math.min(state.idx, items.length - 1) : 0;
    renderPrompt();
  }

  function setRelabel(p, mode, segment) {
    state.relabel = { filename: p.filename, mode, id: p.key, segment };
    const b = $("#relabelBanner");
    if (b) {
      $("#relabelText").textContent = ui("relabelBanner") + p.filename;
      b.classList.remove("hidden");
    }
  }

  function lookupByFilename(raw) {
    const p = parseLookupKey(raw);
    if (!p) { showLookup(ui("lookupErr"), false); return; }
    if (p.speaker) {
      state.speakerId = p.speaker;
      $("#speakerId").value = p.speaker;
      localStorage.setItem("wearvox:speakerId", p.speaker);
    }
    for (const mode of ["selftalk", "sidetalk", "switch"]) {
      const full = (window.PROMPTS && window.PROMPTS[mode]) || [];
      if (!full.some((x) => x.id === p.key)) continue;
      setRelabel(p, mode, p.segment);   // full-pool lookup, before setMode
      setMode(mode);                    // refresh tab visibility for the shard
      if (p.segment && mode === "switch") setSegment(p.segment);
      goTo(listFor(mode).findIndex((x) => x.id === p.key));
      showLookup(ui("lookupOk") + `${mode} / ${p.key}` +
        (p.segment ? ` (${p.segment})` : "") +
        (p.speaker ? `  ·  ${ui("lookupSpeakerHint")}${p.speaker}` : ""), true);
      refreshProgress();
      return;
    }
    showLookup(ui("lookupErr") + "  " + p.key, false);
  }

  // ---- switch takes -------------------------------------------------------
  function setSegment(seg) {
    if (seg !== "single" && seg !== "switch") return;
    state.segment = seg;
    state.lastBlob = null;
    $("#playback").classList.add("hidden");
    document.querySelectorAll("[data-segment]").forEach((b) => {
      b.classList.toggle("active", b.dataset.segment === seg);
    });
    renderPrompt();
    refreshProgress();
  }

  // ---- COS credentials ----------------------------------------------------
  function refreshCreds() {
    const c = loadCreds();
    const ok = !!(c.id && c.key);
    const status = $("#credStatus");
    if (status) {
      status.textContent = ok ? ui("credOk") : ui("credMissing");
      status.className = "cred-status " + (ok ? "ok" : "err");
    }
    if ($("#credId"))  $("#credId").value  = c.id || "";
    if ($("#credKey")) $("#credKey").value = c.key || "";
  }

  function saveCreds() {
    const id  = (($("#credId")  && $("#credId").value)  || "").trim();
    const key = (($("#credKey") && $("#credKey").value) || "").trim();
    localStorage.setItem(CRED_KEY, JSON.stringify({ id, key }));
    initCos();
    refreshCreds();
  }

  // ---- navigation ---------------------------------------------------------
  function goTo(idx) {
    const items = listFor(state.mode);
    if (items.length === 0) return;
    state.idx = ((idx % items.length) + items.length) % items.length;
    state.lastBlob = null;
    $("#playback").classList.add("hidden");
    $("#timer").textContent = "00:00";
    renderPrompt();
  }
  function goNext() { goTo(state.idx + 1); }
  function goPrev() { goTo(state.idx - 1); }

  function setMode(mode) {
    const allowed = allowedModes();
    if (!allowed.includes(mode)) mode = allowed[0];
    if (state.relabel && state.relabel.mode !== mode) clearRelabel();
    state.mode = mode;
    state.idx  = 0;
    state.lastBlob = null;
    document.querySelectorAll(".tab").forEach((t) => {
      const tMode = t.dataset.mode;
      t.classList.toggle("active", tMode === mode);
      t.classList.toggle("hidden", !allowed.includes(tMode));
    });
    const segRow = $("#segmentRow");
    if (segRow) segRow.classList.toggle("hidden", mode !== "switch");
    $("#playback").classList.add("hidden");
    renderPrompt();
    refreshProgress();
  }

  // ---- wiring -------------------------------------------------------------
  function wire() {
    // iOS 16.4+: force the <audio> preview to route to the loudspeaker.
    // "play-and-record" defaults to earpiece (VOIP style); we only flip to
    // "playback" during playback, and flip back to "play-and-record" in
    // ensureStream() before the next getUserMedia so recording still works.
    const audioEl = $("#audio");
    if (audioEl) {
      audioEl.addEventListener("play", () => {
        try {
          if (navigator.audioSession) navigator.audioSession.type = "playback";
        } catch (e) {}
      });
    }
    $("#recBtn").addEventListener("click", startRecording);
    $("#stopBtn").addEventListener("click", stopRecording);
    $("#retakeBtn").addEventListener("click", () => {
      state.lastBlob = null;
      $("#playback").classList.add("hidden");
      startRecording();
    });
    $("#submitBtn").addEventListener("click", submitAndNext);
    $("#prevBtn").addEventListener("click", goPrev);
    $("#skipBtn").addEventListener("click", goNext);

    // Lookup a saved filename to re-record (补打).
    if ($("#lookupBtn")) {
      $("#lookupBtn").addEventListener("click", () => {
        lookupByFilename($("#lookupInput").value);
      });
    }
    if ($("#lookupInput")) {
      $("#lookupInput").addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") lookupByFilename($("#lookupInput").value);
      });
    }
    if ($("#relabelClear")) {
      $("#relabelClear").addEventListener("click", clearRelabel);
    }
    document.querySelectorAll("[data-segment]").forEach((b) => {
      b.addEventListener("click", () => setSegment(b.dataset.segment));
    });
    if ($("#credSave")) {
      $("#credSave").addEventListener("click", saveCreds);
    }

    // Flag (提示词有误) — show/hide form, submit, cancel
    if ($("#flagBtn")) {
      $("#flagBtn").addEventListener("click", () => {
        const form = $("#flagForm");
        if (form) form.classList.toggle("hidden");
        if (form && !form.classList.contains("hidden")) {
          const ta = $("#flagReason");
          if (ta) ta.focus();
        }
      });
    }
    if ($("#flagCancel")) {
      $("#flagCancel").addEventListener("click", () => {
        const form = $("#flagForm");
        if (form) form.classList.add("hidden");
        if ($("#flagReason")) $("#flagReason").value = "";
      });
    }
    if ($("#flagSubmit")) {
      $("#flagSubmit").addEventListener("click", flagCurrent);
    }

    document.querySelectorAll(".tab").forEach((t) => {
      t.addEventListener("click", () => setMode(t.dataset.mode));
    });

    $("#saveSpeaker").addEventListener("click", () => {
      const v = $("#speakerId").value.trim();
      state.speakerId = v;
      localStorage.setItem("wearvox:speakerId", v);
      state.idx = 0;
      state.lastBlob = null;
      $("#playback").classList.add("hidden");
      $("#flagForm").classList.add("hidden");
      clearRelabel();
      // Force tab to match the sharded mode (if any), and refresh visibility.
      const allowed = allowedModes();
      const nextMode = allowed.includes(state.mode) ? state.mode : allowed[0];
      setMode(nextMode);
      const btn = $("#saveSpeaker");
      btn.textContent = "Saved ✓";
      setTimeout(() => { btn.textContent = ui("saveSpeaker"); }, 1500);
    });
    $("#speakerId").addEventListener("change", () => {
      $("#saveSpeaker").click();
    });

    // Apply UI strings to data-ui elements (placeholders, button labels).
    applyUIText();

    // restore speaker id
    const saved = localStorage.getItem("wearvox:speakerId") || "";
    if (saved) {
      $("#speakerId").value = saved;
      state.speakerId = saved;
    }

    $("#footNote").textContent =
      `${ui("footerBucket")} ${COS_CFG.Bucket} / ${ui("footerRegion")} ${COS_CFG.Region} / ${ui("footerPrefix")} ${COS_CFG.Prefix}`;
  }

  function applyUIText() {
    document.querySelectorAll("[data-ui]").forEach((el) => {
      const k = el.dataset.ui;
      const v = ui(k);
      if (!v) return;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        if (k === "flagReasonPlaceholder" || k === "lookupPlaceholder" ||
            k === "speakerIdPlaceholder") el.placeholder = v;
      } else if (el.tagName === "LABEL") {
        // keep "录音者 ID" as the visible label text, leave the input child alone
        el.firstChild && (el.firstChild.nodeValue = v + " ");
      } else {
        el.textContent = v;
      }
    });
    const reasonEl = $("#flagReason");
    if (reasonEl && !reasonEl.value) {
      reasonEl.placeholder = ui("flagReasonPlaceholder");
    }
  }

  function main() {
    // A blocked CDN must not disable the whole page: keep navigation usable
    // and report the problem only when an upload is attempted.
    if (typeof COS !== "function") {
      // eslint-disable-next-line no-console
      console.warn("COS SDK failed to load; uploads will be unavailable.");
    }
    if (!window.PROMPTS) {
      fatal("prompts.js not loaded.");
      return;
    }
    initCos();
    wire();
    refreshCreds();
    setMode("selftalk");
  }

  document.addEventListener("DOMContentLoaded", main);
})();
