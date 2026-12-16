(() => {
  "use strict";
  const system = matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const toggle = document.querySelector(".theme-toggle");
  const dark = () => root.dataset.theme ? root.dataset.theme === "dark" : system.matches;
  const sync = () => toggle.setAttribute("aria-pressed", String(dark()));
  toggle.addEventListener("click", () => {
    const next = !dark();
    if (system.matches === next) delete root.dataset.theme;
    else root.dataset.theme = next ? "dark" : "light";
    try {
      if (root.dataset.theme) localStorage.setItem("theme", root.dataset.theme);
      else localStorage.removeItem("theme");
    } catch {}
    sync();
  });
  system.addEventListener("change", sync);
  sync();
})();
