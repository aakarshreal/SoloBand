# 🎤 SoloBand: Hum it. Hear your band.

**Anyone can be a musician.** Hum a melody into your laptop, and SoloBand's AI arranger turns it into a full band (real instruments, chords, bass and drums), then helps you build it into a complete song you can download.

---

## The problem

Everyone has music in their head. Turning an idea into a real song takes a band, instruments, music theory and production skills, and most people have none of those. So song ideas end up as voice memos that never get used.

## The solution

SoloBand removes every barrier between *having an idea* and *hearing it as a real song*:

- **No instruments:** your voice becomes a violin, cello, sax, guitar and more.
- **No music theory:** AI picks the key, chords and groove that fit your melody.
- **Off-key? Fine:** auto-tune snaps your hum to the right notes.
- **No band:** layer your own hums into a full band of *you*.
- **No production skills:** a built-in mix, a volume per instrument, and one-click song structure.

---

## AI workflow: input → AI process → output

| Stage | What happens |
|---|---|
| 🎤 **Input** | You hum a 2-bar melody into the mic (or play air guitar on the webcam). |
| 🎼 **Detect** | Real-time pitch detection turns your hum into notes, which are cleaned up, auto-tuned to the key and quantized to the beat. |
| 🤖 **AI arranges** | Gemini acts as a music arranger: it picks the key, a chord progression, a groove, the tempo and the instruments that fit *your* melody, and explains its choices. |
| 🎹 **Theory engine** | Music-theory code turns the AI's choices into well-voiced chords, a bassline and proven drum patterns, so the band always sounds musical. |
| 🎧 **Output** | A looping full-band arrangement with real instrument samples and a full mix. |
| 🔁 **Refine** | Mood buttons (Sad, Hype, Lofi, Jazzy) re-arrange it; **Make it a song** builds an Intro, Verse, Chorus, Bridge and Outro, ready to play and download. |

---

## Features

- 🎙 **Hum to notes:** live pitch detection with auto-tune to key
- 🎻 **Real instruments:** sampled violin, cello, piano, flute, sax, trumpet, guitars and bass
- 👥 **Band of me:** record up to 4 hummed layers, each with its own instrument
- 🤖 **AI arranger:** key, progression, groove, tempo and instrument choices from Gemini
- 🎭 **Mood remix:** Sad / Hype / Lofi / Jazzy
- 🧱 **Song builder:** save sections, reorder them on a timeline, or let AI build the whole song
- 🎚 **Mixer:** volume slider per track plus master volume; click a card to mute it
- 🎸 **Air guitar:** webcam hand tracking with calibration to your own arm span
- ⬇ **Download:** export your finished song as an audio file

---

## Run it locally

1. Clone the repo:
   ```bash
   git clone https://github.com/aakarshreal/SoloBand.git
   cd SoloBand
   ```
2. Get a free Gemini API key at [aistudio.google.com](https://aistudio.google.com), then create `js/config.js`:
   ```js
   window.GEMINI_KEY = "YOUR_KEY_HERE";
   ```
   (`js/config.js` is git-ignored, so your key never gets committed.)
3. Start a local server (the mic and camera need localhost):
   ```bash
   npx serve
   ```
4. Open the localhost link in **Chrome** → **Start audio** → **Hum melody** → allow the microphone.

Tip: use earbuds with a mic in noisy rooms for the cleanest pitch detection.

---

## Tech stack

- **Plain HTML / CSS / JavaScript:** no build step
- **[Tone.js](https://tonejs.github.io/):** audio engine, scheduling, sampler, mixing
- **[pitchy](https://github.com/ianprime0509/pitchy):** real-time pitch detection
- **Google Gemini API:** AI arranger
- **[tonejs-instruments](https://github.com/nbrosowsky/tonejs-instruments):** free instrument samples
- **MediaPipe Hands:** air-guitar hand tracking

## Built with

Built at the **Berkeley AI Builders Hackathon** (Dec 4, 2026) using **[Qoder](https://qoder.com)**. I wrote spec-style prompts, Qoder generated the multi-file app, and I iterated step by step by testing by ear and describing what to fix (pitch-detection thresholds, loop sync, model fallbacks, mix).

Other AI tools: Claude helped with idea brainstorming, planning the prompts, and debugging a few API and timing issues.

---

*Your next song idea doesn't have to die in your voice memos.* 🎶
