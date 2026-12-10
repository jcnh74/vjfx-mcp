# VJFX example user modes (MIT)

Official Tier 1 shader packages. VJFX.app copies these into `~/Documents/VJFX/Modes`
the first time it runs (only when that folder does not exist yet). Copy one, change
its `id` and `name`, and edit `shader.frag`: the engine hot-reloads on save.

- `kaleido-lotus`: kaleidoscopic fractal petals, audio-pulsed (controls: petals, speed, scale, pulse, tint)
- `portal-feedback`: one-buffer feedback tunnel (`render.feedback: true`, samples `uPrevFrame`)

A shader defines `vec4 render(vec2 uv)` and returns linear HDR colour. The SDK preamble
provides `uResolution, uTime, uDt, uAspect, uFrame, uSeed`, audio `uKick, uBass, uMid,
uHigh, uSub, uSnare, uHat, uLevel, uEnergy, uOnset, uBeatPhase, uBeatDetected`, and one
uniform per control: `u_<key>` (slider -> float/int, check -> bool, color -> vec3 linear,
select -> int index).
