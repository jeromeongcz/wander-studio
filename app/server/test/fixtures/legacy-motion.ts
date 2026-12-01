// Motion as projects saved or imported it before the Motion Editor existed (ME-15). The expected frame hashes beside this
// file were produced by the renderer at commit c60974a, so any change to how old motion draws is caught.
const walkSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 640">
  <rect width="360" height="640" fill="#172932"/><path d="M0 396L360 396L360 640L0 640Z" fill="#344c4f"/>
  <g id="placement" transform="translate(80 160)"><g id="walker">
    <g id="rightArm"><path d="M8 60Q25 64 26 94L20 135Q14 144 7 133L10 98L0 75Z" fill="#4c7780"/></g>
    <g id="rightThigh"><path d="M-7 142Q10 133 20 145L16 197L-5 199Z" fill="#365858"/>
      <g id="rightShin"><path d="M-6 192L15 193L12 238L-2 238Z" fill="#4b6866"/>
        <g id="rightFoot"><path d="M-2 232L12 233Q18 238 25 237Q34 244 22 244L-4 244Z" fill="#171c21"/></g>
      </g>
    </g>
    <g id="leftThigh"><path d="M-13 142Q0 133 13 143L10 196L-9 197Z" fill="#62847b"/>
      <g id="leftShin"><path d="M-9 192L10 193L7 238L-5 238Z" fill="#78958a"/>
        <g id="leftFoot"><path d="M-5 232L7 233Q15 238 24 237Q34 244 22 244L-7 244Z" fill="#283137"/></g>
      </g>
    </g>
    <path d="M-20 61Q-6 49 13 57Q26 79 17 103L16 145Q0 152-21 144L-16 110Q-27 84-20 61Z" fill="#b78156"/>
    <path d="M-19 65Q-6 68 12 61L8 135L-13 143Z" fill="#cba276"/>
    <path d="M-7 53L-5 41L12 39L15 54Z" fill="#b18160"/>
    <path d="M-12 22Q-6 5 11 11Q22 16 20 30L29 38L23 41L19 51Q9 56-4 50Q-13 44-12 22Z" fill="#d4a278"/>
    <path d="M-14 22Q-7 5 10 8Q23 12 22 24Q14 20 6 26L-4 34L-12 38Z" fill="#27252b"/>
    <path d="M14 30L19 29L18 32Z" fill="#282c34"/>
    <g id="leftArm"><path d="M-19 60Q-4 57 1 71L-5 101L-7 128Q1 136-6 144Q-15 149-20 136L-21 104Q-26 82-19 60Z" fill="#d49b70"/></g>
  </g></g>
</svg>`;
const walk = {root:'walker',left:{upper:'leftThigh',lower:'leftShin',foot:'leftFoot',hip:[0,150],thigh:45,shin:42},
  right:{upper:'rightThigh',lower:'rightShin',foot:'rightFoot',hip:[4,150],thigh:45,shin:42},
  groundY:230,start:.2,steps:4,stepSeconds:.55,stepLength:24,lift:11,bob:2,
  leftArm:{group:'leftArm',pivot:[-13,68]},rightArm:{group:'rightArm',pivot:[10,70]},armSwing:13};

const shapes = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><g id="sky"><rect width="400" height="300" fill="#99ccff"/></g><g id="hills"><path id="hill" d="M0 300 Q200 200 400 300 L400 400 L0 400 Z" fill="#55aa55" stroke="#224422"/></g><g id="actor" transform="translate(10 5)" opacity="0.9"><g id="upper"><path d="M100 300h20v60h-20z" fill="#cc4444"/><g id="lower"><path d="M105 355h10v50h-10z" fill="#aa2222"/></g></g></g><g id="grass"><path d="M0 500h400v100H0z" fill="#44bb44"/></g><g id="eyes"><circle cx="110" cy="290" r="4"/></g></svg>';
const keys = (a: unknown, b: unknown, c: unknown) => [{ time: 0, value: a }, { time: 1.3, value: b, ease: 'easeIn' }, { time: 2.1, value: c, ease: 'easeOut' }, { time: 3, value: a, ease: 'smooth' }, { time: 4, value: c }, { time: 5, value: b, ease: 'step' }];

export const LEGACY_CASES: Record<string, { svg: string; motion: Record<string, unknown> }> = {
  walk: { svg: walkSvg, motion: { duration: 2.6, walk } },
  tracks: { svg: shapes, motion: { duration: 5, tracks: [
    { target: 'actor', property: 'translate', keys: keys([0, 0], [33.337, -12.5], [-7, 40]) },
    { target: 'actor', property: 'rotate', pivot: [110, 330], keys: keys(0, 33.3, -12) },
    { target: 'upper', property: 'scale', pivot: [110, 300], keys: keys([1, 1], [1.37, 0.81], [0.5, 2]) },
    { target: 'actor', property: 'opacity', keys: keys(1, 0.33, 0) },
    { target: 'hill', property: 'path', keys: keys('M0 300 Q200 200 400 300 L400 400 L0 400 Z', 'M0 310 Q180 150 400 280 L400 400 L0 400 Z', 'M0 290 Q220 250 400 320 L400 400 L0 400 Z') },
    { target: 'hill', property: 'fill', keys: keys('#55aa55', '#112233', '#ffeedd') },
    { target: 'hill', property: 'stroke', keys: keys('#224422', '#ff0000', '#00ff00') },
    { target: 'eyes', property: 'visibility', keys: [{ time: 0, value: 'visible' }, { time: 2, value: 'hidden' }, { time: 5, value: 'visible' }] },
  ] } },
  solved: { svg: shapes.replace(' transform="translate(10 5)"', ''), motion: { duration: 4,
    ik: [{ upperGroup: 'upper', lowerGroup: 'lower', origin: [110, 300], upperLength: 55, lowerLength: 50, bend: 'clockwise', keys: [{ time: 0, target: [120, 400] }, { time: 2, target: [160, 370], ease: 'smooth' }, { time: 4, target: [120, 400] }] }],
    cycles: [{ target: 'sky', property: 'opacity', from: 1, to: 0.6, period: 1.5, ease: 'smooth' }],
    camera: { parallax: { shot: 'handheld', seed: 3, layers: [{ target: 'hills', depth: 'middle' }, { target: 'grass', depth: 'foreground' }] } } } },
};
