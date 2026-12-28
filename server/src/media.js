// Accepted upload types and content-based file type detection.
// The file name picks the expected kind (GIF, image or video); the first bytes
// of the file must match that kind, so a renamed or fake file is rejected.

export const ACCEPTED_EXTENSIONS = {
  gif: 'gif',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  m4v: 'video',
};

export const ACCEPTED_EXTENSIONS_TEXT = '.gif, .png, .jpg, .jpeg, .webp, .mp4, .webm, .mov, .m4v';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CONTENT_KIND = {
  gif: 'gif',
  png: 'image',
  jpeg: 'image',
  webp: 'image',
  mp4: 'video',
  webm: 'video',
};

export function getExtension(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || '').trim());
  return m ? m[1].toLowerCase() : '';
}

/** 'gif', 'image', 'video' or null when the extension is not accepted. */
export function kindForExtension(filename) {
  return ACCEPTED_EXTENSIONS[getExtension(filename)] || null;
}

/** 'gif', 'image', 'video' or null for a detected content type. */
export function kindForContent(contentType) {
  return CONTENT_KIND[contentType] || null;
}

/**
 * Detect the real file type from the first bytes of the file.
 * @param {Buffer} buf first bytes of the file (16 bytes is enough)
 * @returns {'gif'|'png'|'jpeg'|'webp'|'mp4'|'webm'|null}
 */
export function detectContentType(buf) {
  if (!buf || buf.length < 4) return null;
  const ascii = (start, end) => (buf.length >= end ? buf.toString('ascii', start, end) : '');

  const sig6 = ascii(0, 6);
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') return 'gif';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  // MP4, M4V and most MOV files start with a box whose type is "ftyp".
  if (buf.length >= 12 && ascii(4, 8) === 'ftyp') return 'mp4';
  // WebM and Matroska files start with the EBML header.
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  return null;
}
