import { describe, expect, it } from 'vitest';
import { INITIALS_SLOTS, backspace, emptyInitials, initialsValue, signKey, typeLetter } from '../src/client/initials';

const typeAll = (s: string) => [...s].reduce((st, ch) => typeLetter(st, ch), emptyInitials());

describe('initials input', () => {
  it('fills three slots with upper-case letters, then ignores more', () => {
    expect(INITIALS_SLOTS).toBe(3);
    const s = typeAll('abcd');
    expect(s.letters).toEqual(['A', 'B', 'C']);
    expect(initialsValue(s)).toBe('ABC');
  });

  it('accepts only A to Z', () => {
    const s = typeAll('1a é-B?ç z');
    expect(s.letters).toEqual(['A', 'B', 'Z']);
  });

  it('has no value until all three slots are filled', () => {
    expect(initialsValue(emptyInitials())).toBeNull();
    expect(initialsValue(typeAll('AB'))).toBeNull();
  });

  it('backspace removes the last letter and is safe when empty', () => {
    expect(backspace(typeAll('ABC')).letters).toEqual(['A', 'B']);
    expect(backspace(emptyInitials()).letters).toEqual([]);
  });

  it('never mutates the state it is given', () => {
    const a = typeAll('A');
    typeLetter(a, 'B');
    backspace(a);
    expect(a.letters).toEqual(['A']);
  });

  it('signKey maps keys to the prompt only while it has the keyboard', () => {
    expect(signKey('w', true)).toEqual({ kind: 'type', letter: 'w' });
    expect(signKey('Backspace', true)).toEqual({ kind: 'erase' });
    expect(signKey('Enter', true)).toEqual({ kind: 'submit' });
    expect(signKey('Escape', true)).toEqual({ kind: 'skip' });
    expect(signKey('ArrowUp', true)).toBeNull();
    expect(signKey('1', true)).toBeNull();
    // Docked during the next loop: W, A, S, D, Enter and the rest go back to steering.
    for (const k of ['w', 'a', 's', 'd', 'W', 'Backspace', 'Enter', 'Escape']) expect(signKey(k, false)).toBeNull();
  });
});
