import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { StoredAccount } from "./store";

type Profile = Pick<StoredAccount, "id" | "provider" | "profileRevision">;

// Keep the account ID stable across sign-ins. Only the registry points to the active revision.
export function profileHome(root: string, account: Profile): string {
  const revision = account.profileRevision;
  if (!/^[A-Za-z0-9_-]+$/.test(account.id) || (revision !== undefined && !/^[0-9a-f-]{36}$/.test(revision))) {
    throw new Error("Invalid profile path.");
  }
  return join(root, "accounts", account.id, revision ? "login-" + revision : "", account.provider);
}

export function profileRoot(account: StoredAccount): string {
  const parent = dirname(dirname(dirname(account.home)));
  return account.profileRevision ? dirname(parent) : parent;
}

export async function validProfile(root: string, account: StoredAccount) {
  return resolve(account.home) === profileHome(root, account) && (await lstat(account.home)).isDirectory()
    && await realpath(account.home) === profileHome(await realpath(root), account);
}

export function revisionProfile(root: string, account: StoredAccount, revision: string | undefined): StoredAccount {
  const profile = { ...account, profileRevision: revision };
  return { ...profile, home: profileHome(root, profile) };
}

export async function createRevision(root: string, account: StoredAccount, revision: string) {
  if (!await validProfile(root, account)) throw new Error("The original profile is missing or redirected.");
  const staged = revisionProfile(root, account, revision);
  const parent = dirname(staged.home);
  await mkdir(parent, { mode: 0o700 });
  try { await mkdir(staged.home, { mode: 0o700 }); }
  catch (error) { await rm(parent, { recursive: true, force: true }); throw error; }
  return staged;
}

export async function discardRevision(root: string, account: StoredAccount) {
  if (!account.profileRevision) throw new Error("Cannot discard the original profile.");
  const directory = dirname(profileHome(root, account));
  if (await realpath(dirname(directory)) !== dirname(dirname(profileHome(await realpath(root), account)))) {
    throw new Error("The account directory was redirected.");
  }
  await rm(directory, { recursive: true, force: true });
}
