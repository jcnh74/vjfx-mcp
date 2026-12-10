// Kaleido Lotus: VJFX example user mode. MIT License (see LICENSE).
const float TAU = 6.2831853;

vec3 palette(float t) {
  return u_tint * (0.5 + 0.5 * cos(TAU * (t + vec3(0.0, 0.33, 0.67))));
}

vec4 render(vec2 uv) {
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0) * 2.0;
  float r = length(p);
  float seg = TAU / float(u_petals);
  float a = mod(atan(p.y, p.x), seg);
  a = abs(a - seg * 0.5);
  float t = uTime * u_speed;
  vec2 q = vec2(cos(a), sin(a)) * r * u_scale * (1.0 + uBass * 0.25 * u_pulse);
  float v = 0.0;
  for (int i = 0; i < 5; i++) {
    q = abs(q) / max(dot(q, q), 1e-3) - vec2(0.9 + 0.05 * sin(t), 0.6);
    v += exp(-6.0 * abs(length(q) - 0.5));
  }
  vec3 col = palette(v * 0.15 + t * 0.1 + r * 0.3) * v * 0.35 * (1.0 + uKick * u_pulse);
  col *= smoothstep(1.6, 0.2, r);
  return vec4(col, 1.0);
}
