import { expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PaseoApi } from "../server/paseo-api";
import { AccountController } from "../server/controller";
import { launcherPath } from "../server/integration";
import { accountFrom } from "../server/store";

vi.mock("../server/usage", async original => ({
  ...await original<typeof import("../server/usage")>(),
  createUsageService: () => ({start: vi.fn(), close: vi.fn(), invalidate: vi.fn(), refresh: async () => []}),
}));

// Real watchdog, CLI process, identity probe, registry and bundled launcher. No provider or Keychain access.
it.each([false, true])("launches the same Claude agent from the verified directory after recovery, legacy=%s", async legacy => {
  const root = await mkdtemp(join(tmpdir(), "relogin-"));
  const controller = new AccountController(root);
  try {
    await controller.ready;
    const cli = join(root, "fixture.cjs");
    await writeFile(cli, `
      const fs = require("node:fs"), path = require("node:path");
      const home = process.env.CLAUDE_CONFIG_DIR;
      const marker = path.join(home, "fixture-marker");
      if (process.argv[3] === "login") {
        fs.writeFileSync(marker, "new", {flag:"wx"});
      } else if (process.argv[3] === "status") {
        if (!fs.existsSync(marker)) process.exit(1);
        console.log(JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"fixture@example.test",orgId:"fixture-org"}));
      } else console.log(JSON.stringify({home, marker:fs.readFileSync(marker,"utf8")}));
    `);
    await controller.store.change(r => {
      r.sourceHomes.claude = join(root, "source");
      r.commands.claude = [process.execPath, cli];
    });
    const {id} = await controller.add("claude", "Workspace");
    const original = accountFrom(await controller.store.read(), id);
    await writeFile(join(original.home, "fixture-marker"), "original");
    expect((await controller.checkAccount(id)).recoveryPrincipal).toBeTruthy();
    await controller.store.prepare("existing", "claude", id);
    await controller.store.change(r => {
      Object.assign(r.bindings[0], {launchAccountId:id,currentAccountId:id,pendingAccountId:null});
    });
    await controller.store.updateIdentity(id, {authStatus:"needs_auth",email:null,plan:null,identityKey:null});
    if (legacy) await controller.store.change(r => {delete accountFrom(r, id).recoveryPrincipal;});
    const session = await controller.startLogin({} as PaseoApi, id);
    if (legacy) {
      await vi.waitFor(async () => {
        expect((await controller.getLoginStatus(id, session.id)).status).toBe("confirm");
      }, {timeout:5000});
      const {confirmation} = await controller.getLoginStatus(id,session.id);
      expect(confirmation).toMatchObject({email:"fixture@example.test",organization:"fixture-org",chats:1});
      expect(accountFrom(await controller.store.read(),id).home).toBe(original.home);
      await controller.confirmLogin(id,session.id,confirmation!.id);
    }
    await vi.waitFor(async () => {
      expect((await controller.getLoginStatus(id, session.id)).status).toBe("complete");
    }, {timeout: 5000});
    const active = accountFrom(await controller.store.read(), id);
    expect(active.home).not.toEqual(original.home);
    expect(await readFile(join(original.home, "fixture-marker"), "utf8")).toBe("original");
    const {stdout} = await promisify(execFile)(launcherPath(root, "claude"), [], {
      env: {PATH: process.env.PATH, HOME:root, PASEO_AGENT_ID:"existing"},
    });
    expect(JSON.parse(stdout)).toEqual({home:active.home, marker:"new"});
  } finally {
    await controller.close();
    await rm(root, {recursive:true, force:true});
  }
}, 10_000);
