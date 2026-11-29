/** Cleaning for text that comes from remote agents or servers before it is shown or logged. */

/** C0/C1 controls (ANSI escapes start with ESC), line/paragraph separators and bidi overrides. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Removes control characters, keeping newlines and tabs. */
export function cleanText(text: string): string {
  return text.replace(UNSAFE, ' ');
}

/** One line of at most `max` characters: newlines and control characters become spaces. */
export function oneLine(text: string, max = 300): string {
  const line = cleanText(text).replace(/[\r\n\t]+/g, ' ');
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
