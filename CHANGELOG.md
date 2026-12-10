# Changelog

## 1.2.0

First public source release of the server that ships inside VJFX.app.

- Authoring tools: `list_modes`, `get_mode_schema`, `scaffold_mode`, `validate_mode`, `update_mode`, `write_mode_files`, `review_mode`.
- Running-app and test-engine tools: `inspect_running_mode`, `trigger_reload`, `start_preview_engine`, `preview_mode`, `check_mode_quality`, `set_active_mode`, `get_engine_stats`, `set_audio_scenario`.
- Auto-director session service: `plan_session`, `run_director_take`, `render_formats`, `draft_metadata`, `get_director_style`, `set_director_style`. The only music source is a file you own or have licensed.
- Prompts `build-mode`, `polish-mode`, `authoring-guide`; resources for the authoring guide, premium-mode recipes and four MIT example modes.
- stdio and loopback HTTP (bearer token) transports.
