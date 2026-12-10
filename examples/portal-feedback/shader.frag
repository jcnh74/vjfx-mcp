// Portal Feedback: VJFX example user mode. MIT License (see LICENSE).
// render.feedback = true gives uPrevFrame: last frame of this mode at this mode's resolution.
vec4 render(vec2 uv) {
  vec2 c = uv - 0.5;
  float ang = (u_twist + uMid * 2.0) * 0.02;
  mat2 rot = mat2(cos(ang), -sin(ang), sin(ang), cos(ang));
  vec2 src = rot * (c * (1.0 - u_zoom * 0.015)) + 0.5;
  vec3 prev = texture(uPrevFrame, src).rgb * u_decay;

  vec2 p = c * vec2(uAspect, 1.0);
  float radius = 0.16 + 0.04 * sin(uTime * 1.7) + uBass * 0.08;
  float ring = smoothstep(0.012, 0.0, abs(length(p) - radius));
  vec3 hue = u_rainbow ? 0.5 + 0.5 * cos(6.2831853 * (uTime * 0.07 + vec3(0.0, 0.33, 0.67))) : u_color;
  vec3 col = prev + hue * ring * u_glow * (1.0 + uKick * 2.0);
  return vec4(min(col, vec3(3.0)), 1.0);
}
