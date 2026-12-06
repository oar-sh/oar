// A message's attachments as the routes handle them: the stored column read
// back as a list, two lists merged without duplicates, and the one-line
// summary. Stateless; the limits are the relay's own (the routes get them
// through their deps).

export const MAX_UPLOAD_ATTACHMENTS = 6;
export const MAX_IMAGE_DATA_URL_LENGTH = 12 * 1024 * 1024;
export const MAX_REFERENCE_IMAGE_ATTACHMENT_BYTES = 1 * 1024 * 1024;

export function parseAttachments(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mergeMessageAttachments(primary, secondary) {
  const merged = [];
  const seen = new Set();
  for (const candidate of [...(Array.isArray(primary) ? primary : []), ...(Array.isArray(secondary) ? secondary : [])]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const key = String(candidate.sha256 || candidate.path || candidate.dataUrl || '').trim().toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(candidate);
    if (merged.length >= MAX_UPLOAD_ATTACHMENTS) break;
  }
  return merged;
}

export function attachmentSummary(attachments) {
  if (!attachments.length) return '';
  return attachments.map((att) => att.name ? `${att.name} (${att.type})` : att.type).join(', ');
}
