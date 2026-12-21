/**
 * Génère les icônes PNG (16, 32, 48, 128 px) à partir de public/icons/icon.svg.
 * Les PNG sont déjà fournis : ce script ne sert que si vous modifiez le SVG.
 *
 *   npm install --no-save sharp
 *   node scripts/generate-icons.mjs
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sharpModule = process.env.SHARP_PATH ? await import(process.env.SHARP_PATH) : await import('sharp');
const sharp = sharpModule.default ?? sharpModule;

const iconsDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const svg = await readFile(resolve(iconsDir, 'icon.svg'));

for (const size of [16, 32, 48, 128]) {
  await sharp(svg, { density: Math.max(72, (size / 128) * 72 * 4) })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toFile(resolve(iconsDir, `icon-${size}.png`));
  console.log(`icon-${size}.png`);
}
