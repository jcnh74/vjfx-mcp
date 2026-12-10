// The control and spec shapes a validated manifest projects onto (the same shapes the VJFX app's panel consumes).
// Original MIT-licensed work for VJFX.
export type Ctl = { key: string; label: string; type: 'slider' | 'knob' | 'select' | 'check' | 'color' | 'action'; min?: number; max?: number; step?: number; snap?: number; options?: string[] | Record<string, string | number>; confirm?: string; /** Show only when params[key] is one of `in`. */ visibleIf?: { key: string; in: Array<string | number | boolean> } };
export type ModeSectionGroup = 'mode' | 'dynamics';
export type ModeSection = { title: string; ctls: Ctl[]; /** Set on user/MCP modes so layout never infers Look/Color/etc. from a section title. */ group?: ModeSectionGroup };
export type ModeSpec = { sections: ModeSection[]; defaults: Record<string, any>; presets: Record<string, Record<string, any>> };
