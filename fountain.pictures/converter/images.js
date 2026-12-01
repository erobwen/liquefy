/**
 * Pictures in three simple formats, read and written without dependencies: BMP (24 bits,
 * uncompressed), PPM (P6, colour) and PGM (P5, grey). And what the converter can do to them.
 *
 * An image is { width, height, pixels }, where pixels holds three bytes, red, green and blue,
 * for each pixel, row by row from the top.
 */

export const FORMATS = ["bmp", "ppm", "pgm"];
export const OPERATIONS = ["none", "gray", "invert", "sepia", "half", "thumb"];

export class ImageError extends Error {}

/** The format of a file, from its first bytes, or null. */
export function formatOf(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return "bmp";
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x36) return "ppm";
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x35) return "pgm";
  return null;
}

/** The format and size of a file, without reading its pixels. */
export function infoOf(buffer) {
  const format = formatOf(buffer);
  if (format === "bmp") {
    if (buffer.length < 54) throw new ImageError("A BMP file too short to have a header.");
    return { format, width: buffer.readInt32LE(18), height: Math.abs(buffer.readInt32LE(22)) };
  }
  if (format === "ppm" || format === "pgm") {
    const { width, height } = netpbmHeader(buffer);
    return { format, width, height };
  }
  throw new ImageError("Not a picture in a format this converter knows.");
}

function netpbmHeader(buffer) {
  const tokens = [];
  let at = 2;
  while (tokens.length < 3 && at < buffer.length) {
    const byte = buffer[at];
    if (byte === 0x23) { // a comment, to the end of the line
      while (at < buffer.length && buffer[at] !== 0x0a) at++;
      continue;
    }
    if (byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09) { at++; continue; }
    let end = at;
    while (end < buffer.length && buffer[end] > 0x20) end++;
    tokens.push(Number(buffer.toString("ascii", at, end)));
    at = end;
  }
  const [width, height, max] = tokens;
  if (!(width > 0 && height > 0 && max === 255)) throw new ImageError("A broken PPM or PGM header.");
  return { width, height, data: at + 1 };
}

export function readImage(buffer) {
  const format = formatOf(buffer);
  if (format === "bmp") {
    const { width, height } = infoOf(buffer);
    const offset = buffer.readUInt32LE(10);
    const bits = buffer.readUInt16LE(28);
    if (bits !== 24 || buffer.readUInt32LE(30) !== 0) throw new ImageError("Only uncompressed 24-bit BMP files are known.");
    const topDown = buffer.readInt32LE(22) < 0;
    const stride = Math.ceil((width * 3) / 4) * 4;
    if (offset + stride * height > buffer.length) throw new ImageError("A BMP file shorter than its header says.");
    const pixels = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      const row = offset + (topDown ? y : height - 1 - y) * stride;
      for (let x = 0; x < width; x++) {
        const from = row + x * 3;
        const to = (y * width + x) * 3;
        pixels[to] = buffer[from + 2];
        pixels[to + 1] = buffer[from + 1];
        pixels[to + 2] = buffer[from];
      }
    }
    return { width, height, pixels };
  }
  if (format === "ppm" || format === "pgm") {
    const { width, height, data } = netpbmHeader(buffer);
    const channels = format === "ppm" ? 3 : 1;
    if (data + width * height * channels > buffer.length) throw new ImageError("A file shorter than its header says.");
    const pixels = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      if (channels === 3) {
        pixels[i * 3] = buffer[data + i * 3];
        pixels[i * 3 + 1] = buffer[data + i * 3 + 1];
        pixels[i * 3 + 2] = buffer[data + i * 3 + 2];
      } else {
        pixels[i * 3] = pixels[i * 3 + 1] = pixels[i * 3 + 2] = buffer[data + i];
      }
    }
    return { width, height, pixels };
  }
  throw new ImageError("Not a picture in a format this converter knows.");
}

export function writeImage({ width, height, pixels }, format) {
  if (format === "bmp") {
    const stride = Math.ceil((width * 3) / 4) * 4;
    const buffer = Buffer.alloc(54 + stride * height);
    buffer.write("BM", 0, "ascii");
    buffer.writeUInt32LE(buffer.length, 2);
    buffer.writeUInt32LE(54, 10);
    buffer.writeUInt32LE(40, 14);
    buffer.writeInt32LE(width, 18);
    buffer.writeInt32LE(height, 22);
    buffer.writeUInt16LE(1, 26);
    buffer.writeUInt16LE(24, 28);
    buffer.writeUInt32LE(stride * height, 34);
    for (let y = 0; y < height; y++) {
      const row = 54 + (height - 1 - y) * stride;
      for (let x = 0; x < width; x++) {
        const from = (y * width + x) * 3;
        buffer[row + x * 3] = pixels[from + 2];
        buffer[row + x * 3 + 1] = pixels[from + 1];
        buffer[row + x * 3 + 2] = pixels[from];
      }
    }
    return buffer;
  }
  if (format === "ppm" || format === "pgm") {
    const channels = format === "ppm" ? 3 : 1;
    const header = Buffer.from((format === "ppm" ? "P6" : "P5") + "\n" + width + " " + height + "\n255\n", "ascii");
    const body = Buffer.alloc(width * height * channels);
    for (let i = 0; i < width * height; i++) {
      if (channels === 3) {
        body[i * 3] = pixels[i * 3];
        body[i * 3 + 1] = pixels[i * 3 + 1];
        body[i * 3 + 2] = pixels[i * 3 + 2];
      } else {
        body[i] = Math.round(0.299 * pixels[i * 3] + 0.587 * pixels[i * 3 + 1] + 0.114 * pixels[i * 3 + 2]);
      }
    }
    return Buffer.concat([header, body]);
  }
  throw new ImageError("No format \"" + format + "\".");
}

function map(image, each) {
  const pixels = new Uint8Array(image.pixels.length);
  for (let i = 0; i < pixels.length; i += 3) {
    const [r, g, b] = each(image.pixels[i], image.pixels[i + 1], image.pixels[i + 2]);
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
  }
  return { ...image, pixels };
}

/** A smaller image, each pixel the mean of the pixels it covers. */
export function scale(image, width, height) {
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor((y * image.height) / height);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * image.height) / height));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor((x * image.width) / width);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * image.width) / width));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const at = (sy * image.width + sx) * 3;
          r += image.pixels[at]; g += image.pixels[at + 1]; b += image.pixels[at + 2]; n++;
        }
      }
      const to = (y * width + x) * 3;
      pixels[to] = r / n; pixels[to + 1] = g / n; pixels[to + 2] = b / n;
    }
  }
  return { width, height, pixels };
}

export function operate(image, operation) {
  switch (operation) {
    case "none": return image;
    case "gray": return map(image, (r, g, b) => { const v = 0.299 * r + 0.587 * g + 0.114 * b; return [v, v, v]; });
    case "invert": return map(image, (r, g, b) => [255 - r, 255 - g, 255 - b]);
    case "sepia": return map(image, (r, g, b) => [
      Math.min(255, 0.393 * r + 0.769 * g + 0.189 * b),
      Math.min(255, 0.349 * r + 0.686 * g + 0.168 * b),
      Math.min(255, 0.272 * r + 0.534 * g + 0.131 * b),
    ]);
    case "half": return scale(image, Math.max(1, image.width >> 1), Math.max(1, image.height >> 1));
    case "thumb": {
      const side = 32;
      const ratio = Math.min(side / image.width, side / image.height, 1);
      return scale(image, Math.max(1, Math.round(image.width * ratio)), Math.max(1, Math.round(image.height * ratio)));
    }
    default: throw new ImageError("No operation \"" + operation + "\".");
  }
}

/** A picture to begin with, different for each seed: bands of colour, and a few discs. */
export function generate(seed, width, height) {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const top = [random() * 255, random() * 255, random() * 255];
  const bottom = [random() * 255, random() * 255, random() * 255];
  const discs = Array.from({ length: 2 + Math.floor(random() * 4) }, () => ({
    x: random() * width, y: random() * height, r: (0.1 + random() * 0.25) * Math.min(width, height),
    colour: [random() * 255, random() * 255, random() * 255],
  }));
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      let colour = [top[0] * (1 - t) + bottom[0] * t, top[1] * (1 - t) + bottom[1] * t, top[2] * (1 - t) + bottom[2] * t];
      for (const disc of discs) if ((x - disc.x) ** 2 + (y - disc.y) ** 2 < disc.r ** 2) colour = disc.colour;
      const at = (y * width + x) * 3;
      pixels[at] = colour[0]; pixels[at + 1] = colour[1]; pixels[at + 2] = colour[2];
    }
  }
  return { width, height, pixels };
}
