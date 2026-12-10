// The published Mode SDK contract returned by MCP `get_mode_schema` and
// `vjfx-mode` docs. Lives next to the validator so the schema cannot drift.
// Original MIT-licensed work for VJFX.
import { MODE_LIMITS, MODE_ID_RE, CONTROL_KEY_RE } from './limits';
import { SDK_UNIFORMS, PREV_FRAME_UNIFORM } from './glsl';
import { ENGINE_OWNED_GROUPS, GROUP_BOUNDARY_MESSAGE, USER_MODE_CONTROL_GROUPS } from './manifest';
import { ALLOWED_MODE_FILES } from './safePath';

export function getModeSchemaDoc() {
  return {
    apiVersion: '1.0',
    schemaVersion: '1',
    tier: 'shader',
    summary: 'A VJFX Tier 1 mode is a folder with manifest.json + shader.frag (and an optional MIT LICENSE). The same contract is used for custom user modes, new default modes, and addon packs built through vjfx-mcp.',
    controlBoundary: {
      allowedGroups: [...USER_MODE_CONTROL_GROUPS],
      engineOwnedGroups: [...ENGINE_OWNED_GROUPS],
      defaultGroup: 'mode',
      rule: GROUP_BOUNDARY_MESSAGE,
      notes: [
        'Set group on a control or a section. dynamicsKeys still promote those keys into Dynamics.',
        'Section titles such as "Colour" or "Look" are only labels inside Mode or Dynamics; they never place a control in the engine-owned Color or Look groups.',
        'A manifest that sets group to look, color, symmetry, camera, audio, presets, output, settings, or material is rejected with control.group.',
      ],
    },
    package: {
      folderName: `Must match ${MODE_ID_RE} and is the mode id.`,
      files: {
        required: ['manifest.json', 'shader.frag (or the file named by manifest.entry)'],
        optional: ['LICENSE', 'README.md'],
        allowedBasenames: [...ALLOWED_MODE_FILES],
        textures: 'Declared in the schema but not loaded in this build (Phase 4).',
      },
      limits: { ...MODE_LIMITS },
    },
    manifest: {
      required: ['schemaVersion', 'apiVersion', 'id', 'name', 'version', 'author.name', 'license', 'tier', 'entry', 'controls'],
      id: `Slug matching ${MODE_ID_RE}; must not collide with a built-in mode name or alias.`,
      controlKey: `Must match ${CONTROL_KEY_RE}. The engine stores P as u_<id>_<key>; the shader always sees u_<key>.`,
      controlTypes: ['slider', 'select', 'check', 'color'],
      controls: 'Array of sections { title, group?: "mode"|"dynamics", ctls: Control[] }. At most MODE_LIMITS.sections sections and MODE_LIMITS.controls controls.',
      dynamicsKeys: 'Optional list of control keys (up to MODE_LIMITS.dynamicsKeys) promoted into the Dynamics section.',
    },
    glsl: {
      entryPoint: 'vec4 render(vec2 uv) { ... }',
      preamble: 'VJFX prepends #version 300 es, precision, vUv, fragColor, and the SDK + control uniforms. Authors must not write #version, #extension, #include, #pragma, uniform, in/out, or void main().',
      sdkUniforms: SDK_UNIFORMS.map(([type, name]) => ({ type, name })),
      feedbackUniform: PREV_FRAME_UNIFORM,
      controlUniforms: 'Each manifest control is declared as uniform <type> u_<key>; types are float, int, bool, or vec3 (color, linear). A slider is `int` when min, max and step are all whole numbers and step >= 1 (and every select is `int`): GLSL will not mix int and float, so cast with float(u_key). Compile errors only show up in preview_mode / inspect_running_mode.',
      loopBudget: `Constant for-loop bounds above ${MODE_LIMITS.loopWarn} warn; while(true) is an error. A mode that blows the live frame budget is quarantined until its files change.`,
    },
    tooling: {
      cli: 'vjfx-mode init | validate | list | status',
      mcp: ['list_modes', 'get_mode_schema', 'scaffold_mode', 'validate_mode', 'update_mode', 'write_mode_files', 'inspect_running_mode', 'trigger_reload', 'start_preview_engine', 'preview_mode', 'review_mode', 'check_mode_quality', 'set_active_mode', 'get_engine_stats', 'set_audio_scenario', 'get_director_style', 'set_director_style', 'plan_session', 'run_director_take', 'render_formats', 'draft_metadata'],
      directorLoop: 'get_director_style (rules as data + JSON Schema) -> plan_session (offline plan from energy, sections or a licensed track) -> run_director_take (TEST engine, licensed audio) -> render_formats (Perfect renders: 4K 16:9, native 4K 9:16, 1080x1920 highlight, 1920x1080 cut) -> draft_metadata. Files stay under VJFX_DIRECTOR_DIR.',
      previewLoop: 'start_preview_engine -> preview_mode (image + fps + compile/quarantine) -> critique -> write_mode_files -> preview_mode again (>= 2 revisions). Then review_mode (static gates) and check_mode_quality (full bleed at 16:9 and 9:16, idle look, fps) until pass is true. Resources vjfx://guide/authoring and vjfx://recipes/index, prompts build-mode and polish-mode.',
      engine: {
        catalog: 'GET /api/modes (loopback only)',
        events: 'GET /api/modes/events (SSE)',
        status: 'GET/PUT /api/modes/status (loopback only; compile and quarantine state)',
        reload: 'POST /api/modes/reload (loopback only; rescans and notifies the engine)',
      },
    },
  } as const;
}
