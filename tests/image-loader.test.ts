import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import loader from "../src/lib/image-loader";
import variants from "../src/lib/image-variants.json";

test("picks the smallest variant at least as wide as requested", () => {
  assert.equal(loader({ src: "/images/ahmed-awad-studio-source.webp", width: 480 }), "/images/v/ahmed-awad-studio-source-480.webp");
  assert.equal(loader({ src: "/images/ahmed-awad-studio-source.webp", width: 600 }), "/images/v/ahmed-awad-studio-source-768.webp");
});

test("caps at the largest variant and never upscales past the original", () => {
  assert.equal(loader({ src: "/images/ahmed-awad-studio-source.webp", width: 4000 }), "/images/v/ahmed-awad-studio-source-1122.webp");
});

test("leaves images without variants and non-/images sources untouched", () => {
  assert.equal(loader({ src: "/images/unknown.webp", width: 768 }), "/images/unknown.webp");
  assert.equal(loader({ src: "/api/media/guides/cover.webp", width: 768 }), "/api/media/guides/cover.webp");
});

test("every manifest entry has its variant files on disk", () => {
  for (const [file, widths] of Object.entries(variants as Record<string, number[]>)) {
    const name = file.replace(/\.[^.]+$/, "");
    for (const w of widths) assert.ok(existsSync(`public/images/v/${name}-${w}.webp`), `${name}-${w}.webp`);
  }
});
