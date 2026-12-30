/** Letter cubes tumble, trade places, hold a scrambled word, then solve.
 *  Runs every 15 s and on click. Every sequence ends at the home position. */
const PERIOD = 15000;
const UI = 'a,button,input,textarea,select,summary,label,header,[data-app="WindowList"] > *';
const EASE = "cubic-bezier(.65,0,.35,1)";
const SNAP = "cubic-bezier(.3,1.4,.5,1)";

type P = { x: number; y: number };

/** Sattolo shuffle: one cycle, so no cube keeps its own slot. */
function scramble(n: number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** [offset, dx, dy, height, rotateX, rotateY, rotateZ] */
function steps(i: number, home: P, a: P, b: P): number[][] {
  const s = i % 2 ? 1 : -1;
  const lane = (k: number) => 90 + (k % 3) * 105;
  const ax = a.x - home.x, ay = a.y - home.y, bx = b.x - home.x, by = b.y - home.y;
  return [
    [0, 0, 0, 0, 0, 0, 0],
    [0.11, ax / 2, ay / 2, lane(i), 180 * s, 180, 90],
    [0.22, ax, ay, 0, 360 * s, 360, 0],
    [0.34, (ax + bx) / 2, (ay + by) / 2, lane(i + 1), 540 * s, 540, -90],
    [0.46, bx, by, 0, 720 * s, 720, 0],
    [0.7, bx, by, 0, 720 * s, 720, 0],
    [0.85, bx / 2, by / 2, lane(i + 2), 360 * s, 360, 90],
    [1, 0, 0, 0, 0, 0, 0],
  ];
}

export function attachPuzzle(root: HTMLElement): () => void {
  const spins = () => Array.from(root.querySelectorAll<HTMLElement>(".rs-spin"));
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  let live: Animation[] = [];
  let busy = false;
  let over: HTMLElement | null = null;
  let timer = 0;

  const run = () => {
    if (busy || document.hidden) return;
    busy = true;
    const cubes = spins();
    const shadows = root.querySelectorAll<HTMLElement>(".rs-shadow");
    const homes = cubes.map((s) => ({ x: Number(s.parentElement!.dataset.x), y: Number(s.parentElement!.dataset.y) }));
    const first = scramble(cubes.length);
    const second = scramble(cubes.length);
    live = cubes.flatMap((cube, i) => {
      const letter = cube.querySelector(".rs-fp .rs-ltr")!;
      if (still.matches) return [letter.animate({ opacity: [1, 0.3, 1] }, { duration: 600 })];
      const home = homes[i];
      const path = steps(i, home, homes[first[i]], homes[second[i]]);
      const timing = { duration: 4800, delay: i * 50 };
      const ease = (k: number) => (k === path.length - 2 ? SNAP : EASE);
      return [
        cube.animate(
          path.map(([offset, dx, dy, h, rx, ry, rz], k) => ({
            offset,
            easing: ease(k),
            transform: `translate3d(${dx}px, ${-h}px, ${dy}px) rotateX(${rx}deg) rotateY(${ry}deg) rotateZ(${rz}deg)`,
          })),
          timing,
        ),
        shadows[i].animate(
          path.map(([offset, dx, dy, h], k) => ({
            offset,
            easing: ease(k),
            transform: `translate3d(${home.x + dx}px, ${home.y + dy}px, 1px)`,
            opacity: 1 - h / 550,
          })),
          timing,
        ),
        // "Solved" flash, rippling letter by letter.
        letter.animate([{ textShadow: "0 0 26px #9fd4ff", offset: 0.5 }], { duration: 500, delay: 4800 + i * 60 }),
      ];
    });
    void Promise.allSettled(live.map((r) => r.finished)).then(() => (busy = false));
  };

  const tick = () => {
    if (!still.matches) run();
    timer = window.setTimeout(tick, PERIOD);
  };
  timer = window.setTimeout(tick, 2500);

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
    if (e.button === 0 && hit(e)) run();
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
    window.clearTimeout(timer);
    window.removeEventListener("pointerdown", down);
    window.removeEventListener("pointermove", move);
    live.forEach((a) => a.cancel());
  };
}
