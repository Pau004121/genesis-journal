const STAGES = new Set(['before', 'tp', 'after', 'other']);
const CONTROLS = /[\u0000-\u001f\u007f]/;

function shortText(value, name, maximum, required = false) {
  if (typeof value !== 'string' || value.length > maximum || CONTROLS.test(value))
    throw new TypeError(`${name} must be a single line of up to ${maximum} characters.`);
  const result = value.trim();
  if (required && !result) throw new TypeError(`${name} cannot be empty.`);
  return result;
}

/** Labels and normalized point annotations never modify the original image bytes. */
export function normalizeImageMetadata(payload = {}, current = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new TypeError('Image metadata must be an object.');
  const stage = Object.hasOwn(payload, 'stage') ? payload.stage : current.stage ?? 'other';
  if (!STAGES.has(stage)) throw new TypeError('Choose before, tp, after, or other for the image stage.');
  const caption = shortText(Object.hasOwn(payload, 'caption') ? payload.caption ?? '' : current.caption ?? '', 'Caption', 240);
  let points = Object.hasOwn(payload, 'annotations') ? payload.annotations : current.annotations ?? current.annotations_json ?? [];
  if (typeof points === 'string') {
    if (Object.hasOwn(payload, 'annotations')) throw new TypeError('Image annotations must be an array.');
    try { points = JSON.parse(points); } catch { throw new TypeError('Saved image annotations are invalid.'); }
  }
  if (points === null) points = [];
  if (!Array.isArray(points) || points.length > 20)
    throw new TypeError('Each image can contain up to 20 annotations.');
  const annotations = points.map(point => {
    if (!point || typeof point !== 'object' || Array.isArray(point) ||
        typeof point.x !== 'number' || !Number.isFinite(point.x) || point.x < 0 || point.x > 1 ||
        typeof point.y !== 'number' || !Number.isFinite(point.y) || point.y < 0 || point.y > 1)
      throw new TypeError('Annotation positions must be numbers between 0 and 1.');
    return {x: point.x, y: point.y, text: shortText(point.text, 'Annotation text', 120, true)};
  });
  return {stage, caption, annotations, annotations_json: JSON.stringify(annotations)};
}
