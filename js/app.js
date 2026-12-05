/* SoloBand — hum a melody, AI arranges a band around it */
import { PitchDetector } from "https://cdn.jsdelivr.net/npm/pitchy@4.1.0/+esm";

// ---- Tunables ----
const BPM = 90;
const STEPS = 32; // 2 bars of 16th steps
const STEP_DUR = 60 / BPM / 4; // seconds per 16th step
const RECORD_MS = STEPS * STEP_DUR * 1000; // ~5333ms
const FRAME_MS = 20; // pitch detection interval
const VOLUME_THRESHOLD = 0.01; // RMS below this = silence, ignored
const STABLE_FRAMES = 3; // frames a pitch must hold to count as a note

// ---- State ----
let audioStarted = false;
let recording = false;
let melody = []; // [{step, midi, durationSteps}]
let arrangement = null;
let workingModel = null; // first Gemini model that responded
let parts = {}; // Tone.Part per track
let synthBank = {};
let mutes = { melody: false, chords: false, bass: false, drums: false };

const $ = (id) => document.getElementById(id);
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const midiName = (m) => `${NOTE_NAMES[m % 12]}${Math.floor(m / 12) - 1}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Stage lights ----
const ORDER = ["hum", "notes", "ai", "band"];
function setStage(stage) {
  const idx = ORDER.indexOf(stage);
  document.querySelectorAll("#flow li").forEach((li, i) => {
    li.classList.toggle("active", i === idx);
    li.classList.toggle("done", i < idx);
  });
}

function status(msg, isError = false) {
  const el = $("status");
  el.textContent = msg;
  el.classList.toggle("error", isError);
}

// ---- 1. Audio start ----
async function start() {
  if (audioStarted) return;
  await Tone.start();
  Tone.Transport.bpm.value = BPM;
  audioStarted = true;
  $("startBtn").disabled = true;
  $("humBtn").disabled = false;
  status("Audio ready — hit “Hum melody”.");
}

// ---- 1. Record + detect melody ----
async function hum() {
  if (recording) return;
  recording = true;
  $("humBtn").disabled = true;
  $("humBtn").classList.add("recording");

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });

    const ctx = Tone.getContext().rawContext;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);

    // Pitchy detector
    const detector = PitchDetector.forFloat32Array(analyser.fftSize);
    detector.minVolumeDecibels = -35;
    const buf = new Float32Array(analyser.fftSize);

    // 4-beat count-in
    const click = new Tone.MembraneSynth().toDestination();
    click.volume.value = -6;
    for (let i = 4; i >= 1; i--) {
      status(`Count-in… ${i}`);
      click.triggerAttackRelease("C3", "8n", Tone.now());
      await sleep((60 / BPM) * 1000);
    }

    // Record 2 bars while Transport runs
    Tone.Transport.stop();
    Tone.Transport.loop = false;
    Tone.Transport.position = 0;
    Tone.Transport.start("+0.05");
    status("🎤 Recording — hum your melody!");

    const frames = [];
    const t0 = performance.now();
    // setInterval keeps sampling even if the tab/window loses focus (rAF would freeze)
    await new Promise((resolve) => {
      const sampler = setInterval(() => {
        const elapsed = performance.now() - t0;
        if (elapsed >= RECORD_MS) {
          clearInterval(sampler);
          return resolve();
        }
        analyser.getFloatTimeDomainData(buf);
        let rms = 0;
        for (let i = 0; i < buf.length; i++) rms += buf[i] * buf[i];
        rms = Math.sqrt(rms / buf.length);
        const res = detector.findPitch(buf, ctx.sampleRate); // pitchy v4 API (v3 called it detectPitch)
        const freq = Array.isArray(res) ? res[0] : res;
        const clarity = Array.isArray(res) ? res[1] : 1;
        frames.push({ t: elapsed, freq: clarity >= 0.8 ? freq : null, rms });
        if (frames.length % 8 === 0) {
          const note = frames[frames.length - 1].freq ? midiName(Math.round(69 + 12 * Math.log2(frames[frames.length - 1].freq / 440))) : "…";
          const bars = "●".repeat(Math.min(12, Math.round(rms * 120)));
          status(`🎤 Recording — ${note} ${bars}`);
        }
      }, FRAME_MS);
    });

    Tone.Transport.stop();
    stream.getTracks().forEach((t) => t.stop());
    const maxRms = Math.max(...frames.map((f) => f.rms));
    const voiced = frames.filter((f) => f.freq && f.rms > VOLUME_THRESHOLD).length;
    console.log(`[SoloBand] frames=${frames.length} voiced=${voiced} maxLevel=${maxRms.toFixed(4)}`);
    setStage("notes");

    melody = framesToNotes(frames);
    if (melody.length === 0) {
      status(
        voiced === 0
          ? `Mic heard only silence (max level ${maxRms.toFixed(4)}). Check the mic isn't muted, hum louder, and allow mic access.`
          : `Heard ${voiced} sound frames but no stable notes — try humming steadier, longer notes.`,
        true
      );
      return;
    }
    $("melodyNotes").textContent = melody.map((n) => midiName(n.midi)).join(" · ");
    status(`Got ${melody.length} notes. Sending to the AI…`);
    setStage("ai");
    play({ chords: [], bass: [], drums: [] }); // hear your melody immediately while the AI works
    await arrange(); // initial arrangement, no mood
  } catch (err) {
    if (err.name === "NotAllowedError" || err.name === "NotFoundError") {
      status("Mic blocked. Allow microphone access for localhost:3000 in the browser prompt (and macOS Settings → Privacy → Microphone).", true);
    } else {
      status(err.message || "Recording failed.", true);
    }
  } finally {
    recording = false;
    $("humBtn").disabled = !audioStarted;
    $("humBtn").classList.remove("recording");
  }
}

// frames -> [{step, midi, durationSteps}]
function framesToNotes(frames) {
  const runs = [];
  let cur = null;
  frames.forEach((f, i) => {
    let midi = null;
    if (f.freq && f.rms > VOLUME_THRESHOLD) {
      midi = Math.round(69 + 12 * Math.log2(f.freq / 440));
      if (midi < 36 || midi > 96) midi = null; // outside hum range
    }
    if (midi !== null && cur && cur.midi === midi) {
      cur.len++;
    } else {
      if (cur) runs.push(cur);
      cur = midi === null ? null : { midi, start: i, len: 1 };
    }
  });
  if (cur) runs.push(cur);

  const framesPerStep = (STEP_DUR * 1000) / FRAME_MS;
  const byStep = new Map();
  runs
    .filter((r) => r.len >= STABLE_FRAMES)
    .forEach((r) => {
      const step = Math.round(r.start / framesPerStep);
      const end = Math.round((r.start + r.len) / framesPerStep);
      const dur = Math.max(1, Math.min(end - step, STEPS - step));
      if (step < 0 || step >= STEPS) return;
      const existing = byStep.get(step);
      if (!existing || dur > existing.durationSteps) {
        byStep.set(step, { step, midi: r.midi, durationSteps: dur });
      }
    });
  return [...byStep.values()].sort((a, b) => a.step - b.step);
}

// ---- 2. Gemini ----
async function callGemini(prompt) {
  const key = window.GEMINI_KEY;
  if (!key || key.includes("PASTE_KEY_HERE")) {
    throw new Error("Add your Gemini API key to js/config.js first.");
  }
  // Try models in order; fall back if one doesn't exist for this key.
  // Lite/fast models first; remember the one that works so later calls skip the fallbacks.
  const ALL = ["gemini-2.5-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-flash-latest"];
  const MODELS = workingModel ? [workingModel, ...ALL.filter((m) => m !== workingModel)] : ALL;
  let lastErr = "";
  for (const model of MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
    const send = (noThinking) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.9,
            maxOutputTokens: 2048,
            // "thinking" makes Gemini reason silently before answering — slow. Turn it off.
            ...(noThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          },
        }),
      });
    const t0 = performance.now();
    let res = await send(true);
    if (res.status === 400) res = await send(false); // model doesn't accept thinkingBudget 0
    if (!res.ok) {
      const body = await res.text();
      lastErr = `Gemini ${model} error ${res.status}: ${body.slice(0, 200)}`;
      console.error("[SoloBand]", lastErr);
      // 404 = model missing; 429/500/503 = busy/overloaded -> try the next model
      if ([404, 429, 500, 503].includes(res.status)) {
        if (workingModel === model) workingModel = null;
        continue;
      }
      throw new Error(lastErr);
    }
    workingModel = model;
    console.log(`[SoloBand] ${model} answered in ${Math.round(performance.now() - t0)}ms`);
    const data = await res.json();
    let text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    text = text.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
    console.log("[SoloBand] using model", model);
    return JSON.parse(text);
  }
  throw new Error(lastErr || "No Gemini model available.");
}

function buildPrompt(mood) {
  let p = `You are a music arranger. The user hummed a melody. Build a band arrangement around it.

Melody (16th steps in a 32-step, 2-bar loop at 90 BPM): ${JSON.stringify(melody)}
Each melody note has {step, midi, durationSteps}.

Return ONLY a JSON object with these keys:
- "key": string, e.g. "C major"
- "explanation": one sentence describing the arrangement vibe
- "chords": 4-8 entries, each {"step": int, "notes": [3-4 MIDI notes between 48 and 84], "durationSteps": int}
- "bass": root-note bassline following the chords, MIDI 28-48, each {"step": int, "midi": int, "durationSteps": int}
- "drums": kick/snare/hat pattern filling both bars, each {"step": int, "drum": "kick"|"snare"|"hat"}

Rules: fit the melody harmonically in the key; keep chords and bass aligned; steps are 0-31; durations in 16th steps.`;

  if (mood) {
    p += `\n\nCurrent arrangement: ${JSON.stringify(arrangement)}\nRe-arrange it in a "${mood}" mood — same melody, new band. Keep the same JSON shape.`;
  } else {
    p += `\n\nDefault mood: a tasteful pop/indie groove that fits the melody.`;
  }
  return p;
}

function validArrangement(a) {
  return (
    a &&
    Array.isArray(a.chords) && a.chords.length > 0 &&
    Array.isArray(a.bass) && a.bass.length > 0 &&
    Array.isArray(a.drums) && a.drums.length > 0
  );
}

async function arrange(mood = null) {
  const label = mood ? `AI arranging (${mood})…` : "AI arranging…";
  status(label);
  try {
    let result;
    try {
      result = await callGemini(buildPrompt(mood));
    } catch {
      result = await callGemini(buildPrompt(mood)); // retry once
    }
    if (!validArrangement(result)) throw new Error("AI returned an unusable arrangement.");
    arrangement = result;
    setStage("band");
    play(arrangement);
    $("explanation").textContent = `🤖 ${result.key || ""} — ${result.explanation || ""}`;
    $("explanation").classList.remove("hidden");
    $("keyLabel").textContent = result.key || "";
    showArrangementInfo();
    ["melody", "chords", "bass", "drums"].forEach((k) => setMoodButtons(true));
    status("Playing your band. Click cards to mute/unmute.");
  } catch (err) {
    status(err.message || "AI arranging failed.", true);
  }
}

function setMoodButtons(enabled) {
  document.querySelectorAll(".btn.mood").forEach((b) => (b.disabled = !enabled));
}

function showArrangementInfo() {
  const a = arrangement;
  $("chordInfo").textContent = a.chords
    .slice(0, 6)
    .map((c) => c.notes.map(midiName).join("+"))
    .join("  •  ");
  $("bassInfo").textContent = a.bass.slice(0, 10).map((b) => midiName(b.midi)).join(" · ");
  const counts = { kick: 0, snare: 0, hat: 0 };
  a.drums.forEach((d) => (counts[d.drum] = (counts[d.drum] || 0) + 1));
  $("drumInfo").textContent = `🥁 kick ×${counts.kick}  snare ×${counts.snare}  hat ×${counts.hat}`;
}

// ---- 3. Playback ----
function disposeParts() {
  Object.values(parts).forEach((p) => p && p.dispose());
  parts = {};
  Object.values(synthBank).forEach((s) => s && s.dispose());
  synthBank = {};
  if (pulseLoop) { pulseLoop.stop(); pulseLoop.dispose(); pulseLoop = null; }
}

let pulseLoop = null;

function makePart(track, events, cb) {
  const part = new Tone.Part(cb, events.map((e) => ({ time: e.step * STEP_DUR, ...e })));
  part.loop = true;
  part.loopEnd = STEPS * STEP_DUR;
  part.mute = mutes[track];
  part.start(0);
  return part;
}

function play(a) {
  disposeParts();
  Tone.Transport.position = 0;

  synthBank.melody = new Tone.Synth({
    oscillator: { type: "triangle" },
    envelope: { attack: 0.01, decay: 0.1, sustain: 0.4, release: 0.2 },
  }).toDestination();
  synthBank.melody.volume.value = -8;

  synthBank.chords = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "sine" },
    envelope: { attack: 0.02, decay: 0.2, sustain: 0.5, release: 0.5 },
  }).toDestination();
  synthBank.chords.volume.value = -16;

  synthBank.bass = new Tone.MonoSynth({
    oscillator: { type: "sawtooth" },
    filterEnvelope: { attack: 0.01, decay: 0.3, sustain: 0.2, release: 0.3, baseFrequency: 80, octaves: 2 },
    envelope: { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.2 },
  }).toDestination();
  synthBank.bass.volume.value = -10;

  synthBank.kick = new Tone.MembraneSynth({ pitchDecay: 0.05, octaves: 6 }).toDestination();
  synthBank.kick.volume.value = -4;
  synthBank.snare = new Tone.NoiseSynth({
    noise: { type: "white" },
    envelope: { attack: 0.001, decay: 0.2, sustain: 0 },
  }).toDestination();
  synthBank.snare.volume.value = -14;
  synthBank.hat = new Tone.NoiseSynth({
    noise: { type: "white" },
    envelope: { attack: 0.001, decay: 0.05, sustain: 0 },
  }).connect(new Tone.Filter(8000, "highpass").toDestination());
  synthBank.hat.volume.value = -18;

  parts.melody = makePart("melody", melody, (t, e) =>
    synthBank.melody.triggerAttackRelease(midiName(e.midi), e.durationSteps * STEP_DUR, t)
  );
  parts.chords = makePart("chords", a.chords, (t, e) =>
    synthBank.chords.triggerAttackRelease(e.notes.map(midiName), e.durationSteps * STEP_DUR, t)
  );
  parts.bass = makePart("bass", a.bass, (t, e) =>
    synthBank.bass.triggerAttackRelease(midiName(e.midi), e.durationSteps * STEP_DUR, t)
  );
  parts.drums = makePart(
    "drums",
    a.drums.filter((d) => ["kick", "snare", "hat"].includes(d.drum)),
    (t, e) => {
      if (e.drum === "kick") synthBank.kick.triggerAttackRelease("C1", "8n", t);
      else if (e.drum === "snare") synthBank.snare.triggerAttackRelease("16n", t);
      else synthBank.hat.triggerAttackRelease("32n", t);
    }
  );

  // which steps each track is active on (for card pulses)
  const active = { melody: new Set(), chords: new Set(), bass: new Set(), drums: new Set() };
  const fill = (track, events) =>
    events.forEach((e) => {
      for (let s = e.step; s < Math.min(e.step + e.durationSteps, STEPS); s++) active[track].add(s);
    });
  fill("melody", melody);
  fill("chords", a.chords);
  fill("bass", a.bass);
  fill("drums", a.drums);

  Tone.Transport.loop = true;
  Tone.Transport.loopStart = 0;
  Tone.Transport.loopEnd = STEPS * STEP_DUR;
  pulseLoop = new Tone.Loop((time) => {
    Tone.Draw.schedule(() => {
      const step = Math.floor(Tone.Transport.progress * STEPS) % STEPS;
      Object.keys(active).forEach((track) => {
        const on = !mutes[track] && active[track].has(step);
        $(`card-${track}`).classList.toggle("pulse", on);
      });
    }, time);
  }, "16n").start(0);

  Tone.Transport.start("+0.05");
  $("stopBtn").disabled = false;
}

function stopPlayback() {
  Tone.Transport.stop();
  Tone.Transport.position = 0;
  document.querySelectorAll(".card").forEach((c) => c.classList.remove("pulse"));
  $("stopBtn").disabled = true;
  status("Stopped. Hum again or pick a mood.");
}

// ---- Card mute toggle ----
document.querySelectorAll(".card").forEach((card) => {
  card.addEventListener("click", () => {
    const track = card.id.replace("card-", "");
    if (!parts[track]) return;
    mutes[track] = !mutes[track];
    parts[track].mute = mutes[track];
    card.classList.toggle("muted", mutes[track]);
    if (mutes[track]) card.classList.remove("pulse");
  });
});

// ---- 4. Mood buttons ----
document.querySelectorAll(".btn.mood").forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (!melody.length) return;
    setMoodButtons(false);
    setStage("ai");
    await arrange(btn.dataset.mood);
  });
});

// ---- Wire up ----
$("startBtn").addEventListener("click", () => start().catch((e) => status(e.message, true)));
$("humBtn").addEventListener("click", hum);
$("stopBtn").addEventListener("click", stopPlayback);

// debug hook: window.SoloBand.testMelody() skips the mic and runs notes -> AI -> band
window.SoloBand = {
  async testMelody() {
    await start();
    melody = [
      { step: 0, midi: 64, durationSteps: 2 },
      { step: 2, midi: 67, durationSteps: 2 },
      { step: 4, midi: 71, durationSteps: 4 },
      { step: 8, midi: 69, durationSteps: 4 },
      { step: 12, midi: 67, durationSteps: 4 },
      { step: 16, midi: 65, durationSteps: 4 },
      { step: 20, midi: 64, durationSteps: 4 },
    ];
    $("melodyNotes").textContent = melody.map((n) => midiName(n.midi)).join(" · ");
    setStage("notes");
    await arrange();
  },
};
