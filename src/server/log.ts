/** Structured logging: one JSON line per event, `evt` first. */
export type LogLevel = 'info' | 'warn' | 'error';
export type Log = (level: LogLevel, evt: string, fields?: Record<string, unknown>) => void;

export const consoleLog: Log = (level, evt, fields = {}) => {
  const line = JSON.stringify({ evt, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
