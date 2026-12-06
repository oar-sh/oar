/**
 * The text of the context command's answer: the 10x10 usage grid, the metric
 * lines beside it and the session details under them. Stateless: everything
 * comes in as arguments.
 */

import { splitFreeAndBufferTokens } from './context-usage-view.mjs';
import { providerSessionLabel } from '../public/app/conversation-provider-indicator.mjs';

export function toNullableInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n);
}

export function toNullablePercent(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

export function formatCount(value) {
  const n = toNullableInt(value);
  return n === null ? 'unavailable' : String(n);
}

export function formatPercent(value) {
  const n = toNullablePercent(value);
  return n === null ? 'unavailable' : `${n}%`;
}

export function formatCompactTokens(value) {
  const n = toNullableInt(value);
  if (n === null) return 'unavailable';
  if (Math.abs(n) < 1000) return String(n);
  return `${(n / 1000).toFixed(1)}k`;
}

export function buildUsageGrid({ systemPct, messagesPct, freePct, bufferPct }) {
  const pctToCount = (pct) => {
    const n = Number(pct);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  };

  let systemCount = pctToCount(systemPct);
  let messagesCount = pctToCount(messagesPct);
  let freeCount = pctToCount(freePct);
  let bufferCount = pctToCount(bufferPct);

  let total = systemCount + messagesCount + freeCount + bufferCount;
  if (total > 100) {
    const scale = 100 / total;
    systemCount = Math.round(systemCount * scale);
    messagesCount = Math.round(messagesCount * scale);
    freeCount = Math.round(freeCount * scale);
    bufferCount = Math.round(bufferCount * scale);
    total = systemCount + messagesCount + freeCount + bufferCount;
  }
  while (total < 100) {
    if (bufferCount >= freeCount) freeCount += 1;
    else bufferCount += 1;
    total += 1;
  }

  const cells = [
    ...Array(systemCount).fill('o'),
    ...Array(messagesCount).fill('O'),
    ...Array(freeCount).fill('.'),
    ...Array(bufferCount).fill('@'),
  ];
  const rows = [];
  for (let i = 0; i < 10; i++) {
    rows.push(cells.slice(i * 10, (i + 1) * 10).join(' '));
  }
  return rows;
}

export function buildContextUsageBlock(snapshot, runtimeSession, extraEntries = []) {
  const model = contextField(snapshot?.model || runtimeSession?.model);
  const usedTotal = toNullableInt(snapshot?.used_total_tokens);
  const contextLimit = toNullableInt(snapshot?.max_context_tokens);
  const usedPct = toNullablePercent(snapshot?.used_percent);
  const systemTools = toNullableInt(snapshot?.system_tools_tokens);
  const messages = toNullableInt(snapshot?.messages_tokens);
  // Disjoint slices: the snapshot's free space still contains the buffer, and
  // the grid below lays all four out as if they partition the window.
  const { freeTokens, bufferTokens } = splitFreeAndBufferTokens(snapshot);
  const cacheRead = toNullableInt(snapshot?.cache_read_tokens);
  const cacheWrite = toNullableInt(snapshot?.cache_write_tokens);

  const safePct = (part, total) => {
    const a = Number(part);
    const b = Number(total);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return null;
    return Math.round((a / b) * 10000) / 100;
  };

  const gridRows = buildUsageGrid({
    systemPct: safePct(systemTools, contextLimit),
    messagesPct: safePct(messages, contextLimit),
    freePct: safePct(freeTokens, contextLimit),
    bufferPct: safePct(bufferTokens, contextLimit),
  });

  const labelWidth = 13;
  const fmtLabel = (label) => `${String(label || '').trim()}:`.padEnd(labelWidth, ' ');
  const fmtMetric = (icon, label, value, pct = null) => {
    const base = `${icon} ${fmtLabel(label)} ${value}`;
    if (pct === null || pct === undefined || pct === '') return base;
    return `${base} (${pct})`;
  };

  const rightLines = [
    `${model}`,
    `${formatCompactTokens(usedTotal)}/${formatCompactTokens(contextLimit)} tokens (${formatPercent(usedPct)}),`,
    '',
    fmtMetric('o', 'System/Tools', formatCompactTokens(systemTools), formatPercent(safePct(systemTools, contextLimit))),
    fmtMetric('O', 'Messages', formatCompactTokens(messages), formatPercent(safePct(messages, contextLimit))),
    fmtMetric('.', 'Free Space', formatCompactTokens(freeTokens), formatPercent(safePct(freeTokens, contextLimit))),
    fmtMetric('@', 'Buffer', formatCompactTokens(bufferTokens), formatPercent(safePct(bufferTokens, contextLimit))),
    fmtMetric('R', 'Cache Read', formatCompactTokens(cacheRead)),
    fmtMetric('W', 'Cache Write', formatCompactTokens(cacheWrite)),
  ];

  const extras = Array.isArray(extraEntries) ? extraEntries : [];
  if (extras.length) {
    while (rightLines.length < gridRows.length) {
      rightLines.push('');
    }
    rightLines.push('');
    for (const entry of extras) {
      const label = String(entry?.label || '').trim();
      const value = String(entry?.value || '').trim();
      if (!label || !value) continue;
      if (entry?.multiline) {
        rightLines.push(`${fmtLabel(label)}`);
        rightLines.push(`  ${value}`);
      } else {
        rightLines.push(`${fmtLabel(label)} ${value}`);
      }
    }
  }

  const leftWidth = Math.max(0, ...gridRows.map((row) => String(row || '').length));
  const rowCount = Math.max(gridRows.length, rightLines.length);
  const merged = [];
  for (let i = 0; i < rowCount; i += 1) {
    const left = String(gridRows[i] || '').padEnd(leftWidth, ' ');
    const hasLeft = String(gridRows[i] || '').trim().length > 0;
    const right = String(rightLines[i] || '');
    if (right) merged.push(hasLeft ? `${left}   ${right}`.trimEnd() : right);
    else merged.push(left.trimEnd());
  }

  return merged.join('\n');
}

export function contextField(value) {
  const text = String(value || '').trim();
  return text || 'unavailable';
}

export function buildContextResponseText({ snapshot, runtimeSession, conversationId, eventsPath, error }) {
  const hasText = (value) => {
    const text = String(value || '').trim();
    return !!text && text.toLowerCase() !== 'unavailable';
  };
  const detailEntries = [];
  const pushDetail = (label, value) => {
    if (!hasText(value)) return;
    detailEntries.push({ label, value: String(value).trim(), multiline: false });
  };
  const pushDetailCount = (label, value) => {
    const n = toNullableInt(value);
    if (n === null) return;
    detailEntries.push({ label, value: formatCompactTokens(n), multiline: false });
  };

  const canonicalCopilotSessionId = contextField(
    snapshot?.copilot_session_id
    || runtimeSession?.sdk_session_id,
  );
  // Named for the chat's own provider ("Claude session ID"), "Session ID"
  // when it is not known, as the title tooltip and the copy toast do.
  const sessionIdLabel = `${providerSessionLabel(runtimeSession?.provider_type)} ID`;

  if (!snapshot) {
    const fallbackSnapshot = {
      ...snapshot,
      model: String(runtimeSession?.model || '').trim() || null,
    };
    pushDetail(sessionIdLabel, canonicalCopilotSessionId);
    if (hasText(eventsPath)) detailEntries.push({ label: 'Events source', value: contextField(eventsPath), multiline: true });
    if (hasText(error)) detailEntries.push({ label: 'Note', value: contextField(error), multiline: true });
    return buildContextUsageBlock(fallbackSnapshot, runtimeSession, detailEntries);
  }

  pushDetail(sessionIdLabel, canonicalCopilotSessionId);
  if (snapshot?.estimate_kind === 'assistant-output-lower-bound') {
    pushDetail('Estimate', 'Lower bound from assistant completion tokens');
  }
  pushDetailCount('Prompt/Input', snapshot.used_prompt_tokens);
  pushDetailCount('Completion/Output', snapshot.used_completion_tokens);
  pushDetailCount('Reasoning', snapshot.reasoning_tokens);
  pushDetailCount('System', snapshot.system_tokens);
  pushDetailCount('Tools', snapshot.tools_tokens);
  pushDetail('Captured', contextField(snapshot.captured_at));
  if (hasText(eventsPath)) detailEntries.push({ label: 'Events source', value: contextField(eventsPath), multiline: true });
  if (hasText(error)) detailEntries.push({ label: 'Note', value: contextField(error), multiline: true });

  return buildContextUsageBlock(snapshot, runtimeSession, detailEntries);
}
