import type { RawInput } from './predict.ts';

/*
 * Keyboard: WASD or arrows steer, Space held grabs.
 * Touch (any pointer): drag anywhere to steer, by the vector from where the drag started; a second
 * finger, or holding the GRAB button, grabs.
 */

/** Drag distance (CSS px) for full steering, and the dead zone under it. */
const FULL_DRAG_PX = 48;
const DEAD_DRAG_PX = 6;

const UP = new Set(['KeyW', 'ArrowUp']);
const DOWN = new Set(['KeyS', 'ArrowDown']);
const LEFT = new Set(['KeyA', 'ArrowLeft']);
const RIGHT = new Set(['KeyD', 'ArrowRight']);
const GRAB = 'Space';
const GAME_KEYS = new Set([...UP, ...DOWN, ...LEFT, ...RIGHT, GRAB]);

export interface Controls {
  read(): RawInput;
  /** Lets go of everything (the tab lost focus, so no key-up will come). */
  release(): void;
}

const anyOf = (keys: Set<string>, set: Set<string>): boolean => [...set].some((k) => keys.has(k));

/** Capture keeps a drag that leaves the element; failing to get it must not stop steering. */
function capture(el: HTMLElement, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // Not an active pointer (synthetic or already gone): steer without capture.
  }
}

/** Unit-capped direction, so a diagonal is no stronger than a straight line. */
function capped(x: number, y: number): { ax: number; ay: number } {
  const len = Math.hypot(x, y);
  return len > 1 ? { ax: x / len, ay: y / len } : { ax: x, ay: y };
}

/** surface takes the steering drags; grabButton is shown on touch devices. */
export function createControls(surface: HTMLElement, grabButton: HTMLElement): Controls {
  const keys = new Set<string>();
  let steer: { id: number; x0: number; y0: number; x: number; y: number } | null = null;
  const grabPointers = new Set<number>();
  const buttonPointers = new Set<number>();

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !GAME_KEYS.has(e.code)) return;
    e.preventDefault();
    keys.add(e.code);
  });
  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  const showButton = (): void => {
    grabButton.hidden = false;
  };
  if (window.matchMedia?.('(pointer: coarse)').matches) showButton();

  surface.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'touch') showButton();
    e.preventDefault();
    capture(surface, e.pointerId);
    if (steer === null) steer = { id: e.pointerId, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY };
    else grabPointers.add(e.pointerId);
  });
  surface.addEventListener('pointermove', (e) => {
    if (steer === null || e.pointerId !== steer.id) return;
    steer.x = e.clientX;
    steer.y = e.clientY;
  });
  const lift = (e: PointerEvent): void => {
    if (steer !== null && e.pointerId === steer.id) steer = null;
    grabPointers.delete(e.pointerId);
  };
  surface.addEventListener('pointerup', lift);
  surface.addEventListener('pointercancel', lift);

  grabButton.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    capture(grabButton, e.pointerId);
    buttonPointers.add(e.pointerId);
  });
  const liftButton = (e: PointerEvent): void => {
    buttonPointers.delete(e.pointerId);
  };
  grabButton.addEventListener('pointerup', liftButton);
  grabButton.addEventListener('pointercancel', liftButton);
  grabButton.addEventListener('contextmenu', (e) => e.preventDefault());

  const release = (): void => {
    keys.clear();
    steer = null;
    grabPointers.clear();
    buttonPointers.clear();
  };
  window.addEventListener('blur', release);

  return {
    read() {
      const grab = keys.has(GRAB) || grabPointers.size > 0 || buttonPointers.size > 0;
      if (steer !== null) {
        const dx = steer.x - steer.x0;
        const dy = steer.y - steer.y0;
        const dist = Math.hypot(dx, dy);
        if (dist < DEAD_DRAG_PX) return { ax: 0, ay: 0, grab };
        const m = Math.min(1, dist / FULL_DRAG_PX);
        return { ax: (dx / dist) * m, ay: (dy / dist) * m, grab };
      }
      const x = (anyOf(keys, RIGHT) ? 1 : 0) - (anyOf(keys, LEFT) ? 1 : 0);
      const y = (anyOf(keys, DOWN) ? 1 : 0) - (anyOf(keys, UP) ? 1 : 0);
      return { ...capped(x, y), grab };
    },
    release,
  };
}
