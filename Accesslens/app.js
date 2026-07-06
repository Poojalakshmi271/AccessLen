/* =====================================================================
   ACCESSLENS – app.js  (v4)
   Path-Zone Detection · Reference-Height Distance Estimation · Free-Space
   State Machine: IDLE → FORWARD → OBSTACLE → SCAN_L → SCAN_R → DECIDING → COOLDOWN
   ===================================================================== */
'use strict';

// ── Risk classification ────────────────────────────
const RISK = {
  high:   ['person','car','truck','bus','motorcycle','bicycle',
           'traffic light','stop sign','fire hydrant','train'],
  medium: ['chair','couch','bed','dining table','toilet',
           'suitcase','backpack','skateboard','sports ball'],
  low:    ['potted plant','bottle','cup','book','laptop',
           'remote','keyboard','cell phone','clock','vase'],
};
const RISK_COLORS = { high: '#ff4444', medium: '#ffaa00', low: '#00cc66' };
const OBSTACLE_CLASSES = new Set([...RISK.high, ...RISK.medium]);

function riskOf(label) {
  if (RISK.high.includes(label))   return 'high';
  if (RISK.medium.includes(label)) return 'medium';
  return 'low';
}
function capitalise(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

// ── Per-class reference heights (metres) ──────────
// These are the REAL-WORLD typical heights of each object class.
// Combined with the bbox pixel height and frame pixel height, we
// back-calculate: distance = (realHeight * focalPx) / bboxH
// where focalPx is estimated from typical camera FOV.
const REAL_HEIGHT_M = {
  person:         1.70,
  car:            1.50,
  truck:          3.00,
  bus:            3.20,
  motorcycle:     1.10,
  bicycle:        1.00,
  'traffic light':0.90,
  'stop sign':    0.75,
  'fire hydrant': 0.65,
  train:          3.80,
  chair:          0.85,
  couch:          0.80,
  bed:            0.55,
  'dining table': 0.75,
  toilet:         0.70,
  suitcase:       0.65,
  backpack:       0.50,
  skateboard:     0.15,
  'sports ball':  0.22,
  // default for anything else
  _default:       0.60,
};

// We model camera vertical FOV ≈ 60° (common smartphone).
// focalLength_px = frameH / (2 * tan(FOV/2))
// For FOV=60°: focalLength = frameH / (2 * tan(30°)) = frameH / (2 * 0.577) ≈ frameH * 0.866
const FOV_FACTOR = 0.866;

/**
 * Estimate real-world distance (metres) from bounding box height.
 * distance = (realHeightM * focalPx) / bboxHeightPx
 */
function estimateDistance(bbox, label, frameH) {
  const bboxH    = bbox[3];
  if (bboxH <= 0) return 999;
  const realH    = REAL_HEIGHT_M[label] ?? REAL_HEIGHT_M._default;
  const focalPx  = frameH * FOV_FACTOR;
  const dist     = (realH * focalPx) / bboxH;
  return Math.round(dist * 10) / 10;   // round to 1 decimal
}

// Maximum distance (m) that triggers an obstacle alert
const MAX_ALERT_DIST = 2.0;
// Minimum confidence per risk tier
const CONFIDENCE_HIGH = 0.45;
const CONFIDENCE_MED  = 0.55;

// ── Scan / cooldown timings ───────────────────────
const SCAN_DURATION = 6000;   // ms per side (left / right)
const COOLDOWN_MS   = 10000;  // ~5-metre cooldown before re-scanning

// Path-zone trapezoid (as fraction of frame):
//  bottom: centre 60% of width at y = 100%
//  top:    centre 25% of width at y = 30%  (vanishing point region)
const PATH_ZONE = {
  topY    : 0.30,
  topLeft : 0.375,   // 37.5% from left
  topRight: 0.625,   // 62.5% from left
  botY    : 1.00,
  botLeft : 0.20,    // 20% from left
  botRight: 0.80,    // 80% from left
};

// ── Path-zone helpers ──────────────────────────────
/**
 * Returns true if the bottom-centre of a bbox overlaps the walking-path zone.
 * We test the point (bbox_centre_x, bbox_bottom) — the "foot" of the object.
 */
function isInPathZone(bbox, vW, vH) {
  const [x, y, w, h] = bbox;
  const cx = (x + w / 2) / vW;   // normalised centre-x
  const by = (y + h)     / vH;   // normalised bottom-y

  // Only evaluate objects whose bottom is in the lower portion
  if (by < PATH_ZONE.topY) return false;

  // Linear interpolation of path width at this y
  const t     = Math.min(Math.max((by - PATH_ZONE.topY) / (PATH_ZONE.botY - PATH_ZONE.topY), 0), 1);
  const leftX  = PATH_ZONE.topLeft  + t * (PATH_ZONE.botLeft  - PATH_ZONE.topLeft);
  const rightX = PATH_ZONE.topRight + t * (PATH_ZONE.botRight - PATH_ZONE.topRight);

  return cx >= leftX && cx <= rightX;
}

/**
 * Returns predictions that are in the path zone AND closer than MAX_ALERT_DIST.
 * Each returned object is augmented with an `estDist` property (metres).
 */
function pathObstacles(predictions, vW, vH) {
  return predictions
    .filter(p => {
      if (!OBSTACLE_CLASSES.has(p.class)) return false;
      const minConf = RISK.high.includes(p.class) ? CONFIDENCE_HIGH : CONFIDENCE_MED;
      if (p.score < minConf) return false;
      if (!isInPathZone(p.bbox, vW, vH)) return false;
      const dist = estimateDistance(p.bbox, p.class, vH);
      p.estDist = dist;          // attach for use in drawing & UI
      return dist <= MAX_ALERT_DIST;
    })
    .sort((a, b) => a.estDist - b.estDist);  // closest first
}

// ── Free-Space Analysis for left/right scanning ───
let scanArea = { left: 0, right: 0, frames: 0 };

function accumulateScanData(predictions, side, vW, vH) {
  const frameArea = vW * vH;
  predictions.forEach(p => {
    if (!OBSTACLE_CLASSES.has(p.class) || p.score < 0.38) return;
    // Weight by proximity: closer objects penalise the side more
    const dist     = estimateDistance(p.bbox, p.class, vH);
    const weight   = Math.max(0.1, 1 - dist / 5);  // 1 at 0m, 0 at 5m
    const areaNorm = (p.bbox[2] * p.bbox[3]) / frameArea;
    scanArea[side] += areaNorm * weight;
  });
  scanArea.frames++;
}

// ── Detection State Machine ────────────────────────
const STATE = {
  IDLE:     'idle',
  FORWARD:  'forward',
  OBSTACLE: 'obstacle',
  SCAN_L:   'scan_left',
  SCAN_R:   'scan_right',
  DECIDING: 'deciding',
  COOLDOWN: 'cooldown',
};
let detState    = STATE.IDLE;
let cocoModel   = null;
let animFrameId = null;
let stateTimer  = null;
let cameraStream = null;
let vidW = 640, vidH = 480;

// ── Canvas Drawing ─────────────────────────────────
function resizeCanvas(canvas) {
  const vp  = canvas.parentElement;
  const dpr = window.devicePixelRatio || 1;
  canvas.width  = vp.clientWidth  * dpr;
  canvas.height = vp.clientHeight * dpr;
  canvas.style.width  = vp.clientWidth  + 'px';
  canvas.style.height = vp.clientHeight + 'px';
  return { dpr, cW: vp.clientWidth, cH: vp.clientHeight };
}

function drawScene(canvas, predictions) {
  const { dpr, cW, cH } = resizeCanvas(canvas);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.scale(dpr, dpr);

  const sx = cW / (vidW || 640);
  const sy = cH / (vidH || 480);

  // ── Draw path-zone trapezoid ──────────────────────
  ctx.save();
  const pz = PATH_ZONE;
  ctx.beginPath();
  ctx.moveTo(pz.topLeft  * cW, pz.topY * cH);
  ctx.lineTo(pz.topRight * cW, pz.topY * cH);
  ctx.lineTo(pz.botRight * cW, pz.botY * cH);
  ctx.lineTo(pz.botLeft  * cW, pz.botY * cH);
  ctx.closePath();
  ctx.fillStyle   = 'rgba(0,255,136,0.05)';
  ctx.strokeStyle = 'rgba(0,255,136,0.50)';
  ctx.lineWidth   = 1.5;
  ctx.setLineDash([8, 5]);
  ctx.fill();
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(0,255,136,0.72)';
  ctx.font = '600 11px Inter, sans-serif';
  ctx.fillText('SAFE PATH', pz.topLeft * cW + 4, pz.topY * cH - 5);
  ctx.restore();

  // ── Draw bounding boxes ───────────────────────────
  predictions.forEach(pred => {
    const [x, y, w, h] = pred.bbox;
    const dist      = estimateDistance(pred.bbox, pred.class, vidH);
    const inZone    = isInPathZone(pred.bbox, vidW, vidH);
    // Obstacle = in path zone + close enough + is an obstacle class + confident
    const minConf   = RISK.high.includes(pred.class) ? CONFIDENCE_HIGH : CONFIDENCE_MED;
    const isObstacle = OBSTACLE_CLASSES.has(pred.class)
                    && inZone
                    && dist <= MAX_ALERT_DIST
                    && pred.score >= minConf;
    const risk  = riskOf(pred.class);
    const color = isObstacle ? RISK_COLORS[risk] : 'rgba(100,160,255,0.45)';

    const px = x * sx, py = y * sy, pw = w * sx, ph = h * sy;

    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur  = isObstacle ? 16 : 3;
    ctx.strokeStyle = color;
    ctx.lineWidth   = isObstacle ? 2.5 : 1;
    if (!isObstacle) ctx.setLineDash([4, 4]);
    ctx.strokeRect(px, py, pw, ph);
    ctx.setLineDash([]);

    // Corner accents for nearby path obstacles
    if (isObstacle) {
      const cs = 10; ctx.lineWidth = 3;
      [[px,py,1,1],[px+pw,py,-1,1],[px,py+ph,1,-1],[px+pw,py+ph,-1,-1]].forEach(([bx,by,dx,dy])=>{
        ctx.beginPath();
        ctx.moveTo(bx+dx*cs,by);ctx.lineTo(bx,by);ctx.lineTo(bx,by+dy*cs);
        ctx.stroke();
      });
    }
    ctx.shadowBlur = 0;

    // ── Label with distance ───────────────────────
    // For obstacles: "Person  1.2m" with distance badge
    // For far/off-path: just class name, faint
    const distStr  = dist < 50 ? `${dist}m` : '';
    const mainTxt  = capitalise(pred.class);
    const fs = Math.max(10, Math.min(13, pw / 5));
    ctx.font = `${isObstacle ? '700' : '500'} ${fs}px Inter, sans-serif`;

    if (isObstacle) {
      // Two-part pill: [name] [dist]
      const nameTxt = mainTxt;
      const distLabel = distStr;
      const nW = ctx.measureText(nameTxt).width;
      const dW = ctx.measureText(distLabel).width;
      const pad = 5, gap = 6;
      const totalW = nW + gap + dW + pad * 2;
      const lh  = fs + pad * 2;
      const ly  = py - lh < 0 ? py + 2 : py - lh;

      // Background pill
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.roundRect(px, ly, totalW, lh, 4); ctx.fill();

      // Distance badge (darker)
      const distBg = risk === 'high' ? 'rgba(120,0,0,0.85)' : 'rgba(80,50,0,0.85)';
      ctx.fillStyle = distBg;
      ctx.beginPath(); ctx.roundRect(px + pad + nW + gap - 2, ly + 2, dW + 4, lh - 4, 3); ctx.fill();

      // Text
      ctx.fillStyle = risk === 'high' ? '#fff' : '#000';
      ctx.fillText(nameTxt,  px + pad, ly + fs + pad * 0.5);
      ctx.fillStyle = '#fff';
      ctx.font = `800 ${fs}px Inter, sans-serif`;
      ctx.fillText(distLabel, px + pad + nW + gap, ly + fs + pad * 0.5);
    } else {
      // Faint label for non-obstacle / far objects
      const txt = distStr ? `${mainTxt} ${distStr}` : mainTxt;
      const tw  = ctx.measureText(txt).width;
      const pad = 3, lh = fs + pad * 2;
      const ly  = py - lh < 0 ? py + 1 : py - lh;
      ctx.fillStyle = 'rgba(80,120,180,0.6)';
      ctx.beginPath(); ctx.roundRect(px, ly, tw + pad*2, lh, 3); ctx.fill();
      ctx.fillStyle = 'rgba(200,220,255,0.9)';
      ctx.font = `500 ${fs}px Inter, sans-serif`;
      ctx.fillText(txt, px + pad, ly + fs + pad * 0.5);
    }
    ctx.restore();
  });

  // ── Scan half-shading ─────────────────────────────
  if (detState === STATE.SCAN_L || detState === STATE.SCAN_R) {
    const half = cW / 2;
    ctx.save();
    ctx.fillStyle = detState === STATE.SCAN_L ? 'rgba(0,180,255,0.07)' : 'rgba(0,255,136,0.07)';
    if (detState === STATE.SCAN_L) ctx.fillRect(0, 0, half, cH);
    else ctx.fillRect(half, 0, half, cH);
    ctx.restore();
  }
}

// ── UI Helpers ─────────────────────────────────────
function setDetState(icon, msg) {
  const el = document.getElementById('det-state-msg');
  const ic = document.getElementById('det-state-icon');
  if (el) el.textContent = msg;
  if (ic) ic.textContent = icon;
}
function setWarnBanner(text, danger = true) {
  const b = document.getElementById('warn-banner');
  const t = b?.querySelector('.warn-text');
  if (!t) return;
  t.textContent    = text;
  b.style.background = danger
    ? 'linear-gradient(135deg,rgba(255,60,60,.95),rgba(200,20,20,.9))'
    : 'linear-gradient(135deg,rgba(0,180,80,.95),rgba(0,140,60,.9))';
}
function setDirection(dir) {
  const el = document.getElementById('direction-text');
  if (el) { el.style.opacity='0'; setTimeout(()=>{ el.textContent=dir; el.style.opacity='1'; el.style.transition='opacity 0.3s'; },150); }
  ['left','center','right'].forEach(a => document.getElementById('arr-'+a)?.classList.remove('active-arr'));
  const map = {'Move Left':'left','Move Right':'right','Move Forward':'center','Stop':'center'};
  document.getElementById('arr-'+(map[dir]||'center'))?.classList.add('active-arr');
}
function showScanInstruction(side) {
  const el = document.getElementById('scan-instruction');
  const ar = document.getElementById('scan-arrow');
  const lb = document.getElementById('scan-label');
  const fi = document.getElementById('scan-timer-fill');
  if (!el) return;
  el.style.display = 'flex';
  if (ar) ar.textContent = side === 'left' ? '◀' : '▶';
  if (lb) lb.textContent = `Slowly show camera to the ${side.toUpperCase()}`;
  if (fi) {
    fi.style.transition = 'none'; fi.style.transform = 'scaleX(1)';
    requestAnimationFrame(() => {
      fi.style.transition = `transform ${SCAN_DURATION}ms linear`;
      fi.style.transform  = 'scaleX(0)';
    });
  }
}
function hideScanInstruction() {
  const el = document.getElementById('scan-instruction');
  if (el) el.style.display = 'none';
}

// ── State Machine ──────────────────────────────────
function transitionTo(newState, obstacles = []) {
  clearTimeout(stateTimer);
  detState = newState;

  switch (newState) {

    case STATE.FORWARD:
      hideScanInstruction();
      setDetState('✅', 'Scanning path – move forward');
      setWarnBanner('✓ Path Clear – Move Forward', false);
      setDirection('Move Forward');
      break;

    case STATE.OBSTACLE: {
      const top   = obstacles[0];
      const name  = top ? capitalise(top.class) : 'Obstacle';
      const dStr  = top?.estDist != null ? ` at ${top.estDist}m` : '';
      setDetState('⚠', `${name}${dStr} in your path!`);
      setWarnBanner(`⚠ ${name}${dStr} – Stop!`, true);
      setDirection('Stop');
      speak(`${name} detected${dStr} in your path. Please stop. Checking left and right for a safe route.`);
      showToast(`⚠ ${name}${dStr}`);
      stateTimer = setTimeout(() => transitionTo(STATE.SCAN_L), 1800);
      break;
    }

    case STATE.SCAN_L:
      scanArea = { left: 0, right: 0, frames: 0 };
      showScanInstruction('left');
      setDetState('◀', 'Scanning LEFT side for free space…');
      speak('Please slowly turn the camera to the left. Scanning for clear space.');
      stateTimer = setTimeout(() => transitionTo(STATE.SCAN_R), SCAN_DURATION);
      break;

    case STATE.SCAN_R:
      showScanInstruction('right');
      setDetState('▶', 'Now scanning RIGHT side…');
      speak('Good. Now slowly turn the camera to the right. Scanning for clear space.');
      stateTimer = setTimeout(() => transitionTo(STATE.DECIDING), SCAN_DURATION);
      break;

    case STATE.DECIDING:
      hideScanInstruction();
      decidePath();
      break;

    case STATE.COOLDOWN:
      stateTimer = setTimeout(() => transitionTo(STATE.FORWARD), COOLDOWN_MS);
      break;
  }
}

function decidePath() {
  const lArea = scanArea.left;
  const rArea = scanArea.right;
  const frames = Math.max(scanArea.frames, 1);

  // Normalise to per-frame average coverage (0 = totally clear)
  const lCoverage = lArea / frames;
  const rCoverage = rArea / frames;

  let direction, voiceMsg, bannerMsg;

  if (lCoverage === 0 && rCoverage === 0) {
    // Both sides completely clear — go forward
    direction  = 'Move Forward';
    bannerMsg  = '✓ Both sides clear – Move Forward';
    voiceMsg   = 'Both sides are clear. You can move forward safely.';
  } else if (lCoverage === 0) {
    direction  = 'Move Left';
    bannerMsg  = '◀ Left is clear – Move Left';
    voiceMsg   = 'The left side is completely clear. Please move to the left.';
  } else if (rCoverage === 0) {
    direction  = 'Move Right';
    bannerMsg  = '▶ Right is clear – Move Right';
    voiceMsg   = 'The right side is completely clear. Please move to the right.';
  } else if (lCoverage < rCoverage) {
    const pct  = Math.round((1 - lCoverage / rCoverage) * 100);
    direction  = 'Move Left';
    bannerMsg  = `◀ Left has ${pct}% more free space – Move Left`;
    voiceMsg   = `The left side has ${pct} percent more free space. Please move left.`;
  } else if (rCoverage < lCoverage) {
    const pct  = Math.round((1 - rCoverage / lCoverage) * 100);
    direction  = 'Move Right';
    bannerMsg  = `▶ Right has ${pct}% more free space – Move Right`;
    voiceMsg   = `The right side has ${pct} percent more free space. Please move right.`;
  } else {
    // Equal coverage — default to left (arbitrary tie-break)
    direction  = 'Move Left';
    bannerMsg  = '◀ Similar obstacles – Try Left';
    voiceMsg   = 'Both sides have similar obstacles. Try moving slightly to the left.';
  }

  detState = STATE.COOLDOWN;
  setDetState('🧭', bannerMsg);
  setWarnBanner('✓ ' + bannerMsg, false);
  setDirection(direction);
  speak(voiceMsg);
  showToast(`🧭 ${direction}`);
  // Repeat direction after 2 s for accessibility
  setTimeout(() => speak(voiceMsg), 2500);
  // Start 5-metre cooldown before next detection cycle
  stateTimer = setTimeout(() => transitionTo(STATE.FORWARD), COOLDOWN_MS);
}

// ── COCO-SSD Detection Loop ────────────────────────
async function runDetectionLoop() {
  const video  = document.getElementById('camera-video');
  const canvas = document.getElementById('det-canvas');
  if (!video || !canvas || !cocoModel) return;
  if (video.readyState < 2) {
    animFrameId = requestAnimationFrame(runDetectionLoop); return;
  }

  vidW = video.videoWidth  || 640;
  vidH = video.videoHeight || 480;

  let predictions = [];
  try { predictions = await cocoModel.detect(video); } catch(e) {
    animFrameId = requestAnimationFrame(runDetectionLoop); return;
  }

  // Draw everything (path zone + all boxes)
  drawScene(canvas, predictions);

  // Object count badge — show in-path obstacles separately
  const inPath = pathObstacles(predictions, vidW, vidH);
  const countEl = document.querySelector('.obj-counts span');
  if (countEl) {
    countEl.textContent = inPath.length > 0
      ? `⚠ ${inPath.length} obstacle${inPath.length>1?'s':''} in path (${predictions.length} total)`
      : `✓ ${predictions.length} object${predictions.length!==1?'s':''} – path clear`;
  }

  // ── Accumulate scan data ──────────────────────────
  if (detState === STATE.SCAN_L) {
    accumulateScanData(predictions, 'left', vidW, vidH);
  } else if (detState === STATE.SCAN_R) {
    accumulateScanData(predictions, 'right', vidW, vidH);
  }

  // ── Forward scanning: only trigger on in-path, nearby obstacles ──
  if (detState === STATE.FORWARD) {
    if (inPath.length > 0) {
      transitionTo(STATE.OBSTACLE, inPath);
    } else {
      // Show distance to the nearest visible (non-obstacle) object for awareness
      const nearest = predictions
        .map(p => ({ ...p, d: estimateDistance(p.bbox, p.class, vidH) }))
        .sort((a,b) => a.d - b.d)[0];
      const nearStr = nearest && nearest.d < 50
        ? ` · nearest: ${nearest.class} ${nearest.d}m`
        : '';
      setDetState('✅', `Path clear${nearStr}`);
    }
  }

  animFrameId = requestAnimationFrame(runDetectionLoop);
}

// ── Model Loading ──────────────────────────────────
async function loadModel() {
  setDetState('⏳', 'Loading AI model…');
  try {
    cocoModel = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    setDetState('✅', 'Scanning path…');
    showToast('🤖 AI ready – watching your path');
    speak('Object detection is active. I will alert you if anything is in your path.');
    transitionTo(STATE.FORWARD);
    runDetectionLoop();
  } catch(e) {
    setDetState('❌', 'Model load failed – check internet');
    console.error(e);
  }
}

// ── Camera ─────────────────────────────────────────
async function startCamera() {
  const video = document.getElementById('camera-video');
  const ph    = document.getElementById('camera-off-placeholder');
  if (!video) return;
  if (cameraStream && cameraStream.active) {
    video.srcObject = cameraStream; video.style.display='block';
    if (ph) ph.style.display='none';
    if (!cocoModel) await loadModel();
    else { transitionTo(STATE.FORWARD); runDetectionLoop(); }
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width:{ideal:1280}, height:{ideal:720} },
      audio: false,
    });
    video.srcObject = cameraStream; video.style.display='block';
    if (ph) ph.style.display='none';
    showToast('📷 Camera on');
    await loadModel();
  } catch(e) {
    console.warn('Camera error:', e);
    if (video) video.style.display='none';
    if (ph)    ph.style.display='flex';
    setDetState('🚫','Camera access denied');
    showToast('⚠ Camera access denied');
  }
}

function stopCamera() {
  if (animFrameId) { cancelAnimationFrame(animFrameId); animFrameId=null; }
  clearTimeout(stateTimer);
  detState = STATE.IDLE;
  if (cameraStream) { cameraStream.getTracks().forEach(t=>t.stop()); cameraStream=null; }
  const v=document.getElementById('camera-video');
  if (v) { v.srcObject=null; v.style.display='none'; }
  const ph=document.getElementById('camera-off-placeholder');
  if (ph) ph.style.display='flex';
  hideScanInstruction();
}

// ── Screen Navigation ──────────────────────────────
const screens = document.querySelectorAll('.screen');
const navBtns = document.querySelectorAll('.nav-btn');
function showScreen(id) {
  screens.forEach(s=>s.classList.remove('active'));
  navBtns.forEach(b=>b.classList.toggle('active', b.dataset.screen===id));
  const t=document.getElementById('screen-'+id); if(t) t.classList.add('active');
  window.scrollTo({top:0,behavior:'smooth'});
  if (id==='detection') startCamera(); else stopCamera();
  if (id==='navigation' && typeof Nav !== 'undefined') Nav.onNavScreenEnter();
}

// ── Status Card Cycling ────────────────────────────
const statuses=[
  {text:'Safe path detected',color:'#00ff88',icon:'✓',dotClr:'#00ff88'},
  {text:'Obstacle ahead',    color:'#ffcc00',icon:'⚠',dotClr:'#ffcc00'},
  {text:'Clear path – proceed',color:'#00d4ff',icon:'▶',dotClr:'#00d4ff'},
  {text:'High risk zone!',   color:'#ff4444',icon:'!',dotClr:'#ff4444'},
];
let statusIdx=0;
function cycleStatus(){
  statusIdx=(statusIdx+1)%statuses.length; const s=statuses[statusIdx];
  const txt=document.getElementById('status-text');
  if(txt){txt.textContent=s.text; txt.style.color=s.color;}
  const ico=document.getElementById('status-icon'); if(ico){ico.textContent=s.icon;ico.style.color=s.color;}
  const dot=document.getElementById('status-dot');  if(dot){dot.style.background=s.dotClr;dot.style.boxShadow=`0 0 10px ${s.dotClr}`;}
  const crd=document.getElementById('status-card'); if(crd) crd.style.borderColor=s.dotClr+'44';
}
setInterval(cycleStatus,4000);

// ── Mode Toggle ────────────────────────────────────
function setMode(mode){
  document.getElementById('mode-indoor')?.classList.toggle('active',mode==='indoor');
  document.getElementById('mode-outdoor')?.classList.toggle('active',mode==='outdoor');
  document.getElementById('mode-indoor')?.setAttribute('aria-pressed',mode==='indoor');
  document.getElementById('mode-outdoor')?.setAttribute('aria-pressed',mode==='outdoor');
  showToast(mode==='indoor'?'🏢 Indoor mode':'🌍 Outdoor mode');
  speak(mode==='indoor'?'Indoor mode activated':'Outdoor mode activated');
}

// ── Text-to-Speech ─────────────────────────────────
const speedLevels=['Slow','Normal','Fast','Very Fast'];
let speedIdx=1;
function speak(text){
  if(!window.speechSynthesis)return;
  const u=new SpeechSynthesisUtterance(text);
  u.rate={Slow:0.6,Normal:1.0,Fast:1.4,'Very Fast':1.8}[speedLevels[speedIdx]]||1.0;
  u.lang='en-US'; window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
}

// ── Voice Commands ─────────────────────────────────
let recognition=null, micActive=false, recognizing=false;
const voiceCommands=[
  {patterns:['start navigation','navigate','open map','directions'],
   action:()=>{closeMic();speak('Starting navigation');setTimeout(()=>showScreen('navigation'),600);}},
  {patterns:['open detection','live detection','detect','camera','scan','start scanning'],
   action:()=>{closeMic();speak('Opening live detection');setTimeout(()=>showScreen('detection'),600);}},
  {patterns:['go home','home','main screen','home screen'],
   action:()=>{closeMic();speak('Going home');setTimeout(()=>showScreen('home'),600);}},
  {patterns:['assist','assistance','smart assist','what objects','help me locate'],
   action:()=>{closeMic();speak('Opening smart assistance');setTimeout(()=>showScreen('assistance'),600);}},
  {patterns:['open settings','settings','preferences'],
   action:()=>{closeMic();speak('Opening settings');setTimeout(()=>showScreen('settings'),600);}},
  {patterns:['emergency','sos','help me','call for help','emergency sos'],
   action:()=>{closeMic();speak('Activating emergency SOS');setTimeout(triggerSOS,500);}},
  {patterns:["what's ahead",'what is ahead','any obstacles','obstacles','danger','is it safe'],
   action:()=>{
     const msg='I am scanning your path right now. I will alert you if any nearby obstacle is detected.';
     setMicStatus('Answering…'); speak(msg); showToast('🔊 '+msg);
     setTimeout(()=>closeMic(),3500);
   }},
  {patterns:['indoor','indoor mode'],action:()=>{setMode('indoor');closeMic();}},
  {patterns:['outdoor','outdoor mode'],action:()=>{setMode('outdoor');closeMic();}},
];
function matchCommand(t){t=t.toLowerCase().trim();return voiceCommands.find(c=>c.patterns.some(p=>t.includes(p)))||null;}
function initSR(){
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition; if(!SR)return null;
  const r=new SR(); r.lang='en-US';r.interimResults=true;r.maxAlternatives=3;r.continuous=false;
  r.onstart=()=>{recognizing=true;setMicStatus('Listening…');};
  r.onresult=(ev)=>{
    let interim='',final='';
    for(let i=ev.resultIndex;i<ev.results.length;i++){
      if(ev.results[i].isFinal)final+=ev.results[i][0].transcript;
      else interim+=ev.results[i][0].transcript;
    }
    const el=document.getElementById('mic-transcript'); if(el)el.textContent=final||interim;
    if(final){
      const cmd=matchCommand(final);
      if(cmd){setMicStatus('✓ Recognised');cmd.action();}
      else{setMicStatus('Not recognised – try again');showToast(`🎙 Heard: "${final.trim()}"`);setTimeout(()=>{if(micActive)startListening();},1500);}
    }
  };
  r.onerror=(e)=>{recognizing=false;if(e.error==='no-speech'&&micActive)startListening();
    else if(e.error==='not-allowed'){setMicStatus('Mic access denied');setTimeout(closeMic,2000);}
    else if(micActive)setTimeout(startListening,1200);};
  r.onend=()=>{recognizing=false;if(micActive)startListening();};
  return r;
}
function startListening(){if(!recognition)recognition=initSR();if(!recognition){setMicStatus('Use Chrome/Edge for voice');return;}if(!recognizing){try{recognition.start();}catch(e){}}}
function setMicStatus(t){const el=document.getElementById('mic-status-text');if(el)el.textContent=t;}
function toggleMic(){
  if(micActive){closeMic();return;}
  micActive=true;
  const ov=document.getElementById('mic-overlay');
  ov.removeAttribute('hidden');ov.style.display='flex';
  const tr=document.getElementById('mic-transcript');if(tr)tr.textContent='';
  startListening();
}
function closeMic(){
  micActive=false;
  if(recognition&&recognizing){try{recognition.stop();}catch(e){}}
  recognizing=false;
  const ov=document.getElementById('mic-overlay');ov.setAttribute('hidden','');ov.style.display='none';
}

// ── Detection Controls ─────────────────────────────
function cycleDirection(){
  const dirs=['Move Left','Move Right','Stop','Move Forward'];
  const cur=document.getElementById('direction-text')?.textContent||'Move Forward';
  const next=dirs[(dirs.indexOf(cur)+1)%dirs.length];
  setDirection(next); showToast('↗ '+next);
}
function toggleDetAudio(btn){btn.classList.toggle('active-ctrl');showToast(btn.classList.contains('active-ctrl')?'🔊 Audio ON':'🔇 Audio OFF');}

// ── Navigation Instructions ────────────────────────
const instructions=['Turn right in 10 meters','Obstacle ahead – move left','Continue straight for 50 m','Cross pedestrian crossing','You have arrived!'];
let instrIdx=0;
function cycleInstruction(){
  instrIdx=(instrIdx+1)%instructions.length;
  const el=document.getElementById('nav-instruction');
  if(el){el.style.opacity='0';setTimeout(()=>{el.textContent=instructions[instrIdx];el.style.opacity='1';el.style.transition='opacity 0.3s';},150);}
  speak(instructions[instrIdx]);
}
setInterval(cycleInstruction,5000);

// ── Settings ───────────────────────────────────────
function changeSpeed(delta){speedIdx=Math.max(0,Math.min(speedLevels.length-1,speedIdx+delta));const el=document.getElementById('spd-display');if(el)el.textContent=speedLevels[speedIdx];showToast('🔊 Speed: '+speedLevels[speedIdx]);}
const sensLabels=['Low – fewer alerts','Medium – balanced alerts','High – maximum alerts'];
function changeSensitivity(val){const el=document.getElementById('sensitivity-desc');if(el)el.textContent=sensLabels[val-1];showToast('⚙ Sensitivity: '+sensLabels[val-1].split('–')[0].trim());}
const langNames={en:'English',es:'Español',fr:'Français',hi:'हिन्दी',ta:'தமிழ்'};
function changeLang(val){showToast('🌐 Language: '+(langNames[val]||val));if(recognition)recognition.lang=({en:'en-US',es:'es-ES',fr:'fr-FR',hi:'hi-IN',ta:'ta-IN'}[val]||'en-US');}
function handleToggle(cb,s){const l={voice:'Voice Guidance',alerts:'Alert Sounds',haptic:'Haptic Feedback'};showToast((cb.checked?'✓ ':'✕ ')+(l[s]||s)+(cb.checked?' enabled':' disabled'));}
function editContact(){
  const name=prompt('Emergency contact name:'),phone=prompt('Phone number:');
  if(name&&phone){const el=document.getElementById('emergency-contact-name');if(el)el.textContent=name+' · '+phone;showToast('✓ Contact saved');}
}

// ── SOS ────────────────────────────────────────────
let sosTimer=null,sosCount=5,sosRunning=false;
function triggerSOS(){
  if(sosRunning)return;sosRunning=true;sosCount=5;
  const ov=document.getElementById('sos-overlay'),cd=document.getElementById('sos-countdown');
  ov.removeAttribute('hidden');ov.style.display='flex';if(cd)cd.textContent=sosCount;
  speak('Emergency SOS activated. Counting down from 5.');
  sosTimer=setInterval(()=>{sosCount--;if(cd)cd.textContent=sosCount;
    if(sosCount<=0){clearInterval(sosTimer);sosRunning=false;ov.setAttribute('hidden','');ov.style.display='none';showToast('🆘 Emergency services contacted!');speak('Emergency services contacted.');}
  },1000);
}
function cancelSOS(){
  clearInterval(sosTimer);sosRunning=false;
  const ov=document.getElementById('sos-overlay');ov.setAttribute('hidden','');ov.style.display='none';
  showToast('✕ SOS cancelled');speak('SOS cancelled');
}

// ── Toast ──────────────────────────────────────────
let toastTimer=null;
function showToast(msg){
  const t=document.getElementById('toast');if(!t)return;
  if(toastTimer)clearTimeout(toastTimer);
  t.textContent=msg;t.style.display='block';t.setAttribute('aria-hidden','false');
  requestAnimationFrame(()=>t.classList.add('show'));
  toastTimer=setTimeout(()=>{t.classList.remove('show');setTimeout(()=>{t.style.display='none';t.setAttribute('aria-hidden','true');},350);},2500);
}

// ── Warning Banner Cycling (non-detection screens) ─
const warnings=[{text:'⚠ Stairs Ahead – Stop!',safe:false},{text:'⚠ Person Approaching',safe:false},{text:'⚠ Vehicle Nearby',safe:false},{text:'✓ Path Clear – Proceed',safe:true}];
let warnIdx=0;
function cycleWarning(){
  if(document.getElementById('screen-detection')?.classList.contains('active'))return;
  warnIdx=(warnIdx+1)%warnings.length;
  const b=document.getElementById('warn-banner'),tx=b?.querySelector('.warn-text');
  if(tx){b.style.opacity='0';setTimeout(()=>{tx.textContent=warnings[warnIdx].text;b.style.background=warnings[warnIdx].safe?'linear-gradient(135deg,rgba(0,180,80,.95),rgba(0,140,60,.9))':'linear-gradient(135deg,rgba(255,60,60,.95),rgba(200,20,20,.9))';b.style.opacity='1';b.style.transition='opacity 0.4s';},300);}
}
setInterval(cycleWarning,3500);

// ── Init ───────────────────────────────────────────
document.addEventListener('DOMContentLoaded',()=>{
  document.getElementById('arr-left')?.classList.add('active-arr');
  const ph=document.getElementById('camera-off-placeholder'),v=document.getElementById('camera-video');
  if(ph)ph.style.display='flex';if(v)v.style.display='none';
  if(!window.SpeechRecognition&&!window.webkitSpeechRecognition){
    const h=document.querySelector('.mic-hint');if(h)h.innerHTML='⚠ Use Chrome or Edge for voice commands.';
  }
});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){closeMic();cancelSOS();}});

/* =====================================================================
   NAVMANAGER – Real-Time Navigation
   Nominatim geocoding · OSRM pedestrian routing · Leaflet map
   Anti-backtrack: only advance steps that reduce distance to destination
   ===================================================================== */

const Nav = (() => {
  // ── State ──────────────────────────────────────────
  let map          = null;
  let userMarker   = null;
  let destMarker   = null;
  let routeLayer   = null;
  let gpsWatch     = null;
  let steps        = [];     // OSRM steps array
  let stepIdx      = 0;      // current step index
  let destLatLng   = null;   // {lat, lng}
  let destName     = '';
  let totalDistM   = 0;
  let lastInstruction = '';
  let suggTimer    = null;

  // ── Distance helper (Haversine, metres) ───────────
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat/2)**2 +
              Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  }

  // ── Format distance string ─────────────────────────
  function fmtDist(m) {
    return m >= 1000 ? `${(m/1000).toFixed(1)} km` : `${Math.round(m)} m`;
  }
  function fmtTime(s) {
    const m = Math.round(s / 60);
    return m < 1 ? '<1 min' : `${m} min`;
  }

  // ── Turn icon from OSRM maneuver ──────────────────
  function turnIcon(maneuver) {
    if (!maneuver) return '🔊';
    const t = (maneuver.modifier || '') + '|' + (maneuver.type || '');
    if (/left/.test(t))         return '↰';
    if (/right/.test(t))        return '↱';
    if (/u.turn/i.test(t))      return '↩';
    if (/arrive/i.test(t))      return '🏁';
    if (/depart/i.test(t))      return '🚶';
    return '↑';
  }

  // ── Build step instruction text ───────────────────
  function stepText(step) {
    const m = step.maneuver;
    const type = m?.type || '';
    const mod  = m?.modifier || '';
    const name = step.name || '';
    const dist = fmtDist(step.distance);

    if (type === 'arrive')  return `You have arrived at ${destName}`;
    if (type === 'depart')  return `Head ${mod || 'forward'}${name ? ' on ' + name : ''}`;
    if (type === 'turn')    return `Turn ${mod}${name ? ' onto ' + name : ''} in ${dist}`;
    if (type === 'continue')return `Continue straight${name ? ' on ' + name : ''} for ${dist}`;
    if (type === 'roundabout') return `At the roundabout, take exit ${m.exit || ''}`;
    return `${capitalise(type)} ${mod}${name ? ' on ' + name : ''} in ${dist}`;
  }

  // ── Update instruction card + voice ───────────────
  function setInstruction(step) {
    const text = stepText(step);
    const icon = turnIcon(step.maneuver);
    const dist = fmtDist(step.distance);

    document.getElementById('nav-instruction').textContent  = text;
    document.getElementById('nav-instr-sub').textContent    = `In ${dist}`;
    document.getElementById('nav-turn-icon').textContent    = icon;

    if (text !== lastInstruction) {
      lastInstruction = text;
      speak(text);
    }

    // Show/hide panels
    document.getElementById('nav-instr-card').style.display  = 'flex';
    document.getElementById('nav-steps-panel').style.display = 'block';
    document.getElementById('eta-bar').style.display         = 'flex';
    document.getElementById('reroute-btn').style.display     = 'inline-flex';
  }

  // ── Render steps list ─────────────────────────────
  function renderStepsList() {
    const ul = document.getElementById('nav-steps-list');
    if (!ul) return;
    ul.innerHTML = '';
    steps.slice(stepIdx, stepIdx + 5).forEach((s, i) => {
      const li = document.createElement('li');
      li.className = 'step-item' + (i === 0 ? ' step-current' : '');
      li.setAttribute('role', 'listitem');
      const risk = s.maneuver?.type === 'arrive' ? 'safe' : i === 0 ? 'medium' : 'safe';
      li.innerHTML = `
        <span class="step-num">${stepIdx + i + 1}</span>
        <span class="step-desc">${stepText(s)}</span>
        <span class="step-risk ${risk}">${i===0?'Now':fmtDist(s.distance)}</span>
      `;
      ul.appendChild(li);
    });
  }

  // ── Update ETA bar ────────────────────────────────
  function updateETA(userLat, userLon) {
    if (!destLatLng) return;
    const distLeft = haversine(userLat, userLon, destLatLng.lat, destLatLng.lng);
    const timeLeft = distLeft / 1.2; // ~1.2 m/s walking speed
    document.getElementById('eta-dist').textContent  = fmtDist(distLeft);
    document.getElementById('eta-time').textContent  = fmtTime(timeLeft);
    document.getElementById('eta-route').textContent = 'Walk';
    document.getElementById('nav-status-txt').textContent = `To: ${destName}`;
  }

  // ── Anti-backtrack step advancement ──────────────
  // Only advance to the next step if it brings us CLOSER to the destination
  // and we are within arrival radius of the step's endpoint.
  function advanceStep(userLat, userLon) {
    if (stepIdx >= steps.length - 1) return;
    const step = steps[stepIdx];
    if (!step.geometry?.coordinates?.length) return;

    // Endpoint of current step
    const coords = step.geometry.coordinates;            // [lon, lat]
    const endCoord = coords[coords.length - 1];
    const endLat = endCoord[1], endLon = endCoord[0];

    const distToStepEnd = haversine(userLat, userLon, endLat, endLon);
    const ARRIVAL_RADIUS = Math.max(15, step.distance * 0.2); // 20% of step distance or 15m

    if (distToStepEnd > ARRIVAL_RADIUS) return; // not close enough

    // Anti-backtrack check: the next step must not point back toward the origin
    // We check this by ensuring the next step's end is closer to destination than current
    const nextStep = steps[stepIdx + 1];
    if (nextStep?.geometry?.coordinates?.length) {
      const nextCoords = nextStep.geometry.coordinates;
      const nextEnd = nextCoords[nextCoords.length - 1];
      const distNextToDest = haversine(nextEnd[1], nextEnd[0], destLatLng.lat, destLatLng.lng);
      const distCurrToDest = haversine(endLat, endLon, destLatLng.lat, destLatLng.lng);
      // Only advance if next endpoint is closer to destination
      if (distNextToDest > distCurrToDest + 20) {
        // Next step goes backward — reroute instead
        rerouteNav();
        return;
      }
    }

    stepIdx++;
    setInstruction(steps[stepIdx]);
    renderStepsList();
  }

  // ── Init / reset Leaflet map ──────────────────────
  function initMap(lat, lon) {
    if (map) return; // already initialized
    map = L.map('leaflet-map', {
      center: [lat, lon],
      zoom: 18,
      zoomControl: false,
      attributionControl: false,
    });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 20,
    }).addTo(map);

    // User location marker
    const icon = L.divIcon({
      className: '',
      html: `<div style="
        width:20px;height:20px;border-radius:50%;
        background:#3399ff;border:3px solid #fff;
        box-shadow:0 0 12px rgba(0,150,255,0.8);
        position:relative;
      "><div style="
        position:absolute;top:-6px;left:-6px;right:-6px;bottom:-6px;
        border-radius:50%;border:2px solid rgba(0,150,255,0.4);
        animation:expandRing 2s ease-out infinite;
      "></div></div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
    userMarker = L.marker([lat, lon], { icon, zIndexOffset: 1000 }).addTo(map);
  }

  // ── Draw route polyline ───────────────────────────
  function drawRoute(geojsonCoords) {
    if (routeLayer) map.removeLayer(routeLayer);
    // Leaflet uses [lat, lng] order
    const latlngs = geojsonCoords.map(c => [c[1], c[0]]);
    routeLayer = L.polyline(latlngs, {
      color: '#00d4ff', weight: 5, opacity: 0.9,
      dashArray: '10, 6', lineCap: 'round',
    }).addTo(map);
    // Glow layer
    L.polyline(latlngs, {
      color: '#00d4ff', weight: 12, opacity: 0.15,
    }).addTo(map);
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
  }

  // ── Fetch route from OSRM ─────────────────────────
  async function fetchRoute(fromLat, fromLon, toLat, toLon) {
    const url = `https://router.project-osrm.org/route/v1/foot/` +
      `${fromLon},${fromLat};${toLon},${toLat}` +
      `?overview=full&geometries=geojson&steps=true&annotations=false`;
    setNavStatus('🗺 Calculating route…');
    try {
      const res  = await fetch(url);
      const data = await res.json();
      if (!data.routes?.length) throw new Error('No route found');
      const route = data.routes[0];
      totalDistM  = route.distance;
      const allSteps = route.legs.flatMap(l => l.steps);
      return { steps: allSteps, coords: route.geometry.coordinates };
    } catch(e) {
      showToast('⚠ Route not found. Check destination and try again.');
      setNavStatus('⚠ Route failed');
      return null;
    }
  }

  // ── GPS tracking ──────────────────────────────────
  function startGPS() {
    if (!navigator.geolocation) {
      showToast('⚠ Geolocation not supported');
      return;
    }
    gpsWatch = navigator.geolocation.watchPosition(
      pos => onPosition(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy),
      err => {
        console.warn('GPS err:', err);
        if (err.code === 1) showToast('⚠ Location permission denied');
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 10000 }
    );
  }

  function stopGPS() {
    if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }
  }

  function onPosition(lat, lon, acc) {
    if (userMarker) userMarker.setLatLng([lat, lon]);
    if (map) map.panTo([lat, lon], { animate: true, duration: 0.5 });
    updateETA(lat, lon);
    advanceStep(lat, lon);

    // Check arrival at destination
    if (destLatLng) {
      const distToDest = haversine(lat, lon, destLatLng.lat, destLatLng.lng);
      if (distToDest < 20) {
        onArrived();
        return;
      }
    }
  }

  function onArrived() {
    stopGPS();
    speak(`You have arrived at ${destName}`);
    showToast(`🏁 Arrived at ${destName}!`);
    setNavStatus('🏁 Arrived!');
    document.getElementById('nav-instruction').textContent = `You have arrived at ${destName}`;
    document.getElementById('nav-turn-icon').textContent   = '🏁';
    document.getElementById('eta-dist').textContent        = '0 m';
    document.getElementById('eta-time').textContent        = '—';
    document.getElementById('eta-route').textContent       = 'Done';
  }

  function setNavStatus(txt) {
    const el = document.getElementById('nav-status-txt');
    if (el) el.textContent = txt;
  }

  // ── Public: open destination modal ────────────────
  function openDestModal() {
    const modal = document.getElementById('dest-modal');
    modal.removeAttribute('hidden');
    modal.style.display = 'flex';
    const input = document.getElementById('dest-input');
    input.value = '';
    document.getElementById('dest-suggestions').innerHTML = '';
    setTimeout(() => input.focus(), 100);
  }

  // ── Public: close modal ───────────────────────────
  function closeDestModal() {
    const modal = document.getElementById('dest-modal');
    modal.setAttribute('hidden', '');
    modal.style.display = 'none';
  }

  // ── Nominatim geocoding with live suggestions ─────
  async function geocode(query) {
    if (query.length < 3) return [];
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=4&addressdetails=1`;
    const res  = await fetch(url, { headers: { Accept: 'application/json' } });
    return await res.json();
  }

  function setupSuggestions() {
    const input = document.getElementById('dest-input');
    if (!input) return;
    input.addEventListener('input', () => {
      clearTimeout(suggTimer);
      suggTimer = setTimeout(async () => {
        const results = await geocode(input.value);
        const box = document.getElementById('dest-suggestions');
        box.innerHTML = '';
        results.forEach(r => {
          const btn = document.createElement('button');
          btn.className = 'dest-suggestion';
          const name = r.namedetails?.name || r.display_name.split(',')[0];
          const addr = r.display_name;
          btn.innerHTML = `<strong>${name}</strong><small>${addr}</small>`;
          btn.onclick = () => {
            input.value = name;
            box.innerHTML = '';
            destLatLng = { lat: parseFloat(r.lat), lng: parseFloat(r.lon) };
            destName   = name;
          };
          box.appendChild(btn);
        });
      }, 350);
    });

    // Enter key starts nav
    input.addEventListener('keydown', e => { if (e.key === 'Enter') startNavFromModal(); });
  }

  // ── Public: start navigation from modal ───────────
  async function startNavFromModal() {
    const input = document.getElementById('dest-input');
    const query = input?.value?.trim();
    if (!query) { showToast('⚠ Please enter a destination'); return; }
    const btn = document.getElementById('dest-go-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Searching…'; }

    // If no suggestion was selected, geocode now
    if (!destLatLng) {
      const results = await geocode(query);
      if (!results.length) {
        showToast('⚠ Destination not found');
        if (btn) { btn.disabled = false; btn.innerHTML = '<span>▶</span> Start Navigation'; }
        return;
      }
      const r  = results[0];
      destLatLng = { lat: parseFloat(r.lat), lng: parseFloat(r.lon) };
      destName   = r.namedetails?.name || r.display_name.split(',')[0];
    }

    closeDestModal();
    if (btn) { btn.disabled = false; btn.innerHTML = '<span>▶</span> Start Navigation'; }
    beginNavigation();
  }

  async function beginNavigation() {
    setNavStatus('📍 Getting location…');
    navigator.geolocation.getCurrentPosition(async pos => {
      const fromLat = pos.coords.latitude;
      const fromLon = pos.coords.longitude;

      // Init map at user position
      initMap(fromLat, fromLon);

      // Destination marker
      if (destMarker) map.removeLayer(destMarker);
      const destIcon = L.divIcon({
        className: '',
        html: `<div style="
          width:28px;height:28px;border-radius:50% 50% 50% 0;
          background: linear-gradient(135deg,#00ff88,#00aaff);
          transform:rotate(-45deg);
          border:2px solid white;
          box-shadow:0 0 14px rgba(0,255,136,0.7);
        "></div>`,
        iconSize: [28, 28], iconAnchor: [14, 28],
      });
      destMarker = L.marker([destLatLng.lat, destLatLng.lng], { icon: destIcon })
        .addTo(map)
        .bindPopup(`<b>🏁 ${destName}</b>`);

      // Fetch OSRM route
      const route = await fetchRoute(fromLat, fromLon, destLatLng.lat, destLatLng.lng);
      if (!route) return;

      steps   = route.steps;
      stepIdx = 0;
      drawRoute(route.coords);
      setInstruction(steps[0]);
      renderStepsList();

      // Start GPS tracking
      startGPS();

      speak(`Route to ${destName} found. ${fmtDist(totalDistM)} ahead. ${stepText(steps[0])}`);
      showToast(`🗺 Navigating to ${destName}`);
      setNavStatus(`Navigating • ${fmtDist(totalDistM)}`);

    }, () => {
      showToast('⚠ Location permission denied');
      setNavStatus('⚠ Location unavailable');
    }, { enableHighAccuracy: true, timeout: 12000 });
  }

  // ── Public: reroute ───────────────────────────────
  function rerouteNav() {
    if (!destLatLng) return;
    stopGPS();
    speak('Recalculating route');
    showToast('↺ Recalculating…');
    navigator.geolocation.getCurrentPosition(async pos => {
      const fromLat = pos.coords.latitude;
      const fromLon = pos.coords.longitude;
      const route = await fetchRoute(fromLat, fromLon, destLatLng.lat, destLatLng.lng);
      if (!route) return;
      steps   = route.steps;
      stepIdx = 0;
      drawRoute(route.coords);
      setInstruction(steps[0]);
      renderStepsList();
      startGPS();
      speak(`Rerouted. ${stepText(steps[0])}`);
    }, null, { enableHighAccuracy: true });
  }

  // ── Public: stop navigation ───────────────────────
  function stopNav() {
    stopGPS();
    steps      = [];
    stepIdx    = 0;
    destLatLng = null;
    destName   = '';
    if (routeLayer && map) { map.removeLayer(routeLayer); routeLayer = null; }
    if (destMarker && map) { map.removeLayer(destMarker); destMarker = null; }
    document.getElementById('nav-instr-card').style.display  = 'none';
    document.getElementById('nav-steps-panel').style.display = 'none';
    document.getElementById('eta-bar').style.display         = 'none';
    document.getElementById('reroute-btn').style.display     = 'none';
    setNavStatus('Enter destination');
  }

  // ── Public: called when entering nav screen ───────
  function onNavScreenEnter() {
    // If map not yet initialised, show destination modal
    if (!destLatLng) {
      openDestModal();
      // Still init map at a default position so it's not blank
      navigator.geolocation.getCurrentPosition(pos => {
        initMap(pos.coords.latitude, pos.coords.longitude);
      }, () => {
        initMap(13.0827, 80.2707); // fallback: Chennai
      }, { timeout: 5000 });
    }
    // Leaflet needs a re-render when its container was hidden
    if (map) setTimeout(() => map.invalidateSize(), 200);
  }

  return { openDestModal, closeDestModal, startNavFromModal, rerouteNav, stopNav, onNavScreenEnter, setupSuggestions };
})();

// ── Nav screen hook: called from showScreen() in the original code
// showScreen already exists above and handles camera. We extend it here.
document.addEventListener('DOMContentLoaded', () => {
  // Intercept nav-btn clicks for navigation screen
  document.querySelectorAll('.nav-btn[data-screen="navigation"]').forEach(btn => {
    btn.addEventListener('click', () => { Nav.onNavScreenEnter(); }, true);
  });
}, { once: true });

// ── Global functions called from HTML ─────────────
function startNavFromModal()   { Nav.startNavFromModal(); }
function closeDestModal()      { Nav.closeDestModal(); }
function rerouteNav()          { Nav.rerouteNav(); }
function navRepeatInstruction() { speak(document.getElementById('nav-instruction')?.textContent||''); }

// ── Init suggestions on DOM ready ─────────────────
document.addEventListener('DOMContentLoaded', () => {
  Nav.setupSuggestions();
});

