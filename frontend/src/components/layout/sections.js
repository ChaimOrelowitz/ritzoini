// The app's sections: which exist, where each one starts, and which one a page
// belongs to. Colors live in index.css under `.layout[data-section=…]`.
//
// `dormant` sections are out of use: hidden from the switcher, but their pages,
// routes and data are left intact. Flip the flag to bring one back.
// `paths` are the addresses that belong to a section; `/calendar` is shared, and
// every address not listed anywhere belongs to Ritzoini.
export const SECTIONS = [
  { key: 'ritzoini',   label: 'Ritzoini',       home: '/',          paths: [] },
  { key: 'one-on-one', label: 'One-On-One',     home: '/oo',        paths: ['/oo'], dormant: true },
  { key: 'peer-sup',   label: 'Links',          home: '/ps',        paths: ['/ps'] },
  // No pages yet: give it a home, paths and nav links before waking it up.
  { key: 'second-co',  label: 'Second company', home: '/',          paths: [], dormant: true },
  { key: 'portal',     label: 'Portal POC',     home: '/portalPOC', paths: ['/portalPOC'], dormant: true },
];

const SHARED_PATHS = ['/calendar'];
const STORAGE_KEY = 'app_section';

const under = (pathname, base) => pathname === base || pathname.startsWith(`${base}/`);

export function rememberedSection() {
  let saved = null;
  try { saved = localStorage.getItem(STORAGE_KEY); } catch { /* storage blocked */ }
  // A section remembered from before it went dormant falls back to Ritzoini.
  return SECTIONS.some(s => s.key === saved && !s.dormant) ? saved : 'ritzoini';
}

export function rememberSection(key) {
  try { localStorage.setItem(STORAGE_KEY, key); } catch { /* storage blocked */ }
}

// The address decides. Only a shared page falls back to `cameFrom`.
export function sectionForPath(pathname, cameFrom) {
  if (SHARED_PATHS.some(p => under(pathname, p))) return cameFrom;
  const owner = SECTIONS.find(s => !s.dormant && s.paths.some(p => under(pathname, p)));
  return owner ? owner.key : 'ritzoini';
}
