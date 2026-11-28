import { createHash } from 'node:crypto';

const nonblank = value => typeof value === 'string' && value.trim().length > 0;
const CORE_ANSWER_EXCERPT_LENGTH = 24_000;

// Compare the receipt projection, never rewrite the report we display.
function receiptExcerpt(content) {
  const text = content.toWellFormed().replaceAll('\0', '\uFFFD');
  let end = Math.min(text.length, CORE_ANSWER_EXCERPT_LENGTH);
  if (end < text.length && end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return text.slice(0, end);
}

function segmentMatches(turn, segment) {
  return nonblank(turn.id) && segment?.turnId === turn.id
    && typeof turn.content === 'string'
    && [segment.start, segment.end, segment.total].every(Number.isSafeInteger)
    && segment.index === segment.start && segment.start >= 0
    && segment.end > segment.start && segment.end <= segment.total
    && Array.from(turn.content).length === segment.end - segment.start
    && nonblank(segment.digest);
}

function gapWarning(gap) {
  if (!nonblank(gap?.reason)) return 'conversation_history_gap';
  const location = nonblank(gap.turnId) ? gap.turnId
    : Number.isSafeInteger(gap.recordIndex) ? `record ${gap.recordIndex}` : null;
  return location === null ? gap.reason : `${gap.reason}: ${location}`;
}

export async function readReport(conversations, { agentId, sessionId }, turn, { signal } = {}) {
  const excerpt = typeof turn.result?.answerText === 'string' ? turn.result.answerText : null;
  const warnings = new Set();
  let answer = null;
  let segment = null;

  function inspect(message) {
    if (message.contentTruncated) warnings.add('stored_turn_content_truncated');
    if (message.runId !== turn.runId || message.type !== 'message' || message.role !== 'assistant'
      || message.metadata?.steeringContinuation === true || !nonblank(message.content)) return;

    // A later run, steering continuation, attachment-only message or tool
    // trace is not the run's answer. The receipt provides an identity check.
    const agrees = excerpt === null || receiptExcerpt(message.content) === excerpt
      || (message.contentTruncated && excerpt.startsWith(message.content));
    if (!agrees) {
      warnings.add('assistant_report_receipt_mismatch');
      return;
    }
    if (answer) {
      if (answer.content !== message.content) warnings.add('multiple_assistant_reports');
      return;
    }
    answer = message;
  }

  function accept(message) {
    const { segment: piece, ...entry } = message;
    if (piece === undefined) {
      if (segment) warnings.add('incomplete_conversation_segment');
      segment = null;
      inspect(entry);
      return;
    }

    if (!segmentMatches(entry, piece)) {
      warnings.add('invalid_conversation_segment');
      segment = null;
      return;
    }
    if (piece.start === 0) {
      if (segment) warnings.add('incomplete_conversation_segment');
      segment = { entry, digest: piece.digest, total: piece.total, end: 0, chunks: [] };
    }
    if (!segment || segment.entry.id !== entry.id || segment.entry.runId !== entry.runId
      || segment.entry.role !== entry.role || segment.digest !== piece.digest
      || segment.total !== piece.total || segment.end !== piece.start) {
      warnings.add('incomplete_conversation_segment');
      segment = null;
      return;
    }
    segment.end = piece.end;
    segment.chunks.push(entry.content);
    if (piece.end !== piece.total) return;

    const assembled = { ...segment.entry, content: segment.chunks.join('') };
    const digest = createHash('sha256').update(JSON.stringify(assembled)).digest('hex');
    segment = null;
    if (digest !== piece.digest) {
      warnings.add('invalid_conversation_segment_digest');
      return;
    }
    inspect(assembled);
  }

  if (!nonblank(turn.runId)) {
    warnings.add('turn_run_id_unavailable');
  } else {
    const cursors = new Set();
    let before = null;
    while (true) {
      let page;
      try {
        if (signal?.aborted) throw new Error('mod_capability_cancelled');
        page = await conversations.read({ agentId, sessionId, before }, { signal });
      } catch (error) {
        warnings.add(['archive_conversation_not_found', 'mod_conversation_cursor_stale',
          'mod_conversation_cursor_invalid', 'mod_capability_cancelled', 'mod_capability_timeout']
          .includes(error?.message) ? error.message : 'conversation_read_failed');
        break;
      }
      if (page?.agentId !== agentId || page.sessionId !== sessionId || page.archiveId !== null
        || !Array.isArray(page.turns) || !Array.isArray(page.gaps)
        || !Array.isArray(page.historyWarnings) || typeof page.hasMore !== 'boolean') {
        warnings.add('invalid_conversation_page');
        break;
      }
      if (page.historyStatus !== 'complete') warnings.add('archive_history_unavailable');
      for (const warning of page.historyWarnings) {
        warnings.add(nonblank(warning) ? warning : 'invalid_conversation_history_warning');
      }
      for (const gap of page.gaps) warnings.add(gapWarning(gap));
      for (const message of page.turns) {
        if (message && nonblank(message.id)) accept(message);
        else warnings.add('invalid_conversation_turn');
      }
      if (!page.hasMore && page.nextCursor === null) break;
      if (!page.hasMore || !nonblank(page.nextCursor) || cursors.has(page.nextCursor)) {
        warnings.add('invalid_conversation_cursor');
        break;
      }
      before = page.nextCursor;
      cursors.add(before);
    }
  }
  if (segment) warnings.add('incomplete_conversation_segment');
  if (!answer) warnings.add('assistant_report_unavailable');

  // Prefer the longer available copy when Core marked stored text truncated.
  const useExcerpt = !answer || (answer.contentTruncated && excerpt?.length > answer.content.length);
  if (useExcerpt && excerpt !== null) warnings.add('bounded_turn_result');
  return {
    report: useExcerpt ? excerpt : answer.content,
    reportComplete: Boolean(answer) && warnings.size === 0,
    historyWarnings: [...warnings],
  };
}
