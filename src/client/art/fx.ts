import { C, WRAPS } from './palette.ts';

/*
 * Short-lived pixel effects at pond resolution: splashes, presents bursting out of a fall, ice
 * chips from a breaking cell, puffs of snow, sparkles. Particles have a height (z) so they arc and
 * land; everything is drawn on whole pixels.
 */

type Ctx = CanvasRenderingContext2D;

interface Particle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  color: string;
  /** 'box' draws a little present; 'dot' one pixel; 'chip' two. */
  shape: 'dot' | 'chip' | 'box';
}

interface Ripple {
  x: number;
  y: number;
  age: number;
  life: number;
  max: number;
  color: string;
}

const GRAVITY = 260;
const MAX_PARTICLES = 600;

export class Fx {
  private parts: Particle[] = [];
  private ripples: Ripple[] = [];
  private seed = 1;

  private rnd(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return (this.seed - 1) / 2147483646;
  }

  private add(p: Omit<Particle, 'age'>): void {
    if (this.parts.length >= MAX_PARTICLES) this.parts.shift();
    this.parts.push({ ...p, age: 0 });
  }

  private spray(x: number, y: number, n: number, speed: number, up: number, life: number, colors: readonly string[], shape: Particle['shape']): void {
    for (let i = 0; i < n; i++) {
      const a = this.rnd() * Math.PI * 2;
      const v = speed * (0.4 + this.rnd() * 0.6);
      this.add({
        x,
        y,
        z: 2,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v * 0.6,
        vz: up * (0.5 + this.rnd() * 0.5),
        life: life * (0.7 + this.rnd() * 0.5),
        color: colors[i % colors.length] as string,
        shape,
      });
    }
  }

  /** Someone went through: a column of water, droplets, two rings. */
  splash(x: number, y: number): void {
    this.spray(x, y, 22, 55, 150, 0.9, [C.foam, C.white, C.waterHi, C.foam], 'dot');
    this.spray(x, y, 6, 20, 210, 1.0, [C.white], 'chip');
    this.ripple(x, y, 0.9, 14, C.foam);
    this.ripple(x, y, 1.4, 22, C.waterHi);
  }

  /** The presents a faller carried pop out towards the rim. */
  burst(x: number, y: number, n: number): void {
    for (let i = 0; i < Math.min(n, 12); i++) {
      const a = (i / Math.max(1, n)) * Math.PI * 2 + this.rnd() * 0.6;
      const v = 40 + this.rnd() * 20;
      this.add({
        x,
        y,
        z: 4,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v * 0.7,
        vz: 120 + this.rnd() * 40,
        life: 0.75,
        color: (WRAPS[i % WRAPS.length] as [string, string])[0],
        shape: 'box',
      });
    }
  }

  /** A cell gave way: chips of ice and a dusting of frost. */
  shatter(x: number, y: number): void {
    this.spray(x, y, 14, 45, 110, 0.7, [C.iceHi, C.frost, C.mist], 'chip');
    this.spray(x, y, 10, 25, 60, 0.5, [C.snow], 'dot');
  }

  /** A crack ran: a few glints along it. */
  crackle(x: number, y: number): void {
    this.spray(x, y, 5, 18, 40, 0.35, [C.white, C.iceHi], 'dot');
  }

  /** A present landed, or a skater dug in: a small puff of snow. */
  puff(x: number, y: number, n = 6): void {
    this.spray(x, y, n, 22, 50, 0.45, [C.snow, C.frost], 'dot');
  }

  /** Grabbing at nothing: a little swirl of dry frost where the present was meant to be. */
  nothing(x: number, y: number): void {
    this.spray(x, y, 7, 16, 30, 0.6, [C.mist, C.frost], 'dot');
  }

  /** A scoop or a delivery: bright sparks. */
  sparkle(x: number, y: number, gold: boolean): void {
    this.spray(x, y, gold ? 14 : 7, gold ? 40 : 26, 70, 0.55, gold ? [C.goldHi, C.gold, C.white] : [C.white, C.iceHi], 'dot');
  }

  ripple(x: number, y: number, life: number, max: number, color: string): void {
    this.ripples.push({ x, y, age: 0, life, max, color });
  }

  update(dt: number): void {
    for (const p of this.parts) {
      p.age += dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vz -= GRAVITY * dt;
      p.z += p.vz * dt;
      if (p.z <= 0) {
        p.z = 0;
        p.vz = -p.vz * 0.25;
        p.vx *= 0.5;
        p.vy *= 0.5;
      }
    }
    this.parts = this.parts.filter((p) => p.age < p.life);
    for (const r of this.ripples) r.age += dt;
    this.ripples = this.ripples.filter((r) => r.age < r.life);
  }

  draw(ctx: Ctx): void {
    for (const r of this.ripples) {
      const k = r.age / r.life;
      const rad = 2 + k * r.max;
      ctx.globalAlpha = 1 - k;
      ctx.fillStyle = r.color;
      const n = Math.max(12, Math.round(rad * 3));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        ctx.fillRect(Math.round(r.x + Math.cos(a) * rad), Math.round(r.y + Math.sin(a) * rad * 0.55), 1, 1);
      }
    }
    for (const p of this.parts) {
      ctx.globalAlpha = Math.min(1, 2 * (1 - p.age / p.life));
      const x = Math.round(p.x);
      const y = Math.round(p.y - p.z);
      if (p.shape === 'box') {
        ctx.fillStyle = C.ink;
        ctx.fillRect(x - 2, y - 2, 5, 5);
        ctx.fillStyle = p.color;
        ctx.fillRect(x - 1, y - 1, 3, 3);
        ctx.fillStyle = C.snow;
        ctx.fillRect(x, y - 1, 1, 3);
      } else {
        ctx.fillStyle = p.color;
        ctx.fillRect(x, y, p.shape === 'chip' ? 2 : 1, 1);
      }
    }
    ctx.globalAlpha = 1;
  }

  clear(): void {
    this.parts = [];
    this.ripples = [];
  }
}
