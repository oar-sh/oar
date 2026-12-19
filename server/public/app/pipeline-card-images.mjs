// The images of a pipeline gate's card, shown inline (plan S4.3). The gate's
// detail is plain text with a line per input; a registered image's line is
// `<port> (image): <name> /api/pipelines/runs/<runId>/files/<fileId>`
// (pipeline-segments.mjs gateCard). Only the relay's own pipeline cards
// (system pipeline_hold) show them: an agent's question with the same text
// stays text. An image that does not load becomes its link.

export const PIPELINE_CARD_SYSTEM = 'pipeline_hold';
export const PIPELINE_CARD_IMAGES_MAX = 8;

const IMAGE_LINE = /^([A-Za-z_][A-Za-z0-9_-]{0,63}) \(image\): (\S.{0,299}) (\/api\/pipelines\/runs\/([A-Za-z0-9_-]{1,128})\/files\/([A-Za-z0-9_-]{1,128}))$/;

/** The card's inline images: [{ port, name, url }] in detail order, at most PIPELINE_CARD_IMAGES_MAX. */
export function pipelineCardImages(item) {
  if (!item || item.system !== PIPELINE_CARD_SYSTEM || typeof item.detail !== 'string') return [];
  const images = [];
  for (const line of item.detail.split('\n')) {
    const match = IMAGE_LINE.exec(line);
    if (!match) continue;
    images.push({ port: match[1], name: match[2], url: match[3] });
    if (images.length >= PIPELINE_CARD_IMAGES_MAX) break;
  }
  return images;
}

/** Appends the card's images to `parent` (nothing when it has none); answers how many. */
export function appendPipelineCardImages(doc, parent, item, { className = 'pipeline-card-images' } = {}) {
  const images = pipelineCardImages(item);
  if (!images.length) return 0;
  const box = doc.createElement('div');
  box.className = className;
  for (const image of images) {
    const figure = doc.createElement('figure');
    figure.className = 'pipeline-card-image';
    const link = doc.createElement('a');
    link.href = image.url;
    link.target = '_blank';
    link.rel = 'noopener';
    const img = doc.createElement('img');
    img.src = image.url;
    img.alt = `${image.port}: ${image.name}`;
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    // Not loaded (no such file, the route not there yet): the plain link.
    img.addEventListener('error', () => {
      img.remove();
      link.textContent = image.name;
    }, { once: true });
    link.append(img);
    const caption = doc.createElement('figcaption');
    caption.textContent = `${image.port}: ${image.name}`;
    figure.append(link, caption);
    box.append(figure);
  }
  parent.append(box);
  return images.length;
}
