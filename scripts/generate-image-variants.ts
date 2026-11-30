// Generates responsive WebP variants of the photos in public/images into
// public/images/v/<name>-<width>.webp and writes the width manifest the
// custom next/image loader reads (src/lib/image-variants.json).
// Run after adding or changing a photo: npm run images:variants
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import sharp from "sharp";

export const VARIANT_WIDTHS = [480, 768, 1080, 1440] as const;
const SRC = "public/images";
const OUT = join(SRC, "v");

async function main() {
  mkdirSync(OUT, { recursive: true });
  const manifest: Record<string, number[]> = {};
  for (const file of readdirSync(SRC)) {
    if (!/\.(jpe?g|png|webp)$/i.test(file)) continue;
    const { name } = parse(file);
    const meta = await sharp(join(SRC, file)).metadata();
    const max = meta.width ?? 0;
    // Never upscale: keep widths below the original, plus the original width.
    const widths = [...new Set([...VARIANT_WIDTHS.filter((w) => w < max), Math.min(max, 1440)])].sort((a, b) => a - b);
    for (const w of widths) {
      await sharp(join(SRC, file)).resize({ width: w, withoutEnlargement: true }).webp({ quality: 72, effort: 6 }).toFile(join(OUT, `${name}-${w}.webp`));
    }
    manifest[file] = widths;
  }
  writeFileSync("src/lib/image-variants.json", `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote variants for ${Object.keys(manifest).length} images.`);
}

if (process.argv[1]?.endsWith("generate-image-variants.ts")) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
