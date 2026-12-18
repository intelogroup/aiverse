#!/usr/bin/env bun
// Build the far LOD: a textured, exterior-only copy of the Bazaar for the opening aerial, split into one `shell_<tileId>` group per
// world tile so the runtime's existing rule (a shell group hides once its tile's detail is loaded) removes it tile by tile.
//   bun tools/city3/split_lod.mjs <world-city3.glb> <tilesDir>     reads <tilesDir>/tiles.json, writes <tilesDir>/lod.<hash>.glb
// What is kept: building shells (shop bones, ground-floor shells, facades, roofs), roads, lawns, trees, lamps. What is dropped: goods,
// furniture, bathroom fixtures, Tea House props and floors, interior walls, lights. Textures: base colour only (no normal / roughness /
// occlusion / emissive maps), and none for interior-only materials (doors, Tea props, floors). All of it is embedded: the LOD is
// one request. Run after split_world.mjs (needs its tiles.json).
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshGPUInstancing } from "@gltf-transform/extensions";
import { prune, dedup, join, meshopt } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import { readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { makeCellOf, leafOfCell, subset } from "./tile_grid.mjs";

const [IN, DIR] = process.argv.slice(2);
const MAX_BYTES = 10_000_000; // the far-view budget: 10 MB (doubled from 5 MB on 2026-11-23 so the rebuilt buildings keep their detail from far away); the build fails above it
const BIG_TRI = 40; // m: wider triangles ride in the core tile (same rule as split_world / split_shell: no holes where a tile is not loaded)
const DROP_EXTRA = process.env.DROP_EXTRA ? "|" + process.env.DROP_EXTRA : "";
const DROP = new RegExp("^(inst_goods|BzInt|bathroom|toilet|SK_|LIB|Fountain|Props|PartyCups|ls_(flower|bush|path|rock)|InteriorWalls|LampGlow|Door_shop|TeaProp|TeaFloor|TeaWay|Shutters|inst_door|BladeSigns" + DROP_EXTRA + ")");
const NO_TEXTURE = /^(Tea|BzDoor|ph_|trim_|floor_|G_|shutters)/; // interior-only materials: flat colour is enough from far away

const T = JSON.parse(readFileSync(`${DIR}/tiles.json`, "utf8"));
const layoutIds = T.layout.map(t => t.id), core = T.layout.findIndex(t => t.core);
const cellOf = makeCellOf(T.heroes), leaf = leafOfCell(T.layout, T.heroes);

await MeshoptDecoder.ready; await MeshoptEncoder.ready; await MeshoptSimplifier.ready;
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
const doc = await io.read(IN); const root = doc.getRoot(); const scene = root.listScenes()[0];
// Demolition passes take a building out of the scene but leave its nodes in the file: only what the scene reaches is the world.
// (Iterating root.listNodes() below rebuilt every demolished building in the far view, seen live in tile mode 2026-11-24.)
{ const live = new Set(); const walk = (n) => { live.add(n); n.listChildren().forEach(walk); }; scene.listChildren().forEach(walk);
  for (const n of root.listNodes()) if (!live.has(n)) n.dispose(); }
const buffer = root.listBuffers()[0];
const instExt = doc.createExtension(EXTMeshGPUInstancing);

// materials first: drop everything but base colour
for (const m of root.listMaterials()) {
  m.setNormalTexture(null); m.setMetallicRoughnessTexture(null); m.setOcclusionTexture(null); m.setEmissiveTexture(null);
  if (NO_TEXTURE.test(m.getName())) m.setBaseColorTexture(null);
  const far = m.getExtras()?.far_color; if (far) { m.setBaseColorTexture(null); m.setBaseColorFactor([...far, 1]); } // townhouse kit: mean colour from far away (their textures are ~3 MB)
  if (/^cobble/.test(m.getName())) { m.setBaseColorTexture(null); m.setBaseColorFactor([0.43, 0.38, 0.34, 1]); } // 1024 px paving: flat stone from far away (0.18 MB)
  if (/^roof_hall/.test(m.getName())) { m.setBaseColorTexture(null); m.setBaseColorFactor([0.42, 0.2, 0.14, 1]); } // one big barrel roof: a flat terracotta from far away saves 0.2 MB
}

const meshCentre = (mesh, M) => { // world xz of the local bounding-box centre
  let lo = [1e18, 1e18, 1e18], hi = [-1e18, -1e18, -1e18];
  for (const p of mesh.listPrimitives()) { const a = p.getAttribute("POSITION"); const mn = a.getMin([]), mx = a.getMax([]); for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], mn[k]); hi[k] = Math.max(hi[k], mx[k]); } }
  const c = lo.map((v, k) => (v + hi[k]) / 2); return [wx(M, c[0], c[1], c[2]), wz(M, c[0], c[1], c[2])];
};
// Interior-only primitives inside kept meshes (the shop "bones" carry their stairs, partitions, slabs and landings): not visible from outside.
const INTERIOR = /^(ls_bones_(stair|partition|slab|landing)|TeaProp|PlazaFountainGarden)/;
{
  const seenM = new Set(); let gone = 0;
  for (const n of root.listNodes()) {
    const mesh = n.getMesh(); if (!mesh || seenM.has(mesh) || DROP.test(n.getName())) continue; seenM.add(mesh);
    for (const prim of mesh.listPrimitives()) if (INTERIOR.test(prim.getMaterial()?.getName() ?? "")) { mesh.removePrimitive(prim); prim.dispose(); gone++; }
  }
  console.log(`removed ${gone} interior-only primitives`);
}
// Keep the shared tree cards and their trunk geometry together. Collapsing
// the cards can leave isolated-looking patches of canopy from the aerial view.
const TREE = /^(ls_tree|Tree_)/, BLD_RATIO = Number(process.env.BLD_RATIO ?? 0.3), KIT_RATIO = Number(process.env.KIT_RATIO ?? 0.15);
{
  const done = new Set();
  for (const n of root.listNodes()) {
    const mesh = n.getMesh(); if (!mesh || done.has(mesh) || DROP.test(n.getName())) continue; done.add(mesh);
    if (TREE.test(n.getName()) || /^Kit_hall/.test(n.getName())) continue;
    const kit = /^Kit_(shop|garden|orchard)/.test(n.getName());
    const ratio = kit ? KIT_RATIO : BLD_RATIO;
    const err = kit ? Number(process.env.KIT_ERR ?? 0.3) : Number(process.env.BLD_ERR ?? 0.05);
    for (const prim of mesh.listPrimitives()) {
      const idx = prim.getIndices(); if (!idx || prim.getMode() !== 4) continue; const ia = idx.getArray();
      if (ia.length < 90) continue; // tiny pieces (doors, lamps) are cheaper left alone
      const pos = prim.getAttribute("POSITION").getArray(); let src = Uint32Array.from(ia);
      // flat ground (roads, junctions, sidewalks, plaza, lawns, patios) is separate quads: the simplifier deletes whole quads, leaving holes onto the sea
      // (the light-blue squares at every junction in the tile-mode aerial). It is cheap already, so it stays whole.
      { let y0 = Infinity, y1 = -Infinity; for (const i of src) { const y = pos[3 * i + 1]; if (y < y0) y0 = y; if (y > y1) y1 = y; } if (y1 - y0 < 0.6) continue; }
      if (/^Kit_(shop|hall|garden|orchard)/.test(n.getName())) { // UV seams leave equal positions on separate vertices, which the simplifier treats as locked borders (stuck at 73%): collapse them onto one representative first
        const rep = new Map(); src = src.map(i => { const k = `${pos[3 * i]},${pos[3 * i + 1]},${pos[3 * i + 2]}`; if (!rep.has(k)) rep.set(k, i); return rep.get(k); });
      }
      // the market hall is trusswork that edge collapse stops short on (4618 -> 3741 tris at any ratio): from far away it only needs a silhouette, so the topology-blind simplifier does it
      const target = Math.max(36, Math.floor(ia.length * ratio / 3) * 3);
      const [ni] = /^Kit_hall/.test(n.getName()) ? MeshoptSimplifier.simplifySloppy(src, pos, 3, null, target, err) : MeshoptSimplifier.simplify(src, pos, 3, target, err);
      if (/^Kit_hall/.test(n.getName()) && prim.getAttribute("NORMAL")) { // sloppy keeps each surviving vertex's original normal while its triangles now span other faces (blotchy): smooth the normals from the new triangles
        const nm = new Float32Array(pos.length);
        for (let t = 0; t < ni.length; t += 3) {
          const [a, b, c] = [ni[t] * 3, ni[t + 1] * 3, ni[t + 2] * 3], e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
          const f = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]; // area-weighted
          for (const v of [a, b, c]) for (let k = 0; k < 3; k++) nm[v + k] += f[k];
        }
        for (let v = 0; v < nm.length; v += 3) { const l = Math.hypot(nm[v], nm[v + 1], nm[v + 2]); if (l > 0) { nm[v] /= l; nm[v + 1] /= l; nm[v + 2] /= l; } else nm[v + 1] = 1; } // a vertex no triangle uses points up
        prim.getAttribute("NORMAL").setNormalized(false).setArray(nm);
      }
      prim.setIndices(doc.createAccessor().setArray(ia.length < 65536 || Math.max(...ni) < 65536 ? Uint16Array.from(ni) : ni).setType("SCALAR").setBuffer(buffer));
    }
  }
}
const groups = new Map(); // leaf index -> parent node `shell_<id>`
const group = li => { let g = groups.get(li); if (!g) { g = doc.createNode(`shell_${layoutIds[li]}`); scene.addChild(g); groups.set(li, g); } return g; };
const wx = (M, x, y, z) => M[0] * x + M[4] * y + M[8] * z + M[12], wz = (M, x, y, z) => M[2] * x + M[6] * y + M[10] * z + M[14];
const owners = new Map(); for (const n of root.listNodes()) { const m = n.getMesh(); if (m) owners.set(m, (owners.get(m) ?? 0) + 1); }
let kept = 0, dropped = 0, trisIn = 0, shared = 0;
const placements = new Map(); // leaf index -> Map(mesh -> [world matrix]): trees and props placed many times
for (const n of [...root.listNodes()]) {
  const mesh = n.getMesh(); if (!mesh) continue;
  if (DROP.test(n.getName())) { dropped++; continue; }
  kept++;
  const M = n.getWorldMatrix();
  const inst = n.getExtension("EXT_mesh_gpu_instancing");
  if (inst) { // instanced (trees, doors): one instanced child per tile, the instances whose position falls in it
    const tr = inst.getAttribute("TRANSLATION"), a = tr.getArray(), cnt = tr.getCount(); const per = new Map();
    for (let i = 0; i < cnt; i++) { const li = leaf[cellOf(wx(M, a[i * 3], a[i * 3 + 1], a[i * 3 + 2]), wz(M, a[i * 3], a[i * 3 + 1], a[i * 3 + 2]))]; (per.get(li) ?? per.set(li, []).get(li)).push(i); }
    for (const [li, keep] of per) {
      const im = instExt.createInstancedMesh();
      for (const sem of inst.listSemantics()) {
        const acc = inst.getAttribute(sem), arr = acc.getArray(), sz = acc.getElementSize(); const out = new arr.constructor(keep.length * sz);
        keep.forEach((i, o) => { for (let c = 0; c < sz; c++) out[o * sz + c] = arr[i * sz + c]; });
        im.setAttribute(sem, doc.createAccessor().setArray(out).setType(acc.getType()).setNormalized(acc.getNormalized()).setBuffer(buffer));
      }
      group(li).addChild(doc.createNode(n.getName()).setMesh(mesh).setMatrix(M).setExtension("EXT_mesh_gpu_instancing", im));
    }
    trisIn += (mesh.listPrimitives().reduce((s, p) => s + (p.getIndices()?.getCount() ?? 0) / 3, 0)) * cnt;
    continue;
  }
  if (owners.get(mesh) > 1) { // one mesh placed by several nodes (props): keep it shared (named, so join leaves it alone) and put each placement in the tile of its position
    const [bx, bz] = meshCentre(mesh, M); const li = leaf[cellOf(bx, bz)];
    let byMesh = placements.get(li); if (!byMesh) placements.set(li, byMesh = new Map());
    (byMesh.get(mesh) ?? byMesh.set(mesh, []).get(mesh)).push(M); shared++; continue;
  }
  // plain mesh: split every primitive by triangle centroid into tiles
  const byLeaf = new Map();
  for (const prim of mesh.listPrimitives()) {
    if (prim.getMode() !== 4) continue;
    const pos = prim.getAttribute("POSITION").getArray(), idx = prim.getIndices()?.getArray(); const nt = (idx ? idx.length : pos.length / 3) / 3; const per = new Map();
    for (let t = 0; t < nt; t++) {
      let cx = 0, cz = 0, x0 = 1e18, x1 = -1e18, z0 = 1e18, z1 = -1e18;
      for (let k = 0; k < 3; k++) { const v = idx ? idx[t * 3 + k] : t * 3 + k; const X = wx(M, pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]), Z = wz(M, pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]); cx += X; cz += Z; x0 = Math.min(x0, X); x1 = Math.max(x1, X); z0 = Math.min(z0, Z); z1 = Math.max(z1, Z); }
      const li = Math.max(x1 - x0, z1 - z0) > BIG_TRI ? core : leaf[cellOf(cx / 3, cz / 3)];
      (per.get(li) ?? per.set(li, []).get(li)).push(t);
    }
    trisIn += nt;
    for (const [li, tris] of per) (byLeaf.get(li) ?? byLeaf.set(li, []).get(li)).push({ prim, tris });
  }
  for (const [li, parts] of byLeaf) {
    const m = doc.createMesh("");
    for (const { prim, tris } of parts) { const p = prim.clone(); subset(doc, p, Int32Array.from(tris)); m.addPrimitive(p); }
    group(li).addChild(doc.createNode("").setMesh(m).setMatrix(M));
  }
}
// Placements of one mesh in one tile become ONE instanced node: a tree placed 20 times in a tile was 20 x its primitives in draw calls
// (1,226 of the LOD's 1,542 draws were such trees and props). A lone placement stays a plain node.
let instBatches = 0;
for (const [li, byMesh] of placements) for (const [mesh, ms] of byMesh) {
  if (ms.length < 2) { group(li).addChild(doc.createNode("").setMesh(mesh).setMatrix(ms[0])); continue; }
  const T = new Float32Array(ms.length * 3), R = new Float32Array(ms.length * 4), S = new Float32Array(ms.length * 3), tmp = doc.createNode("");
  ms.forEach((M, i) => { tmp.setMatrix(M); T.set(tmp.getTranslation(), i * 3); R.set(tmp.getRotation(), i * 4); S.set(tmp.getScale(), i * 3); });
  tmp.dispose();
  const acc = (arr, type) => doc.createAccessor().setType(type).setArray(arr).setBuffer(buffer);
  const im = instExt.createInstancedMesh().setAttribute("TRANSLATION", acc(T, "VEC3")).setAttribute("ROTATION", acc(R, "VEC4")).setAttribute("SCALE", acc(S, "VEC3"));
  group(li).addChild(doc.createNode(`${mesh.getName()}__inst`).setMesh(mesh).setExtension("EXT_mesh_gpu_instancing", im)); instBatches++;
}
// Far trees: from the aerial a tree is a blob, but each real tree is 2-10 alpha-masked textured primitives (~700 draws, ~2.2M tris in the
// LOD). Replace every tree / hero-tree placement (plain or instanced) by a flat-coloured 44-tri trunk + crown proxy, baked into ONE mesh per
// tile with one primitive per colour. LOD_TREE_DETAIL=1 keeps the real trees.
const FAR_TREE = /^(Tree_real_|Tree_packtree|ls_tree|LIB_hero_)/;
const lin = c => [...c.map(x => Math.pow(x, 2.2)), 1];
const TRUNK = "trunk", crownColour = name => /cherry|sakura/i.test(name) ? "cherry" : /jacaranda/i.test(name) ? "jacaranda" : /birch|poplar|larch|willow/i.test(name) ? "light" : "green";
const COLOURS = { trunk: [0.30, 0.22, 0.15], cherry: [0.80, 0.55, 0.65], jacaranda: [0.55, 0.45, 0.72], light: [0.50, 0.60, 0.28], green: [0.28, 0.42, 0.20] };
const proxyMat = {}; for (const [k, c] of Object.entries(COLOURS)) proxyMat[k] = doc.createMaterial(`far_tree_${k}`).setBaseColorFactor(lin(c)).setRoughnessFactor(1).setMetallicFactor(0).setDoubleSided(true);
const trs = (t, q, sc) => { const [x, y, z, w] = q, [sx, sy, sz] = sc;
  return [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0, 2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0, 2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0, t[0], t[1], t[2], 1]; };
const mul = (A, B) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += A[k * 4 + r] * B[c * 4 + k]; return o; };
const meshBox = (mesh) => { const b = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9];
  for (const pr of mesh.listPrimitives()) { const a = pr.getAttribute("POSITION"), v = [0, 0, 0]; for (let i = 0; i < a.getCount(); i++) { a.getElement(i, v); for (let k = 0; k < 3; k++) { if (v[k] < b[k]) b[k] = v[k]; if (v[k] > b[k + 3]) b[k + 3] = v[k]; } } } return b; };
// 44-tri tree in mesh-local space: [colourKey, [x,y,z] x3] triangles, wound outward
const treeTris = (b, crown) => { const cx = (b[0] + b[3]) / 2, cz = (b[2] + b[5]) / 2, y0 = b[1], h = b[4] - b[1], r = Math.max(b[3] - b[0], b[5] - b[2]) / 2 * 0.9, out = [];
  const ring = (y, rad, n) => Array.from({ length: n }, (_, i) => [cx + rad * Math.cos(i / n * 2 * Math.PI), y, cz + rad * Math.sin(i / n * 2 * Math.PI)]);
  const side = (A, B, key, cy) => { for (let i = 0; i < A.length; i++) { const j = (i + 1) % A.length; out.push([key, A[i], B[i], B[j], cy], [key, A[i], B[j], A[j], cy]); } };
  const fan = (R, apex, key, cy) => { for (let i = 0; i < R.length; i++) out.push([key, R[i], apex, R[(i + 1) % R.length], cy]); };
  const tr = r * 0.12, trunk0 = ring(y0, tr, 6), trunk1 = ring(y0 + h * 0.45, tr, 6); side(trunk0, trunk1, TRUNK, y0 + h * 0.2);
  const r1 = ring(y0 + h * 0.4, r, 8), r2 = ring(y0 + h * 0.72, r * 0.7, 8); side(r1, r2, crown, y0 + h * 0.6);
  fan(r2, [cx, y0 + h, cz], crown, y0 + h * 0.8); fan([...r1].reverse(), [cx, y0 + h * 0.3, cz], crown, y0 + h * 0.3);
  const ctr = [cx, y0 + h * 0.55, cz]; // convex enough: flip any triangle whose normal points toward the middle of the tree
  for (const t of out) { const [, A, B, C] = t, e1 = B.map((x, k) => x - A[k]), e2 = C.map((x, k) => x - A[k]), n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    if (n.reduce((a, x, k) => a + x * ((A[k] + B[k] + C[k]) / 3 - ctr[k]), 0) < 0) { t[2] = C; t[3] = B; } }
  return { out, cx, cz }; };
const bake = new Map(); // group node -> Map(colourKey -> number[] world positions)
let treesBaked = 0;
if (process.env.LOD_TREE_DETAIL !== "1") for (const g of groups.values()) for (const n of [...g.listChildren()]) {
  const mesh = n.getMesh(); if (!mesh || !FAR_TREE.test(mesh.getName())) continue;
  const ext = n.getExtension("EXT_mesh_gpu_instancing"), N = n.getMatrix(), mats = [];
  if (ext) { const T = ext.getAttribute("TRANSLATION")?.getArray(), R = ext.getAttribute("ROTATION")?.getArray(), S = ext.getAttribute("SCALE")?.getArray(), cnt = ext.listAttributes()[0].getCount();
    for (let i = 0; i < cnt; i++) mats.push(mul(N, trs(T ? [T[i * 3], T[i * 3 + 1], T[i * 3 + 2]] : [0, 0, 0], R ? [R[i * 4], R[i * 4 + 1], R[i * 4 + 2], R[i * 4 + 3]] : [0, 0, 0, 1], S ? [S[i * 3], S[i * 3 + 1], S[i * 3 + 2]] : [1, 1, 1]))); }
  else mats.push(N);
  const { out } = treeTris(meshBox(mesh), crownColour(mesh.getName()));
  let per = bake.get(g); if (!per) bake.set(g, per = new Map());
  for (const M of mats) { treesBaked++;
    for (const [key, a, b2, c, [cy]] of out.map(t => [t[0], t[1], t[2], t[3], [t[4]]])) {
      const P = [a, b2, c].map(v => [wx(M, v[0], v[1], v[2]), M[1] * v[0] + M[5] * v[1] + M[9] * v[2] + M[13], wz(M, v[0], v[1], v[2])]);
      const e1 = P[1].map((x, k) => x - P[0][k]), e2 = P[2].map((x, k) => x - P[0][k]), nrm = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const arr = per.get(key) ?? per.set(key, []).get(key); for (const q of P) arr.push(...q, ...nrm); } }
  n.dispose(); }
for (const [g, per] of bake) { const mesh = doc.createMesh("");
  for (const [key, arr] of per) { const f = Float32Array.from(arr), cnt = f.length / 6, P = new Float32Array(cnt * 3), Nn = new Float32Array(cnt * 3);
    for (let i = 0; i < cnt; i++) { P.set(f.subarray(i * 6, i * 6 + 3), i * 3); const nx = f[i * 6 + 3], ny = f[i * 6 + 4], nz = f[i * 6 + 5], l = Math.hypot(nx, ny, nz) || 1; Nn.set([nx / l, ny / l, nz / l], i * 3); }
    const acc = (a) => doc.createAccessor().setType("VEC3").setArray(a).setBuffer(buffer);
    mesh.addPrimitive(doc.createPrimitive().setAttribute("POSITION", acc(P)).setAttribute("NORMAL", acc(Nn)).setMaterial(proxyMat[key])); }
  g.addChild(doc.createNode("").setMesh(mesh)); }
console.log(`far trees: ${treesBaked} baked into ${bake.size} tile meshes`);
// remove the original nodes (everything not under a shell_ group), then everything they alone referenced
for (const n of [...scene.listChildren()]) if (!n.getName().startsWith("shell_")) n.dispose();
for (const n of root.listNodes()) if (!n.getName().startsWith("shell_") && n.listParents().every(p => p === scene)) n.dispose();
for (const n of root.listNodes()) n.setExtension("KHR_lights_punctual", null);
await doc.transform(prune({ keepLeaves: false }), dedup());
const draws = () => root.listMeshes().reduce((a, m) => a + m.listPrimitives().length, 0);
const before = draws();
await doc.transform(join({ keepMeshes: false, keepNamed: true }), prune({ keepLeaves: false, keepAttributes: false })); // fewer draw calls: one primitive per material per tile
console.log(`kept ${kept} nodes, dropped ${dropped}; ${groups.size} tile groups, ${shared} shared-mesh placements in ${instBatches} instanced batches; ${Math.round(trisIn)} tris in; draw calls ${before} -> ${draws()}`);
// far view: textures capped at 512 px (the 1k ground maps alone were ~6 MB of a 9 MB LOD; from 100+ m 512 px is plenty). slim_textures.py
// rewrites buffer views, so it runs before meshopt (whose extension points into the buffer by offset)
const tmp = `${tmpdir()}/split_lod_${process.pid}.glb`;
for (const e of doc.getRoot().listExtensionsUsed()) if (e.extensionName === "EXT_meshopt_compression") e.dispose();   // plain views for the Python rewrite
writeFileSync(tmp, Buffer.from(await io.writeBinary(doc)));
execFileSync("python3", ["tools/city3/slim_textures.py", tmp, tmp, "--max", "512"], { stdio: ["ignore", "ignore", "inherit"] });
const slim = await io.read(tmp); unlinkSync(tmp);
await slim.transform(meshopt({ encoder: MeshoptEncoder, level: "high" })); // quantizes positions/normals/UVs, then compresses
const out = Buffer.from(await io.writeBinary(slim));
for (const f of readdirSync(DIR)) if (/^lod\.[0-9a-f]+\.glb$/.test(f)) unlinkSync(`${DIR}/${f}`);
const name = `lod.${createHash("sha1").update(out).digest("hex").slice(0, 10)}.glb`;
writeFileSync(`${DIR}/${name}`, out);
console.log(`${name}: ${(out.length / 1e6).toFixed(2)} MB`);
if (out.length > MAX_BYTES) { console.error(`far LOD is ${(out.length / 1e6).toFixed(2)} MB, over the ${(MAX_BYTES / 1e6).toFixed(1)} MB budget`); process.exit(1); }
