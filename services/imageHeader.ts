export interface ImageHeader {
  format: 'JPEG' | 'PNG';
  width: number;
  height: number;
  /** EXIF orientation; 1 means the stored pixels are already upright. */
  orientation: number;
}

function readExifOrientation(view: DataView, start: number, end: number): number {
  // "Exif\0\0" followed by a TIFF header.
  if (start + 14 > end || view.getUint32(start) !== 0x45786966) return 1;
  const tiff = start + 6;
  const little = view.getUint16(tiff) === 0x4949;
  const directory = tiff + view.getUint32(tiff + 4, little);
  if (directory + 2 > end) return 1;
  const entries = view.getUint16(directory, little);
  for (let index = 0; index < entries; index += 1) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > end) return 1;
    if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little) || 1;
  }
  return 1;
}

/**
 * Read real pixel dimensions from JPEG or PNG bytes. Images inside a DOMParser
 * document never load, so their naturalWidth is always 0.
 */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    return width > 0 && height > 0 ? { format: 'PNG', width, height, orientation: 1 } : null;
  }
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return null;

  let orientation = 1;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (offset + 9 > bytes.length) return null;
      const height = view.getUint16(offset + 5);
      const width = view.getUint16(offset + 7);
      return width > 0 && height > 0 ? { format: 'JPEG', width, height, orientation } : null;
    }
    if (marker === 0xe1) {
      orientation = readExifOrientation(view, offset + 4, Math.min(bytes.length, offset + 2 + length));
    }
    offset += 2 + length;
  }
  return null;
}
