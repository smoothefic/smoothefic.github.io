// GIF header checks and helpers. No external dependencies.

export const GIF_SIGNATURES = ['GIF87a', 'GIF89a'];

/**
 * Check the first bytes of a file.
 * @param {Buffer} buf first bytes of the file (at least 6 bytes for a valid GIF)
 * @returns {{valid: boolean, reason?: string, width?: number|null, height?: number|null}}
 */
export function parseGifHeader(buf) {
  if (!buf || buf.length === 0) {
    return { valid: false, reason: 'This file is empty.' };
  }
  if (buf.length < 6) {
    return { valid: false, reason: 'This file is too small to be a GIF.' };
  }
  const sig = buf.toString('ascii', 0, 6);
  if (!GIF_SIGNATURES.includes(sig)) {
    return { valid: false, reason: 'This is not a real GIF. A GIF starts with GIF87a or GIF89a.' };
  }
  if (buf.length < 10) {
    return { valid: true, width: null, height: null };
  }
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  return {
    valid: true,
    width: width > 0 ? width : null,
    height: height > 0 ? height : null,
  };
}

/**
 * Byte length of the JSON body GitHub expects for a base64 blob upload,
 * so we can stream the body without holding it in memory.
 * {"content":"<base64>","encoding":"base64"}
 */
export function blobJsonLength(sizeBytes) {
  const prefix = '{"content":"'.length; // 12
  const suffix = '","encoding":"base64"}'.length; // 22
  return prefix + 4 * Math.ceil(sizeBytes / 3) + suffix;
}

export function hasGifExtension(filename) {
  return /\.gif$/i.test(String(filename || '').trim());
}
