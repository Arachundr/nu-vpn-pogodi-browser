// The "hare" character for the UI, drawn as inline SVG so it stays crisp at
// any size and needs no extra image files.
//
// Injected as a string; no user data ever reaches this markup.

const EARS = `
  <g>
    <ellipse cx="19" cy="15" rx="6" ry="14" fill="#FFFCF6" stroke="#3A2718" stroke-width="1"/>
    <ellipse cx="19" cy="14.5" rx="3" ry="9.5" fill="#F2B3B3"/>
    <ellipse cx="45" cy="15" rx="6" ry="14" fill="#FFFCF6" stroke="#3A2718" stroke-width="1"/>
    <ellipse cx="45" cy="14.5" rx="3" ry="9.5" fill="#F2B3B3"/>
  </g>`;

const FACE = `
  <ellipse cx="32" cy="41" rx="23" ry="20" fill="#FFFCF6" stroke="#3A2718" stroke-width="1"/>
  <circle cx="25.5" cy="40.5" r="2.5" fill="#3A2718"/>
  <circle cx="38.5" cy="40.5" r="2.5" fill="#3A2718"/>
  <ellipse cx="32.5" cy="47.7" rx="2.5" ry="1.75" fill="#F2B3B3"/>
  <g stroke="#6E5744" stroke-width="0.8" stroke-linecap="round">
    <line x1="12" y1="46" x2="22" y2="48"/>
    <line x1="12" y1="50" x2="22" y2="50"/>
    <line x1="53" y1="46" x2="43" y2="48"/>
    <line x1="53" y1="50" x2="43" y2="50"/>
  </g>
  <ellipse cx="21" cy="49.5" rx="4" ry="2.5" fill="#F2B3B3" opacity="0.45"/>
  <ellipse cx="44" cy="49.5" rx="4" ry="2.5" fill="#F2B3B3" opacity="0.45"/>`;

/** Returns the SVG markup for the hare. */
export function hareSvg(className = 'hare') {
  return `<svg class="${className}" viewBox="0 0 64 64" role="img" aria-label="Заяц">
  <circle cx="55" cy="10" r="5" fill="#E9A93C" />
  ${EARS}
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
