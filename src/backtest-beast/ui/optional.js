// Modules other parts of v2 add (CONTRACT.md section 12): loaded only when the file exists, so the app builds and
// runs before they land. import.meta.glob lists the files that exist at build time and never fails on a missing one.
const MODS = import.meta.glob(['../data/panel.js', '../data/universes.js']);

const cache = new Map();
/** Load an optional module by its path relative to ui/ ('../data/panel.js'); resolves null when it does not exist. */
export function optionalModule(path) {
  if (!cache.has(path)) {
    const load = MODS[path];
    cache.set(path, load ? load().catch((e) => { console.error(`Could not load ${path}:`, e); return null; }) : Promise.resolve(null));
  }
  return cache.get(path);
}

/** True when the module is part of this build. */
export const hasModule = (path) => !!MODS[path];
