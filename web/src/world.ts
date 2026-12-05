// The hero world: a glass escrow under a chrome keyring with three machined keys (borrower, lender agent, oracle committee),
// on a glossy porcelain floor. ~6.6k GPU particles act out the recorded run: HBAR (graphite) and USDC (blue) move between
// the borrower, the lenders' allowances, the escrow and the liquidator. Phases are driven by time (hero) or by scroll (story).
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { Reflector } from "three/addons/objects/Reflector.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import run from "./data/run.json";

const L1 = run.loans[0];
const seizedHbar = +(L1.events.map((e) => e.text.match(/^keeper received ([\d.]+) HBAR/)).find(Boolean)?.[1] ?? 0);
const SEIZED = seizedHbar / L1.collateralHbar || 0.5; // share of the collateral the keeper took in the recorded run

export type Phase = "approve" | "open" | "wick" | "crash" | "settle" | "exit";
type State = "start" | "open" | "seized" | "settled" | "exit";
const TO: Record<Phase, State> = { approve: "start", open: "open", wick: "open", crash: "seized", settle: "settled", exit: "exit" };

const C = {
  borrower: new THREE.Color("#ff5a1f"), lender: new THREE.Color("#1f6bff"), oracle: new THREE.Color("#7b2bff"),
  hold: new THREE.Color("#00a676"), seize: new THREE.Color("#e5133a"), hbar: new THREE.Color("#1a1d27"), usdcDim: new THREE.Color("#8fb3ff"),
};
const A = {
  borrower: new THREE.Vector3(-3.5, 0, 0.7), liquidator: new THREE.Vector3(2.3, 0, -2.4),
  lenders: [new THREE.Vector3(3.0, 0, -0.6), new THREE.Vector3(3.7, 0, 0.7), new THREE.Vector3(2.9, 0, 1.9)],
  escrow: new THREE.Vector3(0, 0, 0),
};
const NH = 4200, NU = 2400, N = NH + NU;

export function createWorld(canvas: HTMLCanvasElement, labelRoot: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  let dpr = Math.min(devicePixelRatio, 1.5);
  renderer.setPixelRatio(dpr);
  renderer.toneMapping = THREE.NeutralToneMapping; // keeps the porcelain whites white, unlike ACES
  renderer.toneMappingExposure = 1.0;
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
  scene.fog = new THREE.Fog("#eef2f9", 16, 36);
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);

  // studio sky: porcelain gradient with slow light bands sweeping across (custom shader)
  const sky = new THREE.Mesh(new THREE.SphereGeometry(50, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { uTime: { value: 0 } },
    vertexShader: `varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: `varying vec3 vP; uniform float uTime;
      void main(){ float h = vP.y * .5 + .5; vec3 top = vec3(.99,.993,1.), hor = vec3(.935,.95,.977);
        vec3 c = mix(hor, top, smoothstep(.5,.95,h));
        float band = smoothstep(.0,.9, sin(vP.x*3.1 + vP.y*1.7 - uTime*.12)) * smoothstep(.45,.7,h) * .035;
        c += band; c += vec3(.48,.17,1.) * .05 * smoothstep(.6,1.,vP.x) * smoothstep(.4,.8,h);
        gl_FragColor = vec4(c,1.); }`,
  }));
  scene.add(sky);

  // glossy porcelain floor: a mirror under a translucent engraved lacquer layer with signal ripples
  const mirror = new Reflector(new THREE.PlaneGeometry(60, 60), { textureWidth: 1024, textureHeight: 1024, color: new THREE.Color("#b9c0cf") });
  mirror.rotation.x = -Math.PI / 2;
  scene.add(mirror);
  const floorU = { uTime: { value: 0 }, uPulse: { value: -10 }, uPulseCol: { value: C.lender.clone() }, uWick: { value: 0 } };
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, uniforms: floorU,
    vertexShader: `varying vec2 vW; void main(){ vec4 w = modelMatrix * vec4(position,1.); vW = w.xz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `varying vec2 vW; uniform float uTime, uPulse, uWick; uniform vec3 uPulseCol;
      void main(){ float r = length(vW);
        float a = mix(.74, 1., smoothstep(2.,20.,r));
        vec3 c = mix(vec3(.985,.99,1.), vec3(.935,.95,.977), smoothstep(6.,24.,r));
        float rings = smoothstep(.03,.0,abs(fract(r*1.6)-.5)-.47) * smoothstep(7.,1.6,r) * .10;
        c -= rings;
        float age = uTime - uPulse; float front = age * 2.6;
        float p = smoothstep(.35,.0,abs(r-front)) * exp(-age*.55) * step(0.,age);
        c = mix(c, uPulseCol, p*.75);
        float ang = atan(vW.y, vW.x);
        float wick = uWick * smoothstep(.25,.0,abs(r-2.4)) * step(.5, fract(sin(floor(ang*9.+uTime*14.)*43.7)*91.)) ;
        c = mix(c, vec3(.9,.07,.23), wick*.8);
        gl_FragColor = vec4(c, a); }`,
  }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 0.004;
  scene.add(floor);

  const chrome = new THREE.MeshPhysicalMaterial({ color: "#f2f4f8", metalness: 1, roughness: 0.12, clearcoat: 1 });
  const satin = new THREE.MeshPhysicalMaterial({ color: "#dfe3ec", metalness: 0.9, roughness: 0.32 });

  // escrow: a glass case on a machined base, with a lid ring that becomes the exit timer
  const escrow = new THREE.Group();
  const glass = new THREE.Mesh(new RoundedBoxGeometry(1.8, 1.5, 1.8, 6, 0.2), new THREE.MeshPhysicalMaterial({
    color: "#ffffff", metalness: 0, roughness: 0.04, transmission: 1, thickness: 0.6, ior: 1.42,
    attenuationColor: new THREE.Color("#e7dcff"), attenuationDistance: 3, clearcoat: 1, specularIntensity: 1,
  }));
  glass.position.y = 0.95;
  const base = new THREE.Mesh(new THREE.CylinderGeometry(1.45, 1.55, 0.18, 96), satin);
  base.position.y = 0.09;
  const baseRing = new THREE.Mesh(new THREE.TorusGeometry(1.5, 0.025, 12, 128), new THREE.MeshPhysicalMaterial({ color: "#7b2bff", emissive: "#7b2bff", emissiveIntensity: 0.6, metalness: 0.6, roughness: 0.3 }));
  baseRing.rotation.x = Math.PI / 2; baseRing.position.y = 0.19;
  const timerU = { uP: { value: 0 }, uCol: { value: C.borrower.clone() } };
  const timer = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.68, 128, 1), new THREE.ShaderMaterial({
    transparent: true, uniforms: timerU, side: THREE.DoubleSide,
    vertexShader: `varying vec2 vU; void main(){ vU = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: `varying vec2 vU; uniform float uP; uniform vec3 uCol;
      void main(){ float a = atan(vU.x, vU.y) / 6.2831853 + .5; float on = step(a, uP);
        float tick = step(.92, fract(a*60.));
        vec3 c = mix(vec3(.82,.85,.9), uCol * 2.2, on); c = mix(c, vec3(.5,.55,.65), tick*(1.-on)*.6);
        gl_FragColor = vec4(c, .95); }`,
  }));
  timer.rotation.x = -Math.PI / 2; timer.position.y = 1.72;
  escrow.add(glass, base, baseRing, timer);
  scene.add(escrow);

  // pedestals for the parties
  const lathe = new THREE.LatheGeometry([[0, 0], [0.78, 0], [0.82, 0.04], [0.8, 0.12], [0.7, 0.16], [0.66, 0.2], [0, 0.2]].map(([x, y]) => new THREE.Vector2(x, y)), 72);
  function pedestal(at: THREE.Vector3, col: THREE.Color, scale = 1) {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(lathe, satin));
    const r = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.022, 10, 96), new THREE.MeshPhysicalMaterial({ color: col, emissive: col, emissiveIntensity: 0.8, metalness: 0.5, roughness: 0.3 }));
    r.rotation.x = Math.PI / 2; r.position.y = 0.17;
    g.add(r);
    g.position.copy(at); g.scale.setScalar(scale);
    scene.add(g);
    return r.material as THREE.MeshPhysicalMaterial;
  }
  pedestal(A.borrower, C.borrower, 1.1);
  const lenderRings = A.lenders.map((p) => pedestal(p, C.lender, 0.75));
  pedestal(A.liquidator, C.seize, 0.8);

  // keyring + three machined keys
  const ring = new THREE.Group();
  ring.position.set(0, 3.55, 0);
  ring.scale.setScalar(1.3);
  const torus = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.04, 20, 120), chrome);
  const torus2 = torus.clone(); torus2.position.z = 0.05; torus2.rotation.z = 0.4;
  ring.add(torus, torus2);
  scene.add(ring);

  function keyGeometry(seed: number) {
    const bow = new THREE.Shape(); bow.absarc(0, 0, 0.24, 0, Math.PI * 2, false);
    const hole = new THREE.Path(); hole.absarc(0, 0.07, 0.07, 0, Math.PI * 2, true); bow.holes.push(hole);
    const blade = new THREE.Shape();
    const w = 0.07, L = 1.0;
    blade.moveTo(-w, -0.18); blade.lineTo(-w, -L);
    blade.lineTo(0.02, -L - 0.06);
    for (let i = 0; i < 6; i++) { // bitting cuts on one edge, different per key
      const y0 = -L + 0.04 + i * 0.12, d = 0.05 + ((seed * (i + 2) * 37) % 7) * 0.018;
      blade.lineTo(w + d, y0); blade.lineTo(w + d, y0 + 0.05); blade.lineTo(w, y0 + 0.09);
    }
    blade.lineTo(w, -0.18); blade.lineTo(-w, -0.18);
    const opts = { depth: 0.05, bevelEnabled: true, bevelSize: 0.012, bevelThickness: 0.012, bevelSegments: 3, curveSegments: 48 };
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.ExtrudeGeometry(bow, opts)), new THREE.Mesh(new THREE.ExtrudeGeometry(blade, opts)));
    return g;
  }
  type Key = { pivot: THREE.Group; body: THREE.Group; mat: THREE.MeshPhysicalMaterial; col: THREE.Color; turn: number; turnTo: number; glow: number; swing: number; v: number; dim: number; dimTo: number };
  const keyDefs = [{ col: C.borrower, ang: -0.75 }, { col: C.lender, ang: 0 }, { col: C.oracle, ang: 0.75 }];
  const keys: Key[] = keyDefs.map((d, i) => {
    const mat = new THREE.MeshPhysicalMaterial({ color: d.col, metalness: 0.75, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08, emissive: d.col, emissiveIntensity: 0 });
    const pivot = new THREE.Group();
    pivot.position.set(Math.sin(d.ang) * 0.5, -Math.cos(d.ang) * 0.5, 0.02);
    const body = keyGeometry(i + 3);
    body.traverse((o) => { if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).material = mat; });
    body.position.y = -0.22;
    pivot.add(body);
    ring.add(pivot);
    return { pivot, body, mat, col: d.col.clone(), turn: 0, turnTo: 0, glow: 0, swing: (i - 1) * 0.3, v: 0, dim: 0, dimTo: 0 };
  });
  // the committee key carries three gems: one per oracle; they light hold (green) or liquidate (red)
  const gems = [-0.13, 0, 0.13].map((x) => {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.035, 16, 12), new THREE.MeshPhysicalMaterial({ color: "#c9cfdb", emissive: "#000000", emissiveIntensity: 3, metalness: 0.2, roughness: 0.1 }));
    m.position.set(x, -0.17, 0.075);
    keys[2].body.add(m);
    return m.material as THREE.MeshPhysicalMaterial;
  });

  // particles
  const geo = new THREE.BufferGeometry();
  const aFrom = new Float32Array(N * 3), aTo = new Float32Array(N * 3), cFrom = new Float32Array(N * 3), cTo = new Float32Array(N * 3);
  const eFrom = new Float32Array(N), eTo = new Float32Array(N), seed = new Float32Array(N * 4);
  const rnd = mulberry(7);
  for (let i = 0; i < N * 4; i++) seed[i] = rnd();
  geo.setAttribute("position", new THREE.BufferAttribute(aTo, 3));
  geo.setAttribute("aFrom", new THREE.BufferAttribute(aFrom, 3));
  geo.setAttribute("cFrom", new THREE.BufferAttribute(cFrom, 3));
  geo.setAttribute("cTo", new THREE.BufferAttribute(cTo, 3));
  geo.setAttribute("eFrom", new THREE.BufferAttribute(eFrom, 1));
  geo.setAttribute("eTo", new THREE.BufferAttribute(eTo, 1));
  geo.setAttribute("aSeed", new THREE.BufferAttribute(seed, 4));
  const pU = { uT: { value: 1 }, uTime: { value: 0 }, uJitter: { value: 0 }, uScale: { value: 1 } };
  const points = new THREE.Points(geo, new THREE.ShaderMaterial({
    uniforms: pU,
    vertexShader: `attribute vec3 aFrom, cFrom, cTo; attribute float eFrom, eTo; attribute vec4 aSeed;
      uniform float uT, uTime, uJitter, uScale; varying vec3 vC; varying float vS;
      vec3 swirl(vec3 p, float on){ float a = uTime * (.35 + aSeed.z*.5) * on; float c = cos(a), s = sin(a);
        p.xz = mat2(c,-s,s,c) * p.xz; p.y += sin(uTime*1.3 + aSeed.w*20.) * .05 * on; return p; }
      void main(){
        float t = clamp(uT * 1.7 - aSeed.x * .7, 0., 1.); t = t*t*(3.-2.*t);
        vec3 a = swirl(aFrom, eFrom), b = swirl(position, eTo);
        vec3 p = mix(a, b, t);
        float lift = sin(3.14159 * t) * (1.1 + aSeed.y * 1.4) * step(.001, distance(aFrom, position));
        p.y += lift;
        p += (vec3(aSeed.y, aSeed.z, aSeed.w) - .5) * uJitter * .22 * sin(uTime*40. + aSeed.x*90.);
        vC = mix(cFrom, cTo, t);
        vec4 mv = modelViewMatrix * vec4(p, 1.);
        vS = .55 + aSeed.w * .7;
        gl_PointSize = vS * 26. * uScale / -mv.z;
        gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying vec3 vC; varying float vS;
      void main(){ vec2 q = gl_PointCoord * 2. - 1.; float r = dot(q,q); if (r > 1.) discard;
        vec3 n = vec3(q.x, -q.y, sqrt(1. - r)); float l = .45 + .55 * max(dot(n, normalize(vec3(-.4,.7,.6))), 0.);
        float spec = pow(max(dot(reflect(-normalize(vec3(-.4,.7,.6)), n), vec3(0,0,1)), 0.), 18.);
        gl_FragColor = vec4(vC * l + spec * .55, 1.); }`,
  }));
  points.frustumCulled = false;
  scene.add(points);

  const tmp = new THREE.Vector3();
  function pile(at: THREE.Vector3, i: number, r: number, h: number) {
    const s = seed.subarray(i * 4, i * 4 + 4);
    const ang = s[1] * Math.PI * 2, rad = Math.sqrt(s[2]) * r;
    return tmp.set(at.x + Math.cos(ang) * rad, 0.24 + s[3] * h * (1 - (rad / r) ** 2 * 0.7), at.z + Math.sin(ang) * rad).clone();
  }
  const inEscrow = (i: number) => { const s = seed.subarray(i * 4, i * 4 + 4); return new THREE.Vector3((s[1] - 0.5) * 1.35, 0.35 + s[2] * 1.05, (s[3] - 0.5) * 1.35); };
  const lenderOf = (i: number) => { const k = i % 10; return k < 3 ? 0 : k < 5 ? 1 : 2; }; // allowances 300 / 200 / 500
  function place(state: State, i: number): [THREE.Vector3, THREE.Color, number] {
    const isH = i < NH, s = seed[i * 4];
    if (isH) {
      const seized = s < SEIZED; // share of the collateral the keeper took in the recorded run
      if (state === "start" || state === "exit") return [pile(A.borrower, i, 0.75, 0.9), C.hbar, 0];
      if (state === "open") return [inEscrow(i), C.hbar, 1];
      if (state === "seized") return seized ? [pile(A.liquidator, i, 0.6, 0.8), C.hbar, 0] : [pile(A.borrower, i, 0.75, 0.6), C.hbar, 0];
      return seized ? [pile(A.lenders[lenderOf(i)], i, 0.5, 0.5), C.lender, 0] : [pile(A.borrower, i, 0.75, 0.6), C.hbar, 0];
    }
    const loaned = s < 0.45;
    const home = pile(A.lenders[lenderOf(i)], i, 0.5, 0.7);
    if (state === "start" || state === "exit" || !loaned) return [home, state === "start" || !loaned ? C.usdcDim : C.lender, 0];
    return [pile(A.borrower, i, 0.9, 0.35).add(new THREE.Vector3(0, 0, 0.9)), C.lender, 0];
  }
  function write(state: State, P: Float32Array, Col: Float32Array, E: Float32Array) {
    for (let i = 0; i < N; i++) {
      const [p, c, e] = place(state, i);
      P.set([p.x, p.y, p.z], i * 3); Col.set([c.r, c.g, c.b], i * 3); E[i] = e;
    }
  }
  write("start", aFrom, cFrom, eFrom);
  write("start", aTo, cTo, eTo);

  let phase: Phase | null = null, toState: State = "start";
  const KEYSIGN: Record<Phase, [number, number, number]> = { approve: [0, 0, 0], open: [1, 1, 0], wick: [0, 0, 1], crash: [0, 1, 1], settle: [0, 1, 1], exit: [0, 0, 0] };
  const PULSE: Record<Phase, THREE.Color> = { approve: C.lender, open: C.lender, wick: C.hold, crash: C.seize, settle: C.lender, exit: C.borrower };
  function setPhase(p: Phase, from?: State) {
    if (p === phase) return;
    const fromState = from ?? toState;
    write(fromState, aFrom, cFrom, eFrom);
    toState = TO[p];
    write(toState, aTo, cTo, eTo);
    for (const n of ["position", "aFrom", "cFrom", "cTo", "eFrom", "eTo"]) (geo.getAttribute(n) as THREE.BufferAttribute).needsUpdate = true;
    phase = p;
    KEYSIGN[p].forEach((on, i) => { keys[i].turnTo = on; if (on) keys[i].v += 0.06 * (i - 1 || 1); });
    keys.forEach((k, i) => (k.dimTo = p === "exit" && i > 0 ? 1 : 0));
    floorU.uPulse.value = clock; floorU.uPulseCol.value.copy(PULSE[p]);
    pU.uT.value = 0;
  }

  const labels = [
    { at: A.borrower, html: `Borrower <i>· ${L1.collateralHbar} HBAR</i>` },
    { at: A.lenders[1], html: `Lenders <i>· allowances only</i>` },
    { at: A.liquidator, html: `Liquidator` },
    { at: new THREE.Vector3(0, 1.9, 0), html: `Escrow <i>· 2-of-3 account</i>` },
  ].map((l) => { const el = document.createElement("div"); el.className = "plabel"; el.innerHTML = l.html; labelRoot.appendChild(el); return { ...l, el }; });

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.55, 0.5, 1.0);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  let w = 1, h = 1;
  const LOOK_Y = () => (w / h < 0.9 ? 3.6 : 2.55); // aim above the scene so it sits in the lower part of the frame, under the headline
  function resize() {
    w = canvas.clientWidth; h = canvas.clientHeight;
    renderer.setSize(w, h, false); composer.setSize(w, h); composer.setPixelRatio(dpr);
    camera.aspect = w / h;
    const portrait = w / h < 0.9;
    camera.position.set(0, portrait ? 6 : 4.6, portrait ? 21 : 15);
    camera.lookAt(0, LOOK_Y(), 0);
    camera.updateProjectionMatrix();
    pU.uScale.value = h / 900 * dpr;
  }
  resize();
  addEventListener("resize", resize);

  let clock = 0, last = performance.now(), slow = 0, running = true, firstFrame = true, ext = { t: -1, jitter: 0, timer: 0, gems: [0, 0, 0] as number[] };
  let px = 0, py = 0, lift = 0, liftTo = 0; // lift: on portrait screens, slide the scene up above the bottom story card
  addEventListener("pointermove", (e) => { px = e.clientX / innerWidth - 0.5; py = e.clientY / innerHeight - 0.5; });
  const v = new THREE.Vector3();
  function frame(now: number) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000); last = now; clock += dt;
    // adaptive quality: step the pixel ratio down, then drop bloom, if frames stay slow
    slow = dt > 0.022 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 90 && dpr > 1) { dpr = 1; renderer.setPixelRatio(1); resize(); slow = 0; }
    else if (slow > 90 && bloom.enabled) { bloom.enabled = false; slow = 0; }
    sky.material.uniforms.uTime.value = clock; floorU.uTime.value = clock; pU.uTime.value = clock;
    pU.uT.value = ext.t >= 0 ? ext.t : Math.min(1, pU.uT.value + dt / 2.6);
    pU.uJitter.value += (ext.jitter - pU.uJitter.value) * 0.1;
    floorU.uWick.value = pU.uJitter.value;
    timerU.uP.value += (ext.timer - timerU.uP.value) * 0.08;
    keys.forEach((k, i) => {
      k.turn += (k.turnTo - k.turn) * 0.08;
      k.dim += (k.dimTo - k.dim) * 0.05;
      k.v += (-k.swing * 0.04 - k.v * 0.04) + Math.sin(clock * 0.7 + i) * 0.0004;
      k.swing += k.v;
      k.pivot.rotation.z = k.swing * 0.5 + keyDefs[i].ang * 0.35;
      k.body.rotation.y = k.turn * Math.PI * 0.36;
      k.mat.emissiveIntensity = k.turn * 2.4 * (0.75 + 0.25 * Math.sin(clock * 5));
      k.mat.color.copy(k.col).lerp(new THREE.Color("#9aa1b2"), k.dim);
      k.mat.emissive.copy(k.col).lerp(new THREE.Color("#000"), k.dim);
    });
    gems.forEach((g, i) => { const s = ext.gems[i]; g.emissive.copy(s > 0 ? C.hold : s < 0 ? C.seize : new THREE.Color("#000")); });
    lenderRings.forEach((m, i) => (m.emissiveIntensity = 0.6 + (phase === "approve" ? 1.6 * Math.max(0, Math.sin(clock * 3 - i)) : 0)));
    ring.rotation.y = Math.sin(clock * 0.3) * 0.25 + px * 0.25;
    camera.position.x += (px * 0.8 - camera.position.x) * 0.03;
    camera.lookAt(0, LOOK_Y() - py * 0.2, 0);
    const lt = w / h < 0.9 ? liftTo : 0;
    if (Math.abs(lt - lift) > 0.001) {
      lift += (lt - lift) * 0.08;
      if (lift < 0.002) { lift = 0; camera.clearViewOffset(); } else camera.setViewOffset(w, h, 0, lift * 0.27 * h, w, h);
    }
    composer.render();
    for (const l of labels) {
      v.copy(l.at).setY(l.at.y + (l.at === A.liquidator || l.at === A.borrower || l.at === A.lenders[1] ? 1.45 : 0)).project(camera);
      // kept inside the frame: on a phone the side labels (borrower, lenders) would otherwise be cut off at the screen edge
      const lw = l.el.offsetWidth, lx = Math.min(Math.max((v.x * 0.5 + 0.5) * w - lw / 2, 6), w - lw - 6);
      l.el.style.transform = `translate(${lx}px, ${(-v.y * 0.5 + 0.5) * h}px)`;
    }
    if (firstFrame) { firstFrame = false; canvas.classList.add("ready"); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  return {
    setPhase,
    /** scroll control: t in 0..1 drives the particle flow; -1 hands control back to time */
    drive(o: Partial<typeof ext>) { Object.assign(ext, o); },
    get phase() { return phase; },
    lift(on: boolean) { liftTo = on ? 1 : 0; },
    pause(p: boolean) { if (p) running = false; else if (!running) { running = true; last = performance.now(); requestAnimationFrame(frame); } },
  };
}

function mulberry(a: number) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
