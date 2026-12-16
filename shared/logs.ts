// Log lines as the dashboard and /embed.html show them: project log records and agent preview journal text,
// parsed into one entry shape. Pure; relative imports only.
import type { LogLine } from './types';

export type Stream = LogLine['stream'];

export interface LogEntry {
  key: string;
  /** The server's line id; agent journal lines have none. */
  id: number | null;
  time: string;
  stream: Stream;
  text: string;
  /** The unmodified source line, used to find where a cleared view ended. */
  raw: string;
}

const clock = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString(undefined, { hour12: false });
};

export const projectEntries = (lines: readonly LogLine[]): LogEntry[] =>
  lines.map(line => ({ key: `p${line.id}`, id: line.id, time: clock(line.timestamp), stream: line.stream, text: line.text, raw: line.text }));

// Agent previews return one journal string, one `<ISO time> [stdout|stderr] message` line per record.
const JOURNAL_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \[(stdout|stderr)\] ?(.*)$/;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

export function agentEntries(logs: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const raw of logs.split('\n')) {
    if (!raw) continue;
    const match = JOURNAL_LINE.exec(raw);
    const previous = entries.at(-1);
    // Text before the first journal record is a launch error from the panel; a line without a prefix after one continues it.
    const stream: Stream = match ? (match[2] === 'stderr' ? 'stderr' : 'stdout') : previous?.stream ?? 'system';
    entries.push({ key: `a${entries.length}`, id: null, time: match?.[1] ? clock(match[1]) : '', stream, text: (match ? match[3] ?? '' : raw).replace(ANSI, ''), raw });
  }
  return entries;
}
