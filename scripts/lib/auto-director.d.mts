// Types for scripts/lib/auto-director.mjs, so src/ (the vjfx-mcp director service) can import the one director
// implementation the runner uses instead of a copy. Only the surface src/ needs is declared.
// Original MIT-licensed work for VJFX.
export type DirectorAction = { kind: string; why?: string; [k: string]: unknown };
export type BarReport = { t?: number; bar?: number; index: number; energy: number; prevMean?: number; section: 'groove' | 'break' | 'drop'; early?: boolean; reported?: boolean };
export type DirectorConfig = Record<string, any>;
export const DEFAULT_CONFIG: DirectorConfig;
export const SHOWCASE: DirectorConfig['scenes'];
export function rng(seed?: number): () => number;
export function encodeOsc(address: string, args?: (string | number | boolean)[]): Uint8Array;
export function touchPlan(scene: unknown, since: number, opts?: Record<string, unknown>): Record<string, unknown>[];
export function oscFor(action: DirectorAction): Uint8Array[];
export class SectionTracker {
  constructor(opts?: Record<string, number>);
  loud: number;
  bars: BarReport[];
  feed(sample: { t: number; bar: number; bass?: number; level?: number; kick?: number }): BarReport | null;
}
export class BloomEnvelope {
  constructor(cfg?: DirectorConfig['bloomEnv']);
  e: number;
  reset(): void;
  dropPower(ratio: number): number;
  step(dtBars: number, input?: { rel?: number; section?: string; sinceDrop?: number; dropPower?: number }): number;
  values(base: { s: number; t: number }, profileName: string, e?: number): { bloomStrength: number; bloomThreshold2: number; kickBloomAmount: number };
}
export class Director {
  constructor(opts?: { config?: DirectorConfig; seed?: number; totalBars?: number; showcase?: unknown[] });
  config: DirectorConfig;
  current: Record<string, any> | undefined;
  folded: boolean;
  since: number;
  livePreset: string | null;
  r: () => number;
  strokeUntil: number;
  onBar(rep: BarReport | { index: number; section: string }): DirectorAction[];
  holdForStroke(bar: number): void;
  missing(): { mode: string }[];
}
