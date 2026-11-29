// The forest acceptance scene (V3-E2E-01): layered artwork, rig and motion spec for a 10-second walk through a forest.
// Everything here is plain data and code (no AI, no random), so the same scene is produced every time. The artwork is
// original and simple on purpose: the point is the motion engine, not the drawing.
export const W = 360, H = 640, DURATION = 10;

const tree = (x, y, s, trunk, leaf) => `<path d="M${x - 5 * s} ${y}h${10 * s}v${-70 * s}h${-10 * s}z" fill="${trunk}"/><circle cx="${x}" cy="${y - 85 * s}" r="${34 * s}" fill="${leaf}"/><circle cx="${x - 22 * s}" cy="${y - 68 * s}" r="${24 * s}" fill="${leaf}"/><circle cx="${x + 22 * s}" cy="${y - 68 * s}" r="${24 * s}" fill="${leaf}"/>`;
const tuft = (x, y, h, c) => `<path d="M${x} ${y}l-6 ${-h}l8 ${h * 0.6}l2 ${-h * 1.1}l4 ${h * 1.1}l8 ${-h * 0.8}l-4 ${h}z" fill="${c}"/>`;
const leaf = (x, y, c) => `<path d="M${x} ${y}q6 -8 12 0q-6 8 -12 0z" fill="${c}"/>`;
const bird = (x, y, flip) => `<path d="M${x} ${y}q${flip ? -7 : 7} -9 ${flip ? -14 : 14} 0q${flip ? 7 : -7} -3 ${flip ? 14 : -14} 0z" fill="#2b2b33"/>`;

export function forestSvg() {
  // falling leaves: five rows of a repeating pattern, 160 px tall each, so sliding one tile at a time never shows a gap
  let leaves = '';
  for (let r = -1; r < 4; r++) for (const [dx, dy, c] of [[40, 20, '#c97b2a'], [120, 70, '#a8452a'], [210, 35, '#d9a032'], [290, 110, '#b85c2a'], [75, 125, '#d9a032'], [250, 150, '#a8452a']]) leaves += leaf(dx, r * 160 + dy, c);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
<defs><linearGradient id="skyg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fb5d6"/><stop offset="1" stop-color="#e9d9a8"/></linearGradient></defs>
<g id="sky"><rect width="${W}" height="330" fill="url(#skyg)"/><circle cx="290" cy="110" r="30" fill="#fff3b8"/><g id="clouds"><path d="M30 80q20-26 46-8q22-18 40 6q22 0 20 18H22q-6-14 8-16z" fill="#ffffff" opacity="0.9"/><path d="M190 150q18-22 40-6q20-14 34 6q18 0 16 14H182q-4-10 8-14z" fill="#ffffff" opacity="0.85"/></g></g>
<g id="birdA">${bird(60, 120, false)}</g><g id="birdA_m">${bird(60, 120, true)}</g>
<g id="birdB">${bird(200, 70, false)}</g><g id="birdB_m">${bird(200, 70, true)}</g>
<g id="hills"><path d="M0 330q70-70 150-30q80-60 210 0v150H0z" fill="#6c9a6a"/><path d="M0 360q100-50 200-10q90-40 160 0v120H0z" fill="#58875a"/></g>
<g id="trees_far">${tree(40, 400, 0.7, '#4a3a2a', '#3f7a4a')}${tree(130, 395, 0.6, '#4a3a2a', '#4b8650')}${tree(250, 402, 0.75, '#4a3a2a', '#3f7a4a')}${tree(330, 398, 0.65, '#4a3a2a', '#4b8650')}</g>
<g id="river"><rect y="432" width="${W}" height="52" fill="#4a8fb0"/><path d="M0 446h60M90 458h70M200 444h60M290 462h70M30 472h80M180 474h90" stroke="#a9d4e6" stroke-width="2" stroke-linecap="round" fill="none"/></g>
<g id="river_reflection"><path d="M64 440h26v38h-26z" fill="#1d2338" opacity="0.35"/></g>
<g id="ground"><rect y="484" width="${W}" height="${H - 484}" fill="#5e8a45"/><rect y="560" width="${W}" height="${H - 560}" fill="#4f7a3a"/></g>
<g id="trees_near"><g id="oak1">${tree(24, 520, 1.5, '#5a4030', '#2f6a3a')}</g><g id="oak2">${tree(338, 520, 1.7, '#5a4030', '#2f6a3a')}</g></g>
<g id="shadow"><ellipse cx="0" cy="0" rx="26" ry="6" fill="#16240f" opacity="0.5"/></g>
<g id="footprint1"><ellipse cx="0" cy="0" rx="8" ry="3.5" fill="#3a2a18" opacity="0.8"/></g><g id="footprint2"><ellipse cx="0" cy="0" rx="8" ry="3.5" fill="#3a2a18" opacity="0.8"/></g>
<g id="footprint3"><ellipse cx="0" cy="0" rx="8" ry="3.5" fill="#3a2a18" opacity="0.8"/></g><g id="footprint4"><ellipse cx="0" cy="0" rx="8" ry="3.5" fill="#3a2a18" opacity="0.8"/></g>
<g id="dust"><circle cx="0" cy="0" r="9" fill="#d8c8a0" opacity="0.7"/></g>
<g id="placement" transform="translate(70 250)"><g id="walker">
  <g id="cape"><path d="M-16 62Q-34 100 -28 150L-12 146Q-8 104 -6 66z" fill="#c33"/></g>
  <g id="leftThigh"><path d="M-13 142L13 143L10 196L-9 197Z" fill="#3b4a6a"/><g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#46567a"/><g id="leftFoot"><path d="M-5 232L24 237L22 244L-7 244Z" fill="#2a2018"/></g></g></g>
  <g id="rightThigh"><path d="M-7 142L20 145L16 197L-5 199Z" fill="#33415f"/><g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#3d4b6e"/><g id="rightFoot"><path d="M-2 232L25 237L22 244L-4 244Z" fill="#241a12"/></g></g></g>
  <g id="pelvis"><path d="M-14 120h30v24h-30z" fill="#4a3a28"/></g>
  <g id="torso"><path d="M-20 58Q-6 48 14 56Q28 80 18 122L-16 124Q-26 88 -20 58Z" fill="#8a5a3a"/><path d="M-19 64Q-6 68 12 61L10 118L-14 120Z" fill="#a8764c"/></g>
  <g id="leftArm"><path d="M-19 60Q-4 57 1 71L-5 101L-7 128Q1 136 -6 144Q-15 149 -20 136L-21 104Q-26 82 -19 60Z" fill="#a8764c"/></g>
  <g id="rightArm"><path d="M8 60Q25 64 26 94L20 130Q14 140 7 130L10 98L0 75Z" fill="#a8764c"/><g id="lantern"><path d="M16 128h14v18H16z" fill="#7a5a2a"/><g id="glow"><circle cx="23" cy="137" r="16" fill="#ffd36a" opacity="0.55"/></g></g></g>
  <g id="head"><path d="M-12 22Q-6 5 11 11Q22 16 20 30L29 38L23 41L19 51Q9 56 -4 50Q-13 44 -12 22Z" fill="#e2b48a"/>
    <g id="hair"><path d="M-14 22Q-7 3 10 7Q23 12 22 24Q14 20 6 26L-4 30L-12 38Q-18 32 -14 22Z" fill="#2b2128"/><path d="M-12 30Q-24 44 -20 66L-12 60Q-12 46 -8 36z" fill="#2b2128"/></g>
    <g id="eyes"><path d="M8 28h4v3h-4zM15 29h4v3h-4z" fill="#ffffff"/><g id="pupils"><path d="M10 28h2v3h-2zM17 29h2v3h-2z" fill="#1d1d24"/></g></g>
    <g id="faceNeutral"><path d="M12 42h8v2h-8z" fill="#7a3a30"/></g>
    <g id="faceSurprised"><circle cx="17" cy="43" r="3" fill="#7a3a30"/><path d="M7 24h6M14 25h6" stroke="#2b2128" stroke-width="1.5"/></g>
    <g id="faceHappy"><path d="M11 41q6 6 11 0" stroke="#7a3a30" stroke-width="2" fill="none"/></g>
  </g>
</g></g>
<g id="leaves">${leaves}</g>
<g id="fg"><g id="grass_a">${tuft(40, 625, 26, '#3f6e2e')}${tuft(70, 630, 20, '#4a7e36')}</g><g id="grass_b">${tuft(250, 628, 24, '#3f6e2e')}${tuft(300, 632, 28, '#4a7e36')}</g><g id="grass_c">${tuft(190, 626, 22, '#386428')}${tuft(215, 632, 26, '#468034')}</g><g id="rock"><ellipse cx="320" cy="628" rx="22" ry="10" fill="#7d7a76"/></g></g>
<g id="shade"><rect width="${W}" height="${H}" fill="#1b2442"/></g>
</svg>`;
}

// What the rig is: pivots follow the walk (knee = hip + thigh, ankle = hip + thigh + shin); angle limits keep poses human.
export const WALK = {
  root: 'walker',
  left: { upper: 'leftThigh', lower: 'leftShin', foot: 'leftFoot', hip: [0, 150], thigh: 45, shin: 42 },
  right: { upper: 'rightThigh', lower: 'rightShin', foot: 'rightFoot', hip: [4, 150], thigh: 45, shin: 42 },
  groundY: 230, start: 0.6, steps: 4, stepSeconds: 2.3, stepLength: 56, lift: 10, bob: 2, leftArm: { group: 'leftArm', pivot: [-13, 68] }, armSwing: 12,
};
export const RIG = { joints: [
  { id: 'hip', target: 'pelvis', pivot: [0, 130] },
  { id: 'leftHip', target: 'leftThigh', pivot: [0, 150] }, { id: 'leftKnee', target: 'leftShin', pivot: [0, 195], parent: 'leftHip' }, { id: 'leftFoot', target: 'leftFoot', pivot: [0, 237], parent: 'leftKnee' },
  { id: 'rightHip', target: 'rightThigh', pivot: [4, 150] }, { id: 'rightKnee', target: 'rightShin', pivot: [4, 195], parent: 'rightHip' }, { id: 'rightFoot', target: 'rightFoot', pivot: [4, 237], parent: 'rightKnee' },
  { id: 'torso', target: 'torso', pivot: [0, 125] },
  { id: 'rightShoulder', target: 'rightArm', pivot: [14, 66], min: -150, max: 20 },
  { id: 'neck', target: 'head', pivot: [4, 54], min: -25, max: 25 },
] };

/** Everything the scene does that is a spec (compiled by readMotion at import). Physics and contact effects are edits applied afterwards. */
export const MOTION_SPEC = {
  duration: DURATION,
  walk: WALK,
  character: {
    breathing: { target: 'torso', pivot: [0, 125], amount: 0.012, period: 3.3 },
    blink: { target: 'eyes', pivot: [15, 30], interval: 3.2, seed: 11 },
    eyes: { target: 'pupils', max: 2, look: [{ time: 2, x: 2, y: 0 }, { time: 4.5, x: -1, y: 1 }, { time: 7, x: 2, y: 0 }] },
    idle: { target: 'torso', pivot: [0, 125], degrees: 1.4, shift: 0, period: 3.3, seed: 3, head: { target: 'head', pivot: [4, 54], degrees: 2 } },
    gestures: [{ target: 'rightArm', pivot: [14, 66], start: 3.2, end: 5.2, value: -55, in: 0.5, out: 0.6 }],
    expressions: { groups: { neutral: 'faceNeutral', surprised: 'faceSurprised', happy: 'faceHappy' }, cues: [{ time: 4.0, expression: 'surprised' }, { time: 6.4, expression: 'happy' }] },
  },
  environment: {
    wind: { strength: 0.7, direction: 1 },
    effects: [
      { kind: 'sway', target: 'oak1', pivot: [24, 520], degrees: 2.2, seed: 21 }, { kind: 'sway', target: 'oak2', pivot: [338, 520], degrees: 2.6, seed: 22 },
      { kind: 'sway', target: 'grass_a', pivot: [55, 632], degrees: 5, seed: 23 }, { kind: 'sway', target: 'grass_b', pivot: [275, 632], degrees: 6, seed: 24 },
      { kind: 'water', target: 'river', flow: 7, ripple: 0.03, pivot: [180, 432], seed: 25 },
      { kind: 'clouds', target: 'clouds', travel: 30, seed: 26 },
      { kind: 'glow', target: 'glow', flicker: 0.3, seed: 27 },
      { kind: 'fall', target: 'leaves', tile: 160, period: 3.3 },
      { kind: 'creature', target: 'birdA', mirror: 'birdA_m', path: [[0, 0], [120, -26], [210, -8]], gait: 'fly', bob: 5, period: 10, seed: 28 },
      { kind: 'creature', target: 'birdB', mirror: 'birdB_m', path: [[0, 0], [-90, 20], [-170, 4]], gait: 'fly', bob: 4, period: 10, seed: 29 },
      { kind: 'daylight', target: 'shade', opacity: [0, 0.35] },
    ],
  },
  camera: { parallax: { layers: [{ target: 'sky', depth: 'background' }, { target: 'hills', depth: 0.3 }, { target: 'trees_far', depth: 0.45 }, { target: 'trees_near', depth: 0.8 }, { target: 'fg', depth: 'foreground' }], travel: 0.09, direction: 'left_to_right' } },
};
