import { open, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
const previews = new Map<string, string>();
export async function designImages(root: string, id: string, index?: number) {
  if (!/^\d+(?:-\d+)?$/.test(id)) return [];
  const dir = join(root, "issue-" + id.split("-")[0], "design");
  for (const name of ["upload", "shots", "frames", "png"]) {
    const path = join(dir, name);
    if ((await realpath(path).catch(() => null)) !== path) continue;
    const files = (await readdir(path).catch(() => []))
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      .sort()
      .slice(0, 24);
    if (!files.length) continue;
    const images: string[] = index === undefined ? files.map(() => "") : [];
    for (const file of index === undefined ? files : [files[index]]) {
      if (!file) break;
      const full = join(path, file);
      const handle = await open(
        full,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch(() => null);
      if (!handle) continue;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 12_000_000) continue;
        const key = full + ":" + stat.mtimeMs + ":" + index;
        let image = previews.get(key);
        if (!image) {
          const bytes = await handle.readFile();
          const size = index === undefined ? 232 : 1280;
          const buffer = await new Bun.Image(bytes, { maxPixels: 20000000 })
            .resize(size, size, { fit: "inside", withoutEnlargement: true })
            .webp({ quality: 78 })
            .toBuffer();
          if (buffer.length > (index === undefined ? 24000 : 400000)) continue;
          image = "data:image/webp;base64," + buffer.toString("base64");
          if (previews.size >= 100) previews.delete(previews.keys().next().value!);
          previews.set(key, image);
        }
        images[index === undefined ? files.indexOf(file) : 0] = image;
      } catch {
        continue;
      } finally {
        await handle.close();
      }
    }
    return images;
  }
  return [];
}
