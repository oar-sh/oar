/**
 * The file viewer's image zoom: wheel, drag, double-click, pinch and
 * double-tap zoom and pan on the previewed image. Split from
 * attachments-view.js, which sets it up when an image is shown, tears it
 * down when the preview changes or closes, and asks imageZoomAtRest() before
 * a swipe may move or dismiss the viewer.
 */

export function teardownImageZoom() {
  const c = imgZoom.container;
  const img = imgZoom.imgEl;
  const onImgLoad = imgZoom.onImgLoad;
  window.removeEventListener('resize', _imgZoomOnResize);
  if (img && onImgLoad) img.removeEventListener('load', onImgLoad);
  if (c) {
    c.removeEventListener('wheel', _imgZoomWheel);
    c.removeEventListener('mousedown', _imgZoomMouseDown);
    c.removeEventListener('dblclick', _imgZoomDblClick);
    c.removeEventListener('touchstart', _imgZoomTouchStart);
    c.removeEventListener('touchmove', _imgZoomTouchMove);
    c.removeEventListener('touchend', _imgZoomTouchEnd);
    imgZoom.container = null;
  }
  imgZoom.imgEl = null;
  imgZoom.onImgLoad = null;
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  _cancelImgZoomCrispen();
  const bodyEl = document.getElementById('file-preview-body');
  if (bodyEl) bodyEl.classList.remove('image-zoom-mode');
}

export function setupImageZoom(container) {
  imgZoom.container = container;
  imgZoom.imgEl = container.querySelector('img');
  // Stale from the previously viewed image, and wrong for this one.
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  imgZoom.minScale = 1;
  imgZoom.scale = 1;
  imgZoom.panX = 0;
  imgZoom.panY = 0;
  imgZoom.dragging = false;
  imgZoom.pinching = false;
  imgZoom.lastTapMs = 0;
  container.addEventListener('wheel', _imgZoomWheel, { passive: false });
  container.addEventListener('mousedown', _imgZoomMouseDown);
  container.addEventListener('dblclick', _imgZoomDblClick);
  container.addEventListener('touchstart', _imgZoomTouchStart, { passive: false });
  container.addEventListener('touchmove', _imgZoomTouchMove, { passive: false });
  container.addEventListener('touchend', _imgZoomTouchEnd);
  window.addEventListener('resize', _imgZoomOnResize);
  if (imgZoom.imgEl) {
    imgZoom.onImgLoad = () => _recomputeImgZoomMinScale({ resetToMin: true });
    imgZoom.imgEl.addEventListener('load', imgZoom.onImgLoad, { once: true });
  }
  requestAnimationFrame(() => _recomputeImgZoomMinScale({ resetToMin: true }));
}

let imgZoom = {
  scale: 1,
  panX: 0,
  panY: 0,
  minScale: 1,
  dragging: false,
  lastX: 0,
  lastY: 0,
  pinching: false,
  pinchDist0: 0,
  pinchScale0: 1,
  pinchPanX0: 0,
  pinchPanY0: 0,
  pinchCX: 0,
  pinchCY: 0,
  lastTapMs: 0,
  container: null,
  imgEl: null,
  onImgLoad: null,
  baseW: 0,
  baseH: 0,
};
const IMG_ZOOM_MIN_FLOOR = 0.05;
const IMG_ZOOM_MAX = 8;
const IMG_ZOOM_EPS = 0.001;

function _isAtImgZoomMin() {
  return Math.abs(imgZoom.scale - imgZoom.minScale) <= IMG_ZOOM_EPS;
}

/** True unless an image is zoomed in, when a sideways drag pans it instead. */
export function imageZoomAtRest() {
  return !imgZoom.container || _isAtImgZoomMin();
}

/**
 * The image's laid-out size at scale 1, measured once with the zoom styles
 * removed. Deriving it from the live rect instead would be circular now that
 * zooming changes the element's layout size rather than only its transform.
 */
function _measureImgBaseSize() {
  const img = imgZoom.container?.querySelector('img');
  if (!img) return null;
  const prev = { width: img.style.width, height: img.style.height, maxWidth: img.style.maxWidth, maxHeight: img.style.maxHeight, transform: img.style.transform };
  img.style.width = '';
  img.style.height = '';
  img.style.maxWidth = '';
  img.style.maxHeight = '';
  img.style.transform = '';
  const rect = img.getBoundingClientRect();
  img.style.width = prev.width;
  img.style.height = prev.height;
  img.style.maxWidth = prev.maxWidth;
  img.style.maxHeight = prev.maxHeight;
  img.style.transform = prev.transform;
  if (!rect.width || !rect.height) return null;
  imgZoom.baseW = rect.width;
  imgZoom.baseH = rect.height;
  return { baseW: rect.width, baseH: rect.height };
}

function _getImgBaseSize() {
  if (imgZoom.baseW && imgZoom.baseH) return { baseW: imgZoom.baseW, baseH: imgZoom.baseH };
  return _measureImgBaseSize();
}

let imgZoomCrispenTimer = null;

function _cancelImgZoomCrispen() {
  if (!imgZoomCrispenTimer) return;
  clearTimeout(imgZoomCrispenTimer);
  imgZoomCrispenTimer = null;
}

// Re-layout only once the gesture stops, so a wheel spin does not trigger a
// full resample of a large bitmap on every tick.
function _scheduleImgZoomCrispen() {
  _cancelImgZoomCrispen();
  imgZoomCrispenTimer = setTimeout(() => {
    imgZoomCrispenTimer = null;
    if (!imgZoom.container) return;
    _applyImgZoom({ crisp: true });
  }, 180);
}

function _recomputeImgZoomMinScale({ resetToMin = false } = {}) {
  if (!imgZoom.container) return;
  const cW = imgZoom.container.clientWidth;
  const cH = imgZoom.container.clientHeight;
  const size = _getImgBaseSize();
  if (!cW || !cH || !size || !size.baseW || !size.baseH) return;
  const fitScaleX = cW / size.baseW;
  const fitScaleY = cH / size.baseH;
  const nextMinScale = Math.max(IMG_ZOOM_MIN_FLOOR, Math.min(1, fitScaleX, fitScaleY));
  const wasAtMin = _isAtImgZoomMin();
  imgZoom.minScale = nextMinScale;
  if (resetToMin || wasAtMin || imgZoom.scale < imgZoom.minScale) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
  }
  _clampImgZoom();
  _applyImgZoom();
}

/**
 * Zooming happens in two stages.
 *
 * While the user is actively zooming, a CSS transform is used: it is GPU cheap
 * and stays smooth even on an 8-megapixel screenshot. Once the gesture settles,
 * the image is re-laid-out at its zoomed size instead, which forces the browser
 * to resample from the full-resolution bitmap.
 *
 * The second stage matters because a transform only magnifies whatever raster
 * the compositor already has. Desktop Chromium happens to re-rasterise and stays
 * sharp, but that is not guaranteed — devices that cap decoded image resolution
 * to save memory, which is common on phones, keep magnifying the reduced raster
 * and fine text turns to mush.
 */
function _applyImgZoom({ crisp = false } = {}) {
  const img = imgZoom.container?.querySelector('img');
  if (!img) return;

  const size = _getImgBaseSize();
  const atRest = Math.abs(imgZoom.scale - imgZoom.minScale) <= IMG_ZOOM_EPS
    && imgZoom.panX === 0 && imgZoom.panY === 0;
  const panOnly = imgZoom.panX === 0 && imgZoom.panY === 0
    ? ''
    : `translate(${imgZoom.panX}px,${imgZoom.panY}px)`;

  if (crisp && size && !atRest) {
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.width = `${size.baseW * imgZoom.scale}px`;
    img.style.height = `${size.baseH * imgZoom.scale}px`;
    img.style.transform = panOnly;
  } else {
    img.style.maxWidth = '';
    img.style.maxHeight = '';
    img.style.width = '';
    img.style.height = '';
    img.style.transform = atRest
      ? ''
      : `${panOnly} scale(${imgZoom.scale})`.trim();
    _scheduleImgZoomCrispen();
  }
  imgZoom.container.style.cursor = imgZoom.dragging ? 'grabbing'
    : imgZoom.scale > (imgZoom.minScale + IMG_ZOOM_EPS) ? 'grab' : 'zoom-in';
}

function _clampImgZoom() {
  imgZoom.scale = Math.max(imgZoom.minScale, Math.min(IMG_ZOOM_MAX, imgZoom.scale));
  const size = _getImgBaseSize();
  if (size && imgZoom.container) {
    const cW = imgZoom.container.clientWidth;
    const cH = imgZoom.container.clientHeight;
    const scaledW = size.baseW * imgZoom.scale;
    const scaledH = size.baseH * imgZoom.scale;
    const maxPanX = Math.max(0, (scaledW - cW) / 2);
    const maxPanY = Math.max(0, (scaledH - cH) / 2);
    imgZoom.panX = Math.max(-maxPanX, Math.min(maxPanX, imgZoom.panX));
    imgZoom.panY = Math.max(-maxPanY, Math.min(maxPanY, imgZoom.panY));
  }
  if (imgZoom.scale <= imgZoom.minScale + IMG_ZOOM_EPS) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
  }
}

function _zoomAtPoint(factor, cxFromCenter, cyFromCenter) {
  const old = imgZoom.scale;
  imgZoom.scale = old * factor;
  if (imgZoom.scale !== old) {
    imgZoom.panX = cxFromCenter - (cxFromCenter - imgZoom.panX) * (imgZoom.scale / old);
    imgZoom.panY = cyFromCenter - (cyFromCenter - imgZoom.panY) * (imgZoom.scale / old);
  }
  _clampImgZoom();
  _applyImgZoom();
}

function _ptFromCenter(clientX, clientY) {
  const r = imgZoom.container.getBoundingClientRect();
  return { cx: clientX - r.left - r.width / 2, cy: clientY - r.top - r.height / 2 };
}

function _imgZoomWheel(e) {
  e.preventDefault();
  const { cx, cy } = _ptFromCenter(e.clientX, e.clientY);
  _zoomAtPoint(e.deltaY < 0 ? 1.15 : 1 / 1.15, cx, cy);
}

function _imgZoomMouseDown(e) {
  if (e.button !== 0 || _isAtImgZoomMin()) return;
  e.preventDefault();
  imgZoom.dragging = true;
  imgZoom.lastX = e.clientX;
  imgZoom.lastY = e.clientY;
  _applyImgZoom();
  const onMove = (ev) => {
    if (!imgZoom.dragging) return;
    imgZoom.panX += ev.clientX - imgZoom.lastX;
    imgZoom.panY += ev.clientY - imgZoom.lastY;
    imgZoom.lastX = ev.clientX;
    imgZoom.lastY = ev.clientY;
    _clampImgZoom();
    _applyImgZoom();
  };
  const onUp = () => {
    imgZoom.dragging = false;
    _applyImgZoom();
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function _imgZoomDblClick(e) {
  const { cx, cy } = _ptFromCenter(e.clientX, e.clientY);
  if (!_isAtImgZoomMin() || imgZoom.panX !== 0 || imgZoom.panY !== 0) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
    _applyImgZoom();
  } else {
    _zoomAtPoint(3, cx, cy);
  }
}

function _imgZoomTouchStart(e) {
  const now = Date.now();
  if (e.touches.length === 2) {
    e.preventDefault();
    imgZoom.dragging = false;
    imgZoom.pinching = true;
    const t0 = e.touches[0], t1 = e.touches[1];
    imgZoom.pinchDist0 = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
    imgZoom.pinchScale0 = imgZoom.scale;
    imgZoom.pinchPanX0 = imgZoom.panX;
    imgZoom.pinchPanY0 = imgZoom.panY;
    const r = imgZoom.container.getBoundingClientRect();
    imgZoom.pinchCX = (t0.clientX + t1.clientX) / 2 - r.left - r.width / 2;
    imgZoom.pinchCY = (t0.clientY + t1.clientY) / 2 - r.top - r.height / 2;
  } else if (e.touches.length === 1) {
    if (now - imgZoom.lastTapMs < 300) {
      e.preventDefault();
      const { cx, cy } = _ptFromCenter(e.touches[0].clientX, e.touches[0].clientY);
      if (!_isAtImgZoomMin() || imgZoom.panX !== 0 || imgZoom.panY !== 0) {
        imgZoom.scale = imgZoom.minScale;
        imgZoom.panX = 0;
        imgZoom.panY = 0;
        _applyImgZoom();
      } else {
        _zoomAtPoint(3, cx, cy);
      }
      imgZoom.lastTapMs = 0;
      return;
    }
    imgZoom.lastTapMs = now;
    if (!_isAtImgZoomMin()) {
      e.preventDefault();
      imgZoom.dragging = true;
      imgZoom.lastX = e.touches[0].clientX;
      imgZoom.lastY = e.touches[0].clientY;
    }
  }
}

function _imgZoomTouchMove(e) {
  if (imgZoom.pinching && e.touches.length >= 2) {
    e.preventDefault();
    const t0 = e.touches[0], t1 = e.touches[1];
    const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
    const newScale = Math.max(imgZoom.minScale, Math.min(IMG_ZOOM_MAX, imgZoom.pinchScale0 * (dist / imgZoom.pinchDist0)));
    imgZoom.scale = newScale;
    imgZoom.panX = imgZoom.pinchCX - (imgZoom.pinchCX - imgZoom.pinchPanX0) * (newScale / imgZoom.pinchScale0);
    imgZoom.panY = imgZoom.pinchCY - (imgZoom.pinchCY - imgZoom.pinchPanY0) * (newScale / imgZoom.pinchScale0);
    _clampImgZoom();
    _applyImgZoom();
  } else if (imgZoom.dragging && e.touches.length === 1) {
    e.preventDefault();
    imgZoom.panX += e.touches[0].clientX - imgZoom.lastX;
    imgZoom.panY += e.touches[0].clientY - imgZoom.lastY;
    imgZoom.lastX = e.touches[0].clientX;
    imgZoom.lastY = e.touches[0].clientY;
    _clampImgZoom();
    _applyImgZoom();
  }
}

function _imgZoomTouchEnd(e) {
  if (e.touches.length < 2) imgZoom.pinching = false;
  if (e.touches.length === 0) {
    imgZoom.dragging = false;
    _applyImgZoom();
  }
}

function _imgZoomOnResize() {
  if (!imgZoom.container) return;
  // The unzoomed size is container-relative, so it has to be measured again.
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  _recomputeImgZoomMinScale({ resetToMin: _isAtImgZoomMin() });
}
