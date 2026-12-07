/* Air guitar — webcam fretboard + air strums over the SoloBand mix.
   Runs fully inside this module; app.js only exposes the AirAPI bridge. */
import { AirAPI } from "./app.js";


// ---- tunables ----
const STRUM_THRESHOLD = 0.45; // lower = easier strums // right-hand wrist downward speed (frame heights per second)
const HOLD_FRAMES = 3; // frames the fret hand must stay in a new zone before it switches
const STRUM_COOLDOWN_MS = 200;
const STRUM_MIN_MOVE = 0.03; // minimum hand travel (fraction of frame height)

const MP_VERSION = "0.10.14";
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let landmarker = null; // cached across open/close so the model loads once
let open = false;
let rafId = null;
let stream = null;
let panel = null, video = null, overlay = null, octx = null;

let state = "cal1"; // cal1 | cal2 | ready
let calToken = 0; // invalidates a running countdown when the state changes
let fretP0 = null, fretP1 = null; // {x, y} normalized DISPLAY coords (mirrored)
let tipHistory = [];
let calLabel = ""; // fret-hand tip samples during a countdown, for a stable capture

let zone = -1, zoneCandidate = -1, zoneFrames = 0;
let wristBuf = []; // strum-hand wrist samples {y, t}
let lastStrum = 0;
let lastDir = 0; // +1 = last strum was down, -1 = up; must reverse before the next strum
let turnY = null; // where the hand was when the last strum fired
let recording = false, recStrums = [], recT0 = 0;

// ---------------------------------------------------------------- panel
function buildPanel() {
  panel = document.createElement("div");
  panel.id = "airPanel";
  panel.className = "air-panel hidden";
  panel.innerHTML = `
    <div class="air-head"><span>🎸 Air guitar</span><button id="airClose" title="Close">✕</button></div>
    <div class="air-video-wrap">
      <video id="airVideo" autoplay playsinline muted></video>
      <canvas id="airOverlay"></canvas>
      <div id="airMsg" class="air-msg"></div>
    </div>
    <div class="air-controls">
      <button id="airCal" class="btn">🔁 Recalibrate</button>
      <button id="airRec" class="btn accent" disabled>⏺ Record air guitar</button>
    </div>
    <div id="airStatus" class="air-status">Loading camera…</div>
    <div class="air-hint">Left hand on the fretboard (7 zones) · strum down fast with the right hand · record quantizes to 16ths like a hummed layer</div>`;
  document.body.appendChild(panel);

  video = $("airVideo");
  overlay = $("airOverlay");
  octx = overlay.getContext("2d");

  $("airClose").addEventListener("click", closePanel);
  $("airCal").addEventListener("click", () => {
    fretP0 = fretP1 = null;
    startCalibration();
  });
  $("airRec").addEventListener("click", startAirRecording);
}

function msg(text) {
  const el = $("airMsg");
  if (el) el.textContent = text;
}
function airStatus(text, isError = false) {
  const el = $("airStatus");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("air-error", isError);
}

// ---------------------------------------------------------------- open / close
async function openPanel() {
  if (open) return;
  open = true;
  if (!panel) buildPanel();
  panel.classList.remove("hidden");
  if (!AirAPI.isReady()) {
    airStatus("⚠ Click “Start audio” first so the guitar can sound — you can still calibrate.");
  }
  airStatus("Requesting camera… if your browser shows a permission prompt (check the address bar), click Allow.");
  try {
    const perm = await navigator.permissions?.query({ name: "camera" }).catch(() => null);
    if (perm && perm.state === "denied") throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const ask = (constraints) =>
      Promise.race([
        navigator.mediaDevices.getUserMedia(constraints),
        sleep(10000).then(() => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); }),
      ]);
    try {
      // Prefer the Mac's built-in camera over iPhone Continuity / virtual cameras (those often show black)
      let deviceId;
      try {
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
        console.log("[SoloBand] cameras:", cams.map((c) => c.label || "(unnamed)"));
        const builtIn = cams.find((c) => /facetime|built-in|macbook/i.test(c.label));
        if (builtIn) deviceId = builtIn.deviceId;
      } catch {}
      stream = await ask({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
        audio: false,
      });
    } catch (e) {
      if (e.name === "NotAllowedError" || e.name === "TimeoutError") throw e;
      stream = await ask({ video: true, audio: false }); // simplest possible request
    }
  } catch (e) {
    console.error("[SoloBand] camera error:", e.name, e.message);
    const why =
      e.name === "NotAllowedError" ? "Camera permission is blocked." :
      e.name === "NotReadableError" ? "Another app is using the camera (close FaceTime/Zoom/Photo Booth)." :
      e.name === "NotFoundError" ? "No camera found." :
      e.name === "TimeoutError" ? "No answer to the camera permission prompt." :
      `Camera error: ${e.name}.`;
    airStatus(`${why} Allow the camera for this site in your browser's site settings AND in macOS System Settings → Privacy & Security → Camera (enable your browser, then fully quit and reopen it). Then close ✕ and reopen this panel.`, true);
    open = false;
    return;
  }
  airStatus("Camera connected — starting video…");
  video.muted = true;
  video.srcObject = stream;
  await Promise.race([
    new Promise((r) => {
      if (video.readyState >= 1 && video.videoWidth) return r();
      video.addEventListener("loadedmetadata", r, { once: true });
    }),
    sleep(3000),
  ]);
  try { await video.play(); } catch (e) { console.warn("[SoloBand] video.play:", e); }
  overlay.width = video.videoWidth || 640;
  overlay.height = video.videoHeight || 480;
  console.log("[SoloBand] camera", overlay.width, "x", overlay.height, stream.getVideoTracks()[0]?.label);

  if (!landmarker) {
    airStatus("Loading hand tracking…");
    try {
      const vision = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/+esm`);
      const fileset = await vision.FilesetResolver.forVisionTasks(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`);
      const make = (delegate) =>
        vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: "VIDEO",
          numHands: 2,
        });
      // CPU is the most reliable across Chromium browsers (GPU can silently detect nothing)
      try {
        landmarker = await make("GPU");
      } catch {
        landmarker = await make("CPU");
      }
    } catch {
      airStatus("Couldn't load the hand-tracking model (CDN unreachable?). The rest of SoloBand is untouched.", true);
      return;
    }
  }
  airStatus(AirAPI.isReady() ? "" : "Click “Start audio” first so the guitar can sound.", !AirAPI.isReady());
  startCalibration();
  loop();
}

function closePanel() {
  open = false;
  calToken++;
  recording = false;
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  video.srcObject = null;
  if (panel) panel.classList.add("hidden");
}

$("airBtn").addEventListener("click", openPanel);

// ---------------------------------------------------------------- calibration
async function startCalibration() {
  const token = ++calToken;
  state = "cal1";
  zone = zoneCandidate = -1;
  zoneFrames = 0;
  fretP0 = fretP1 = null;
  $("airRec").disabled = true;

  for (const [step, label] of [
    ["cal1", "Hold your LEFT hand where the guitar neck starts"],
    ["cal2", "Now where the neck ends"],
  ]) {
    state = step;
    for (let n = 3; n >= 1; n--) {
      if (!open || token !== calToken) return;
      calLabel = `${label} — ${n}`;
      msg(calLabel);
      await sleep(1000);
    }
    if (!open || token !== calToken) return;
    const tip = capturedTip();
    if (!tip) {
      msg("");
      airStatus("Couldn't see a hand — keep it in frame and hit Recalibrate.", true);
      state = "idle";
      return;
    }
    if (step === "cal1") fretP0 = tip;
    else fretP1 = tip;
    tipHistory = [];
  }
  msg("");
  AirAPI.ensureVoice?.(); // load the guitar sound so strums are audible right away
  state = "ready";
  $("airRec").disabled = false;
  airStatus("🎸 Jam! Move along the neck to change notes, strum down to play.");
}

// average of recent fret-hand tip positions — steadier than a single frame
function capturedTip() {
  // use samples from the last ~1.5s, so a few dropped frames don't erase the capture
  const now = performance.now();
  const recent = tipHistory.filter((t) => now - t.t < 1500).slice(-12);
  if (!recent.length) return null;
  const p = { x: 0, y: 0 };
  recent.forEach((t) => {
    p.x += t.x;
    p.y += t.y;
  });
  return { x: p.x / recent.length, y: p.y / recent.length };
}

// ---------------------------------------------------------------- detection loop
function loop() {
  if (!open) return;
  rafId = requestAnimationFrame(loop);
  if (!landmarker || video.readyState < 2) return;

  const now = performance.now();
  loop.frames = (loop.frames || 0) + 1;
  if (!loop.t0) loop.t0 = now;
  if (now - loop.t0 > 2000) {
    loop.fps = Math.round((loop.frames * 1000) / (now - loop.t0));
    loop.frames = 0; loop.t0 = now;
    console.log(`[SoloBand] hand tracking ${loop.fps} fps`);
  }
  let res;
  try {
    res = landmarker.detectForVideo(video, now);
  } catch (e) {
    if (!loop.warned) { console.error("[SoloBand] hand detection error:", e); loop.warned = true; }
    return;
  }
  const W = overlay.width, H = overlay.height;
  const disp = (lm) => ({ x: (1 - lm.x) * W, y: lm.y * H }); // mirror x to match the preview

  octx.clearRect(0, 0, W, H);
  const hands = (res.landmarks || []).map((lms) => lms.map(disp));
  hands.forEach(drawHand);

  if (state === "cal1" || state === "cal2") msg(calLabel + (hands.length ? `  ✋ ${hands.length} hand${hands.length > 1 ? "s" : ""} seen` : "  — no hand seen yet"));
  if (!hands.length) {
    wristBuf = [];
    if (state === "ready") airStatus("Show both hands — left on the neck, right to strum.");
    return;
  }

  // in the mirrored preview the user's left hand always sits left of the right hand
  const byWristX = [...hands].sort((a, b) => a[0].x - b[0].x);
  let fretHand = byWristX[0];
  let strumHand = hands.length > 1 ? byWristX[1] : null;
  // only one hand visible after calibration: if it's on the right half, treat it as the strum hand
  if (!strumHand && state === "ready" && fretHand[0].x > W / 2) {
    strumHand = fretHand;
    fretHand = null;
  }
  const tip = fretHand ? fretHand[8] : null;

  if ((state === "cal1" || state === "cal2") && tip) {
    tipHistory.push({ x: tip.x / W, y: tip.y / H, t: now });
    if (tipHistory.length > 90) tipHistory.shift();
    if (state === "cal2" && fretP0) {
      drawFretboard(fretP0, { x: tip.x / W, y: tip.y / H }, -1);
    }
    if (strumHand) trackStrum(strumHand[9], now, false);
    return;
  }
  if (state !== "ready" || !fretP0 || !fretP1) return;

  drawFretboard(fretP0, fretP1, tip ? activeZone(tip, W) : zone);

  if (strumHand) {
    trackStrum(strumHand[9], now, true);
  } else {
    wristBuf = [];
  }
}

function drawHand(lms) {
  octx.strokeStyle = "rgba(34, 211, 238, 0.7)";
  octx.lineWidth = 2;
  octx.beginPath();
  HAND_CONNECTIONS.forEach(([a, b]) => {
    octx.moveTo(lms[a].x, lms[a].y);
    octx.lineTo(lms[b].x, lms[b].y);
  });
  octx.stroke();
  octx.fillStyle = "#22d3ee";
  lms.forEach((p, i) => {
    octx.beginPath();
    octx.arc(p.x, p.y, i === 8 ? 5 : 3, 0, Math.PI * 2);
    octx.fill();
  });
}

function projectOnLine(p, a, b) {
  const abx = b.x - a.x, aby = b.y - a.y;
  const len2 = abx * abx + aby * aby || 1e-6;
  const t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2;
  return Math.max(0, Math.min(0.999, t));
}

function activeZone(tip, W) {
  const t = projectOnLine({ x: tip.x / W, y: tip.y / overlay.height }, fretP0, fretP1);
  const z = Math.min(6, Math.floor(t * 7));
  if (z !== zone) {
    if (z === zoneCandidate) {
      zoneFrames++;
    } else {
      zoneCandidate = z;
      zoneFrames = 1;
    }
    if (zoneFrames >= HOLD_FRAMES) {
      zone = z;
      zoneFrames = 0;
    }
  } else {
    zoneFrames = 0;
  }
  return zone;
}

function drawGuitar(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L = Math.hypot(dx, dy);
  if (L < 20) return;
  const ang = Math.atan2(dy, dx);
  octx.save();
  octx.translate(ax, ay);
  octx.rotate(ang);
  // headstock (before the neck start)
  octx.fillStyle = "rgba(60, 40, 25, 0.85)";
  octx.beginPath();
  octx.roundRect(-L * 0.14, -L * 0.05, L * 0.15, L * 0.1, 6);
  octx.fill();
  // neck
  octx.fillStyle = "rgba(92, 60, 35, 0.75)";
  octx.fillRect(0, -L * 0.035, L, L * 0.07);
  // body (beyond the neck end, where the strumming hand goes)
  const cx = L + L * 0.32;
  octx.fillStyle = "rgba(180, 40, 60, 0.6)";
  octx.strokeStyle = "rgba(255, 255, 255, 0.5)";
  octx.lineWidth = 2;
  octx.beginPath();
  octx.ellipse(cx + L * 0.1, 0, L * 0.24, L * 0.26, 0, 0, Math.PI * 2);
  octx.ellipse(cx - L * 0.12, 0, L * 0.18, L * 0.2, 0, 0, Math.PI * 2);
  octx.fill();
  // sound hole = strum zone
  octx.fillStyle = "rgba(0, 0, 0, 0.55)";
  octx.beginPath();
  octx.arc(cx - L * 0.02, 0, L * 0.07, 0, Math.PI * 2);
  octx.fill();
  octx.fillStyle = "rgba(255,255,255,0.8)";
  octx.font = `bold ${Math.max(11, L * 0.04)}px system-ui, sans-serif`;
  octx.textAlign = "center";
  octx.fillText("STRUM ↕", cx - L * 0.02, L * 0.17);
  // strings
  octx.strokeStyle = "rgba(230, 230, 230, 0.7)";
  octx.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const y = -L * 0.028 + (i * L * 0.056) / 5;
    octx.beginPath();
    octx.moveTo(-L * 0.12, y);
    octx.lineTo(cx + L * 0.12, y);
    octx.stroke();
  }
  octx.restore();
}

function drawFretboard(a, b, active) {
  const W = overlay.width, H = overlay.height;
  const ax = a.x * W, ay = a.y * H, bx = b.x * W, by = b.y * H;
  const notes = AirAPI.scaleZones();
  drawGuitar(ax, ay, bx, by);

  octx.strokeStyle = "rgba(124, 92, 255, 0.9)";
  octx.lineWidth = 4;
  octx.beginPath();
  octx.moveTo(ax, ay);
  octx.lineTo(bx, by);
  octx.stroke();

  for (let i = 0; i <= 7; i++) {
    const x = ax + ((bx - ax) * i) / 7;
    const y = ay + ((by - ay) * i) / 7;
    const len = i === 0 || i === 7 ? 14 : 8;
    octx.strokeStyle = i === 0 || i === 7 ? "#7c5cff" : "rgba(255,255,255,0.55)";
    octx.lineWidth = i === 0 || i === 7 ? 3 : 2;
    octx.beginPath();
    octx.moveTo(x, y - len);
    octx.lineTo(x, y + len);
    octx.stroke();
  }

  if (active >= 0 && notes[active] !== undefined) {
    const x0 = ax + ((bx - ax) * active) / 7;
    const y0 = ay + ((by - ay) * active) / 7;
    const x1 = ax + ((bx - ax) * (active + 1)) / 7;
    const y1 = ay + ((by - ay) * (active + 1)) / 7;
    octx.strokeStyle = "rgba(34, 211, 238, 0.95)";
    octx.lineWidth = 10;
    octx.lineCap = "round";
    octx.beginPath();
    octx.moveTo(x0, y0);
    octx.lineTo(x1, y1);
    octx.stroke();
    octx.lineCap = "butt";
    const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
    const label = `${names[notes[active] % 12]}${Math.floor(notes[active] / 12) - 1}`;
    octx.fillStyle = "#22d3ee";
    octx.font = "bold 18px system-ui, sans-serif";
    octx.textAlign = "center";
    octx.fillText(label, (x0 + x1) / 2, (y0 + y1) / 2 - 14);
  }
}

// ---------------------------------------------------------------- strum
function trackStrum(palm, now, canTrigger) {
  const y = palm.y / overlay.height; // normalized; mirroring doesn't affect y
  if (now - lastStrum > 600) { lastDir = 0; turnY = null; } // paused: next stroke either way counts
  wristBuf.push({ y, t: now });
  while (wristBuf.length && now - wristBuf[0].t > 350) wristBuf.shift();
  if (!canTrigger || wristBuf.length < 2) return;

  // biggest move DOWN or UP inside the last ~350ms (real strumming goes both ways)
  let minY = Infinity, minT = now, maxY = -Infinity, maxT = now;
  wristBuf.forEach((p) => {
    if (p.y < minY) { minY = p.y; minT = p.t; }
    if (p.y > maxY) { maxY = p.y; maxT = p.t; }
  });
  const down = y - minY, up = maxY - y;
  const move = Math.max(down, up);
  const dt = Math.max((now - (down >= up ? minT : maxT)) / 1000, 0.016);
  const speed = move / dt;
  const dir = down >= up ? 1 : -1;
  // one stroke = one strum: after a down-strum, wait until the hand comes back up (and vice versa)
  if (lastDir !== 0 && dir === lastDir) {
    if (turnY !== null && (dir === 1 ? y > turnY : y < turnY)) turnY = y; // still travelling the same way
    return;
  }
  if (lastDir !== 0 && turnY !== null && Math.abs(y - turnY) < STRUM_MIN_MOVE) return; // hasn't reversed enough yet
  if (move > STRUM_MIN_MOVE && speed > STRUM_THRESHOLD && now - lastStrum > STRUM_COOLDOWN_MS) {
    lastStrum = now;
    lastDir = dir;
    turnY = y;
    console.log(`[SoloBand] strum ${down >= up ? "↓" : "↑"} speed=${speed.toFixed(2)} move=${move.toFixed(2)}`);
    wristBuf = [{ y, t: now }]; // reset so one motion = one strum
    strum();
  }
}

function strum() {
  if (zone < 0) zone = 0; // no fret hand seen yet: play the root chord
  flashStrum();
  const notes = AirAPI.scaleZones();
  const root = notes[zone];
  if (root === undefined) return;
  const chord = AirAPI.chordFor(root); // full voicing, not a single note
  AirAPI.jamTrigger(chord);
  if (recording) chord.forEach((midi) => recStrums.push({ t: performance.now() - recT0, midi }));
}

function flashStrum() {
  const wrap = video?.parentElement;
  if (!wrap) return;
  wrap.style.boxShadow = "0 0 0 4px #22d3ee inset";
  setTimeout(() => (wrap.style.boxShadow = ""), 120);
}

// ---------------------------------------------------------------- recording
async function startAirRecording() {
  if (recording) return;
  if (!AirAPI.isReady()) {
    airStatus("Start audio first (back in the Band view).", true);
    return;
  }
  if (AirAPI.isBusy()) {
    airStatus("Finish the current mic recording first (wait for the count-in/recording to end), then try again.", true);
    return;
  }
  if (state !== "ready" || !fretP0 || !fretP1) {
    airStatus("Calibrate the fretboard first.", true);
    return;
  }

  const { bpm, steps, stepDur } = AirAPI.REC;
  const totalMs = steps * stepDur * 1000;
  AirAPI.setBusy(true);
  $("airRec").disabled = true;
  recording = true;
  recStrums = [];
  try {
    AirAPI.stopForRecord();
    const click = new Tone.MembraneSynth().toDestination();
    click.volume.value = -6;
    for (let i = 4; i >= 1; i--) {
      airStatus(`Count-in… ${i}`);
      click.triggerAttackRelease("C3", "8n", Tone.now());
      await sleep((60 / bpm) * 1000);
    }
    if (!open) return;
    // play the band from the top while you record, so you strum along to it (and hear every strum)
    AirAPI.resumeLoop();
    recT0 = performance.now() + 50; // play() starts the transport ~50ms ahead
    airStatus("🎸 Recording — strum along with the band for 2 bars!");
    await sleep(totalMs + 50);
    recording = false;

    const byKey = new Map();
    recStrums.forEach((s) => {
      const step = Math.max(0, Math.min(steps - 1, Math.round(s.t / (stepDur * 1000))));
      const k = step + ":" + s.midi; // chord strums add several notes per step — keep them all
      if (!byKey.has(k)) byKey.set(k, { step, midi: s.midi, durationSteps: 2 });
    });
    const notes = [...byKey.values()].sort((a, b) => a.step - b.step || a.midi - b.midi);
    if (!notes.length) {
      airStatus("No strums caught — try again, strum a bit harder.", true);
      return;
    }
    AirAPI.addLayer(notes);
    airStatus(`Added ${notes.length} notes as the “Air guitar” layer. Keep jamming!`);
  } finally {
    recording = false;
    AirAPI.setBusy(false);
    if (open) $("airRec").disabled = false;
  }
}
