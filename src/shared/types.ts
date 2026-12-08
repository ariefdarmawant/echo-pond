export interface Vec {
  x: number;
  y: number;
}

export type BodyKind = 'human' | 'self-echo' | 'stranger-echo' | 'bot';

export interface Body {
  id: number;
  seat: number;
  kind: BodyKind;
  name: string;
  pos: Vec;
  vel: Vec;
  stack: number;
  gold: boolean;
  alive: boolean;
  tug: { targetId: number; startedAt: number } | null;
  sledPos: Vec;
  /** Last body to release a tug on this one, and when (set seconds). Lets a fall be blamed on the releaser. */
  lastFlungBy?: { id: number; t: number };
}

export interface Present {
  id: number;
  pos: Vec;
  value: 1 | 5;
  state: 'falling' | 'ice' | 'carried' | 'banked';
  landAt: number;
  /** Id of the body carrying it while state is 'carried'. */
  carrierId?: number;
}

export interface Input {
  seq: number;
  ax: number;
  ay: number;
  grab: boolean;
  /**
   * Server-only, never encoded by the codec. With grab, a new tug may only start on this body id
   * (still subject to the usual eligibility rules at tug time); omitted means nearest laden in reach.
   */
  grabTarget?: number;
}

export interface PondEvent {
  t: number;
  kind:
    | 'scoop'
    | 'grab'
    | 'release'
    | 'deliver'
    | 'fall'
    | 'crack'
    | 'hole'
    | 'mime'
    | 'trap'
    | 'selfDrown'
    | 'reveal';
  bodyId: number;
  /** scoop: the present's value; deliver: points banked; fall: presents spilled; selfDrown/trap: presents lost. */
  value?: number;
  /** For kind 'scoop': the present scooped. */
  presentId?: number;
  cell?: number;
  byId?: number;
  /** For kind 'mime': the recorded action the echo went through the motions of. */
  mimeOf?: 'scoop' | 'grab' | 'release' | 'deliver';
}

export interface RecordedEvent {
  t: number;
  kind: 'scoop' | 'grab' | 'release' | 'deliver';
  presentId?: number;
  seat?: number;
}

export interface Recording {
  id: string;
  layoutId: string;
  visitorId: string;
  createdAt: number;
  tzOffsetMin: number;
  country: string | null;
  initials: string | null;
  frames: Int16Array;
  events: RecordedEvent[];
}
