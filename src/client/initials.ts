/*
 * The "sign your echo" input: three letters A to Z, typed or tapped. The server filters them again
 * (blocklist, bot names), so this only shapes what can be typed. No DOM here.
 */

export const INITIALS_SLOTS = 3;

export interface InitialsState {
  readonly letters: readonly string[];
}

export function emptyInitials(): InitialsState {
  return { letters: [] };
}

/** Adds one letter (case-insensitive); anything but A to Z, or a fourth letter, is ignored. */
export function typeLetter(s: InitialsState, ch: string): InitialsState {
  const up = ch.toUpperCase();
  if (s.letters.length >= INITIALS_SLOTS || !/^[A-Z]$/.test(up)) return s;
  return { letters: [...s.letters, up] };
}

export function backspace(s: InitialsState): InitialsState {
  return s.letters.length === 0 ? s : { letters: s.letters.slice(0, -1) };
}

/** The three letters to send, or null while a slot is empty. */
export function initialsValue(s: InitialsState): string | null {
  return s.letters.length === INITIALS_SLOTS ? s.letters.join('') : null;
}

export type SignKey = { kind: 'type'; letter: string } | { kind: 'erase' } | { kind: 'submit' } | { kind: 'skip' } | null;

/**
 * What a key does to the prompt. Only while the prompt has the keyboard (focused): once the next loop
 * runs and the prompt is docked, letters and Enter steer and grab again until the prompt is clicked.
 */
export function signKey(key: string, focused: boolean): SignKey {
  if (!focused) return null;
  if (/^[a-zA-Z]$/.test(key)) return { kind: 'type', letter: key };
  if (key === 'Backspace') return { kind: 'erase' };
  if (key === 'Enter') return { kind: 'submit' };
  if (key === 'Escape') return { kind: 'skip' };
  return null;
}
