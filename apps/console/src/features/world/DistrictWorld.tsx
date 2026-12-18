import { noLimitsActive } from "./quality";
import { useFrame, useThree } from "@react-three/fiber";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { fitShadow } from "./shadowFit";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { useGLTF } from "@react-three/drei";
import { coreHoldOver } from "./coreTextures";
import { configureGltfLoader, extendGltf } from "./gltfExtensions";
import { CameraCollider, buildColliders, type ColliderStats } from "./CameraCollider";
import { bakeCollisionParts } from "./capsuleWorld";
import { FountainWater } from "./FountainWater";
import { installLidoWater } from "./basinWater";
import { EasterEggs } from "./EasterEggs";
import { RoadMarks } from "./RoadMarks";
import { RoadSigns } from "./RoadSigns";
import { StreetFurnitureColliders } from "./StreetFurnitureColliders";
import { IntersectionSignals } from "./IntersectionSignals";
import type { InteractController } from "./interactables";
import type { WalkColliders } from "./walkColliders";
import { assetUrl, resolveManifestAssets } from "../../lib/assetUrl";
import { blendTheme, collisionJobs, dueEvictions, farGroupVisible, isShellCovered, originOf, planDistricts, residentCollisionUrl, staleShellIds, type DistrictDef, type DistrictManifest, type Theme } from "./districts";
import { TILES } from "./tilesMode";
import { tileScenes } from "./tileScenes";
import { applyBazaarBatch, type BazaarBatchHandle } from "./bazaarBatch";
import { planBazaarInstance, type BazaarInstanceHandle } from "./bazaarInstance";
import { applyNight, sharpenTextures, disposeTree, hideLegacyWater } from "./districtTree";
import { createHemiFill, createOcean, createSkyDome, oceanTime } from "./districtSky";

export const DISTRICTS_URL = TILES ? "/assets/tiles/districts.json" : "/assets/districts.json";

/**
 * The district world: the Bazaar stays resident (useGLTF); other islands stream by the orbit target's distance
 * (planDistricts, tightened 2026-11-08: load <=90 m, keep <=300 m, cap 3, 20 s eviction grace, velocity
 * lookahead prefetch) and are fully disposed on eviction. The manifest's far shell (box massing per district)
 * is always resident and hides per district as the real geometry lands, so no viewpoint ever sees a hole;
 * a failed load retries once, then warns and leaves the shell up. `?world=full` restores the old behaviour
 * (every district loads at spawn, nothing evicts) for debugging. Per frame the focus blends the district
 * themes into the sky dome, fog, key light, water, exposure, environment intensity and emissive "night"
 * amount. The environment map itself is GlbWorld StageEnvironment's RoomEnvironment (shared with the other
 * places). `window.__districts` exposes counters + the load/unload event log for the memory test
 * (?districtDebug=1).
 */
export function DistrictWorld({ residentUrl, light, collide = true, meshesRef, walk, streamCap, interact }: { interact?: InteractController; residentUrl: string; light: React.RefObject<THREE.DirectionalLight | null>; collide?: boolean; meshesRef?: { current: (() => THREE.Mesh[]) | null }; walk?: WalkColliders; streamCap?: number }) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const controls = useThree((s) => s.controls) as unknown as { target: THREE.Vector3 } | null;
  const [manifest, setManifest] = useState<DistrictManifest | null>(null);
  const [, bump] = useState(0);
  const resident = useGLTF(residentUrl, true, true, extendGltf(gl));
  const groups = useRef(new Map<string, THREE.Group>());
  const loading = useRef(new Set<string>());
  const stats = useRef({ loads: 0, evictions: 0, failures: 0, retries: 0, loadMs: [] as number[], events: [] as { t: number; type: string; id?: string }[], bvhMs: {} as Record<string, number>, colliderHits: 0, colliderFrames: 0, colliderMs: 0, colliderMeshes: 0 } satisfies ColliderStats & Record<string, unknown>);
  // Streaming bookkeeping: eviction-grace stamps, focus velocity (lookahead), the set the latest
  // plan wants loaded (retry guard), per-cycle retry spend, and the far shell's per-district groups.
  const evictSince = useRef(new Map<string, number>());
  const prevFocus = useRef<{ x: number; z: number; t: number } | null>(null);
  const wantedRef = useRef(new Set<string>());
  const retriedRef = useRef(new Set<string>());
  const aliveRef = useRef(true);
  const shellGroups = useRef(new Map<string, THREE.Object3D>());
  // Textured far view (manifest `lod`): same `shell_<id>` groups; once it has arrived the beige shell groups stay hidden.
  const lodGroups = useRef(new Map<string, THREE.Object3D>());
  // Far stand-ins of placed houses (DistrictDef.farUrl): visible until the district's detail is in `groups`.
  const farGroups = useRef(new Map<string, THREE.Object3D>());
  // The resident (manifest `resident` flag) never enters the streamed `groups` set — it loads via
  // useGLTF — so shell coverage needs its id + a mounted flag beside the streamed set (isShellCovered).
  const residentIdRef = useRef<string | undefined>(undefined);
  const residentReadyRef = useRef(false);
  const fullMode = useMemo(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("world") === "full" || noLimitsActive(), []);
  const pushEvent = (type: string, id?: string) => {
    const ev = stats.current.events;
    ev.push({ t: Math.round(performance.now()) / 1000, type, id });
    if (ev.length > 200) ev.splice(0, ev.length - 200);
  };
  const syncShell = () => {
    const loaded = new Set(groups.current.keys());
    const lodUp = lodGroups.current.size > 0;
    for (const [id, g] of shellGroups.current) g.visible = farGroupVisible("shell", isShellCovered(id, loaded, residentIdRef.current, residentReadyRef.current), lodUp);
    for (const [id, g] of lodGroups.current) g.visible = farGroupVisible("lod", isShellCovered(id, loaded, residentIdRef.current, residentReadyRef.current), lodUp);
    for (const [id, g] of farGroups.current) g.visible = !loaded.has(id);
  };
  // Camera-collision meshes per root (resident, links, each streamed district); flattened lazily for the collider.
  const colliderSets = useRef(new Map<string, THREE.Mesh[]>());
  const colliderFlat = useRef<THREE.Mesh[] | null>(null);
  const addColliders = (key: string, root: THREE.Object3D) => {
    const { meshes, ms } = buildColliders(root);
    colliderSets.current.set(key, meshes); colliderFlat.current = null; if (meshes.length) stats.current.bvhMs[key] = Math.max(stats.current.bvhMs[key] ?? 0, Math.round(ms));
    stats.current.colliderMeshes = [...colliderSets.current.values()].reduce((n, x) => n + x.length, 0);
  };
  const dropColliders = (key: string) => { colliderSets.current.delete(key); colliderFlat.current = null; };
  const collideDebug = useRef(true);
  const getMeshes = () => (colliderFlat.current ??= [...colliderSets.current.values()].flat());
  // The walker (CityWalker) raycasts the same meshes; it reads them through this ref.
  if (meshesRef) meshesRef.current = getMeshes;
  const themeRef = useRef<Theme | null>(null);
  const clock = useRef(0);
  const camera = useThree((s) => s.camera);

  useEffect(() => {
    let live = true;
    fetch(DISTRICTS_URL).then((r) => r.json()).then((m: DistrictManifest) => live && setManifest(resolveManifestAssets(m))).catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    residentIdRef.current = manifest?.districts.find((d) => d.resident)?.id;
    syncShell();
  }, [manifest]);

  const loader = useMemo(() => {
    const l = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    configureGltfLoader(l, gl);
    return l;
  }, [gl]);
  const sky = useMemo(createSkyDome, []);
  const water = useMemo(createOcean, []);
  const hemi = useMemo(createHemiFill, []);
  useEffect(() => {
    scene.add(sky); scene.add(water); scene.add(hemi);
    scene.fog = new THREE.FogExp2(0xb0b8c8, 0.0006);
    // Legacy GLBs combine sea, basin and nozzle caps in the Water mesh. Hide
    // that legacy surface and the newer separate Sea; the ocean below and
    // FountainWater render independently. Restore cached GLB visibility on exit.
    const hiddenWater: { mesh: THREE.Mesh; visible: boolean }[] = [];
    resident.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      if (mats.some(mat => mat.name === "water" || mat.name === "sea")) {
        hiddenWater.push({ mesh: m, visible: m.visible }); m.visible = false;
      }
    });
    const restoreLido = installLidoWater(resident.scene, oceanTime);
    // three reads each program's link status (getProgramInfoLog) the moment it is created, which makes the main thread wait for the
    // driver's compile: ~7 s of a 16 s cold start on the emulated phone, spread over a few hundred programs. Off in production the
    // link stays asynchronous (KHR_parallel_shader_compile) and the wait moves to the GPU. Development keeps the error log.
    gl.debug.checkShaderErrors = !import.meta.env.PROD;
    gl.toneMapping = THREE.AgXToneMapping;
    // useGLTF caches the resident, so its BVHs are built once and kept with it (buildColliders is idempotent).
    sharpenTextures(resident.scene, Math.min(8, gl.capabilities.getMaxAnisotropy()));
    addColliders("resident", resident.scene);
    // Batching trial (tmp/batching-statics): with ?batch=census|merge|cells|both,
    // classify / merge / cell-split the resident's static geometry. Runs after
    // addColliders so camera collision keeps the pristine meshes (the batch
    // hides originals but never removes or mutates them).
    let batchHandle: BazaarBatchHandle | null = null;
    let instanceHandle: BazaarInstanceHandle | null = null;
    const qs = new URLSearchParams(window.location.search);
    const batchModeRaw = qs.get("batch");
    const batchMode = batchModeRaw === "census" || batchModeRaw === "merge" || batchModeRaw === "cells" || batchModeRaw === "both" ? batchModeRaw : null;
    if (qs.get("instance") === "1") {
      // Instancing trial (tmp/instancing-on-batching): claim the tree /
      // repeated-prop groups FIRST, so the batch pass excludes them via
      // its exclude predicate; then build one InstancedMesh per group.
      // Runs at the same post-addColliders point, same discipline:
      // originals stay in the tree, hidden, untouched.
      const plan = planBazaarInstance(resident.scene);
      if (batchMode) {
        batchHandle = applyBazaarBatch(resident.scene, scene, batchMode, { exclude: (it) => plan.claimedObjs.has(it.obj) });
      }
      instanceHandle = plan.apply(resident.scene, scene);
    } else if (batchMode) {
      batchHandle = applyBazaarBatch(resident.scene, scene, batchMode);
    }
    if (residentIdRef.current) tileScenes.set(residentIdRef.current, resident.scene);
    // The resident is mounted: its far-shell group is covered from here on (isShellCovered).
    residentReadyRef.current = true;
    syncShell();
    return () => {
      residentReadyRef.current = false;
      instanceHandle?.dispose();
      batchHandle?.dispose();
      restoreLido();
      hiddenWater.forEach(({ mesh, visible }) => { mesh.visible = visible; });
      dropColliders("resident");
      if (residentIdRef.current) tileScenes.drop(residentIdRef.current);
      // StageEnvironment owns the reflection map; clearing it here loses glass/metal reflections on remount.
      scene.remove(sky); scene.remove(water); scene.remove(hemi); scene.fog = null; scene.background = null;
      for (const [id, g] of groups.current) { scene.remove(g); dropColliders(id); walk?.drop(id); disposeTree(g); }
      groups.current.clear(); (sky.material as THREE.Material).dispose(); sky.geometry.dispose(); (water.material as THREE.Material).dispose(); water.geometry.dispose();
    };
  }, [scene, sky, water, hemi, gl, resident]);

  useEffect(() => {
    if (!manifest?.links) return;
    let live = true; let root: THREE.Object3D | null = null;
    loader.load(manifest.links, (g) => { if (!live) { disposeTree(g.scene); return; } root = g.scene; scene.add(root); applyNight(root, themeRef.current?.night ?? 0); addColliders("links", root); });
    return () => { live = false; if (root) { scene.remove(root); dropColliders("links"); disposeTree(root); } };
  }, [manifest, loader, scene]);

  // Far houses: each placed house shows its light stand-in (farUrl) until its detailed GLB mounts, so the opening aerial sees the town.
  // One load per URL, one clone per district at its origin; clones share geometry and materials, so only the loaded originals are disposed.
  useEffect(() => {
    const defs = manifest?.districts.filter((d) => d.farUrl) ?? [];
    if (!defs.length) return;
    let live = true; const originals: THREE.Object3D[] = [];
    const byUrl = new Map<string, DistrictDef[]>();
    for (const d of defs) byUrl.set(d.farUrl!, [...(byUrl.get(d.farUrl!) ?? []), d]);
    // wait until the world is walkable (resident mounted or a first district in): the far set must not compete with the core's first paint
    // (measured cold, tile mode: 2.1/2.1/2.9 s to walkable with it racing the core, 2.1/1.8/1.8 s without)
    const ready = () => (residentReadyRef.current || groups.current.size > 0) && coreHoldOver();
    const start = () => { if (!live) return; if (!ready()) { timer = setTimeout(start, 250); return; } for (const [url, ds] of byUrl) loader.load(url, (g) => {
      if (!live) { disposeTree(g.scene); return; }
      originals.push(g.scene);
      for (const d of ds) {
        const c = g.scene.clone(); const [ox, oz] = originOf(d); c.position.set(ox, 0, oz);
        c.rotation.y = THREE.MathUtils.degToRad(d.rotationY ?? 0);   // must match mount(), or the stand-in pops
        c.name = `far:${d.id}`;
        c.visible = !groups.current.has(d.id); scene.add(c); farGroups.current.set(d.id, c);
      }
      syncShell();
    }, undefined, () => console.warn(`[districts] far house ${url} failed to load`)); };
    let timer: ReturnType<typeof setTimeout> | undefined; start();
    return () => { live = false; clearTimeout(timer); for (const c of farGroups.current.values()) scene.remove(c); farGroups.current.clear(); originals.forEach(disposeTree); };
  }, [manifest, loader, scene]);

  // Far shell: one small box-massing GLB for the whole city, always resident. Each `shell_<id>`
  // group hides once the district is covered (syncShell -> isShellCovered): streamed districts when
  // their detail lands in `groups`, the resident once it has mounted. So a district is never a hole —
  // it is either detail or massing. A shell failure only warns (detail still works).
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  useEffect(() => {
    if (!manifest?.shell) return;
    let live = true; let root: THREE.Object3D | null = null;
    loader.load(manifest.shell, (g) => {
      if (!live) { disposeTree(g.scene); return; }
      root = g.scene; scene.add(root);
      // Node names arrive sanitized: GLTFLoader strips `:` (PropertyBinding.sanitizeNodeName), so the
      // generator names these `shell_<id>` — a `shell:` prefix match would silently never fire and no
      // shell group would ever hide (found by probe, 2026-11-09). Accept the legacy colon form too.
      root.traverse((o) => { const m = /^shell[_:](.+)$/.exec(o.name); if (m) shellGroups.current.set(m[1], o); });
      // Massing of districts the world no longer has (still baked into the shell GLB) would stay visible forever: remove it.
      for (const id of staleShellIds(shellGroups.current.keys(), manifest.districts.map((d) => d.id))) {
        const g = shellGroups.current.get(id); shellGroups.current.delete(id);
        if (g) { g.removeFromParent(); disposeTree(g); }
        pushEvent(`shell-stale-${id}`);
      }
      syncShell(); pushEvent("shell-ok");
    }, undefined, () => { if (live) { console.warn("[districts] far shell failed to load; unloaded districts will show water until their detail streams in"); pushEvent("shell-fail"); } });
    return () => { live = false; shellGroups.current.clear(); if (root) { scene.remove(root); disposeTree(root); } };
  }, [manifest, loader, scene]);

  // Far LOD: fetched only after the resident has mounted (plus a beat, so the nearest tiles' requests go first): ~5 MB that must not
  // compete with the first paint. A failure only warns: the beige shell stays.
  useEffect(() => {
    if (!manifest?.lod) return;
    let live = true; let root: THREE.Object3D | null = null; let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (!live) return;
      if (!residentReadyRef.current) { timer = setTimeout(start, 500); return; }
      timer = setTimeout(() => {
        if (!live || !manifest.lod) return;
        loader.load(manifest.lod, (g) => {
          if (!live) { disposeTree(g.scene); return; }
          root = g.scene; installLidoWater(root, oceanTime); scene.add(root);
          root.traverse((o) => { const m = /^shell[_:](.+)$/.exec(o.name); if (m) lodGroups.current.set(m[1], o); });
          for (const id of staleShellIds(lodGroups.current.keys(), manifest.districts.map((d) => d.id))) {
            const gr = lodGroups.current.get(id); lodGroups.current.delete(id);
            if (gr) { gr.removeFromParent(); disposeTree(gr); }
          }
          syncShell(); pushEvent("lod-ok");
        }, undefined, () => { if (live) { console.warn("[districts] far LOD failed to load; the plain far shell stays"); pushEvent("lod-fail"); } });
      }, 1500);
    };
    start();
    return () => { live = false; if (timer) clearTimeout(timer); lodGroups.current.clear(); if (root) { scene.remove(root); disposeTree(root); } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manifest, loader, scene]);

  const defs = manifest?.districts ?? [];

  // Walker collision (separate from the camera's colliderSets): never added to the scene, baked into one BVH mesh per GLB.
  const loadCollision = (key: string, url: string, center: [number, number] | null, isLive: () => boolean, onDone?: (ok: boolean) => void) => {
    if (!walk) return;
    const t0 = performance.now();
    loader.load(url, (gltf) => {
      if (!isLive()) { disposeTree(gltf.scene); onDone?.(false); return; }
      const g = new THREE.Group(); if (center) g.position.set(center[0], 0, center[1]); g.add(gltf.scene); g.updateMatrixWorld(true);
      const meshes = bakeCollisionParts(g, `collision:${key}`, m => !(walk.elevator?.ready && m.userData.elevatorDoor));
      disposeTree(gltf.scene);
      if (meshes.length) walk.set(key, meshes, performance.now() - t0);
      collisionDone.current.add(key);
      onDone?.(meshes.length > 0);
    }, undefined, () => onDone?.(false));
  };
  useEffect(() => {
    if (!walk || !manifest) return;
    let live = true; walk.status = "loading";
    const coreId = manifest.districts.find((d) => d.resident)?.id;
    loadCollision("resident", assetUrl(residentCollisionUrl(manifest.districts)), null, () => live, (ok) => { if (live) { walk.status = ok ? "ready" : "failed"; if (coreId) collisionDone.current.add(coreId); } });
    return () => { live = false; walk.drop("resident"); collisionDone.current.clear(); };
  }, [manifest, walk, loader]);
  // Tile mode: a point is walkable only once every collision tile whose square holds it has loaded (see WalkColliders.covered).
  const collisionDone = useRef(new Set<string>());
  useEffect(() => {
    if (!walk || !manifest?.tiles) return;
    const tiles = manifest.districts.filter((d) => d.collisionUrl);
    walk.covered = (x, z) => {
      for (const d of tiles) if (Math.abs(x - d.center[0]) <= d.half && Math.abs(z - d.center[1]) <= d.half && !collisionDone.current.has(d.id)) return false;
      return true;
    };
    return () => { walk.covered = undefined; };
  }, [manifest, walk]);
  const w = typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null;
  useEffect(() => {
    if (!w || !new URLSearchParams(window.location.search).has("districtDebug")) return;
    w.__districts = {
      stats: () => ({ camDist: controls ? +camera.position.distanceTo(controls.target).toFixed(2) : null, camY: +camera.position.y.toFixed(2), loaded: [...groups.current.keys()], mode: fullMode ? "full" : "streamed", ...stats.current, collision: walk?.stats() ?? null, geometries: gl.info.memory.geometries, textures: gl.info.memory.textures, calls: gl.info.render.calls, triangles: gl.info.render.triangles, shell: Object.fromEntries([...shellGroups.current].map(([id, g]) => [id, g.visible])) }),
      events: () => stats.current.events,
      theme: () => themeRef.current,
      // Debug: first collider hit distance along o->dir (null = none), and switch the camera collider off/on.
      probe: (o: number[], d: number[], far = 500) => {
        const rc = Object.assign(new THREE.Raycaster(new THREE.Vector3(o[0], o[1], o[2]), new THREE.Vector3(d[0], d[1], d[2]).normalize(), 0, far), { firstHitOnly: true });
        return rc.intersectObjects(getMeshes(), false)[0]?.distance ?? null;
      },
      collide: (on: boolean) => { collideDebug.current = on; bump((n) => n + 1); },
      focus: (x: number, z: number) => { if (controls) { controls.target.set(x, 8, z); } },
      cam: (p: number[], t: number[]) => { camera.position.set(p[0], p[1], p[2]); controls?.target.set(t[0], t[1], t[2]); camera.lookAt(t[0], t[1], t[2]); (controls as unknown as { update?: () => void })?.update?.(); },
    };
    return () => { delete w.__districts; };
  }, [w, gl, controls, camera]);

  const mount = (d: DistrictDef, root: THREE.Object3D | null, t0: number) => {
    const g = new THREE.Group(); g.name = `district:${d.id}`; const [ox, oz] = originOf(d); g.position.set(ox, 0, oz);
    g.rotation.y = THREE.MathUtils.degToRad(d.rotationY ?? 0);   // shared GLB per model: the lot supplies the yaw
    if (root) g.add(root);
    applyNight(g, themeRef.current?.night ?? 0);
    sharpenTextures(g, Math.min(8, gl.capabilities.getMaxAnisotropy()));
    if (manifest?.tiles) hideLegacyWater(g);
    installLidoWater(g, oceanTime);
    g.updateMatrixWorld(true); addColliders(d.id, g);
    for (const [key, url] of collisionJobs([d.id], defs)) loadCollision(key, url, originOf(d), () => groups.current.has(d.id));
    groups.current.set(d.id, g); scene.add(g); tileScenes.set(d.id, g); stats.current.loads++; stats.current.loadMs.push(Math.round(performance.now() - t0)); pushEvent("load-ok", d.id); syncShell(); bump((n) => n + 1);
  };
  const load = (d: DistrictDef, isRetry = false) => {
    if (loading.current.has(d.id) || groups.current.has(d.id)) return;
    loading.current.add(d.id); const t0 = performance.now();
    pushEvent(isRetry ? "retry" : "load-start", d.id);
    if (!d.url) { loading.current.delete(d.id); mount(d, null, t0); return; } // collision-only tile
    loader.load(d.url, (gltf) => {
      loading.current.delete(d.id);
      mount(d, gltf.scene, t0);
    }, undefined, () => {
      loading.current.delete(d.id);
      stats.current.failures++; pushEvent("load-fail", d.id);
      // One retry per want-cycle, and only while the plan still wants the district;
      // after that the far shell keeps covering the district and we warn once here.
      if (!isRetry && !retriedRef.current.has(d.id)) {
        retriedRef.current.add(d.id); stats.current.retries++;
        setTimeout(() => { if (aliveRef.current && wantedRef.current.has(d.id)) load(d, true); }, 3000);
      } else {
        console.warn(`[districts] ${d.id} failed to load after a retry; its far shell stays visible`);
      }
    });
  };
  const unload = (id: string) => {
    const g = groups.current.get(id); if (!g) return;
    scene.remove(g); tileScenes.drop(id); dropColliders(id); walk?.drop(id); collisionDone.current.delete(id); disposeTree(g); groups.current.delete(id); stats.current.evictions++; evictSince.current.delete(id); pushEvent("unload", id); syncShell(); bump((n) => n + 1);
  };

  useFrame((_, dt) => {
    sky.position.copy(camera.position);
    if (!manifest || !controls) return;
    clock.current += dt; if (clock.current < 0.25) return; clock.current = 0;
    const focus: [number, number] = [controls.target.x, controls.target.z];
    // Velocity lookahead: prefetch toward where the focus is heading (6 s ahead, clamped to
    // 240 m); it only ever adds loads — planDistricts judges keeps from the true focus alone.
    const nowMs = performance.now();
    let ahead: [number, number] | undefined;
    const pf = prevFocus.current;
    if (pf && nowMs > pf.t) {
      const dt = (nowMs - pf.t) / 1000;
      let ax = focus[0] + ((focus[0] - pf.x) / dt) * 6;
      let az = focus[1] + ((focus[1] - pf.z) / dt) * 6;
      const ox = ax - focus[0], oz = az - focus[1];
      const len = Math.hypot(ox, oz);
      if (len > 240) { ax = focus[0] + (ox / len) * 240; az = focus[1] + (oz / len) * 240; }
      if (len > 4) ahead = [ax, az];
    }
    prevFocus.current = { x: focus[0], z: focus[1], t: nowMs };
    const loadedSet = new Set(groups.current.keys());
    const plan = fullMode
      ? { load: defs.filter((d) => !d.resident && !loadedSet.has(d.id) && !loading.current.has(d.id)).map((d) => d.id), unload: [] as string[] }
      : planDistricts(focus, defs, loadedSet, { ahead, cap: manifest.streaming?.maxStreamed ?? streamCap, loadR: manifest.streaming?.loadRadius, keepR: manifest.streaming?.keepRadius });
    wantedRef.current = new Set([...loadedSet].filter((id) => !plan.unload.includes(id)).concat(plan.load));
    for (const id of [...retriedRef.current]) if (!wantedRef.current.has(id)) retriedRef.current.delete(id);
    // Eviction grace: stamp when a district first falls out of the keep radius; evict only the due.
    for (const id of plan.unload) if (!evictSince.current.has(id)) evictSince.current.set(id, nowMs);
    for (const id of [...evictSince.current.keys()]) if (!plan.unload.includes(id)) evictSince.current.delete(id);
    dueEvictions(plan.unload, evictSince.current, nowMs, manifest.streaming?.evictGraceMs).forEach(unload);
    // Tiles are many and small: cap simultaneous requests so decode + BVH builds spread over frames instead of landing as one hitch.
    const maxLoading = manifest.streaming?.maxConcurrent ?? Infinity;
    if (coreHoldOver(nowMs)) for (const id of plan.load) { if (loading.current.size >= maxLoading) break; const d = defs.find((x) => x.id === id); if (d) load(d); }
    // theme
    const t = blendTheme(focus, manifest); const prev = themeRef.current; themeRef.current = t;
    const u = (sky.material as THREE.ShaderMaterial).uniforms;
    u.top.value.setRGB(...t.skyTop); u.horizon.value.setRGB(...t.skyHorizon); u.sunDir.value.set(...t.sunDir).normalize(); u.sunCol.value.setRGB(...t.sun); u.time.value = performance.now() / 1000; oceanTime.value = u.time.value;
    (scene.fog as THREE.FogExp2).color.setRGB(...t.fog); (scene.fog as THREE.FogExp2).density = t.fogDensity;
    (water.material as THREE.MeshStandardMaterial).color.setRGB(...t.water);
    gl.toneMappingExposure = t.exposure; scene.environmentIntensity = t.envIntensity;
    hemi.intensity = t.ambient * 5;
    const l = light.current;
    if (l) {
      const sd = new THREE.Vector3(...t.sunDir).normalize();
      fitShadow(l, sd, camera);
      l.color.setRGB(...t.sun); l.intensity = t.sunIntensity;
    }
    if (!prev || Math.abs(prev.night - t.night) > 0.02) { applyNight(resident.scene, t.night); groups.current.forEach((g) => applyNight(g, t.night)); }
    // scene.environment itself is owned by GlbWorld's StageEnvironment
    // (RoomEnvironment, same as the other places) — a sky-gradient-only
    // PMREM here left the foliage with no real fill and read pale under
    // AgX. This loop still drives environmentIntensity from the theme.
  });
  return (
    <>
      <primitive object={resident.scene} />
      <FountainWater />
      {/* The egg model is a separate download; it must not hold the world back (own boundary). */}
      <Suspense fallback={null}><EasterEggs activeDistricts={["bazaar", ...groups.current.keys()]} interact={interact} /></Suspense>
      <Suspense fallback={null}><IntersectionSignals /></Suspense>
      <Suspense fallback={null}><RoadMarks /></Suspense>
      <Suspense fallback={null}><RoadSigns /></Suspense>
      <Suspense fallback={null}><StreetFurnitureColliders addColliders={addColliders} dropColliders={dropColliders} /></Suspense>
      <CameraCollider getMeshes={getMeshes} enabled={collide && collideDebug.current} stats={stats.current} />
    </>
  );
}
