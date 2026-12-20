/* Picks the theme before first paint (loaded in <head>, not deferred), so a
   light-mode visitor never sees a dark flash. A saved choice from the toggle
   wins; otherwise the system preference decides, and dark stays the default.
   Kept as its own tiny file rather than an inline script so the page needs no
   inline JavaScript. */
(() => {
  "use strict";
  let saved = null;
  try {
    saved = localStorage.getItem("theme");
  } catch {
    /* storage blocked: fall through to the system preference */
  }
  const system = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", saved === "light" || saved === "dark" ? saved : system);
})();
