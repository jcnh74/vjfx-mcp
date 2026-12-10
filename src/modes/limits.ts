// VJFX user modes: the published technical limits.
// One table shared by the engine loader, the native/Vite scanners and the
// future `vjfx-mode` CLI so every surface rejects or warns on the same numbers.
// Original MIT-licensed work for VJFX.

export const MODE_LIMITS = {
  /** Mode SDK contract this build implements. */
  apiVersions: ['1.0'] as readonly string[],
  /** Manifest format version. */
  schemaVersions: ['1'] as readonly string[],
  /** Tier 1 shader package (manifest + shader, no textures). */
  packageBytes: 8 * 1024 * 1024,
  /** Package ceiling once local textures are allowed (Phase 4). Scanners stop walking past this. */
  packageBytesWithTextures: 25 * 1024 * 1024,
  /** GLSL source after the SDK preamble. */
  shaderBytes: 256 * 1024,
  manifestBytes: 64 * 1024,
  controls: 24,
  /** Soft hint: above this the panel gets crowded. */
  controlsWarn: 16,
  sections: 8,
  presets: 8,
  /** Textures are declared in the schema but loaded only from Phase 4. */
  textures: 4,
  textureMaxSide: 2048,
  feedbackBuffers: 1,
  resolutionScaleMin: 0.25,
  resolutionScaleMax: 1.0,
  dynamicsKeys: 5,
  nameMaxChars: 32,
  /** Static GLSL lint: constant loop bounds above this get a warning. */
  loopWarn: 256,
  /** 64x64 warm-up draw must finish within this before the mode may go live. */
  warmupSize: 64,
  warmupMs: 120,
  /** Live frame budget (soft): EMA above this is a warning, Auto Quality may drop resolution. */
  frameSoftMs: 18,
  /** Live frame budget (hard): one frame above this quarantines. */
  frameHardOnceMs: 500,
  /** Live frame budget (hard): this many consecutive frames above frameHardRunMs quarantine. */
  frameHardRunMs: 200,
  frameHardRunCount: 3,
  /** Frames ignored after activation / hot swap (shader compile + first-use stalls). */
  frameGraceFrames: 20,
} as const;

/** Mode id: stable slug, also the folder name convention. */
export const MODE_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
/** Control key: becomes the GLSL uniform `u_<key>`. */
export const CONTROL_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
