// The only input from a tab is its URL. Keep tracking parameters and fragments local.
export function blueskyContext(raw) {
  try {
    const url = new URL(raw);
    if (url.origin !== 'https://bsky.app' || url.username || url.password) return;
    const match = url.pathname.match(/^\/profile\/([^/]+)(?:\/(post|lists)\/([^/]+))?\/?$/);
    if (!match) return;
    const actor = decodeURIComponent(match[1]);
    if (actor.length > 2048 || !/^(?:did:[a-z]+:[A-Za-z0-9._:%-]+|(?:[a-zA-Z0-9][a-zA-Z0-9-]*\.)+[a-zA-Z][a-zA-Z0-9-]*)$/.test(actor)) return;
    const [, , section, key] = match;
    if (section && (!/^[a-zA-Z0-9._~:-]+$/.test(key) || key === '.' || key === '..')) return;
    return { type: section === 'lists' ? 'list' : section ?? 'profile', actor, ...(section && { key }) };
  } catch {
    return undefined;
  }
}
