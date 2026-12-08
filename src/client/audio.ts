/*
 * Every sound is synthesised here with the Web Audio API: no sound files. The context is created on
 * the first user gesture (browsers refuse audio before one). All methods are safe to call before
 * that, or when muted: they do nothing.
 *
 * Continuous: a skate hiss that follows your speed, and creaks whose pitch climbs with the load
 * under you. One-shots: crack, the big break, splash, a present landing, scoop, delivery, the
 * tape-rewind whirr, the sleigh bell before the gold, and a soft chime for each tag that flips.
 */

const MUTE_KEY = 'echo-pond.muted';

type Pan = number;

export class Sound {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private hissGain: GainNode | null = null;
  private hissFilter: BiquadFilterNode | null = null;
  private nextCreakAt = 0;
  private nextStrokeAt = 0;
  private mutedNow: boolean;

  constructor() {
    let m = false;
    try {
      m = window.localStorage.getItem(MUTE_KEY) === '1';
    } catch {
      // No storage: start with sound on.
    }
    this.mutedNow = m;
  }

  get muted(): boolean {
    return this.mutedNow;
  }

  /** Call from a user gesture. Creates or resumes the context. */
  unlock(): void {
    try {
      if (this.ctx === null) this.build();
      if (this.ctx !== null && this.ctx.state === 'suspended') void this.ctx.resume();
    } catch {
      this.ctx = null;
    }
  }

  setMuted(m: boolean): void {
    this.mutedNow = m;
    try {
      window.localStorage.setItem(MUTE_KEY, m ? '1' : '0');
    } catch {
      // Remembered for this page only.
    }
    if (this.ctx !== null && this.master !== null) this.master.gain.setTargetAtTime(m ? 0 : 0.9, this.ctx.currentTime, 0.03);
  }

  private build(): void {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (Ctor === undefined) return;
    const ctx = new Ctor();
    this.ctx = ctx;
    const master = ctx.createGain();
    master.gain.value = this.mutedNow ? 0 : 0.9;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    master.connect(comp).connect(ctx.destination);
    this.master = master;

    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.noise = buf;

    // The skate hiss runs forever; its gain follows speed.
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1800;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 4800;
    bp.Q.value = 0.8;
    const g = ctx.createGain();
    g.gain.value = 0;
    src.connect(hp).connect(bp).connect(g).connect(master);
    src.start();
    this.hissGain = g;
    this.hissFilter = bp;
  }

  private live(): { ctx: AudioContext; out: GainNode; noise: AudioBuffer } | null {
    if (this.ctx === null || this.master === null || this.noise === null || this.ctx.state !== 'running') return null;
    return { ctx: this.ctx, out: this.master, noise: this.noise };
  }

  private panned(ctx: AudioContext, out: AudioNode, pan: Pan): AudioNode {
    if (typeof ctx.createStereoPanner !== 'function') return out;
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(out);
    return p;
  }

  private noiseBurst(at: number, dur: number, filter: BiquadFilterType, freq: number, q: number, peak: number, pan: Pan, sweepTo?: number): void {
    const a = this.live();
    if (a === null) return;
    const { ctx, out, noise } = a;
    const src = ctx.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = filter;
    f.frequency.setValueAtTime(freq, at);
    if (sweepTo !== undefined) f.frequency.exponentialRampToValueAtTime(sweepTo, at + dur);
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(peak, at + Math.min(0.01, dur / 4));
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(f).connect(g).connect(this.panned(ctx, out, pan));
    src.start(at, Math.random() * 1.5);
    src.stop(at + dur + 0.05);
  }

  private tone(at: number, type: OscillatorType, f0: number, f1: number, dur: number, peak: number, pan: Pan, attack = 0.005): void {
    const a = this.live();
    if (a === null) return;
    const { ctx, out } = a;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, at);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, at + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(peak, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g).connect(this.panned(ctx, out, pan));
    o.start(at);
    o.stop(at + dur + 0.05);
  }

  /** Per frame. speed01 is your speed over the top speed; pushing means a steering key is held. */
  skate(speed01: number, pushing: boolean): void {
    const a = this.live();
    if (a === null || this.hissGain === null || this.hissFilter === null) return;
    const s = Math.max(0, Math.min(1, speed01));
    const now = a.ctx.currentTime;
    this.hissGain.gain.setTargetAtTime(0.11 * s ** 1.4, now, 0.06);
    this.hissFilter.frequency.setTargetAtTime(3600 + 2400 * s, now, 0.1);
    // Each push of a blade: a short scrape.
    if (pushing && s > 0.15 && now >= this.nextStrokeAt) {
      this.nextStrokeAt = now + 0.42 + Math.random() * 0.12;
      this.noiseBurst(now, 0.22, 'bandpass', 2600 + Math.random() * 600, 1.4, 0.06 + 0.05 * s, (Math.random() - 0.5) * 0.3, 1500);
    }
  }

  /**
   * Per frame. load01 is how hard the ice under you is working (its stage and what you carry), 0 to
   * 1. Above a little load the ice creaks, more often and higher as it rises.
   */
  creak(load01: number): void {
    const a = this.live();
    if (a === null || load01 < 0.12) return;
    const now = a.ctx.currentTime;
    if (now < this.nextCreakAt) return;
    const k = Math.min(1, load01);
    this.nextCreakAt = now + (1.5 - k * 1.1) * (0.7 + Math.random() * 0.6);
    const { ctx, out } = a;
    const dur = 0.22 + Math.random() * 0.25 + k * 0.15;
    const f = 70 + k * 150 + Math.random() * 20;
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(f, now);
    o.frequency.linearRampToValueAtTime(f * (1.08 + k * 0.25), now + dur);
    // Stick-slip: the wood-and-ice judder is a fast square chopping the tone.
    const chop = ctx.createOscillator();
    chop.type = 'square';
    chop.frequency.value = 24 + k * 26;
    const chopGain = ctx.createGain();
    chopGain.gain.value = 0.5;
    const vca = ctx.createGain();
    vca.gain.value = 0.5;
    chop.connect(chopGain).connect(vca.gain);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f * (5 + k * 3);
    bp.Q.value = 7;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.12 + 0.1 * k, now + dur * 0.3);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    o.connect(vca).connect(bp).connect(env).connect(out);
    o.start(now);
    chop.start(now);
    o.stop(now + dur + 0.05);
    chop.stop(now + dur + 0.05);
  }

  /** A cell cracked further. near01: 1 under you, fading with distance. */
  crack(pan: Pan, near01: number): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    const v = 0.08 + 0.22 * near01;
    for (let i = 0; i < 3; i++) this.noiseBurst(now + i * 0.025 + Math.random() * 0.02, 0.035, 'highpass', 2200, 0.7, v * (1 - i * 0.25), pan);
    this.tone(now, 'sine', 140, 60, 0.12, v * 0.6, pan);
  }

  /** KRRSH: a cell gave way. */
  breakIce(pan: Pan, near01: number): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    const v = 0.15 + 0.3 * near01;
    for (let i = 0; i < 9; i++) {
      const at = now + i * 0.035 + Math.random() * 0.03;
      this.noiseBurst(at, 0.05 + Math.random() * 0.06, 'highpass', 1400 + Math.random() * 1600, 0.8, v * (1 - i / 11), pan);
    }
    this.noiseBurst(now, 0.45, 'lowpass', 900, 0.7, v * 0.7, pan, 200);
    this.tone(now, 'sine', 90, 34, 0.5, v * 0.9, pan, 0.008);
  }

  /** Someone went through into the water. */
  splash(pan: Pan, near01: number): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    const v = 0.14 + 0.24 * near01;
    this.noiseBurst(now, 0.65, 'lowpass', 2600, 1.2, v, pan, 260);
    this.noiseBurst(now + 0.02, 0.25, 'bandpass', 1200, 2, v * 0.5, pan, 500);
    for (let i = 0; i < 5; i++) {
      const at = now + 0.15 + Math.random() * 0.55;
      const f = 380 + Math.random() * 500;
      this.tone(at, 'sine', f, f * 1.9, 0.06, v * 0.35, pan);
    }
  }

  /** A present landed on the ice. */
  thump(pan: Pan): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    this.tone(now, 'sine', 150, 55, 0.13, 0.12, pan, 0.003);
    this.noiseBurst(now, 0.05, 'lowpass', 1200, 0.7, 0.05, pan);
  }

  scoop(pan: Pan, gold: boolean): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    this.tone(now, 'triangle', gold ? 880 : 1046, gold ? 1760 : 1568, 0.09, 0.09, pan);
    if (gold) this.tone(now + 0.08, 'triangle', 1318, 2637, 0.14, 0.08, pan);
  }

  deliver(pan: Pan): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    this.tone(now, 'triangle', 659, 659, 0.16, 0.1, pan);
    this.tone(now + 0.09, 'triangle', 988, 988, 0.28, 0.1, pan);
  }

  /** The tape runs back: a motor winding up, flutter on top, a clunk at each end. */
  rewind(sec: number): void {
    const a = this.live();
    if (a === null) return;
    const { ctx, out } = a;
    const now = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(70, now);
    o.frequency.exponentialRampToValueAtTime(820, now + 0.35);
    o.frequency.setValueAtTime(820, now + sec - 0.3);
    o.frequency.exponentialRampToValueAtTime(110, now + sec);
    const wow = ctx.createOscillator();
    wow.frequency.value = 7;
    const wowGain = ctx.createGain();
    wowGain.gain.value = 26;
    wow.connect(wowGain).connect(o.frequency);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2000;
    lp.Q.value = 5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.07, now + 0.2);
    g.gain.setValueAtTime(0.07, now + sec - 0.25);
    g.gain.exponentialRampToValueAtTime(0.0001, now + sec);
    o.connect(lp).connect(g).connect(out);
    o.start(now);
    wow.start(now);
    o.stop(now + sec + 0.05);
    wow.stop(now + sec + 0.05);
    this.noiseBurst(now + 0.05, sec - 0.1, 'bandpass', 3200, 0.9, 0.035, 0);
    this.tone(now, 'square', 120, 60, 0.06, 0.08, 0);
    this.tone(now + sec - 0.04, 'square', 110, 55, 0.07, 0.08, 0);
  }

  /** Sleigh bells passing overhead for sec seconds, panned from fromPan to toPan. */
  sleighBell(sec: number, fromPan: Pan, toPan: Pan): void {
    const a = this.live();
    if (a === null) return;
    const now = a.ctx.currentTime;
    const strikes = Math.floor(sec / 0.27);
    for (let i = 0; i < strikes; i++) {
      const k = i / Math.max(1, strikes - 1);
      const swell = Math.sin(k * Math.PI);
      const pan = fromPan + (toPan - fromPan) * k;
      for (let j = 0; j < 3; j++) {
        const at = now + i * 0.27 + j * 0.035 + Math.random() * 0.015;
        const f = 2300 + Math.random() * 500;
        const v = 0.035 * (0.25 + swell) * (j === 0 ? 1 : 0.6);
        this.tone(at, 'sine', f, f, 0.16, v, pan, 0.002);
        this.tone(at, 'sine', f * 2.76, f * 2.76, 0.09, v * 0.5, pan, 0.002);
      }
    }
  }

  /** A soft bell for a tag flipping; step climbs a pentatonic ladder. */
  chime(step: number): void {
    const a = this.live();
    if (a === null) return;
    const ladder = [659, 784, 880, 988, 1175, 1319, 1568];
    const f = ladder[Math.min(step, ladder.length - 1)] as number;
    const now = a.ctx.currentTime;
    this.tone(now, 'sine', f, f, 1.2, 0.07, 0, 0.004);
    this.tone(now, 'sine', f * 2, f * 2, 0.6, 0.02, 0, 0.004);
  }
}
