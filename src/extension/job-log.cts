// Shared formatter for the HooshiX Output channel: show() keeps values on one line,
// and formatJobLog() adds a timestamp and job metadata without logging result contents.
function show(value: string) {
  return JSON.stringify(value.slice(0, 240)).replace(
    /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

// Format shared job metadata without receiving the result body.
export function formatJobLog(
  tool: string,
  label: string,
  jobId: string,
  field: string,
  target: string,
  bytes?: number,
  elapsedMs?: number,
  at = new Date(),
) {
  return (
    "[" +
    at.toISOString() +
    "] " +
    tool +
    " " +
    label +
    " | job=" +
    show(jobId) +
    " | " +
    field +
    "=" +
    show(target) +
    (bytes === undefined ? "" : " | bytes=" + bytes) +
    (elapsedMs === undefined ? "" : " | elapsed_ms=" + Math.max(0, elapsedMs))
  );
}
