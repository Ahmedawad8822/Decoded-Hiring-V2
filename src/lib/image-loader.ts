// Custom next/image loader: serves pre-generated static WebP variants from
// public/images/v (see scripts/generate-image-variants.ts) instead of the
// /_next/image route, which on Workers returned unresized originals through an
// extra Worker hop. Anything without variants is served as-is.
import variants from "./image-variants.json";

const manifest = variants as Record<string, number[]>;

export default function imageLoader({ src, width }: { src: string; width: number; quality?: number }): string {
  const match = /^\/images\/([^/?#]+)$/.exec(src);
  if (!match) return src;
  const file = match[1];
  const widths = manifest[file];
  if (!widths?.length) return src;
  const pick = widths.find((w) => w >= width) ?? widths[widths.length - 1];
  const name = file.replace(/\.[^.]+$/, "");
  return `/images/v/${name}-${pick}.webp`;
}
