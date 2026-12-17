import * as THREE from "three";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { TILES } from "./tilesMode";
import { deferTextures } from "./deferTextures";

// world-city3.glb ships KHR_texture_basisu (KTX2) textures AND EXT_meshopt_compression
// geometry. three's GLTFLoader fails on the textures unless a KTX2Loader is attached
// (and a KTX2Loader throws unless detectSupport() has run against the live renderer
// first), and it throws at parse time on the geometry unless setMeshoptDecoder() was
// called — so every console GLTF load routes through here (drei useGLTF via extendGltf,
// DistrictWorld's streaming loader directly) and this is the one place both are
// attached (guarded by tests/meshopt-decoder.test.ts). The drei fleet loaded through
// extendGltf alone carried no meshopt decoder until this was fixed (AIVERSE-2).
// The transcoder itself is served from /basis/ (three's basis_transcoder.js/.wasm).
// The loader param is a structural method type: drei's extendLoader speaks
// three-stdlib's GLTFLoader while DistrictWorld builds three/addons' — method
// bivariance lets both satisfy this shape without importing either loader class.
type GltfLoaderLike = {
  setKTX2Loader(loader: KTX2Loader): unknown;
  setMeshoptDecoder(decoder: typeof MeshoptDecoder): unknown;
  register?(cb: (parser: unknown) => object): unknown;
};
let ktx2: KTX2Loader | null = null;
let primed = false;

export function configureGltfLoader(loader: GltfLoaderLike, renderer?: THREE.WebGLRenderer): void {
  if (!ktx2) ktx2 = new KTX2Loader().setTranscoderPath("/basis/");
  if (renderer && !primed) {
    ktx2.detectSupport(renderer);
    // Start the transcoder workers now (fetch + compile basis_transcoder.wasm), not on the first texture request: in tile
    // mode the first request comes only after the core GLB has parsed, so every material waited gray for it.
    if (TILES) void ktx2.init().catch(() => {});
    primed = true;
  }
  loader.setKTX2Loader(ktx2);
  loader.setMeshoptDecoder(MeshoptDecoder);
  loader.register?.(() => ({ name: "release_parser", afterRoot(r: { parser?: unknown }) { delete r.parser; } }));
  if (TILES) deferTextures(loader, ktx2); // tile mode: textures stream in after the geometry has mounted (deferTextures.ts)
}

let meshoptReadyPromise: Promise<void> | null = null;

/** AIVERSE-2 readiness gate: attaching the decoder is not the same as the decoder being
 *  ready. MeshoptDecoder's WASM instantiates asynchronously, and a GLB parse that reaches
 *  an EXT_meshopt_compression bufferView while the decoder is still in its not-ready shape
 *  throws "setMeshoptDecoder must be called before loading compressed files" — the message
 *  names the remedy, not the cause (diagnosis: AIVERSE-2-DIAGNOSIS-2026-11-30). Await this
 *  once, before the first world parse; memoized, so every caller shares the one promise.
 *  MeshoptReadinessGate (GlbWorld.tsx) suspends the world subtree on it. */
export function meshoptReady(): Promise<void> {
  return (meshoptReadyPromise ??= Promise.resolve(MeshoptDecoder.ready).then(() => undefined));
}

/** drei useGLTF extendLoader form: useGLTF(url, true, true, extendGltf(gl)).
 *  The callback param is typed as object on purpose: drei's ExtendLoader speaks
 *  three-stdlib's GLTFLoader, whose KTX2Loader declaration is incompatible with
 *  @types/three's — the cast back to GltfLoaderLike happens once, here. */
export function extendGltf(renderer?: THREE.WebGLRenderer) {
  return (loader: object) => configureGltfLoader(loader as GltfLoaderLike, renderer);
}
