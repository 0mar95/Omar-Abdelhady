import sharp from 'sharp';

// Instagram only accepts JPEG feed photos between 4:5 (portrait) and 1.91:1
// (landscape) and rejects anything else. Rather than cropping, a photo outside
// that range is centred on a blurred, darkened copy of itself in the nearest
// allowed shape. (Idea from the open-source scheduler PostFalcon.)
export const IG_MIN_RATIO = 4 / 5;
export const IG_MAX_RATIO = 1.91;
const IG_MAX_WIDTH = 1440; // Instagram stores nothing wider
const TOLERANCE = 0.005; // don't refit a photo already cropped to exactly 4:5

/**
 * Write an Instagram-ready JPEG of `input` to `output`.
 * Returns false (and writes nothing) when the original already qualifies.
 */
export async function fitForInstagram(input, output) {
  const meta = await sharp(input).metadata();
  // .rotate() applies the phone's EXIF orientation so we measure what people see.
  const { data, info } = await sharp(input).rotate().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const ratio = width / height;
  const shapeOk = ratio >= IG_MIN_RATIO - TOLERANCE && ratio <= IG_MAX_RATIO + TOLERANCE;
  const rotated = (meta.orientation || 1) !== 1;
  if (shapeOk && meta.format === 'jpeg' && width <= IG_MAX_WIDTH && !rotated) return false;

  let canvas = data;
  if (!shapeOk) {
    const cw = ratio < IG_MIN_RATIO ? Math.ceil(height * IG_MIN_RATIO) : width;
    const ch = ratio > IG_MAX_RATIO ? Math.ceil(width / IG_MAX_RATIO) : height;
    const backdrop = await sharp(data).resize(cw, ch, { fit: 'cover' }).blur(40).modulate({ brightness: 0.6 }).toBuffer();
    canvas = await sharp(backdrop).composite([{ input: data, gravity: 'centre' }]).toBuffer();
  }
  await sharp(canvas)
    .resize({ width: IG_MAX_WIDTH, withoutEnlargement: true })
    .flatten({ background: '#ffffff' }) // PNG transparency would turn black
    .jpeg({ quality: 90, mozjpeg: true })
    .toFile(output);
  return true;
}
