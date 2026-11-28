// A reverse-proxied frontend can retain its browser Origin while the Worker
// receives the upstream URL. Only one exact, explicitly configured HTTPS origin
// may join the Worker's own origin; this never supplies an identity.
export function configuredPublicOrigin(env = {}) {
  const value = env.PUBLIC_ORIGIN;
  if (typeof value !== 'string' || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password && !url.hostname.includes('*') ? value : null;
  } catch { return null; }
}

export function isAllowedOrigin(request, env = {}) {
  if (!['same-origin', 'none', null].includes(request.headers.get('sec-fetch-site'))) return false;
  const supplied = request.headers.get('origin');
  return supplied === new URL(request.url).origin ||
    (configuredPublicOrigin(env) !== null && supplied === configuredPublicOrigin(env));
}
