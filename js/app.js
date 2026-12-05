/* SoloBand — hum a melody, AI arranges a band around it */
import { PitchDetector } from "https://cdn.jsdelivr.net/npm/pitchy@4.1.0/+esm";
import {
  RANGES,
  parseKey,
  snapToScale,
  fitOctaves,
  buildArrangementAudio,
} from "./theory.js";

// ---- Tunables ----
const BPM = 90; // recording tempo; playback tempo comes from the AI's bpm
const STEPS = 32; // 2 bars of 16th steps
const STEP_DUR = 60 / BPM / 4; // seconds per 16th step at the recording tempo
const RECORD_MS = STEPS * STEP_DUR * 1000; // ~5333ms
const FRAME_MS = 20; // pitch detection interval
const VOLUME_THRESHOLD = 0.01; // RMS below this = silence, ignored
const STABLE_FRAMES = 3; // frames a pitch must hold to count as a note
const MAX_LAYERS = 4; // hummed layers incl. the original melody
const GROOVES = ["pop", "lofi", "hiphop", "rock", "ballad", "jazz"];
const DEFAULT_MIX = { melody: -5, chords: -12, bass: -8, drums: -5 }; // dB per track type

// ---- Instruments (real samples: nbrosowsky/tonejs-instruments) ----
const SAMPLE_BASE = "https://nbrosowsky.github.io/tonejs-instruments/samples/";
const DRUM_BASE = "https://tonejs.github.io/audio/drum-samples/CR78/";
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
let arrangement = null; // {key, progression, groove, bpm, energy, instruments, explanation, _audio}
let workingModel = null; // first Gemini model that responded
let parts = {}; // Tone.Part per track id
let voices = {}; // per track id: {instrument, trigger(t, noteNames, dur, vel), dispose?}
let mutes = {}; // per track id
let trackInstr = {}; // track id -> instrument name
let activeSteps = {}; // per track id: Set of active steps (for card pulses)
let pulseLoop = null;
let layerCounter = 0;
let curStepDur = STEP_DUR; // playback step length — set from the arrangement's bpm
// mix chain: trackVol -> (reverb for melody/chords | dry for bass/drums) -> masterVol -> comp -> limiter -> out
let masterVol = null;
let melodyVerb = null;
let chordsVerb = null;
let chordsFilter = null;
const volNodes = {}; // track id -> Tone.Volume
let fallbackSynth = null; // melody/chords emergency fallback (routed to melodyVerb)
let drumSynths = null; // synth fallback for kick/snare/hat
let drumVoices = null; // loaded CR78 sample voices {kick, snare, hat}
let drumVoicesReady = null;
const samplerCache = new Map(); // "instrument|trackId" -> {sampler, ready}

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

  const comp = new Tone.Compressor({ threshold: -18, ratio: 2.5, attack: 0.005, release: 0.2 });
  const limiter = new Tone.Limiter(-1);
  masterVol = new Tone.Volume(0).chain(comp, limiter).toDestination();

  melodyVerb = new Tone.Reverb({ decay: 2.4, wet: 0.28 }).connect(masterVol);
  chordsFilter = new Tone.Filter(12000, "lowpass"); // dropped low for lofi grooves
  chordsVerb = new Tone.Reverb({ decay: 2.6, wet: 0.32 });
  chordsFilter.connect(chordsVerb);
  chordsVerb.connect(masterVol);

  drumSynths = {
    kick: new Tone.MembraneSynth({ pitchDecay: 0.05, octaves: 6 }).connect(getTrackVol("drums")),
    snare: new Tone.NoiseSynth({
      noise: { type: "white" },
      envelope: { attack: 0.001, decay: 0.2, sustain: 0 },
    }).connect(getTrackVol("drums")),
    hat: new Tone.NoiseSynth({
      noise: { type: "white" },
      envelope: { attack: 0.001, decay: 0.05, sustain: 0 },
    }).connect(new Tone.Filter(8000, "highpass").connect(getTrackVol("drums"))),
  };
  drumSynths.kick.volume.value = -6;
  drumSynths.snare.volume.value = -12;
  drumSynths.hat.volume.value = -18;
  getDrumVoices(); // load CR78 samples in the background; synths cover until then

  audioStarted = true;
  trackInstr = { ...DEFAULTS };
  $("startBtn").disabled = true;
  $("humBtn").disabled = false;
  attachInstrumentSelect($("card-melody"), "melody", DEFAULTS.melody);
  attachInstrumentSelect($("card-chords"), "chords", DEFAULTS.chords);
  attachInstrumentSelect($("card-bass"), "bass", DEFAULTS.bass);
  [["card-melody", "melody"], ["card-chords", "chords"], ["card-bass", "bass"], ["card-drums", "drums"]].forEach(
    ([cardId, trackId]) => attachVolumeSlider($(cardId), trackId)
  );
  status("Audio ready — hit “Hum melody”.");
}

// ---- Mix chain plumbing ----
function defaultDbFor(trackId) {
  if (trackId === "chords") return DEFAULT_MIX.chords;
  if (trackId === "bass") return DEFAULT_MIX.bass;
  if (trackId === "drums") return DEFAULT_MIX.drums;
  return DEFAULT_MIX.melody; // every hummed layer
}

function outputFor(trackId) {
  if (trackId === "chords") return chordsFilter;
  if (trackId === "bass" || trackId === "drums") return masterVol;
  return melodyVerb; // hummed layers get the space
}

function getTrackVol(trackId) {
  if (!volNodes[trackId]) {
    const db = defaultDbFor(trackId);
    volNodes[trackId] = new Tone.Volume(db).connect(outputFor(trackId));
  }
  return volNodes[trackId];
}

// ---- Drum samples (CR78) with synth fallback ----
function getDrumVoices() {
  if (drumVoicesReady) return drumVoicesReady;
  drumVoicesReady = new Promise((resolve) => {
    const out = {};
    const make = (name, file, db) =>
      new Promise((done) => {
        const s = new Tone.Sampler({ C3: DRUM_BASE + file + ".mp3" }, () => {
          s.volume.value = db;
          out[name] = s;
          done();
        });
        s.connect(getTrackVol("drums"));
      });
    const load = Promise.all([
      make("kick", "kick", -4),
      make("snare", "snare", -8),
      make("hat", "hihat", -14),
    ]);
    Promise.race([load, sleep(10000)]).then(() => {
      drumVoices = out;
      resolve();
    });
  });
  return drumVoicesReady;
}

function playDrum(name, t) {
  const jitter = name === "kick" ? 0 : Math.random() * 0.016 - 0.008; // ±8ms, kick stays locked
  const vel = name === "kick" ? 0.85 + Math.random() * 0.15 : 0.7 + Math.random() * 0.3;
  const when = t + jitter;
  const v = drumVoices && drumVoices[name];
  if (v) {
    try {
      v.triggerAttackRelease("C3", name === "kick" ? 0.4 : 0.25, when, vel);
    } catch {}
  } else if (drumSynths) {
    try {
      if (name === "kick") drumSynths.kick.triggerAttackRelease("C1", "8n", when, vel);
      else if (name === "snare") drumSynths.snare.triggerAttackRelease("16n", when, vel);
      else drumSynths.hat.triggerAttackRelease("32n", when, vel);
    } catch {}
  }
}

// ---- Sampler cache — one instance per instrument AND track so each track keeps
// its own volume node; repeat instruments reuse the browser's HTTP cache. ----
function getSamplerEntry(instrument, trackId) {
  const cacheKey = instrument + "|" + trackId;
  if (!samplerCache.has(cacheKey)) {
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
        sampler.connect(getTrackVol(trackId));
        sampler.volume.value = -10;
      });
      // if samples never arrive, resolve anyway and keep the synth fallback
      Promise.race([load, sleep(20000)]).then(resolve);
    });
    samplerCache.set(cacheKey, entry);
  }
  return samplerCache.get(cacheKey);
}

// ---- Voices: swap instrument without touching the running Parts ----
function fallbackVoice(trackId) {
  const synth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "triangle" },
    envelope: { attack: 0.01, decay: 0.2, sustain: 0.4, release: 0.3 },
  }).connect(getTrackVol(trackId));
  synth.volume.value = -12;
  return {
    dispose: () => {
      try {
        synth.dispose();
      } catch {}
    },
    trigger: (t, notes, dur, vel) => {
      try {
        synth.triggerAttackRelease(notes, Math.max(dur, 0.1), t, vel);
      } catch {}
    },
  };
}

// random velocity 0.7-1.0 and ±10ms timing on everything human
function humanize(trigger, jitter = true) {
  return (t, notes, dur) => {
    const when = jitter ? t + (Math.random() * 0.02 - 0.01) : t;
    const vel = 0.7 + Math.random() * 0.3;
    trigger(when, notes, dur, vel);
  };
}

async function setInstrument(trackId, instrument) {
  if (!audioStarted) return;
  trackInstr[trackId] = instrument;
  const track = getTrack(trackId);
  if (track) track.instrument = instrument;
  if (voices[trackId]?.dispose) voices[trackId].dispose();
  voices[trackId] = { instrument: instrument + " (loading)", ...fallbackVoice(trackId) }; // keep sound going while samples load
  showCardLoading(trackId, instrument);
  const entry = getSamplerEntry(instrument, trackId);
  await entry.ready;
  if (trackInstr[trackId] !== instrument) return; // user switched again meanwhile
  if (!entry.sampler) {
    // samples failed to load — keep the synth fallback, but stop retrying
    if (voices[trackId]?.dispose) voices[trackId].dispose();
    voices[trackId] = { instrument, ...fallbackVoice(trackId) };
    updateCardInfo(trackId);
    return;
  }
  if (voices[trackId]?.dispose) voices[trackId].dispose();
  const sampler = entry.sampler;
  voices[trackId] = {
    instrument,
    trigger: humanize((t, notes, dur, vel) => {
      try {
        sampler.triggerAttackRelease(notes, dur, t, vel);
      } catch {} // overlapping same-pitch retriggers would throw
    }),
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
  const volRow = document.createElement("div");
  volRow.className = "vol-row";
  volRow.innerHTML = `<input type="range" min="-40" max="6" step="1" value="0"><span class="vol-val"></span>`;
  card.appendChild(volRow);
  const body = document.createElement("div");
  body.className = "card-body";
  card.appendChild(body);
  document.querySelector(".cards").appendChild(card);
  card.addEventListener("click", () => toggleMute(layer.id));
  attachInstrumentSelect(card, layer.id, layer.instrument);
  if (audioStarted) attachVolumeSlider(card, layer.id);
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

function attachVolumeSlider(card, trackId) {
  const row = card.querySelector(".vol-row");
  if (!row || !audioStarted) return;
  const slider = row.querySelector("input");
  const label = row.querySelector(".vol-val");
  const init = getTrackVol(trackId).volume.value;
  slider.value = init;
  label.textContent = `${Math.round(init)}dB`;
  ["click", "mousedown", "touchstart"].forEach((ev) =>
    slider.addEventListener(ev, (e) => e.stopPropagation())
  );
  slider.addEventListener("input", () => {
    const v = Number(slider.value);
    getTrackVol(trackId).volume.rampTo(v, 0.05);
    label.textContent = `${Math.round(v)}dB`;
  });
}

function showCardLoading(trackId, instrument) {
  const body = $(`card-${trackId}`)?.querySelector(".card-body");
  if (body) body.textContent = `Loading ${instrument}…`;
}

// everything the theory engine derives for an arrangement, cached on it
function ensureAudio(a) {
  if (!a._audio) a._audio = buildArrangementAudio(a);
  return a._audio;
}

function updateCardInfo(trackId) {
  const card = $(`card-${trackId}`);
  if (!card) return;
  const body = card.querySelector(".card-body");
  if (trackId === "chords" && arrangement) {
    body.textContent = `${arrangement.progression.join(" – ")}  ·  ${arrangement.groove} ${arrangement.bpm} BPM · energy ${arrangement.energy}`;
  } else if (trackId === "bass" && arrangement) {
    body.textContent = ensureAudio(arrangement).bass.slice(0, 10).map((b) => midiName(b.midi)).join(" · ");
  } else if (trackId === "drums" && arrangement) {
    const counts = { kick: 0, snare: 0, hat: 0 };
    ensureAudio(arrangement).drums.forEach((d) => (counts[d.drum] = (counts[d.drum] || 0) + 1));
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
  let p = `You are a music producer. The user hummed one or more melody layers (each already cleaned and in-key). Design the band around ALL of them.

Hummed layers (16th steps in a 2-bar, 32-step loop): ${JSON.stringify(layerData)}
Each note: {step, midi, durationSteps}.

Return ONLY a JSON object with exactly these keys:
{
  "key": "e.g. C major or A minor",
  "progression": ["i", "VI", "III", "VII"],
  "groove": "pop",
  "bpm": 90,
  "energy": 2,
  "instruments": {"melody": "violin", "chords": "piano", "bass": "bass-electric"},
  "explanation": "one sentence describing the vibe"
}

Rules:
- "progression": EXACTLY 4 roman numerals — one chord per half-bar, 2 bars total. Pick a PROVEN progression whose chords fit the melody's notes. Examples: major keys I-V-vi-IV, I-vi-IV-V, vi-IV-I-V, I-IV-V-V; minor keys i-VI-III-VII, i-iv-VII-III, i-VI-iv-V, i-VII-VI-VII. Use UPPER case for major triads, lower case for minor (e.g. VI and III are major in a minor key).
- "groove": one of pop | lofi | hiphop | rock | ballad | jazz.
- "bpm": integer 70-120 that suits the groove and the melody's pacing.
- "energy": 1 (sparse), 2 (steady groove), 3 (full/anthemic).
- "instruments": each ONLY from this exact list: ${INSTRUMENT_LIST.join(", ")}. Choose boldly for the mood — e.g. Hype: guitar-electric/trumpet/saxophone; Sad: cello/violin/piano; Lofi: guitar-electric/piano/flute; Jazzy: saxophone/piano/bass-electric.
Do NOT return chord notes, bass notes or drum patterns — the app's theory engine builds every one of those notes from your progression, groove, bpm and energy.`;

  if (mood) {
    p += `\n\nRe-arrange it in a "${mood}" mood — same hummed layers, new key/progression/groove/bpm/energy/instruments that match the mood.`;
  } else {
    p += `\n\nDefault vibe: a tasteful pop/indie groove that fits the layers.`;
  }
  return p;
}

// coerce the AI's JSON into a safe, complete arrangement object (or null)
function normalizeArrangement(a) {
  if (!a || !Array.isArray(a.progression)) return null;
  const prog = a.progression.filter((r) => typeof r === "string" && r.trim()).map((r) => r.trim()).slice(0, 4);
  while (prog.length > 0 && prog.length < 4) prog.push(prog[prog.length - 1]);
  if (prog.length !== 4) return null;
  const bpm = Math.max(70, Math.min(120, Math.round(Number(a.bpm)) || 90));
  return {
    key: typeof a.key === "string" && a.key.trim() ? a.key.trim() : "C major",
    progression: prog,
    groove: GROOVES.includes(a.groove) ? a.groove : "pop",
    bpm,
    energy: Math.max(1, Math.min(3, Math.round(Number(a.energy)) || 2)),
    instruments: a.instruments && typeof a.instruments === "object" ? a.instruments : {},
    explanation: typeof a.explanation === "string" ? a.explanation : "",
  };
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
    const clean = normalizeArrangement(result);
    if (!clean) throw new Error("AI returned an unusable arrangement.");
    arrangement = clean;
    setStage("band");

    if (mood) applyInstrumentChoices(clean.instruments);
    applyAutoTune();
    play();
    $("explanation").textContent = `🤖 ${clean.key} · ${clean.groove} · ${clean.bpm} BPM — ${clean.explanation}`;
    $("explanation").classList.remove("hidden");
    $("keyLabel").textContent = clean.key;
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
  const part = new Tone.Part(cb, events.map((e) => ({ time: e.step * curStepDur, ...e })));
  part.loop = true;
  part.loopEnd = STEPS * curStepDur;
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

  const bpm = Math.max(70, Math.min(120, Math.round(a?.bpm) || BPM));
  curStepDur = 60 / bpm / 4;
  Tone.Transport.bpm.value = bpm;
  if (chordsFilter) chordsFilter.frequency.rampTo(a?.groove === "lofi" ? 2800 : 12000, 0.3);
  const audio = a ? ensureAudio(a) : null;

  layers.forEach((l) => {
    parts[l.id] = makePart(l.id, l.notes, (t, e) => {
      voices[l.id]?.trigger(t, [midiName(e.midi)], e.durationSteps * curStepDur);
    });
    activeSteps[l.id] = new Set();
  });

  if (audio) {
    parts.chords = makePart("chords", audio.chords, (t, e) => {
      voices.chords?.trigger(t, e.notes.map(midiName), e.durationSteps * curStepDur);
    });
    parts.bass = makePart("bass", audio.bass, (t, e) => {
      voices.bass?.trigger(t, [midiName(e.midi)], e.durationSteps * curStepDur);
    });
    parts.drums = makePart("drums", audio.drums, (t, e) => playDrum(e.drum, t));
  }

  // which steps each track is active on (for card pulses)
  layers.forEach((l) => {
    activeSteps[l.id] = new Set(l.notes.flatMap((n) => rangeSteps(n.step, n.durationSteps)));
  });
  if (audio) {
    activeSteps.chords = new Set(audio.chords.flatMap((c) => rangeSteps(c.step, c.durationSteps)));
    activeSteps.bass = new Set(audio.bass.flatMap((b) => rangeSteps(b.step, b.durationSteps)));
    activeSteps.drums = new Set(audio.drums.map((d) => Math.floor(d.step)));
  }

  // make sure every sounding track actually has a voice for its chosen instrument
  const soundingTracks = [...layers.map((l) => l.id), ...(audio ? ["chords", "bass"] : [])];
  soundingTracks.forEach((id) => {
    const inst = trackInstr[id];
    if (inst && (!voices[id] || voices[id].instrument !== inst)) setInstrument(id, inst);
  });

  Tone.Transport.loop = true;
  Tone.Transport.loopStart = 0;
  Tone.Transport.loopEnd = STEPS * curStepDur;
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

// master volume
$("masterVol").addEventListener("input", (e) => {
  if (!audioStarted) return;
  masterVol.volume.rampTo(Number(e.target.value), 0.05);
  $("masterVolVal").textContent = `${Math.round(e.target.value)}dB`;
});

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
    arrangement: arrangement
      ? { key: arrangement.key, progression: arrangement.progression, groove: arrangement.groove, bpm: arrangement.bpm, energy: arrangement.energy }
      : null,
    drumVoicesLoaded: !!(drumVoices && drumVoices.kick),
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

// ---- 1. Auto-tune + hum cleanup ----
// snap to scale -> delete notes shorter than 2 steps -> merge repeated notes ->
// fill tiny gaps (legato) -> fit octave to the instrument's range
function cleanMelody(raw, key, inst) {
  let notes = raw.map((n) => ({ ...n, midi: snapToScale(n.midi, key) }));
  notes = notes.filter((n) => n.durationSteps >= 2);
  const merged = [];
  notes.forEach((n) => {
    const last = merged[merged.length - 1];
    if (last && last.midi === n.midi && last.step + last.durationSteps >= n.step) {
      last.durationSteps = Math.max(last.durationSteps, n.step + n.durationSteps - last.step);
    } else {
      merged.push(n);
    }
  });
  for (let i = 0; i < merged.length - 1; i++) {
    const gap = merged[i + 1].step - (merged[i].step + merged[i].durationSteps);
    if (gap > 0 && gap <= 2) merged[i].durationSteps += gap; // legato: close tiny gaps
  }
  merged.forEach((n) => (n.durationSteps = Math.min(n.durationSteps, STEPS - n.step)));
  return fitOctaves(merged, inst);
}

function applyAutoTune() {
  const key = arrangement?.key ? parseKey(arrangement.key) : null;
  layers.forEach((l) => {
    const raw = l.rawNotes || l.notes;
    if (autoTuneOn && key) {
      l.notes = cleanMelody(raw, key, l.instrument);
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
  const a = arrangement;
  const seed = { key: a.key, progression: a.progression, groove: a.groove, bpm: a.bpm, energy: a.energy };
  return `You are a song producer. The user hummed these layers and has a working 2-bar section (the "seed"):

Hummed layers: ${JSON.stringify(layers.map((l) => ({ instrument: l.instrument, notes: l.notes })))}
Seed section: ${JSON.stringify(seed)}

Write a full song structure reusing the user's hummed layers. Return ONLY JSON:
{"explanation": "one sentence", "bpm": 90, "sections": [
  {"name": "Intro",  "progression": ["i", "VI", "III", "VII"], "groove": "ballad", "energy": 1},
  {"name": "Verse",  "progression": ["i", "VI", "III", "VII"], "groove": "pop", "energy": 2},
  {"name": "Chorus", "progression": ["VI", "VII", "i", "v"],   "groove": "pop", "energy": 3},
  {"name": "Bridge", "progression": ["iv", "VII", "III", "VI"], "groove": "ballad", "energy": 2},
  {"name": "Outro",  "progression": ["i", "VI", "i", "VII"],   "groove": "ballad", "energy": 1}
]}

Rules:
- Exactly these 5 section names, in this order.
- One "bpm" for the whole song, integer 70-120.
- Every section: "progression" = EXACTLY 4 roman numerals (one chord per half-bar, 2 bars total) in the seed's key; UPPER case = major triad, lower case = minor; "groove" from pop | lofi | hiphop | rock | ballad | jazz; "energy" 1-3.
- Arc: Intro sparse (energy 1, maybe no beat) → Verse gentle → Chorus the biggest moment (energy 3, bigger groove) → Bridge different chords/mood → Outro wind down.
- Keep the progressions consistent with the seed's key and the melody's notes.
- Do NOT return chord/bass/drum notes — the app's theory engine builds every note from your progression, groove and energy.`;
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
    if (!Array.isArray(result.sections)) throw new Error("AI returned no sections.");
    const snap = snapshotSection("seed");
    const bpm = Math.max(70, Math.min(120, Math.round(Number(result.bpm)) || arrangement.bpm || 90));
    const cleaned = result.sections
      .map((s) => ({
        name: typeof s.name === "string" ? s.name : "Section",
        a: normalizeArrangement({
          key: arrangement.key,
          progression: s.progression,
          groove: s.groove,
          bpm,
          energy: s.energy,
          explanation: s.name,
        }),
      }))
      .filter((x) => x.a);
    sections = cleaned.map((x, i) => ({
      uid: "s" + Date.now() + Math.random().toString(36).slice(2, 6) + i,
      name: x.name,
      layers: JSON.parse(JSON.stringify(snap.layers)),
      arrangement: x.a,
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

  const bpm = Math.max(70, Math.min(120, Math.round(occurrences[0].arrangement?.bpm) || BPM));
  curStepDur = 60 / bpm / 4;
  Tone.Transport.bpm.value = bpm;

  // gather all events per track across every occurrence
  const evs = {};
  occurrences.forEach((s, k) => {
    const off = k * STEPS;
    s.layers.forEach((l) => {
      (evs[l.id] = evs[l.id] || []).push(...l.notes.map((n) => ({ ...n, step: n.step + off })));
    });
    const audio = ensureAudio(s.arrangement);
    (evs.chords = evs.chords || []).push(...audio.chords.map((c) => ({ ...c, step: c.step + off })));
    (evs.bass = evs.bass || []).push(...audio.bass.map((b) => ({ ...b, step: b.step + off })));
    (evs.drums = evs.drums || []).push(...audio.drums.map((d) => ({ ...d, step: d.step + off })));
  });

  Object.entries(evs).forEach(([id, events]) => {
    const part = new Tone.Part(
      (t, e) => {
        if (id === "drums") {
          playDrum(e.drum, t);
        } else if (id === "chords") {
          voices[id]?.trigger(t, e.notes.map(midiName), e.durationSteps * curStepDur);
        } else {
          voices[id]?.trigger(t, [midiName(e.midi)], e.durationSteps * curStepDur);
        }
      },
      events.map((e) => ({ time: e.step * curStepDur, ...e }))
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

  // highlight the current section block (cosmetic), and stop at the end.
  // The end must NOT go through Tone.Draw — Draw needs requestAnimationFrame,
  // which freezes in background tabs (same trap as the old recorder).
  const sectionDur = STEPS * curStepDur;
  occurrences.forEach((s, k) => {
    Tone.Transport.schedule((time) => {
      Tone.Draw.schedule(() => highlightBlock(Math.floor(k / 2)), time);
    }, k * sectionDur);
  });
  Tone.Transport.schedule(() => {
    finishSong(onEnd);
  }, totalSteps * curStepDur + 0.05);

  Tone.Transport.loopEnd = totalSteps * curStepDur + 0.1;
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
