# Spike test 9 (pivot.md)

Pass if: the world loads, a body walks to a place, and frames reach the renderer side, on plain Node (no Bun).

    npm install && npm test

`host.ts` is the world host (child process, stands in for Electron `utilityProcess`); `main.mjs` is the parent.
Result 2026-12-16, Node 22.23, Linux container: PASS. World loads in ~250 ms, 722 frames received, `go_to stall-3` arrived 0.55 m from the stand point.

Findings:
- `NAVMESH_BIN` resolves via `import.meta.url`, so a bundled host must pass `navBin` explicitly.
- `WorldService` default `leaseS` is 30 s and cancels long actions; the local game must set a very large lease.
- Not covered: Electron's own Node/`utilityProcess`, the renderer reading frames, real GPU, Windows.
