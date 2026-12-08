/*
 * One cold winter palette with a single warm accent: your red scarf (and the red that marks what
 * you did). Gold is the only other warm colour, and only on the gold present.
 */

export const C = {
  night: '#0a1822',
  ink: '#10232e',
  dusk: '#1b3342',
  slate: '#2c4757',
  steel: '#4f6d7d',
  fog: '#7d98a6',
  mist: '#a9c0ca',
  frost: '#cfe2ea',
  ice: '#dcecf2',
  iceHi: '#e8f5f8',
  snow: '#f4fafc',
  white: '#ffffff',
  crack: '#7f9fae',
  crackDark: '#557684',
  grey: '#aebfc6',
  greyDark: '#8ea2ab',
  sag1: '#8399a4',
  sag2: '#647c89',
  sag3: '#4b6573',
  water: '#0b2532',
  waterMid: '#123a4b',
  waterHi: '#2b6479',
  foam: '#cfe9f1',
  wood: '#6a4a35',
  woodHi: '#8c6a4f',
  woodDark: '#45301f',
  skin: '#efc8a4',
  skinShade: '#d2a27e',
  hair: '#3b2c25',
  coat: '#34495c',
  coatShade: '#243545',
  boot: '#1a2833',
  blade: '#d4e6ec',
  sack: '#b49a74',
  sackShade: '#8b7353',
  red: '#d8343f',
  redShade: '#9e2230',
  redHi: '#f0646b',
  gold: '#e6c35c',
  goldShade: '#b38a2c',
  goldHi: '#fff4cc',
} as const;

export interface Outfit {
  hat: string;
  hatHi: string;
  scarf: string;
  scarfShade: string;
}

/** Your outfit, and your echoes': cream hat, red scarf. */
export const YOU: Outfit = { hat: '#e9e4d8', hatHi: '#ffffff', scarf: C.red, scarfShade: C.redShade };

/** One outfit per seat, each a different hue (no two blues side by side), none of them red. */
export const SEAT_OUTFITS: readonly Outfit[] = [
  { hat: '#2f9e8f', hatHi: '#79d6c8', scarf: '#24786d', scarfShade: '#185950' },
  { hat: '#8a63d2', hatHi: '#bca3ee', scarf: '#6c48ae', scarfShade: '#4f3482' },
  { hat: '#5fb865', hatHi: '#a3e0a6', scarf: '#43914a', scarfShade: '#2f6b35' },
  { hat: '#b0589f', hatHi: '#e19bd3', scarf: '#8c3f7d', scarfShade: '#682d5c' },
  { hat: '#3f6fd1', hatHi: '#8eaef0', scarf: '#2f54a6', scarfShade: '#213c78' },
  { hat: '#a3a83f', hatHi: '#d6da85', scarf: '#80852c', scarfShade: '#5e621e' },
  { hat: '#5cc3e8', hatHi: '#b0e8fa', scarf: '#3b9cc0', scarfShade: '#2a7591' },
  { hat: '#5b6670', hatHi: '#9aa5ae', scarf: '#424b53', scarfShade: '#2d343a' },
];

export function outfitFor(seat: number, mine: boolean): Outfit {
  if (mine) return YOU;
  return SEAT_OUTFITS[((seat % SEAT_OUTFITS.length) + SEAT_OUTFITS.length) % SEAT_OUTFITS.length] as Outfit;
}

/** Wrapping for ordinary presents, by present id; the ribbon is always snow white. */
export const WRAPS: readonly [string, string][] = [
  ['#4a78c4', '#33589a'],
  ['#3f9a86', '#2b7262'],
  ['#7f62c0', '#5d4594'],
  ['#2f4f7f', '#1f3659'],
];
