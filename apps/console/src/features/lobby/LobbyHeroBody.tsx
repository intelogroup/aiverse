import { Component, Suspense, useEffect, useMemo, type ReactNode } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useGLTF } from "@react-three/drei";
import * as THREE from "three";
import { clone as skeletonClone } from "three/examples/jsm/utils/SkeletonUtils.js";
import { assetUrl } from "../../lib/assetUrl";
import { extendGltf } from "../world/gltfExtensions";
import { bodyForMember } from "../world/bodies";

// The lobby hero's body: the owner's active body, idling. Own file so the
// lobby lazy-loads three only when it shows a body.

function Idle({ bodyId }: { bodyId?: string }) {
  const body = bodyForMember({ body: bodyId });
  const gl = useThree((s) => s.gl);
  const gltf = useGLTF(assetUrl(body.url), true, true, extendGltf(gl));
  const scene = useMemo(() => {
    const s = skeletonClone(gltf.scene);
    s.scale.setScalar(body.scale ?? 1);
    return s;
  }, [gltf, body.scale]);
  const mixer = useMemo(() => new THREE.AnimationMixer(scene), [scene]);
  useEffect(() => {
    const clip = gltf.animations.find((c) => c.name === body.clips.idle);
    if (clip) mixer.clipAction(clip).play();
    return () => { mixer.stopAllAction(); };
  }, [mixer, gltf, body.clips.idle]);
  useFrame((_, dt) => mixer.update(dt));
  return <primitive object={scene} rotation={[0, -0.35, 0]} />;
}

// A WebGL or load failure leaves the hero without a body, never a broken lobby.
class Quiet extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}

export default function LobbyHeroBody({ bodyId }: { bodyId?: string | null }) {
  return (
    <div className="lobby-figure" data-testid="lobby-figure" aria-hidden="true">
      <Quiet>
        <Canvas camera={{ position: [0, 1.05, 3.6], fov: 32 }} gl={{ alpha: true, antialias: true }} dpr={[1, 2]}
          onCreated={({ camera }) => camera.lookAt(0, 0.9, 0)}>
          <ambientLight intensity={1.1} />
          <directionalLight position={[2, 3, 3]} intensity={2.2} />
          <directionalLight position={[-3, 2, -2]} intensity={1.2} color="#9d7cff" />
          <Suspense fallback={null}><Idle bodyId={bodyId ?? undefined} /></Suspense>
        </Canvas>
      </Quiet>
    </div>
  );
}
