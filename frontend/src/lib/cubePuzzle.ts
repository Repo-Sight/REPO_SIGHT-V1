/** Scramble-and-solve for the letter cubes. Every sequence ends at the identity transform. */
const AXES = ["X", "Y", "Z"];
const UI = 'a,button,input,textarea,select,summary,label,header,[data-app="WindowList"] > *';

function frames(i: number): Keyframe[] {
  const a = AXES[i % 3], b = AXES[(i + 1) % 3], d = i % 2 ? -90 : 90;
  const out = `translate3d(${((i % 3) - 1) * 26}px, ${(i % 2 ? 1 : -1) * 22}px, ${30 + (i % 4) * 12}px)`;
  const pose = (t: string, x: number, y: number) => `${t} rotate${a}(${x}deg) rotate${b}(${y}deg)`;
  const home = "translate3d(0px, 0px, 0px)";
  const steps = [pose(home, 0, 0), pose(home, d, 0), pose(out, d, -d), pose(out, 2 * d, -d), pose(out, d, -d), pose(home, d, 0), pose(home, 0, 0)];
  return steps.map((transform) => ({ transform, easing: "cubic-bezier(.65,0,.35,1)" }));
}

export function attachPuzzle(root: HTMLElement): () => void {
  const spins = () => Array.from(root.querySelectorAll<HTMLElement>(".rs-spin"));
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  let busy = false;
  let over: HTMLElement | null = null;
  const hit = (e: PointerEvent) => {
    if ((e.target as Element).closest(UI)) return null;
    return spins().find((s) =>
      Array.from(s.children).some((f) => {
        const r = f.getBoundingClientRect();
        return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      }),
    ) ?? null;
  };
  const down = (e: PointerEvent) => {
    if (busy || e.button !== 0 || !hit(e)) return;
    busy = true;
    const runs = spins().map((s, i) =>
      still.matches
        ? s.parentElement!.querySelector(".rs-ltr")!.animate({ opacity: [1, 0.3, 1] }, { duration: 600 })
        : s.animate(frames(i), { duration: 3200, delay: i * 90 }),
    );
    void Promise.allSettled(runs.map((r) => r.finished)).then(() => (busy = false));
  };
  const move = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || still.matches) return;
    const next = hit(e);
    if (next && next !== over && !busy) {
      next.animate({ transform: ["rotateZ(0deg)", "rotateZ(12deg)", "rotateZ(0deg)"] }, { duration: 450, easing: "ease-in-out" });
    }
    over = next;
  };
  window.addEventListener("pointerdown", down);
  window.addEventListener("pointermove", move, { passive: true });
  return () => {
    window.removeEventListener("pointerdown", down);
    window.removeEventListener("pointermove", move);
    spins().forEach((s) => s.getAnimations().forEach((a) => a.cancel()));
  };
}
