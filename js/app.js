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
const MAX_LAYERS = 4; // hummed layers incl. the original melody

// ---- Instruments (real samples: nbrosowsky/tonejs-instruments) ----
const SAMPLE_BASE = "https://nbrosowsky.github.io/tonejs-instruments/samples/";
const INSTRUMENTS = {
  "violin": ["A3", "C4", "E4", "G4", "A4", "C5", "E5"],
  "cello": ["A2", "C3", "E3", "G3", "A3", "C4", "E4"],
  "piano": ["A2", "C3", "E3", "A3", "C4", "E4", "A4", "C5"],
  "flute": ["C4", "A4", "C5", "E5", "A5"],
  "saxophone": ["As3", "C4", "E4", "G4", "As4", "C5"],
  "trumpet": ["A3", "C4", "F4", "G4", "As4", "D5"],
  "guitar-acoustic": ["A2", "C3", "E3", "G3", "A3", "C4", "E4"],
  "guitar-electric": ["A2", "C3", "E3", "A3", "C4", "E4", "A4"],
  "bass-electric": ["E1", "As1", "Cs2", "E2", "G2", "As2", "Cs3", "E3"],
};
const INSTRUMENT_LIST = Object.keys(INSTRUMENTS);
const DEFAULTS = { melody: "violin", chords: "piano", bass: "bass-electric" };
const LAYER_DEFAULTS = ["cello", "flute", "saxophone"]; // 2nd, 3rd, 4th hummed layer

// ---- State ----
let audioStarted = false;
let recording = false;
let layers = []; // [{id, name, notes:[{step,midi,durationSteps}], instrument}] — [0] is the original melody
let arrangement = null;
let workingModel = null; // first Gemini model that responded
let parts = {}; // Tone.Part per track id
let voices = {}; // per track id: {trigger(t, noteNames, dur)}
let mutes = {}; // per track id
let trackInstr = {}; // track id -> instrument name
let activeSteps = {}; // per track id: Set of active steps (for card pulses)
let pulseLoop = null;
let layerCounter = 0;
let masterReverb = null;
let fallbackSynth = null;
let drumSynths = null;
const samplerCache = new Map(); // instrument -> {sampler, ready}

// ---- Song builder state ----
let autoTuneOn = true;
let sections = []; // [{uid, name, layers, arrangement, instruments}]
let songMode = false;
let currentTotalSteps = STEPS; // STEPS in loop mode, more when playing the full song
let activeRecorder = null;

const $ = (id) => document.getElementById(id);
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const midiName = (m) => `${NOTE_NAMES[m % 12]}${Math.floor(m / 12) - 1}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getTrack = (id) => layers.find((l) => l.id === id);
const rangeSteps = (step, dur) => {
  const out = [];
  for (let s = step; s < Math.min(step + dur, STEPS); s++) out.push(s);
  return out;
};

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

// ---- 1. Audio start + persistent rig ----
async function start() {
  if (audioStarted) return;
  await Tone.start();
  Tone.Transport.bpm.value = BPM;

  masterReverb = new Tone.Reverb({ decay: 2.8, wet: 0.22 }).toDestination();
  fallbackSynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "triangle" },
    envelope: { attack: 0.01, decay: 0.2, sustain: 0.4, release: 0.3 },
  }).connect(masterReverb);
  fallbackSynth.volume.value = -10;

  drumSynths = {
    kick: new Tone.MembraneSynth({ pitchDecay: 0.05, octaves: 6 }).toDestination(),
    snare: new Tone.NoiseSynth({
      noise: { type: "white" },
      envelope: { attack: 0.001, decay: 0.2, sustain: 0 },
    }).toDestination(),
    hat: new Tone.NoiseSynth({
      noise: { type: "white" },
      envelope: { attack: 0.001, decay: 0.05, sustain: 0 },
    }).connect(new Tone.Filter(8000, "highpass").toDestination()),
  };
  drumSynths.kick.volume.value = -4;
  drumSynths.snare.volume.value = -14;
  drumSynths.hat.volume.value = -18;

  audioStarted = true;
  trackInstr = { ...DEFAULTS };
  $("startBtn").disabled = true;
  $("humBtn").disabled = false;
  attachInstrumentSelect($("card-melody"), "melody", DEFAULTS.melody);
  attachInstrumentSelect($("card-chords"), "chords", DEFAULTS.chords);
  attachInstrumentSelect($("card-bass"), "bass", DEFAULTS.bass);
  status("Audio ready — hit “Hum melody”.");
}

// ---- Sampler cache (loaded once per instrument, reused across tracks/plays) ----
function getSamplerEntry(instrument) {
  if (!samplerCache.has(instrument)) {
    const entry = { sampler: null };
    entry.ready = new Promise((resolve) => {
      // Tone 14.8's Sampler takes a plain note->URL map and parses keys as notes,
      // so sharp samples need "A#1" keys while the files on disk are named "As1.mp3".
      const urls = {};
      INSTRUMENTS[instrument].forEach((n) => {
        const key = n.includes("s") ? n.replace("s", "#") : n;
        urls[key] = SAMPLE_BASE + instrument + "/" + n + ".mp3";
      });
      const load = new Promise((done) => {
        const sampler = new Tone.Sampler(urls, () => {
          entry.sampler = sampler;
          done();
        });
        try {
          sampler.release.value = 0.25;
        } catch {}
        sampler.connect(masterReverb);
        sampler.volume.value = -10;
      });
      // if samples never arrive, resolve anyway and keep the synth fallback
      Promise.race([load, sleep(20000)]).then(resolve);
    });
    samplerCache.set(instrument, entry);
  }
  return samplerCache.get(instrument);
}

// ---- Voices: swap instrument without touching the running Parts ----
function fallbackVoice() {
  return {
    trigger: (t, notes, dur) => {
      try {
        fallbackSynth.triggerAttackRelease(notes, Math.max(dur, 0.1), t);
      } catch {}
    },
  };
}

async function setInstrument(trackId, instrument) {
  if (!audioStarted) return;
  trackInstr[trackId] = instrument;
  const track = getTrack(trackId);
  if (track) track.instrument = instrument;
  voices[trackId] = { instrument: instrument + " (loading)", ...fallbackVoice() }; // keep sound going while samples load
  showCardLoading(trackId, instrument);
  const entry = getSamplerEntry(instrument);
  await entry.ready;
  if (trackInstr[trackId] !== instrument) return; // user switched again meanwhile
  if (!entry.sampler) {
    // samples failed to load — keep the synth fallback, but stop retrying
    voices[trackId] = { instrument, ...fallbackVoice() };
    updateCardInfo(trackId);
    return;
  }
  voices[trackId] = {
    instrument,
    trigger: (t, notes, dur) => {
      try {
        entry.sampler.triggerAttackRelease(notes, dur, t);
      } catch {} // overlapping same-pitch retriggers would throw
    },
  };
  updateCardInfo(trackId);
}

// ---- 1. Record + detect (shared by hum & add-layer) ----
async function recordTwoBars() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });

  const ctx = Tone.getContext().rawContext;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  ctx.createMediaStreamSource(stream).connect(analyser);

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

  const notes = framesToNotes(frames);
  if (notes.length === 0) {
    status(
      voiced === 0
        ? `Mic heard only silence (max level ${maxRms.toFixed(4)}). Check the mic isn't muted, hum louder, and allow mic access.`
        : `Heard ${voiced} sound frames but no stable notes — try humming steadier, longer notes.`,
      true
    );
  }
  return notes;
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

// ---- First hum (melody layer) ----
async function hum() {
  if (recording) return;
  recording = true;
  setRecordingUI(true);
  try {
    const notes = await recordTwoBars();
    if (notes.length === 0) return;
    if (layers[0]) {
      layers[0].notes = notes; // re-hum keeps the chosen instrument
      layers[0].rawNotes = notes.map((n) => ({ ...n }));
    } else {
      layers[0] = {
        id: "melody",
        name: "Melody",
        notes,
        rawNotes: notes.map((n) => ({ ...n })),
        instrument: $("card-melody")?.querySelector(".inst-select")?.value || DEFAULTS.melody,
      };
      trackInstr.melody = layers[0].instrument;
    }
    updateCardInfo("melody");
    status(`Got ${notes.length} notes. Playing them back while the AI works…`);
    setStage("ai");
    play(null); // hear your melody immediately while the AI works
    await arrange();
  } catch (err) {
    if (err.name === "NotAllowedError" || err.name === "NotFoundError") {
      status("Mic blocked. Allow microphone access for localhost:3000 in the browser prompt (and macOS Settings → Privacy → Microphone).", true);
    } else {
      status(err.message || "Recording failed.", true);
    }
  } finally {
    recording = false;
    setRecordingUI(false);
  }
}

function setRecordingUI(on) {
  $("humBtn").disabled = on || !audioStarted;
  $("humBtn").classList.toggle("recording", on);
  $("addLayerBtn").disabled = on || !audioStarted || layers.length === 0 || layers.length >= MAX_LAYERS;
}

// ---- 3. Add a hummed layer ("band of me") ----
async function addLayer() {
  if (recording || layers.length === 0 || layers.length >= MAX_LAYERS) return;
  recording = true;
  setRecordingUI(true);
  try {
    const notes = await recordTwoBars();
    if (notes.length === 0) return;
    const layer = {
      id: "layer-" + ++layerCounter,
      name: `Layer ${layers.length + 1}`,
      notes,
      rawNotes: notes.map((n) => ({ ...n })),
      instrument: LAYER_DEFAULTS[layers.length - 1] || "trumpet",
    };
    layers.push(layer);
    createLayerCard(layer);
    setInstrument(layer.id, layer.instrument);
    status(`${layer.name} added. Re-arranging the band around all your layers…`);
    setStage("ai");
    await arrange();
  } catch (err) {
    if (err.name === "NotAllowedError" || err.name === "NotFoundError") {
      status("Mic blocked. Allow microphone access for localhost:3000 in the browser prompt (and macOS Settings → Privacy → Microphone).", true);
    } else {
      status(err.message || "Recording failed.", true);
    }
  } finally {
    recording = false;
    setRecordingUI(false);
  }
}

// ---- Cards ----
function createLayerCard(layer) {
  const card = document.createElement("div");
  card.className = "card";
  card.id = "card-" + layer.id;
  card.innerHTML = `<h2>${layer.name} <small>your hum</small></h2>`;
  card.appendChild(document.createElement("div")).className = "inst-slot";
  const body = document.createElement("div");
  body.className = "card-body";
  card.appendChild(body);
  document.querySelector(".cards").appendChild(card);
  card.addEventListener("click", () => toggleMute(layer.id));
  attachInstrumentSelect(card, layer.id, layer.instrument);
  updateCardInfo(layer.id);
}

function attachInstrumentSelect(card, trackId, current) {
  const slot = card.querySelector(".inst-slot");
  if (!slot) return;
  slot.innerHTML = "";
  const sel = document.createElement("select");
  sel.className = "inst-select";
  INSTRUMENT_LIST.forEach((i) => {
    const o = document.createElement("option");
    o.value = i;
    o.textContent = i;
    if (i === current) o.selected = true;
    sel.appendChild(o);
  });
  sel.addEventListener("click", (e) => e.stopPropagation());
  sel.addEventListener("change", () => setInstrument(trackId, sel.value));
  slot.appendChild(sel);
}

function showCardLoading(trackId, instrument) {
  const body = $(`card-${trackId}`)?.querySelector(".card-body");
  if (body) body.textContent = `Loading ${instrument}…`;
}

function updateCardInfo(trackId) {
  const card = $(`card-${trackId}`);
  if (!card) return;
  const body = card.querySelector(".card-body");
  if (trackId === "chords" && arrangement) {
    body.textContent = arrangement.chords.slice(0, 6).map((c) => c.notes.map(midiName).join("+")).join("  •  ");
  } else if (trackId === "bass" && arrangement) {
    body.textContent = arrangement.bass.slice(0, 10).map((b) => midiName(b.midi)).join(" · ");
  } else if (trackId === "drums" && arrangement) {
    const counts = { kick: 0, snare: 0, hat: 0 };
    arrangement.drums.forEach((d) => (counts[d.drum] = (counts[d.drum] || 0) + 1));
    body.textContent = `🥁 kick ×${counts.kick}  snare ×${counts.snare}  hat ×${counts.hat}`;
  } else {
    const layer = getTrack(trackId);
    if (layer) body.textContent = layer.notes.map((n) => midiName(n.midi)).join(" · ");
  }
}

// ---- 2. Gemini ----
async function callGemini(prompt) {
  const key = window.GEMINI_KEY;
  if (!key || key.includes("PASTE_KEY_HERE")) {
    throw new Error("Add your Gemini API key to js/config.js first.");
  }
  // Try models in order; fall back if one doesn't exist for this key.
  // Lite/fast models first; remember the one that works so later calls skip the fallbacks.
  const ALL = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-flash-latest"];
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
  const layerData = layers.map((l) => ({ instrument: l.instrument, notes: l.notes }));
  let p = `You are a music arranger. The user hummed one or more melody layers. Build a band arrangement around ALL of them.

Hummed layers (16th steps in a 32-step, 2-bar loop at 90 BPM): ${JSON.stringify(layerData)}
Each note has {step, midi, durationSteps}.

Return ONLY a JSON object with these keys:
- "key": string, e.g. "C major"
- "explanation": one sentence describing the arrangement vibe
- "chords": 4-8 entries, each {"step": int, "notes": [3-4 MIDI notes between 48 and 84], "durationSteps": int}
- "bass": root-note bassline following the chords, MIDI 28-48, each {"step": int, "midi": int, "durationSteps": int}
- "drums": kick/snare/hat pattern filling both bars, each {"step": int, "drum": "kick"|"snare"|"hat"}
- "instruments": {"melody": string, "chords": string, "bass": string}, each chosen ONLY from this exact list: ${INSTRUMENT_LIST.join(", ")}

Rules: fit the harmony to every hummed layer in the key; keep chords and bass aligned; steps are 0-31; durations in 16th steps.
For "instruments": choose boldly to match the requested mood/vibe — e.g. Hype: guitar-electric/trumpet/saxophone; Sad: cello/violin/piano; Lofi: guitar-electric/piano/flute; Jazzy: saxophone/piano/bass-electric. Only default to violin + piano + bass-electric if no mood suggests otherwise.`;

  if (mood) {
    p += `\n\nCurrent arrangement: ${JSON.stringify(arrangement)}\nRe-arrange it in a "${mood}" mood — same hummed layers, new band and instruments. Keep the same JSON shape.`;
  } else {
    p += `\n\nDefault mood: a tasteful pop/indie groove that fits the layers.`;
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
  if (layers.length === 0) return;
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

    if (mood && result.instruments) applyInstrumentChoices(result.instruments);
    applyAutoTune();
    play();
    $("explanation").textContent = `🤖 ${result.key || ""} — ${result.explanation || ""}`;
    $("explanation").classList.remove("hidden");
    $("keyLabel").textContent = result.key || "";
    ["chords", "bass", "drums"].forEach(updateCardInfo);
    setMoodButtons(true);
    setRecordingUI(false);
    updateSongUI();
    status("Playing your band. Click cards to mute/unmute.");
  } catch (err) {
    status(err.message || "AI arranging failed.", true);
  }
}

// 4. Apply the AI's instrument picks (mood buttons) and sync the dropdowns
function applyInstrumentChoices(instr) {
  const pick = (v) => (INSTRUMENT_LIST.includes(v) ? v : null);
  const apply = (trackId, value) => {
    const v = pick(value);
    if (!v) return;
    const track = getTrack(trackId);
    if (trackId === "melody" && !track) return;
    if (track) track.instrument = v;
    setInstrument(trackId, v);
    const sel = $(`card-${trackId}`)?.querySelector(".inst-select");
    if (sel) sel.value = v;
  };
  apply("melody", instr.melody);
  apply("chords", instr.chords);
  apply("bass", instr.bass);
}

function setMoodButtons(enabled) {
  document.querySelectorAll(".btn.mood").forEach((b) => (b.disabled = !enabled));
}

// ---- Playback ----
function disposeParts() {
  Object.values(parts).forEach((p) => p && p.dispose());
  parts = {};
  if (pulseLoop) {
    pulseLoop.stop();
    pulseLoop.dispose();
    pulseLoop = null;
  }
  // drop any pending full-song schedule callbacks (section highlights, end-of-song)
  Tone.Transport.cancel(0);
  songMode = false;
}

function makePart(trackId, events, cb) {
  const part = new Tone.Part(cb, events.map((e) => ({ time: e.step * STEP_DUR, ...e })));
  part.loop = true;
  part.loopEnd = STEPS * STEP_DUR;
  part.mute = !!mutes[trackId];
  part.start(0);
  return part;
}

// a = arrangement; null plays just the hummed layers (preview while the AI works)
function play(a = arrangement) {
  disposeParts();
  songMode = false;
  currentTotalSteps = STEPS;
  Tone.Transport.position = 0;
  activeSteps = {};

  layers.forEach((l) => {
    parts[l.id] = makePart(l.id, l.notes, (t, e) => {
      voices[l.id]?.trigger(t, [midiName(e.midi)], e.durationSteps * STEP_DUR);
    });
    activeSteps[l.id] = new Set();
  });

  if (a) {
    parts.chords = makePart("chords", a.chords, (t, e) => {
      voices.chords?.trigger(t, e.notes.map(midiName), e.durationSteps * STEP_DUR);
    });
    parts.bass = makePart("bass", a.bass, (t, e) => {
      voices.bass?.trigger(t, [midiName(e.midi)], e.durationSteps * STEP_DUR);
    });
    parts.drums = makePart(
      "drums",
      a.drums.filter((d) => ["kick", "snare", "hat"].includes(d.drum)),
      (t, e) => {
        if (e.drum === "kick") drumSynths.kick.triggerAttackRelease("C1", "8n", t);
        else if (e.drum === "snare") drumSynths.snare.triggerAttackRelease("16n", t);
        else drumSynths.hat.triggerAttackRelease("32n", t);
      }
    );
  }

  // which steps each track is active on (for card pulses)
  layers.forEach((l) => {
    activeSteps[l.id] = new Set(l.notes.flatMap((n) => rangeSteps(n.step, n.durationSteps)));
  });
  if (a) {
    activeSteps.chords = new Set(a.chords.flatMap((c) => rangeSteps(c.step, c.durationSteps)));
    activeSteps.bass = new Set(a.bass.flatMap((b) => rangeSteps(b.step, b.durationSteps)));
    activeSteps.drums = new Set(a.drums.map((d) => d.step));
  }

  // make sure every sounding track actually has a voice for its chosen instrument
  const soundingTracks = [...layers.map((l) => l.id), ...(a ? ["chords", "bass"] : [])];
  soundingTracks.forEach((id) => {
    const inst = trackInstr[id];
    if (inst && (!voices[id] || voices[id].instrument !== inst)) setInstrument(id, inst);
  });

  Tone.Transport.loop = true;
  Tone.Transport.loopStart = 0;
  Tone.Transport.loopEnd = STEPS * STEP_DUR;
  startPulseLoop(STEPS);

  Tone.Transport.start("+0.05");
  $("stopBtn").disabled = false;
}

function stopPlayback() {
  Tone.Transport.stop();
  Tone.Transport.cancel(0); // clear pending song callbacks
  songMode = false;
  clearBlockHighlight();
  document.querySelectorAll(".card").forEach((c) => c.classList.remove("pulse"));
  $("stopBtn").disabled = true;
  if (activeRecorder) {
    const rec = activeRecorder;
    activeRecorder = null;
    rec.stop().then((blob) => {
      rec.dispose();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "my-soloband-song.webm";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      status("Stopped early — downloaded what was recorded so far.");
    });
    return;
  }
  status("Stopped. Hum again or pick a mood.");
}

// ---- Card mute toggle ----
function toggleMute(trackId) {
  if (!parts[trackId]) return;
  mutes[trackId] = !mutes[trackId];
  parts[trackId].mute = mutes[trackId];
  const card = $(`card-${trackId}`);
  card.classList.toggle("muted", mutes[trackId]);
  if (mutes[trackId]) card.classList.remove("pulse");
}

document.querySelectorAll(".card").forEach((card) => {
  card.addEventListener("click", () => toggleMute(card.id.replace("card-", "")));
});

// ---- 4. Mood buttons ----
document.querySelectorAll(".btn.mood").forEach((btn) => {
  btn.addEventListener("click", async () => {
    if (!layers.length) return;
    setMoodButtons(false);
    setStage("ai");
    await arrange(btn.dataset.mood);
  });
});

// ---- Wire up ----
$("startBtn").addEventListener("click", () => start().catch((e) => status(e.message, true)));
$("humBtn").addEventListener("click", hum);
$("stopBtn").addEventListener("click", stopPlayback);
$("addLayerBtn").addEventListener("click", addLayer);

// debug hooks: skip the mic to exercise instruments -> AI -> band
window.SoloBand = {
  debug: () => ({
    trackInstr,
    voices: Object.fromEntries(Object.entries(voices).map(([k, v]) => [k, v?.instrument])),
    samplers: [...samplerCache.keys()],
    layers: layers.map((l) => ({
      id: l.id,
      instrument: l.instrument,
      notesMidis: l.notes.map((n) => n.midi),
      rawMidis: (l.rawNotes || []).map((n) => n.midi),
    })),
    arrangementInstruments: arrangement?.instruments,
    key: arrangement?.key,
    sections: sections.map((s) => s.name),
    songMode,
    autoTuneOn,
  }),
  debugTune: function (midis) {
    if (!layers[0]) return status("Run testMelody first", true);
    layers[0].rawNotes = midis.map((m, i) => ({ step: i * 4, midi: m, durationSteps: 4 }));
    applyAutoTune();
    play();
    return window.SoloBand.debug().layers[0];
  },
  async testMelody() {
    await start();
    if (!layers[0]) {
      layers[0] = { id: "melody", name: "Melody", notes: [], instrument: DEFAULTS.melody };
    }
    layers[0].notes = [
      { step: 0, midi: 64, durationSteps: 2 },
      { step: 2, midi: 67, durationSteps: 2 },
      { step: 4, midi: 71, durationSteps: 4 },
      { step: 8, midi: 69, durationSteps: 4 },
      { step: 12, midi: 67, durationSteps: 4 },
      { step: 16, midi: 65, durationSteps: 4 },
      { step: 20, midi: 64, durationSteps: 4 },
    ];
    layers[0].rawNotes = layers[0].notes.map((n) => ({ ...n }));
    updateCardInfo("melody");
    setStage("notes");
    await arrange();
  },
  async testLayer() {
    if (layers.length === 0) return this.testMelody();
    if (layers.length >= MAX_LAYERS) return status("Max layers reached", true);
    const notes = [
      { step: 0, midi: 48, durationSteps: 8 },
      { step: 8, midi: 45, durationSteps: 8 },
      { step: 16, midi: 41, durationSteps: 8 },
      { step: 24, midi: 43, durationSteps: 8 },
    ];
    const layer = {
      id: "layer-" + ++layerCounter,
      name: `Layer ${layers.length + 1}`,
      notes,
      rawNotes: notes.map((n) => ({ ...n })),
      instrument: LAYER_DEFAULTS[layers.length - 1] || "trumpet",
    };
    layers.push(layer);
    createLayerCard(layer);
    setInstrument(layer.id, layer.instrument);
    setStage("ai");
    await arrange();
  },
};

// ---- 1. Auto-tune to key ----
const RANGES = {
  "violin": [60, 84], "cello": [36, 60], "piano": [24, 96], "flute": [60, 84],
  "saxophone": [48, 72], "trumpet": [55, 79], "guitar-acoustic": [40, 64],
  "guitar-electric": [40, 64], "bass-electric": [28, 52],
};

function parseKey(keyStr) {
  const m = /([A-G])([#b]?)\s*(major|minor)/i.exec(keyStr || "");
  if (!m) return null;
  let pc = NOTE_NAMES.indexOf(m[1].toUpperCase() + (m[2] === "#" ? "#" : ""));
  if (m[2] === "b") pc = (pc + 11) % 12;
  const scale = /minor/i.test(m[3]) ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  return { pc, scale };
}

function snapToScale(midi, key) {
  const rel = (((midi - key.pc) % 12) + 12) % 12;
  if (key.scale.includes(rel)) return midi;
  let bestOff = 0, bestAbs = 99;
  for (const s of key.scale) {
    const off = (((s - rel + 18) % 12) - 6); // -6..5
    const abs = Math.abs(off);
    if (abs < bestAbs || (abs === bestAbs && off > bestOff)) { bestAbs = abs; bestOff = off; }
  }
  return midi + bestOff;
}

function fitOctaves(notes, inst) {
  const [lo, hi] = RANGES[inst] || [48, 84];
  const avg = notes.reduce((a, n) => a + n.midi, 0) / notes.length;
  const shift = 12 * Math.round(((lo + hi) / 2 - avg) / 12);
  return notes.map((n) => ({ ...n, midi: Math.max(24, Math.min(96, n.midi + shift)) }));
}

function applyAutoTune() {
  const key = arrangement?.key ? parseKey(arrangement.key) : null;
  layers.forEach((l) => {
    const raw = l.rawNotes || l.notes;
    if (autoTuneOn && key) {
      l.notes = fitOctaves(raw.map((n) => ({ ...n, midi: snapToScale(n.midi, key) })), l.instrument);
    } else {
      l.notes = raw.map((n) => ({ ...n }));
    }
    updateCardInfo(l.id);
  });
}

$("autoTune").addEventListener("change", (e) => {
  autoTuneOn = e.target.checked;
  if (layers.length) {
    applyAutoTune();
    play();
    status(autoTuneOn ? "✨ Auto-tune on — notes snapped to the key." : "Auto-tune off — raw hum.");
  }
});

// ---- 2. Song builder: sections + timeline ----
function snapshotSection(name) {
  return {
    uid: "s" + Date.now() + Math.random().toString(36).slice(2, 6),
    name,
    layers: JSON.parse(JSON.stringify(layers)),
    arrangement: JSON.parse(JSON.stringify(arrangement)),
    instruments: { melody: trackInstr.melody, chords: trackInstr.chords, bass: trackInstr.bass },
  };
}

function renderTimeline() {
  const el = $("timeline");
  el.innerHTML = "";
  if (!sections.length) {
    const empty = document.createElement("span");
    empty.className = "timeline-empty";
    empty.textContent = "No sections yet — hum something, then save or generate a song.";
    el.appendChild(empty);
    updateSongUI();
    return;
  }
  sections.forEach((s, i) => {
    const block = document.createElement("div");
    block.className = "tl-block";
    block.dataset.uid = s.uid;
    block.innerHTML = `<span class="b-name">${s.name}</span><span class="b-controls"></span>`;
    const controls = block.querySelector(".b-controls");
    const mk = (label, title, fn, disabled) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.disabled = !!disabled;
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    controls.appendChild(mk("◀", "Move left", () => moveSection(i, -1), i === 0));
    controls.appendChild(mk("×", "Remove", () => removeSection(s.uid), false));
    controls.appendChild(mk("▶", "Move right", () => moveSection(i, 1), i === sections.length - 1));
    block.addEventListener("click", () => loadSection(s.uid));
    el.appendChild(block);
  });
  updateSongUI();
}

function moveSection(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= sections.length) return;
  [sections[i], sections[j]] = [sections[j], sections[i]];
  renderTimeline();
}

function removeSection(uid) {
  sections = sections.filter((s) => s.uid !== uid);
  renderTimeline();
  status("Section removed.");
}

function loadSection(uid) {
  const s = sections.find((x) => x.uid === uid);
  if (!s) return;
  layers = JSON.parse(JSON.stringify(s.layers));
  arrangement = JSON.parse(JSON.stringify(s.arrangement));
  trackInstr = { chords: s.instruments.chords, bass: s.instruments.bass };
  document.querySelectorAll(".card[id^='card-layer-']").forEach((c) => c.remove());
  layers.forEach((l) => {
    if (l.id === "melody") {
      const sel = $("card-melody")?.querySelector(".inst-select");
      if (sel) sel.value = l.instrument;
    } else {
      createLayerCard(l);
    }
    trackInstr[l.id] = l.instrument;
    updateCardInfo(l.id);
  });
  ["chords", "bass"].forEach((id) => {
    const sel = $(`card-${id}`)?.querySelector(".inst-select");
    if (sel) sel.value = trackInstr[id];
  });
  ["chords", "bass", "drums"].forEach(updateCardInfo);
  $("keyLabel").textContent = arrangement.key || "";
  applyAutoTune();
  renderTimeline();
  play();
  status(`Loaded section: ${s.name}`);
}

function updateSongUI() {
  $("saveSectionBtn").disabled = !layers.length || recording;
  $("makeSongBtn").disabled = !layers.length || !arrangement || recording;
  const has = sections.length > 0;
  $("playSongBtn").disabled = !has;
  $("downloadBtn").disabled = !has || recording;
}

$("saveSectionBtn").addEventListener("click", () => {
  if (!layers.length || !arrangement) { status("Hum a melody and get an arrangement first.", true); return; }
  const name = $("sectionName").value;
  sections.push(snapshotSection(name));
  renderTimeline();
  status(`Saved “${name}” — ${sections.length} section(s) in the timeline.`);
});

// ---- 3. AI "make it a song" ----
function buildSongPrompt() {
  const seed = {
    key: arrangement.key,
    chords: arrangement.chords,
    bass: arrangement.bass,
    drums: arrangement.drums,
  };
  return `You are a song producer. The user hummed these layers and has a working 2-bar section (the "seed"):

Hummed layers: ${JSON.stringify(layers.map((l) => ({ instrument: l.instrument, notes: l.notes })))}
Seed section: ${JSON.stringify(seed)}

Write a full song structure reusing the user's hummed layers. Return ONLY JSON:
{"explanation": "one sentence", "sections": [
  {"name": "Intro",   "chords": [...], "bass": [...], "drums": []},
  {"name": "Verse",   "chords": [...], "bass": [...], "drums": [...]},
  {"name": "Chorus",  "chords": [...], "bass": [...], "drums": [...]},
  {"name": "Bridge",  "chords": [...], "bass": [...], "drums": [...]},
  {"name": "Outro",   "chords": [...], "bass": [...], "drums": [...]}
]}

Rules:
- Exactly these 5 section names, in this order.
- Same format as the seed: 16th steps in a 32-step, 2-bar loop at 90 BPM; chords entries {"step": int, "notes": [3-4 MIDI notes 48-84], "durationSteps": int}; bass {"step": int, "midi": 28-48, "durationSteps": int}; drums {"step": int, "drum": "kick"|"snare"|"hat"}.
- Intro: sparse, NO drums. Verse: gentle groove. Chorus: bigger — busier drums, fuller chords. Bridge: different chords/progression. Outro: wind down.
- Stay in the seed's key; keep chords and bass aligned.`;
}

async function makeSong() {
  if (!layers.length || !arrangement) { status("Hum a melody and get an arrangement first.", true); return; }
  status("🤖 Making it a song…");
  setStage("ai");
  try {
    let result;
    try {
      result = await callGemini(buildSongPrompt());
    } catch {
      result = await callGemini(buildSongPrompt()); // retry once
    }
    if (!Array.isArray(result.sections) || result.sections.length === 0) {
      throw new Error("AI returned no sections.");
    }
    const snap = snapshotSection("seed");
    sections = result.sections
      .filter((s) => Array.isArray(s.chords) && s.chords.length && Array.isArray(s.bass) && s.bass.length && Array.isArray(s.drums))
      .map((s) => ({
        uid: "s" + Date.now() + Math.random().toString(36).slice(2, 6),
        name: s.name,
        layers: JSON.parse(JSON.stringify(snap.layers)),
        arrangement: { key: arrangement.key, chords: s.chords, bass: s.bass, drums: s.drums },
        instruments: { ...snap.instruments },
      }));
    if (!sections.length) throw new Error("AI sections were unusable.");
    renderTimeline();
    setStage("band");
    if (result.explanation) {
      $("explanation").textContent = `🤖 ${result.explanation}`;
      $("explanation").classList.remove("hidden");
    }
    status(`Song created — ${sections.length} sections in the timeline. ▶ Play song or ⬇ download it.`);
  } catch (err) {
    status(err.message || "AI song creation failed.", true);
  }
}

$("makeSongBtn").addEventListener("click", makeSong);

// ---- 4. Play full song ----
function startPulseLoop(totalSteps) {
  if (pulseLoop) { pulseLoop.stop(); pulseLoop.dispose(); }
  pulseLoop = new Tone.Loop((time) => {
    Tone.Draw.schedule(() => {
      const step = Math.floor(Tone.Transport.progress * totalSteps) % totalSteps;
      Object.keys(activeSteps).forEach((trackId) => {
        const card = $(`card-${trackId}`);
        if (!card) return;
        card.classList.toggle("pulse", !mutes[trackId] && activeSteps[trackId].has(step));
      });
    }, time);
  }, "16n").start(0);
}

function highlightBlock(index) {
  document.querySelectorAll(".tl-block").forEach((b, i) => b.classList.toggle("playing", i === index));
}

function clearBlockHighlight() {
  document.querySelectorAll(".tl-block").forEach((b) => b.classList.remove("playing"));
}

function finishSong(onEnd) {
  Tone.Transport.stop();
  clearBlockHighlight();
  document.querySelectorAll(".card").forEach((c) => c.classList.remove("pulse"));
  $("stopBtn").disabled = true;
  songMode = false;
  status("Song finished.");
  const cb = onEnd;
  if (cb) cb();
}

function buildSongParts(occurrences, onEnd) {
  disposeParts();
  songMode = true;
  Tone.Transport.stop();
  Tone.Transport.position = 0;
  Tone.Transport.loop = false;
  activeSteps = {};
  const totalSteps = occurrences.length * STEPS;
  currentTotalSteps = totalSteps;

  // gather all events per track across every occurrence
  const evs = {};
  occurrences.forEach((s, k) => {
    const off = k * STEPS;
    s.layers.forEach((l) => {
      (evs[l.id] = evs[l.id] || []).push(...l.notes.map((n) => ({ ...n, step: n.step + off })));
    });
    const a = s.arrangement;
    (evs.chords = evs.chords || []).push(...a.chords.map((c) => ({ ...c, step: c.step + off })));
    (evs.bass = evs.bass || []).push(...a.bass.map((b) => ({ ...b, step: b.step + off })));
    (evs.drums = evs.drums || []).push(
      ...a.drums.filter((d) => ["kick", "snare", "hat"].includes(d.drum)).map((d) => ({ ...d, step: d.step + off }))
    );
  });

  Object.entries(evs).forEach(([id, events]) => {
    const part = new Tone.Part(
      (t, e) => {
        if (id === "drums") {
          if (e.drum === "kick") drumSynths.kick.triggerAttackRelease("C1", "8n", t);
          else if (e.drum === "snare") drumSynths.snare.triggerAttackRelease("16n", t);
          else drumSynths.hat.triggerAttackRelease("32n", t);
        } else if (id === "chords") {
          voices[id]?.trigger(t, e.notes.map(midiName), e.durationSteps * STEP_DUR);
        } else {
          voices[id]?.trigger(t, [midiName(e.midi)], e.durationSteps * STEP_DUR);
        }
      },
      events.map((e) => ({ time: e.step * STEP_DUR, ...e }))
    );
    part.loop = false;
    part.mute = !!mutes[id];
    part.start(0);
    parts[id] = part;
    activeSteps[id] = new Set(events.flatMap((e) => rangeSteps(e.step, e.durationSteps)));
  });

  // voices: first occurrence decides each track's instrument
  const instFor = {};
  occurrences[0].layers.forEach((l) => (instFor[l.id] = l.instrument));
  instFor.chords = occurrences[0].instruments.chords;
  instFor.bass = occurrences[0].instruments.bass;
  Object.entries(instFor).forEach(([id, inst]) => {
    trackInstr[id] = inst;
    if (!voices[id] || voices[id].instrument !== inst) setInstrument(id, inst);
  });

  // highlight the current section block, and stop at the end
  const sectionDur = STEPS * STEP_DUR;
  occurrences.forEach((s, k) => {
    Tone.Transport.schedule((time) => {
      Tone.Draw.schedule(() => highlightBlock(Math.floor(k / 2)), time);
    }, k * sectionDur);
  });
  Tone.Transport.schedule((time) => {
    Tone.Draw.schedule(() => finishSong(onEnd), time);
  }, totalSteps * STEP_DUR + 0.05);

  Tone.Transport.loopEnd = totalSteps * STEP_DUR + 0.1;
  startPulseLoop(totalSteps);
  Tone.Transport.start("+0.05");
  $("stopBtn").disabled = false;
}

async function playSong(onEnd = null) {
  if (!sections.length) { status("Save or generate sections first.", true); return; }
  const occurrences = sections.flatMap((s) => [s, s]); // each section plays 2x (4 bars)
  buildSongParts(occurrences, onEnd);
  status("▶ Playing full song…");
}

$("playSongBtn").addEventListener("click", () => playSong());

// ---- 5. Export ----
async function downloadSong() {
  if (!sections.length) { status("Nothing to export yet.", true); return; }
  status("⏺ Recording the full song…");
  const rec = new Tone.Recorder();
  Tone.Destination.connect(rec);
  rec.start(); // don't await: in Tone 14.8 this promise resolves late, recording starts immediately
  await sleep(150);
  activeRecorder = rec;
  await playSong(async () => {
    activeRecorder = null;
    const blob = await rec.stop();
    rec.dispose();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "my-soloband-song.webm";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    status("⬇ Song downloaded as my-soloband-song.webm.");
  });
}

$("downloadBtn").addEventListener("click", downloadSong);
