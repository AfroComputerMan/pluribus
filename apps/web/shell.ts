import { Resvg } from "@resvg/resvg-js";

export async function shell(server = "") {
  const root = import.meta.dir + "/";
  const build = await Bun.build({
    entrypoints: [root + "app.tsx"],
    minify: true,
    target: "browser",
    define: {
      "process.env.SERVER_URL": JSON.stringify(server),
      "process.env.NODE_ENV": '"production"',
    },
  });
  if (!build.success) throw new AggregateError(build.logs);
  const assets = new Map<string, Blob>();
  for (const asset of build.outputs) assets.set(asset.path.slice(1), asset);
  for (const file of ["index.html", "manifest.webmanifest", "sw.js"]) {
    assets.set(file === "index.html" ? "/" : "/" + file, Bun.file(root + file));
  }
  const svg = await Bun.file(root + "icon.svg").text();
  for (const width of [192, 512]) {
    const png = new Resvg(svg, { fitTo: { mode: "width", value: width } }).render().asPng();
    assets.set("/" + width + ".png", new Blob([png], { type: "image/png" }));
  }
  return (req: Request) => {
    const asset = assets.get(new URL(req.url).pathname);
    return asset
      ? new Response(asset, {
          headers: { "Cache-Control": "no-store", "Content-Type": asset.type },
        })
      : new Response(null, { status: 404 });
  };
}
