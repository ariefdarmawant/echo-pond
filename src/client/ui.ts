import * as copy from '../shared/copy.ts';
import { FONT_H, drawText, textWidth, wrapAtSeparators, wrapText } from './art/font.ts';
import { BLACK_ICE, paintIce } from './art/ice.ts';
import { C } from './art/palette.ts';
import { SLED_H, SLED_W } from './art/sprites.ts';
import { backspace, emptyInitials, initialsValue, signKey, typeLetter } from './initials.ts';
import type { InitialsState } from './initials.ts';

/*
 * The DOM layer over the pond: HUD, notices, banners, reveal tags, results and the sign prompt,
 * the title, the sound toggle. Every string is drawn in the game's pixel font into a small canvas
 * (with the plain text as its accessible name), at u CSS px per font pixel. Layout and motion are CSS.
 */

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} missing`);
  return el as T;
};

export interface TextOpts {
  color: string;
  shadow?: string;
  /** Font scale: CSS px per font pixel. */
  u: number;
  /** Wrap width in CSS px. */
  maxW?: number;
  align?: 'left' | 'center' | 'right';
}

/** Draws text into host as a pixel-font canvas; does nothing when text and style are unchanged. */
export function pixelText(host: HTMLElement, text: string, o: TextOpts): void {
  const key = `${text}|${o.color}|${o.shadow ?? ''}|${o.u}|${o.maxW ?? ''}|${o.align ?? ''}`;
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  host.setAttribute('aria-label', text);
  let cv = host.querySelector('canvas');
  if (text === '') {
    cv?.remove();
    return;
  }
  if (cv === null) {
    cv = document.createElement('canvas');
    cv.setAttribute('aria-hidden', 'true');
    host.appendChild(cv);
  }
  const dpr = window.devicePixelRatio || 1;
  const px = Math.max(1, Math.round(o.u * dpr));
  const lines = o.maxW === undefined ? text.split('\n') : wrapText(text, Math.floor(o.maxW / o.u));
  const pad = o.shadow === undefined ? 0 : 1;
  const w = Math.max(1, ...lines.map(textWidth)) + pad;
  const lineH = FONT_H + 3;
  const h = lines.length * lineH - 3 + pad;
  cv.width = w * px;
  cv.height = h * px;
  cv.style.width = `${(w * px) / dpr}px`;
  cv.style.height = `${(h * px) / dpr}px`;
  const ctx = cv.getContext('2d') as CanvasRenderingContext2D;
  lines.forEach((line, i) => {
    const lw = textWidth(line);
    const x = o.align === 'center' ? Math.floor((w - pad - lw) / 2) : o.align === 'right' ? w - pad - lw : 0;
    if (o.shadow !== undefined) drawText(ctx, line, (x + 1) * px, (i * lineH + 1) * px, o.shadow, px);
    drawText(ctx, line, x * px, i * lineH * px, o.color, px);
  });
}

/** Sleds sit centred this far in from the pond edge (see layouts.ts). */
const SLED_INSET_PX = 16;
/** Pond pixels between the reveal tags and the sleds on the top and right shores. */
const TAG_GAP_PX = 8;
const TAG_TOP_PX = SLED_INSET_PX + Math.ceil(SLED_H / 2) + TAG_GAP_PX;
const TAG_RIGHT_PX = SLED_INSET_PX + Math.ceil(SLED_W / 2) + TAG_GAP_PX;

export interface UiHandlers {
  onSkate(): void;
  onInitials(value: string): void;
  onMute(muted: boolean): void;
}

export type BannerTone = 'red' | 'gold';

export interface TagLine {
  key: string;
  text: string;
  kind: 'real' | 'bot';
}

export class Ui {
  private u = 2;
  private readonly frame = $('frame');
  private readonly hud = $('hud');
  private readonly score = $('hud-score');
  private readonly clock = $('hud-clock');
  private readonly rtt = $('hud-rtt');
  private readonly mute = $<HTMLButtonElement>('mute');
  private readonly notice = $('notice');
  private readonly toastEl = $('toast');
  private readonly bannerEl = $('banner');
  private readonly tags = $('tags');
  private readonly results = $('results');
  private readonly statusEl = $('status');
  private readonly live = $('live');
  private readonly titleEl = $('title');
  private readonly titleLine = $('title-line');
  private readonly titleWake = $('title-wake');
  private readonly titleName = $('title-name');
  private readonly titleGoal = $('title-goal');
  private readonly titleKeys = $('title-keys');
  private readonly skate = $<HTMLButtonElement>('skate');
  private readonly how = $('how');
  private readonly grab = $<HTMLButtonElement>('grab');
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private bannerTimer: ReturnType<typeof setTimeout> | null = null;
  private scoreShown = -1;
  private tagKeys: string[] = [];
  private sign: InitialsState | null = null;
  /** The prompt has the keyboard: always on the results screen, once docked only after a click on it. */
  private signFocused = false;
  private signedTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly handlers: UiHandlers;

  constructor(handlers: UiHandlers, muted: boolean) {
    this.handlers = handlers;
    this.skate.addEventListener('click', () => handlers.onSkate());
    this.mute.addEventListener('click', () => {
      const m = this.mute.getAttribute('aria-pressed') !== 'true';
      this.setMuted(m);
      handlers.onMute(m);
    });
    this.setMuted(muted);
    window.addEventListener('keydown', (e) => this.onKey(e), { capture: true });
    // Docked, the prompt takes the keyboard when clicked and gives it back on a click anywhere else.
    this.results.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.setSignFocus(true);
    });
    window.addEventListener('pointerdown', () => {
      if (this.results.classList.contains('docked')) this.setSignFocus(false);
    });
  }

  /** Sizes the frame around a pond of cssW x cssH and sets the font scale. */
  layout(cssW: number, cssH: number, cssScale: number, hudH: number): void {
    this.u = Math.max(2, Math.min(4, Math.floor(cssScale)));
    // Clear of the sleds on the top and right shores, with a gap.
    this.tags.style.top = `${Math.round(TAG_TOP_PX * cssScale)}px`;
    this.tags.style.right = `${Math.round(TAG_RIGHT_PX * cssScale)}px`;
    const w = window.innerWidth;
    const h = window.innerHeight;
    Object.assign(this.frame.style, {
      width: `${cssW}px`,
      height: `${cssH + hudH}px`,
      left: `${Math.floor((w - cssW) / 2)}px`,
      top: `${Math.max(0, Math.floor((h - cssH - hudH) / 2))}px`,
    });
    document.documentElement.style.setProperty('--u', `${this.u}px`);
    if (this.titleShown) this.paintTitleIce();
    this.hud.style.height = `${hudH}px`;
    // Force every text to redraw at the new scale.
    for (const el of document.querySelectorAll<HTMLElement>('[data-key]')) delete el.dataset.key;
    this.scoreShown = -1;
    this.tagKeys = [];
    this.tags.replaceChildren();
    pixelText(this.skate, copy.skateButton(), { color: C.ink, u: this.u * 2 });
    pixelText(this.how, copy.howLink(), { color: C.mist, u: this.u });
    pixelText(this.grab, copy.grabButton(), { color: C.snow, u: this.u });
    pixelText(this.titleName, copy.gameName(), { color: C.snow, u: this.u * 3, align: 'center' });
    const titleW = Math.min(620, window.innerWidth * 0.86);
    pixelText(this.titleGoal, copy.goalLine(), { color: C.snow, u: this.u, maxW: titleW, align: 'center' });
    pixelText(this.titleKeys, copy.controlsLine(), { color: C.mist, u: this.u, maxW: titleW, align: 'center' });
    drawSpeaker(this.mute, this.mute.getAttribute('aria-pressed') === 'true', this.u);
    this.renderSign();
  }

  /** HUD bar height for a font scale; the pond sits under it. */
  static hudHeight(cssScale: number): number {
    const u = Math.max(2, Math.min(4, Math.floor(cssScale)));
    return (FONT_H + 4) * u;
  }

  // ---- HUD ----

  setHud(score: number, clock: string, urgent: boolean, rtt: string): void {
    if (score !== this.scoreShown) {
      const bump = this.scoreShown >= 0 && score > this.scoreShown;
      this.scoreShown = score;
      pixelText(this.score, copy.hudScore(score), { color: C.snow, u: this.u });
      if (bump) restart(this.score, 'bump');
    }
    pixelText(this.clock, clock, { color: urgent ? C.redHi : C.snow, u: this.u });
    pixelText(this.rtt, rtt, { color: C.fog, u: this.u });
  }

  private setMuted(m: boolean): void {
    this.mute.setAttribute('aria-pressed', String(m));
    this.mute.setAttribute('aria-label', m ? copy.soundOff() : copy.soundOn());
    drawSpeaker(this.mute, m, this.u);
  }

  // ---- messages ----

  /** The big centre line: wake line, loop caption, joining countdown, connection state. Null hides it. */
  setNotice(text: string | null): void {
    const t = text ?? '';
    if (this.notice.dataset.text !== t) {
      this.notice.dataset.text = t;
      this.notice.classList.toggle('on', t !== '');
      if (t !== '') this.say(t);
    }
    pixelText(this.notice, t, { color: C.snow, shadow: C.ink, u: this.u, maxW: this.frame.clientWidth * 0.86, align: 'center' });
  }

  setStatus(text: string): void {
    pixelText(this.statusEl, text, { color: C.snow, shadow: C.ink, u: this.u, maxW: this.frame.clientWidth * 0.8, align: 'center' });
    this.statusEl.classList.toggle('on', text !== '');
  }

  toast(text: string, ms = 4000): void {
    pixelText(this.toastEl, text, { color: C.ink, u: this.u, maxW: this.frame.clientWidth * 0.8, align: 'center' });
    restart(this.toastEl, 'on');
    this.say(text);
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove('on'), ms);
  }

  banner(text: string, tone: BannerTone, ms = 2800): void {
    pixelText(this.bannerEl, text, { color: tone === 'gold' ? C.ink : C.snow, u: this.u * (this.frame.clientWidth > 700 ? 2 : 1), maxW: this.frame.clientWidth * 0.9, align: 'center' });
    this.bannerEl.dataset.tone = tone;
    restart(this.bannerEl, 'on');
    this.say(text);
    if (this.bannerTimer !== null) clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => this.bannerEl.classList.remove('on'), ms);
  }

  /** The reveal list; a line not shown before flips in. */
  setTags(lines: TagLine[]): void {
    const keys = lines.map((l) => `${l.key}|${l.kind}|${l.text}`);
    if (keys.join('\n') === this.tagKeys.join('\n')) return;
    // A tag flips in when its seat is new or its truth changed; a clock ticking on ("9 h ago") just redraws.
    const truth = (k: string): string => k.split('|').slice(0, 2).join('|');
    const before = new Set(this.tagKeys.map(truth));
    this.tagKeys = keys;
    const rows = lines.map((l, i) => {
      const row = document.createElement('div');
      row.className = `tag ${l.kind}`;
      const maxW = Math.floor(Math.max(160, this.frame.clientWidth * 0.42) / this.u);
      pixelText(row, wrapAtSeparators(l.text, maxW), { color: l.kind === 'real' ? C.ink : C.mist, u: this.u });
      if (!before.has(truth(keys[i] as string))) {
        row.classList.add('flip');
        this.say(l.text);
      }
      return row;
    });
    this.tags.replaceChildren(...rows);
  }

  /** The results card. lines are drawn in order; askSign opens the sign prompt under them. */
  showResults(lines: string[], askSign: boolean): void {
    const body = document.createElement('div');
    body.className = 'lines';
    for (const [i, line] of lines.entries()) {
      const row = document.createElement('div');
      pixelText(row, line, { color: i === 0 ? C.snow : C.frost, u: this.u, maxW: Math.min(560, this.frame.clientWidth * 0.82), align: 'center' });
      body.appendChild(row);
      this.say(line);
    }
    this.results.querySelector('.lines')?.replaceWith(body);
    if (!this.results.querySelector('.lines')) this.results.prepend(body);
    this.results.classList.add('on');
    this.results.classList.remove('docked');
    this.sign = askSign ? emptyInitials() : null;
    this.setSignFocus(true);
    this.renderSign();
  }

  private setSignFocus(on: boolean): void {
    this.signFocused = on;
    this.results.classList.toggle('focused', on);
  }

  /** The next loop has started: an untouched prompt goes away, a half-typed one moves aside. */
  dockResults(): void {
    if (this.sign !== null && this.sign.letters.length > 0) {
      this.results.classList.add('docked');
      this.results.querySelector('.lines')?.replaceChildren();
      // The loop is running: letters and Enter steer and grab again until the prompt is clicked.
      this.setSignFocus(false);
      return;
    }
    this.hideResults();
  }

  hideResults(): void {
    this.sign = null;
    this.results.classList.remove('on', 'docked');
    this.renderSign();
  }

  get signing(): boolean {
    return this.sign !== null;
  }

  // ---- title ----

  /** wake: the wake line from the page's own request, under the name; returnLine: what your echo did. */
  showTitle(wake: string | null, returnLine: string | null): void {
    this.titleEl.classList.add('on');
    const maxW = Math.min(620, window.innerWidth * 0.86);
    pixelText(this.titleWake, wake ?? '', { color: C.snow, u: this.u, maxW, align: 'center' });
    pixelText(this.titleLine, returnLine ?? '', { color: C.frost, u: this.u, maxW, align: 'center' });
    this.skate.focus();
  }

  hideTitle(): void {
    this.titleEl.classList.remove('on');
  }

  get titleShown(): boolean {
    return this.titleEl.classList.contains('on');
  }

  // ---- sign prompt ----

  private renderSign(): void {
    let box = this.results.querySelector<HTMLElement>('.sign');
    if (this.sign === null) {
      box?.remove();
      return;
    }
    if (box === null) {
      box = this.buildSign();
      this.results.appendChild(box);
    }
    const slots = box.querySelector<HTMLElement>('.slots') as HTMLElement;
    const letters = this.sign.letters;
    const shown = [0, 1, 2].map((i) => letters[i] ?? '_').join(' ');
    pixelText(slots, shown, { color: C.snow, u: this.u * 2, align: 'center' });
    const ok = box.querySelector<HTMLButtonElement>('.ok') as HTMLButtonElement;
    ok.disabled = initialsValue(this.sign) === null;
  }

  private buildSign(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'sign';
    const label = document.createElement('div');
    pixelText(label, copy.signPrompt(), { color: C.frost, u: this.u, align: 'center' });
    const slots = document.createElement('div');
    slots.className = 'slots';
    const pad = document.createElement('div');
    pad.className = 'pad';
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      pad.appendChild(this.key(ch, ch, () => this.type(ch)));
    }
    pad.appendChild(this.key('<', copy.deleteLetter(), () => this.erase(), 'del'));
    const row = document.createElement('div');
    row.className = 'row';
    row.appendChild(this.key(copy.skipButton(), copy.skipButton(), () => this.hideResults(), 'skip'));
    row.appendChild(this.key(copy.signButton(), copy.signButton(), () => this.submit(), 'ok'));
    box.append(label, slots, pad, row);
    return box;
  }

  private key(face: string, label: string, act: () => void, cls = ''): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `key ${cls}`.trim();
    pixelText(b, face, { color: C.ink, u: this.u });
    b.setAttribute('aria-label', label);
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      act();
    });
    return b;
  }

  private type(ch: string): void {
    if (this.sign === null) return;
    this.sign = typeLetter(this.sign, ch);
    this.renderSign();
  }

  private erase(): void {
    if (this.sign === null) return;
    this.sign = backspace(this.sign);
    this.renderSign();
  }

  private submit(): void {
    if (this.sign === null) return;
    const v = initialsValue(this.sign);
    if (v === null) return;
    this.handlers.onInitials(v);
    this.sign = null;
    this.renderSign();
    this.results.classList.remove('docked');
    const done = document.createElement('div');
    done.className = 'lines';
    const row = document.createElement('div');
    pixelText(row, copy.signed(v), { color: C.snow, u: this.u * 2, align: 'center' });
    done.appendChild(row);
    this.results.querySelector('.lines')?.replaceWith(done);
    this.say(copy.signed(v));
    if (this.signedTimer !== null) clearTimeout(this.signedTimer);
    this.signedTimer = setTimeout(() => {
      if (this.sign === null) this.results.classList.remove('on');
    }, 1800);
  }

  /** While the prompt has the keyboard, letters, Backspace, Enter and Escape belong to it; arrows always steer. */
  private onKey(e: KeyboardEvent): void {
    if (this.titleShown && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.handlers.onSkate();
      return;
    }
    if (this.sign === null || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = signKey(e.key, this.signFocused);
    if (k === null) return;
    if (k.kind === 'type') this.type(k.letter);
    else if (k.kind === 'erase') this.erase();
    else if (k.kind === 'submit') this.submit();
    else this.hideResults();
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // ---- plumbing ----

  /** Screen readers hear what appears. */
  private say(text: string): void {
    this.live.textContent = text;
  }

  /** Black ice behind the title, painted at half the window size so its pixels match the pond's. */
  private paintTitleIce(): void {
    const ice = paintIce(Math.ceil(window.innerWidth / 2), Math.ceil(window.innerHeight / 2), BLACK_ICE, 11);
    this.titleEl.style.backgroundImage = `url(${ice.toDataURL()})`;
  }
}

const SPEAKER = ['....#....', '...##....', '####.#...', '####..#..', '####.#...', '...##....', '....#....'];

/** A pixel speaker in the button; muted shows it with a cross instead of a wave. */
function drawSpeaker(host: HTMLElement, muted: boolean, u: number): void {
  let cv = host.querySelector('canvas');
  if (cv === null) {
    cv = document.createElement('canvas');
    cv.setAttribute('aria-hidden', 'true');
    host.appendChild(cv);
  }
  const dpr = window.devicePixelRatio || 1;
  const px = Math.max(1, Math.round(u * dpr));
  cv.width = 9 * px;
  cv.height = 7 * px;
  cv.style.width = `${(9 * px) / dpr}px`;
  cv.style.height = `${(7 * px) / dpr}px`;
  const ctx = cv.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = muted ? C.fog : C.snow;
  SPEAKER.forEach((row, y) => {
    for (let x = 0; x < 5; x++) if (row[x] === '#') ctx.fillRect(x * px, y * px, px, px);
  });
  if (muted) {
    for (let i = 0; i < 3; i++) {
      ctx.fillRect((6 + i) * px, (2 + i) * px, px, px);
      ctx.fillRect((8 - i) * px, (2 + i) * px, px, px);
    }
  } else {
    SPEAKER.forEach((row, y) => {
      for (let x = 5; x < 9; x++) if (row[x] === '#') ctx.fillRect(x * px, y * px, px, px);
    });
  }
}

/** Restarts a CSS animation by toggling its class across a reflow. */
function restart(el: HTMLElement, cls: string): void {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}
