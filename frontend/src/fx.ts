// Pointer position for card spotlight and tilt. CSS in fx.css reads these variables.
if (typeof window !== "undefined" && window.matchMedia("(pointer: fine) and (prefers-reduced-motion: no-preference)").matches) {
  document.addEventListener(
    "pointermove",
    (e) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(".feature-card, .rs-card-win") : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      el.style.setProperty("--cx", `${x}px`);
      el.style.setProperty("--cy", `${y}px`);
      el.style.setProperty("--rx", `${(0.5 - y / r.height) * 6}deg`);
      el.style.setProperty("--ry", `${(x / r.width - 0.5) * 6}deg`);
    },
    { passive: true },
  );
}
