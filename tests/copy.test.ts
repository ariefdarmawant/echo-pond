import { describe, expect, it } from 'vitest';
import * as copy from '../src/shared/copy';

const H = 3_600_000;
const M = 60_000;

describe('copy', () => {
  it('woke', () => {
    expect(copy.woke(3 * H + 12 * M)).toBe('The pond was asleep for 3 h 12 min. You woke it.');
    expect(copy.woke(42 * M + 59_000)).toBe('The pond was asleep for 42 min. You woke it.');
  });

  it('awake', () => {
    expect(copy.awake(2 * H + 14 * M)).toBe('The pond has been awake 2 h 14 min.');
    expect(copy.awake(5 * M)).toBe('The pond has been awake 5 min.');
  });

  it('loopCaption', () => {
    expect(copy.loopCaption(2)).toBe('Loop 2/3. The pond remembers.');
  });

  it('tagRecording', () => {
    expect(copy.tagRecording(9 * H + 30 * M, '2:14 am', null)).toBe('real player · recorded 9 h ago · 2:14 am their time');
    expect(copy.tagRecording(9 * H, '2:14 am', 'Portugal')).toBe('real player · Portugal · recorded 9 h ago · 2:14 am their time');
  });

  it('tagRecording says minutes under an hour and days from two days', () => {
    expect(copy.tagRecording(12 * M, '2:14 am', null)).toBe('real player · recorded 12 min ago · 2:14 am their time');
    expect(copy.tagRecording(10_000, '2:14 am', null)).toBe('real player · recorded 1 min ago · 2:14 am their time');
    expect(copy.tagRecording(50 * H, '2:14 am', null)).toBe('real player · recorded 2 d ago · 2:14 am their time');
  });

  it('tagBot', () => {
    expect(copy.tagBot()).toBe('bot · the pool is still small');
    expect(copy.tagBotPlain()).toBe('bot');
  });

  it('revealTag uses the recording owner time zone, not the viewer one', () => {
    const createdAt = Date.UTC(2026, 11, 3, 19, 14); // 19:14 UTC is 2:14 am at UTC+7
    const now = createdAt + 9 * H;
    expect(copy.revealTag({ kind: 'recording', createdAt, tzOffsetMin: 420, country: null }, now)).toBe(
      'real player · recorded 9 h ago · 2:14 am their time',
    );
    expect(copy.revealTag({ kind: 'bot', poolEmpty: true }, now)).toBe('bot · the pool is still small');
    // Recordings existed but none fit this seat (or the pool had not loaded): only "bot" is true.
    expect(copy.revealTag({ kind: 'bot', poolEmpty: false }, now)).toBe('bot');
    expect(copy.revealTag({ kind: 'human' }, now)).toBe('real player · here now');
  });

  it('banners', () => {
    expect(copy.trap('Kenji')).toBe('TRAP · you sank Kenji');
    expect(copy.selfDrown(2)).toBe('You drowned yourself. −2');
    expect(copy.selfDelivered(5)).toBe('Your past self delivered it again. +5');
  });

  it('results', () => {
    expect(copy.results(16, 2, 1)).toBe('Your 3 selves delivered 16. Best self: L2. Worst self: L1.');
    expect(copy.results(7, 3, 2, 2)).toBe('Your 2 selves delivered 7. Best self: L3. Worst self: L2.');
    expect(copy.results(4, 3, 3, 1)).toBe('You delivered 4.');
  });

  it('afterlifeLine', () => {
    expect(copy.afterlifeLine()).toBe('Your run is now a recording. The next person who skates here meets you.');
  });

  it('returnLine', () => {
    const a = { ponds: 23, stolen: 31, drowned: 6, gold: null };
    expect(copy.returnLine(a)).toBe(
      'While you were gone, your echo skated in 23 ponds. It stole 31 presents and was drowned 6 times.',
    );
    expect(copy.returnLine({ ...a, gold: { atLocalTime: '4:12 am' } })).toBe(
      'While you were gone, your echo skated in 23 ponds. It stole 31 presents and was drowned 6 times. It took the gold from someone at 4:12 am their time.',
    );
    expect(copy.returnLine({ ponds: 1, stolen: 1, drowned: 1, gold: null })).toBe(
      'While you were gone, your echo skated in 1 pond. It stole 1 present and was drowned 1 time.',
    );
  });

  it('joining', () => {
    expect(copy.joining(12)).toBe('Joining in 0:12');
    expect(copy.joining(71.2)).toBe('Joining in 1:12');
    expect(copy.joining(-3)).toBe('Joining in 0:00');
  });

  it('moved', () => {
    expect(copy.moved()).toBe('The pond moved. New ice.');
  });

  it('loopClock counts down m:ss, rounded up', () => {
    expect(copy.loopClock(1, 35)).toBe('LOOP 1/3 · 0:35');
    expect(copy.loopClock(2, 0.2)).toBe('LOOP 2/3 · 0:01');
    expect(copy.loopClock(3, -1)).toBe('LOOP 3/3 · 0:00');
  });

  it('hud and connection lines', () => {
    expect(copy.hudScore(7)).toBe('SCORE 7');
    expect(copy.hudRtt(83.6)).toBe('RTT 84 ms');
    expect(copy.hudRtt(null)).toBe('RTT --');
    expect(copy.otherTab()).toBe('Playing in another tab.');
    expect(copy.pondFull(10)).toBe('The pond is full. Trying again in 10 s.');
    expect(copy.reconnecting()).toBe('Lost the pond. Reconnecting.');
    expect(copy.grabButton()).toBe('GRAB');
  });

  it('formatLocalTime is minutes east of UTC', () => {
    expect(copy.formatLocalTime(Date.UTC(2026, 0, 1, 21, 12), 420)).toBe('4:12 am');
  });

  it('nameTag joins a name with its tag, and a signature when there is one', () => {
    expect(copy.nameTag('Gus', copy.tagBot(), null)).toBe('Gus · bot · the pool is still small');
    expect(copy.nameTag('Gus', 'real player · recorded 9 h ago · 2:14 am their time', 'ABC')).toBe(
      'Gus · real player · recorded 9 h ago · 2:14 am their time · signed ABC',
    );
  });

  it('labels for the title, the sign prompt and the sound toggle', () => {
    expect(copy.gameName()).toBe('Echo Pond');
    expect(copy.howLink()).toBe('How it works');
    expect(copy.someone()).toBe('someone');
    expect(copy.skateButton()).toBe('Skate');
    expect(copy.signPrompt()).toBe('Sign your echo');
    expect(copy.signButton()).toBe('Sign');
    expect(copy.skipButton()).toBe('Skip');
    expect(copy.deleteLetter()).toBe('Delete');
    expect(copy.signed('ABC')).toBe('Signed ABC.');
    expect(copy.soundOn()).toBe('Sound on');
    expect(copy.soundOff()).toBe('Sound off');
  });

  it('selfDrown leaves the number out when nothing was lost', () => {
    expect(copy.selfDrown(0)).toBe('You drowned yourself.');
    expect(copy.selfDrown(2)).toBe('You drowned yourself. \u22122');
  });

  it('results names best and worst selves only when they differ', () => {
    expect(copy.results(16, 2, 1, 3)).toBe('Your 3 selves delivered 16. Best self: L2. Worst self: L1.');
    expect(copy.results(0, 1, 1, 3)).toBe('Your 3 selves delivered 0.');
    expect(copy.results(6, 1, 1, 3)).toBe('Your 3 selves delivered 6.');
  });

  it('how to play: the goal and the controls', () => {
    expect(copy.goalLine()).toBe('Grab presents. Bring them to your sled.');
    expect(copy.controlsLine()).toBe('Move: WASD or drag. Tug: hold Space or GRAB.');
  });

  it('echo labels and the turn-your-phone line', () => {
    expect(copy.echoLabel(1)).toBe('L1');
    expect(copy.echoLabel(2)).toBe('L2');
    expect(copy.turnPhone()).toBe('Turn your phone sideways.');
  });

  it('no string contains an em dash', () => {
    const all = [
      copy.woke(3 * H),
      copy.awake(3 * H),
      copy.loopCaption(1),
      copy.tagRecording(H, '1:00 am', 'Portugal'),
      copy.tagBot(),
      copy.tagBotPlain(),
      copy.goalLine(),
      copy.controlsLine(),
      copy.tagLive(),
      copy.trap('Kenji'),
      copy.selfDrown(1),
      copy.selfDelivered(1),
      copy.results(1, 1, 1),
      copy.results(1, 1, 1, 1),
      copy.afterlifeLine(),
      copy.returnLine({ ponds: 2, stolen: 2, drowned: 2, gold: { atLocalTime: '1:00 am' } }),
      copy.joining(5),
      copy.moved(),
      copy.loopClock(1, 35),
      copy.hudScore(1),
      copy.hudRtt(1),
      copy.otherTab(),
      copy.pondFull(10),
      copy.reconnecting(),
      copy.nameTag('Gus', copy.tagBot(), 'ABC'),
      copy.someone(),
      copy.gameName(),
      copy.howLink(),
      copy.skateButton(),
      copy.signPrompt(),
      copy.signButton(),
      copy.skipButton(),
      copy.deleteLetter(),
      copy.signed('ABC'),
      copy.soundOn(),
      copy.soundOff(),
      copy.selfDrown(0),
      copy.echoLabel(1),
      copy.turnPhone(),
    ];
    for (const s of all) expect(s).not.toMatch(/\u2014/);
  });
});
