// The "hare" character for the UI, drawn as inline SVG so it stays crisp at
// any size and needs no extra image files.
//
// Injected as a string; no user data ever reaches this markup.

const EARS = `
  <g>
    <ellipse cx="44" cy="22" rx="9" ry="21" transform="rotate(-9 44 22)" fill="#e979a8" stroke="#241c22" stroke-width="3.4"/>
    <ellipse cx="44" cy="23" rx="4" ry="14" transform="rotate(-9 44 23)" fill="#fff4ec"/>
    <ellipse cx="68" cy="20" rx="8" ry="20" transform="rotate(9 68 20)" fill="#e979a8" stroke="#241c22" stroke-width="3.4"/>
    <ellipse cx="68" cy="21" rx="3.4" ry="13" transform="rotate(9 68 21)" fill="#fff4ec"/>
  </g>`;

const FACE = `
  <ellipse cx="56" cy="56" rx="29" ry="25" fill="#e979a8" stroke="#241c22" stroke-width="3.4"/>
  <ellipse cx="55" cy="64" rx="19" ry="12" fill="#fff4ec" stroke="#241c22" stroke-width="3"/>
  <ellipse cx="43" cy="47" rx="4.2" ry="5" fill="#241c22"/>
  <ellipse cx="44.4" cy="45.4" rx="1.5" ry="1.8" fill="#fff4ec"/>
  <ellipse cx="70" cy="47" rx="4.2" ry="5" fill="#241c22"/>
  <ellipse cx="71.4" cy="45.4" rx="1.5" ry="1.8" fill="#fff4ec"/>
  <path d="M38 38 q6 -5 12 -1" fill="none" stroke="#241c22" stroke-width="3.4" stroke-linecap="round"/>
  <path d="M64 37 q6 -3 12 2" fill="none" stroke="#241c22" stroke-width="3.4" stroke-linecap="round"/>
  <ellipse cx="34" cy="60" rx="6" ry="4" fill="#d64541" opacity="0.45"/>
  <ellipse cx="78" cy="60" rx="6" ry="4" fill="#d64541" opacity="0.45"/>
  <ellipse cx="56" cy="57" rx="5.4" ry="4.4" fill="#d64541" stroke="#241c22" stroke-width="2.4"/>
  <path d="M56 62 v3" stroke="#241c22" stroke-width="2.6" stroke-linecap="round"/>
  <path d="M49 67 q7 6 14 0" fill="none" stroke="#241c22" stroke-width="3" stroke-linecap="round"/>
  <path d="M84 62 l8 2 M84 66 l8 -1" stroke="#241c22" stroke-width="2" stroke-linecap="round" opacity="0.55"/>`;

const BODY = `
  <path d="M34 74 q-6 10 2 17 h40 q8 -7 2 -17 z" fill="#e979a8" stroke="#241c22" stroke-width="3.2" stroke-linejoin="round"/>
  <path d="M56 78 l-7 7 h5 l-2 7 l8 -9 h-5 l3 -5 z" fill="#f2a93b" stroke="#241c22" stroke-width="1.8" stroke-linejoin="round"/>`;

const MOTION = `
  <g opacity="0.5" stroke="#241c22" stroke-width="3" stroke-linecap="round">
    <path d="M6 62 h12"/><path d="M2 72 h10"/><path d="M8 82 h9"/>
  </g>`;

/** Returns the SVG markup for the hare. */
export function hareSvg(className = 'hare') {
  return `<svg class="${className}" viewBox="0 0 112 104" role="img" aria-label="Заяц">
  ${MOTION}
  ${EARS}
  ${BODY}
  ${FACE}
</svg>`;
}

/** Returns the SVG markup for the small brand ears used in the popup header. */
export function earMark() {
  return `<span class="ear" aria-hidden="true"><i></i><i></i></span>`;
}

/** Mounts the hare into every element carrying data-hare. */
export function mountHare(root = document) {
  for (const node of root.querySelectorAll('[data-hare]')) {
    node.innerHTML = hareSvg();
    node.removeAttribute('data-hare');
  }
  for (const node of root.querySelectorAll('[data-ears]')) {
    node.innerHTML = earMark();
    node.removeAttribute('data-ears');
  }
}