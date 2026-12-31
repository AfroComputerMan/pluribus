import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { chromium } from "playwright";

const scratch = homedir() + "/.cache/agent-scratch/pluribus-browser";
mkdirSync(scratch, { recursive: true });
process.env.TMPDIR = scratch;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });

function port() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  socket.stop();
  return String(socket.port);
}

try {
  for (const split of [false, true]) {
    using temp = mkdtempDisposableSync(scratch + "/run-");
    const home = temp.path;
    const data = home + "/.local/share/pluribus/sample";
    const config = home + "/.local/share/pluribus/config";
    mkdirSync(config, { recursive: true });
    const icon =
      "data:image/png;base64," +
      Buffer.from(await Bun.file("src-tauri/icons/128x128.png").arrayBuffer()).toString("base64");
    writeFileSync(config + "/icons.json", JSON.stringify({ "sample/orchard": icon }));
    const questionId = createHash("sha256")
      .update("Which address should appear on receipts?")
      .digest("hex");
    writeFileSync(
      home + "/gh",
      `#!/bin/sh
case "$2" in
  repos/sample/store) echo '[42,"sample/store"]' ;;
  graphql) echo '{"data":{"repository":{"databaseId":42,"open":{"nodes":[{"number":1,"title":"Store inventory","labels":{"nodes":[{"name":"needs-info"}]},"timelineItems":{"nodes":[]},"comments":{"nodes":[{"id":"${questionId}","body":"Confirm the stock count <!-- factory:handover -->","createdAt":"2026-01-01T00:00:00Z"}]},"closedByPullRequestsReferences":{"nodes":[]}}]},"closed":{"nodes":[]}}}}' ;;
  *) exit 1 ;;
esac`,
      { mode: 0o700 },
    );
    const page = await browser.newPage();
    const server = port();
    const client = split ? port() : server;
    const address = "http://127.0.0.1:" + server;
    const origin = "http://127.0.0.1:" + client;
    const processes = new Set<ReturnType<typeof Bun.spawn>>();
    async function launch(PORT: string, ...args: string[]) {
      const child = Bun.spawn(["bin/pluribus", ...args], {
        env: {
          PATH: home + ":" + process.env.PATH,
          HOME: home,
          FACTORY_PATH: "",
          DEFINITION_PATH: "",
          CONNECTOR_DIR: home,
          PORT,
          CLIENT_ORIGIN: origin,
        },
        stdout: "pipe",
        stderr: "inherit",
      });
      processes.add(child);
      for await (const chunk of child.stdout) {
        if (new TextDecoder().decode(chunk).includes("Listening on")) return child;
      }
      throw Error("Launcher exited before listening");
    }
    try {
      const args = split ? ["server"] : [];
      const backend = await launch(server, ...args);
      if (split) await launch(client, "client", "--server", address);
      await page.goto(origin);
      assert.equal(await page.getByLabel("Server address").inputValue(), address);
      await page.getByLabel("Pairing code").fill(await Bun.file(data + "/pair").text());
      await page.getByRole("button", { name: "Connect" }).click();
      await page.getByRole("heading", { name: "Factories" }).waitFor();
      const rail = page.locator(".rail");
      const orchard = rail.getByRole("link", { name: "Orchard · Sample" });
      await orchard.locator("img").waitFor({ timeout: 3000 });
      await rail.getByTitle("Add factory").click();
      await page.getByLabel("GitHub repository").fill("sample/store");
      await page.getByLabel("Factory name").fill("Store");
      await page.getByRole("button", { name: "Create factory" }).click();
      await page.locator(".factory-list a").filter({ hasText: "sample/store" }).click();
      await page.locator("nav").getByRole("link", { name: "Runs", exact: true }).click();
      await page.locator("main .runrow").getByText("Store inventory").waitFor();
      assert.equal(await page.locator("main .runrow").count(), 1);
      await orchard.click();
      await page.getByRole("heading", { name: "Waiting on you" }).waitFor();
      await page.getByTitle("Check connection").click();
      await page.getByText(/Server responded in/).waitFor();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await page.locator('main a[href="#run/1"]').click();
      await page.getByText("Which address should appear on receipts?").waitFor();
      await page.getByLabel("Your answer").fill("Use the billing address.");
      await page.getByRole("button", { name: "Save draft" }).click();
      await page.getByText("Saved in Pluribus. Not sent.").waitFor();
      await page.reload();
      await page.getByText("Saved in Pluribus. Not sent.").waitFor();
      await page.locator("nav").getByRole("link", { name: "Task board" }).click();
      const live = page.locator(".pm-card").filter({ hasText: "Keep draft orders offline" });
      await live.getByText("issue-2-offline-orders").waitFor();
      assert.equal(await orchard.getAttribute("aria-current"), "true");
      assert.equal(await orchard.locator("img").getAttribute("src"), icon);
      assert.equal(await page.locator(".side strong img").getAttribute("src"), icon);
      const done = page
        .locator(".pm-board section")
        .filter({ has: page.locator("strong").filter({ hasText: "Done" }) });
      await live.dragTo(done);
      await done.getByText("Keep draft orders offline").waitFor();
      await live.getByRole("combobox").selectOption("Auto");
      await done.getByText("Keep draft orders offline").waitFor({ state: "detached" });
      await page.locator("nav").getByRole("link", { name: "Overview" }).click();
      await page.getByRole("button", { name: "New project" }).click();
      const repository = page.getByLabel("GitHub repository (optional)");
      await repository.fill("https://example.org/example/shop");
      assert(await page.getByRole("button", { name: "Create project" }).isDisabled());
      await repository.fill("https://github.com/example/Orchard.git");
      await page.getByPlaceholder("Orchard", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Create project" }).click();
      await page.getByRole("heading", { name: "Task board" }).waitFor();
      await page.getByRole("button", { name: "New task" }).first().click();
      await page.getByLabel("Title", { exact: true }).fill("Check receipts");
      await page.getByRole("button", { name: "Create task" }).click();
      await page.getByRole("dialog", { name: "Check receipts" }).waitFor();
      await page.locator("dialog select[name=type]").selectOption("Design");
      await page.locator("dialog").getByLabel("Linked factory run").selectOption("2");
      await page.locator("dialog").getByText("Linked run #2", { exact: true }).waitFor();
      await page.locator("dialog select[name=status]").selectOption("Review");
      await page.getByLabel("Update", { exact: true }).fill("Ready for review");
      await page.getByRole("button", { name: "Save update" }).click();
      await page
        .locator("dialog")
        .getByText(/Moved to Review/)
        .waitFor();
      await page.keyboard.press("Escape");
      await page.locator(".pm-card").getByText("issue-2-offline-orders").waitFor();
      await page.locator('.pm-card[data-type="Design"]').waitFor();
      await page.locator(".pm-card").dragTo(done);
      await done.getByText("Check receipts").waitFor();
      await page.locator("nav").getByRole("link", { name: "Connectors" }).click();
      await page.getByRole("button", { name: "Add connector" }).click();
      await page.getByLabel("Name", { exact: true }).fill("Sample endpoint");
      await page.getByLabel("Endpoint without secrets").fill("https://example.org/mcp");
      await page.getByRole("button", { name: "Save on server" }).click();
      await page.getByText("Sample endpoint").waitFor();
      await page.reload();
      await page.getByText("Sample endpoint").waitFor();
      for (const name of ["Metrics", "Blueprint", "Runs"]) {
        await page.locator("nav").getByRole("link", { name, exact: true }).click();
        await page.getByRole("heading", { name, exact: true }).waitFor();
      }
      const changing = page.locator('main a[href="#run/2"]');
      const load = await page.evaluate(() => performance.timeOrigin);
      await changing.getByText("Build", { exact: true }).waitFor();
      await changing.getByText("Review", { exact: true }).waitFor();
      backend.kill();
      await backend.exited;
      await page
        .getByRole("dialog")
        .getByText(/Disconnected/)
        .waitFor();
      assert.match(await changing.innerText(), /Review/);
      await launch(server, ...args);
      await changing.getByText("Build", { exact: true }).waitFor();
      assert.equal(await page.locator('main a[href^="#run/"]').count(), 9);
      assert.equal(await page.evaluate(() => performance.timeOrigin), load);
      await rail.getByRole("link", { name: "Store" }).click();
      await page.locator("nav").getByRole("link", { name: "Task board" }).click();
      await page.locator(".pm-card").getByText("Store inventory").waitFor();
      assert.equal(await page.getByText("Check receipts").count(), 0);
      await page.locator("nav").getByRole("link", { name: "Runs", exact: true }).click();
      await page.locator("main .runrow").getByText("Store inventory").click();
      await page.locator("main h1").filter({ hasText: "Store inventory" }).waitFor();
      assert.equal(await page.getByLabel("Your answer").inputValue(), "");
      await page.getByTitle("Home", { exact: true }).click();
      await page.locator("nav").getByRole("link", { name: "Global settings" }).click();
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByRole("button", { name: "Revoke" }).click();
      await page.getByText(/Code refused or expired/).waitFor();
      console.log(split ? "Separate client and server passed" : "Combined app passed");
    } finally {
      await page.close();
      for (const child of processes) {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }
  }
} finally {
  await browser.close();
}
