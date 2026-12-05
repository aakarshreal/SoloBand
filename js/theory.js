// Music-theory engine: keys, roman-numeral chords with voice leading,
// groove bass lines, hand-written drum patterns. The AI only names things;
// this file decides every note that gets played.

export const RANGES = {
  violin: [60, 84],
  cello: [36, 60],
  piano: [24, 96],
  flute: [60, 84],
  saxophone: [48, 72],
  trumpet: [55, 79],
  "guitar-acoustic": [40, 64],
  "guitar-electric": [40, 64],
  "bass-electric": [28, 52],
};

const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];
const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export function parseKey(keyStr) {
  const m = /([A-G])([#b]?)\s*(major|minor)/i.exec(String(keyStr || ""));
  if (!m) return { pc: 0, minor: false };
  let pc = LETTER_PC[m[1].toUpperCase()];
  if (m[2] === "#") pc += 1;
  if (m[2] === "b") pc -= 1;
  return { pc: ((pc % 12) + 12) % 12, minor: m[3].toLowerCase() === "minor" };
}

export function snapToScale(midi, key) {
  const scale = key.minor ? MINOR_SCALE : MAJOR_SCALE;
  const best = (pitch) => {
    const pc = ((pitch % 12) + 12) % 12;
    let dist = 12;
    let winner = pitch;
    for (const deg of scale) {
      for (const shift of [-12, 0, 12]) {
        const cand = pitch + (((deg - pc) % 12 + 12) % 12) + shift;
        const d = Math.abs(cand - pitch);
        if (d < dist || (d === dist && cand > pitch)) {
          dist = d;
          winner = cand;
        }
      }
    }
    return winner;
  };
  return best(midi);
}

export function fitOctaves(notes, inst) {
  const range = RANGES[inst] || [48, 84];
  if (!notes.length) return notes;
  const avg = notes.reduce((s, n) => s + n.midi, 0) / notes.length;
  const center = (range[0] + range[1]) / 2;
  let shift = 12 * Math.round((center - avg) / 12);
  notes.forEach((n) => {
    let m = n.midi + shift;
    while (m < range[0]) m += 12;
    while (m > range[1]) m -= 12;
    n.midi = m;
  });
  return notes;
}

const ROMAN_DEG = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, vii: 6 };

export function romanToChord(roman, key) {
  const s = String(roman).trim();
  const letters = s.replace(/[^a-zA-Z]/g, "");
  const deg = ROMAN_DEG[letters.toLowerCase()];
  if (deg === undefined) return null;
  const scale = key.minor ? MINOR_SCALE : MAJOR_SCALE;
  const rootPc = (key.pc + scale[deg]) % 12;
  const isDim = /°|dim/i.test(s);
  const isUpper = letters[0] === letters[0].toUpperCase();
  const third = isDim ? 3 : isUpper ? 4 : 3;
  const fifth = isDim ? 6 : 7;
  const intervals = [third, fifth];
  if (/7/.test(s)) intervals.push(isDim ? 10 : isUpper ? 11 : 10);
  return { rootPc, intervals };
}

// Rotate a sorted chord up an octave note by note (inversions).
function rotate(notes, inv) {
  const sorted = [...notes].sort((a, b) => a - b);
  const out = sorted.slice();
  for (let i = 0; i < inv; i++) {
    const lowest = out.shift();
    out.push(lowest + 12);
  }
  return out;
}

// 4 chords, one per half-bar (8 steps), voiced C3-C5 (midi 48-72) with
// smooth voice leading: pick the inversion closest to the previous chord.
export function voiceProgression(prog, key) {
  const chords = [];
  let prev = null;
  prog.slice(0, 4).forEach((r, i) => {
    const rc = romanToChord(r, key) || romanToChord("I", key);
    const rootMidi = 48 + rc.rootPc;
    const stack = [rootMidi, rootMidi + rc.intervals[0], rootMidi + rc.intervals[1], rootMidi + 12];
    let best = null;
    let bestCost = Infinity;
    for (let inv = 0; inv < stack.length; inv++) {
      const voiced = rotate(stack, inv)
        .map((n) => {
          while (n < 48) n += 12;
          while (n > 72) n -= 12;
          return n;
        });
      const uniq = [...new Set(voiced)].sort((a, b) => a - b);
      const cost = prev
        ? uniq.reduce((s, n) => s + Math.min(...prev.map((p) => Math.abs(p - n))), 0)
        : 0;
      if (cost < bestCost) {
        bestCost = cost;
        best = uniq;
      }
    }
    prev = best;
    chords.push({ step: i * 8, rootPc: rc.rootPc, notes: best, durationSteps: 8 });
  });
  return chords;
}

// Bass roots pinned E1-E2 (midi 28-39), groove-specific rhythms.
const BASS_PATTERNS = {
  pop: [[0, 6, 0], [6, 2, 7]],
  hiphop: [[0, 5, 0], [5, 1, 0], [6, 2, 12]],
  lofi: [[0, 7, 0], [7, 1, 7]],
  rock: [[0, 2, 0], [2, 2, 0], [4, 2, 0], [6, 2, 0]],
  ballad: [[0, 8, 0]],
  jazz: [[0, 2, 0], [2, 2, 7], [4, 2, 12], [6, 2, 7]],
};

export function buildBass(chords, groove, energy) {
  let pattern = BASS_PATTERNS[groove] || BASS_PATTERNS.pop;
  if (energy === 1) pattern = [[0, 8, 0]];
  else if (energy === 3 && groove === "rock") {
    pattern = [[0, 2, 0], [2, 2, 0], [4, 2, 0], [6, 2, 7], [8, 2, 0], [10, 2, 0], [12, 2, 0], [14, 2, 7]];
  } else if (energy === 3 && groove === "pop") {
    pattern = [[0, 5, 0], [5, 1, 7], [6, 1, 12], [7, 1, 7]];
  }
  const events = [];
  chords.forEach((c) => {
    const rootMidi = 28 + ((c.rootPc - 4 + 12) % 12); // E1 = 28
    [0, 16].forEach((barStart) => {
      pattern.forEach(([at, dur, iv]) => {
        events.push({ step: barStart + at, midi: rootMidi + iv, durationSteps: dur });
      });
    });
  });
  return events;
}

// Chord-comp rhythm per groove: list of [startStepInHalfBar, durationSteps].
export function chordRhythm(groove) {
  switch (groove) {
    case "jazz":
      return [[0, 3], [3, 3], [6, 2]];
    case "hiphop":
      return [[0, 7], [7, 1]];
    default:
      return [[0, 8]];
  }
}

// Hand-written 2-bar drum patterns (32 steps). Swing = fractional step offsets.
export function buildDrums(groove, energy) {
  const ev = [];
  const add = (steps, drum) => steps.forEach((s) => ev.push({ step: s, drum }));
  const evens = [0, 2, 4, 6, 8, 10, 12, 14];
  const swung = (swing) => evens.map((s) => (s % 4 === 2 ? s + swing : s));
  const swung2bars = (swing) => [...swung(swing), ...swung(swing).map((s) => s + 16)];

  switch (groove) {
    case "hiphop":
      add([0, 7, 10, 16, 23, 26], "kick");
      add([4, 12, 20, 28], "snare");
      add(swung2bars(0), "hat");
      break;
    case "lofi":
      add([0, 10, 16, 26], "kick");
      add([4, 12, 20, 28], "snare");
      add(swung2bars(0.6), "hat");
      break;
    case "rock":
      add([0, 8, 16, 24], "kick");
      add([4, 12, 20, 28], "snare");
      add(swung2bars(0), "hat");
      break;
    case "ballad":
      add([0, 16], "kick");
      add([12, 28], "snare");
      add([0, 8, 16, 24], "hat");
      break;
    case "jazz":
      add([0, 16], "kick");
      add([8, 24], "snare");
      add([...swung(0.67), ...swung(0.67).map((s) => s + 16)], "hat");
      break;
    default: // pop
      add([0, 8, 16, 24], "kick");
      add([4, 12, 20, 28], "snare");
      add(swung2bars(0), "hat");
  }

  if (energy === 3) {
    if (["pop", "rock", "hiphop"].includes(groove)) add([6, 14, 22, 30], "hat");
    if (["pop", "hiphop"].includes(groove)) add([14, 30], "kick");
    if (groove === "rock") add([22], "kick");
  }
  if (energy === 1) {
    const sparse = ev.filter((e) => e.drum === "kick" && e.step % 16 === 0);
    return sparse;
  }
  return ev;
}

// Everything the playback engine needs for one 2-bar arrangement.
export function buildArrangementAudio(a) {
  const key = parseKey(a.key);
  const chords = voiceProgression(a.progression, key);
  const bass = buildBass(chords, a.groove, a.energy);
  const drums = buildDrums(a.groove, a.energy);
  return { chords, bass, drums };
}
