// The upload store: files kept by their sha256 in the upload folder (the
// folders of earlier versions are read too), their rows in uploaded_files
// and upload_refs, and the attachments built from them. isSha256 and
// uploadContentUrlForSha are stateless; the rest reads the runtime's
// database, statements and folders, which the factory gets as deps.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { uploadPathInDirs } from './data-dir-resolution.mjs';
import { MAX_IMAGE_DATA_URL_LENGTH, MAX_UPLOAD_ATTACHMENTS } from './message-attachments.mjs';
import { sweepUnreferencedUploads, UNREFERENCED_UPLOADS_QUERY } from './upload-sweep.mjs';

export function isSha256(value) {
  return /^[a-f0-9]{64}$/.test(String(value || '').trim().toLowerCase());
}

export function uploadContentUrlForSha(sha256) {
  return `/api/upload/${sha256}/content`;
}

/**
 * Called once at start, after the database is open. deps: db, stmts,
 * uploadDir, uploadReadDirs and maxUploadBytes, each read when a function
 * runs, not here. The tables and the files stay the runtime's; this holds no
 * state of its own, and the sweep's timer stays with the runtime.
 */
export function createUploadStore(deps) {
  function uploadPathForSha(sha256) {
    let expectedSize = null;
    try { expectedSize = deps.stmts.getUploadFile.get(String(sha256 || '').trim().toLowerCase())?.size_bytes ?? null; } catch {}
    return uploadPathInDirs(deps.uploadReadDirs, sha256, { expectedSize });
  }

  function hydrateAttachment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const att = { ...raw };
    const sha256 = String(att.sha256 || '').trim().toLowerCase();
    if (isSha256(sha256)) {
      att.sha256 = sha256;
      att.path = uploadPathForSha(sha256);
      att.reference = `@${att.path}`;
      att.contentUrl = uploadContentUrlForSha(sha256);
    }
    if (att.generatedImage) {
      const messageId = String(att.generatedImage.messageId || '').trim();
      const imageId = String(att.generatedImage.imageId || '').trim();
      const node = messageId && imageId ? deps.stmts.getNodeByAttachment?.get(messageId, imageId) : null;
      if (node) {
        const parentEdge = deps.stmts.getParentEdge?.get(node.id) || null;
        const parentNode = parentEdge ? deps.stmts.getNode?.get(parentEdge.parent_node_id) : null;
        att.generatedImage = {
          ...att.generatedImage,
          continuity: {
            nodeId: node.id,
            imageSessionId: node.image_session_id,
            operationId: node.operation_id,
            parentNodeId: parentNode?.id || null,
            parentMessageId: parentNode?.assistant_message_id || null,
            parentImageId: parentNode?.attachment_image_id || null,
            canEdit: true,
          },
        };
      } else {
        att.generatedImage = {
          ...att.generatedImage,
          continuity: {
            nodeId: null,
            imageSessionId: null,
            operationId: null,
            parentNodeId: null,
            parentMessageId: null,
            parentImageId: null,
            canEdit: true,
          },
        };
      }
    }
    return att;
  }

  function persistUploadBuffer(buffer, options = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Empty upload');
    if (buffer.length > deps.maxUploadBytes) throw new Error('Uploaded file too large');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    // Always kept in the upload dir: the folders of earlier versions can go
    // (a package update, a clean checkout), so a new reference never relies on
    // them. An existing file is never overwritten.
    const filePath = path.join(deps.uploadDir, sha256);
    if (!fs.existsSync(filePath)) {
      const tmpPath = path.join(deps.uploadDir, `${sha256}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmpPath, buffer);
      try {
        fs.renameSync(tmpPath, filePath);
      } catch (e) {
        if (fs.existsSync(tmpPath)) {
          try { fs.unlinkSync(tmpPath); } catch {}
        }
        if (!fs.existsSync(filePath)) throw e;
      }
    }

    const now = new Date().toISOString();
    const originalName = typeof options.name === 'string' ? options.name.trim().slice(0, 255) : '';
    const mimeType = typeof options.type === 'string' ? options.type.trim().toLowerCase().slice(0, 127) : 'application/octet-stream';
    deps.stmts.insertUploadFile.run(
      sha256,
      originalName || null,
      mimeType || 'application/octet-stream',
      buffer.length,
      now,
    );
    const row = deps.stmts.getUploadFile.get(sha256);
    return buildStoredAttachment({
      sha256,
      name: row?.original_name || originalName || `upload-${sha256.slice(0, 12)}`,
      type: row?.mime_type || mimeType || 'application/octet-stream',
      size: Number(row?.size_bytes || buffer.length),
    });
  }

  function buildStoredAttachment({ sha256, name, type, size }) {
    const normalizedSha = String(sha256 || '').trim().toLowerCase();
    if (!isSha256(normalizedSha)) return null;
    const normalizedName = String(name || '').trim().slice(0, 255) || `upload-${normalizedSha.slice(0, 12)}`;
    const normalizedType = String(type || '').trim().toLowerCase().slice(0, 127) || 'application/octet-stream';
    const filePath = uploadPathForSha(normalizedSha);
    return {
      name: normalizedName,
      type: normalizedType,
      size: Number(size || 0),
      sha256: normalizedSha,
      path: filePath,
      reference: `@${filePath}`,
      contentUrl: uploadContentUrlForSha(normalizedSha),
    };
  }

  function normalizeAttachments(rawAttachments) {
    if (!rawAttachments) return [];
    const input = Array.isArray(rawAttachments) ? rawAttachments : [rawAttachments];
    const attachments = [];

    for (const raw of input.slice(0, MAX_UPLOAD_ATTACHMENTS)) {
      if (!raw || typeof raw !== 'object') continue;
      const referencedSha = String(raw.sha256 || '').trim().toLowerCase();
      if (isSha256(referencedSha)) {
        const row = deps.stmts.getUploadFile.get(referencedSha);
        if (!row) continue;
        const stored = buildStoredAttachment({
          sha256: referencedSha,
          name: raw.name || row.original_name || `upload-${referencedSha.slice(0, 12)}`,
          type: raw.type || row.mime_type || 'application/octet-stream',
          size: Number(row.size_bytes || 0),
        });
        if (stored) attachments.push(stored);
        continue;
      }
      const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 120) : 'image';
      const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
      const dataUrl = typeof raw.dataUrl === 'string' ? raw.dataUrl.trim() : '';
      if (!type.startsWith('image/')) continue;
      if (!dataUrl.startsWith(`data:${type};base64,`) && !dataUrl.startsWith('data:image/')) continue;
      if (dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
        throw new Error('Image attachment too large');
      }
      attachments.push({ name: name || 'image', type, dataUrl, size: 0 });
    }

    return attachments;
  }

  function linkUploadReferences(conversationId, messageId, attachments) {
    if (!conversationId || !messageId || !Array.isArray(attachments) || !attachments.length) return;
    const now = new Date().toISOString();
    for (const att of attachments) {
      const sha256 = String(att?.sha256 || '').trim().toLowerCase();
      if (!isSha256(sha256)) continue;
      deps.stmts.insertUploadRef.run(sha256, conversationId, messageId, now);
    }
  }

  function collectOrphanedUploadsFromConversation(conversationId) {
    const hashes = deps.stmts.listUploadHashesByConversation.all(conversationId).map((row) => String(row.file_sha256 || '').trim().toLowerCase()).filter(Boolean);
    if (!hashes.length) return [];
    deps.stmts.deleteUploadRefsByConversation.run(conversationId);
    const orphaned = [];
    for (const sha256 of hashes) {
      const refs = Number(deps.stmts.countUploadRefsBySha.get(sha256)?.cnt || 0);
      if (refs > 0) continue;
      orphaned.push(sha256);
    }
    return orphaned;
  }

  function deleteOrphanedUploads(hashes) {
    for (const sha256 of (hashes || [])) {
      if (!isSha256(sha256)) continue;
      const refs = Number(deps.stmts.countUploadRefsBySha.get(sha256)?.cnt || 0);
      if (refs > 0) continue;
      deps.stmts.deleteUploadFile.run(sha256);
      // Only the upload dir is swept; the folders of earlier versions are
      // read-only to the relay.
      const filePath = path.join(deps.uploadDir, sha256);
      if (fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch {}
      }
    }
  }

  function sweepUnreferencedUploadBlobs() {
    return sweepUnreferencedUploads({
      listUnreferenced: () => deps.db.prepare(UNREFERENCED_UPLOADS_QUERY).all(),
      deleteUploads: deleteOrphanedUploads,
    });
  }

  return {
    uploadPathForSha,
    hydrateAttachment,
    persistUploadBuffer,
    buildStoredAttachment,
    normalizeAttachments,
    linkUploadReferences,
    collectOrphanedUploadsFromConversation,
    deleteOrphanedUploads,
    sweepUnreferencedUploadBlobs,
  };
}
