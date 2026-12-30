import { test, expect } from "bun:test";
import { shell } from "./shell";
import { endpoint } from "./connection";

test("an installed client uses the hosting origin for the secure socket and its launch assets", async () => {
  const serve = await shell();
  const origin = "https://factory.example.org";
  const get = (path: string) => serve(new Request(new URL(path, origin)));
  const manifest = await get("/manifest.webmanifest").json();
  expect(manifest.display).toBe("standalone");
  expect(await get(manifest.start_url).text()).toContain('rel="manifest"');
  expect(get("/sw.js").headers.get("content-type")).toContain("javascript");
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((i: { sizes: string }) => i.sizes === size + "x" + size);
    const image = new Bun.Image(await get(icon.src).arrayBuffer());
    expect(await image.metadata()).toMatchObject({ format: "png", width: size, height: size });
  }
  expect(endpoint(origin)).toBe("wss://factory.example.org/socket");
  expect(() => endpoint("http://factory.example.org")).toThrow();
});
