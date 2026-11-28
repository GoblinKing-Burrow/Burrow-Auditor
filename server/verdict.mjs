const DECLARATIONS = new Map([
  ['Verdict: PASS', 'pass'], ['Verdict: FAIL', 'fail'], ['Verdict: INCONCLUSIVE', 'inconclusive'],
]);

// v1 comparison inputs are immutable: during upgrade Core may already have
// accepted the original idempotency key with those exact prompt bytes.
export function originalVerdict(report) {
  const end = report.indexOf('\n');
  return end >= 0 && report.slice(end + 1).trim()
    ? DECLARATIONS.get(report.slice(0, end).replace(/\r$/, '')) ?? null : null;
}

// Capture explicit standalone declarations only; do not infer a verdict from
// prose or change the report. Repeated identical declarations are allowed.
export function captureVerdict(report) {
  let fence = null, verdict = null, hasBody = false;
  for (const raw of report.split(/\r?\n/)) {
    // Ignore Markdown code examples (fenced or indented) and quotations.
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (boundary && boundary[1][0] === fence[0] && boundary[1].length >= fence.length && !boundary[2].trim()) fence = null;
      continue;
    }
    if (boundary && !(boundary[1][0] === '`' && boundary[2].includes('`'))) {
      fence = boundary[1]; continue;
    }
    if (/^(?: {4}| {0,3}\t| {0,3}>)/.test(raw)) continue;
    const line = raw.trim();
    const value = DECLARATIONS.get(line.startsWith('**') && line.endsWith('**') ? line.slice(2, -2) : line);
    if (value) {
      if (verdict && verdict !== value) return null;
      verdict = value;
    } else if (line && !/^([-*_])(?:\s*\1){2,}$/.test(line)) hasBody = true;
  }
  return hasBody ? verdict : null;
}
