// SPDX-License-Identifier: AGPL-3.0-or-later
// What every view gets: the typed client, who is signed in, the drawer, navigation, and a helper
// that turns a refused call into a toast with the server's own message.
import { ApiError, type Call } from "./api.ts";
import { toast } from "./dom.ts";

export interface Me {
  role: "owner" | "member";
  username?: string;
  displayName?: string;
  /** This computer, before sign-in is set up: no password, no sign-out. */
  local?: boolean;
  signInEnabled?: boolean;
}

/** A routed page. It loads itself; refresh() re-fetches in place and keeps its filters. */
export interface View {
  el: HTMLElement;
  refresh?(): Promise<void>;
  /** True while it holds edits a refresh would throw away. */
  busy?(): boolean;
}

export interface Ctx {
  call: Call;
  me: Me;
  owner: boolean;
  /** Open the drawer on a listing; asking for the open one again closes it (design §13). */
  toggleListing(listingId: number, opts?: { searchId?: number }): void;
  openListing(listingId: number, opts?: { searchId?: number }): void;
  closeDrawer(): void;
  openListingId(): number | null;
  /** Something changed: refresh the sidebar, the open drawer and (unless view: false) the page. */
  changed(opts?: { view?: boolean }): void;
  go(hash: string): void;
  /** Await a call; a refusal shows as an error toast and resolves undefined. */
  run<T>(p: Promise<T>, done?: string): Promise<T | undefined>;
}

export async function runWithToast<T>(p: Promise<T>, done?: string): Promise<T | undefined> {
  try {
    const out = await p;
    if (done) toast(done);
    return out;
  } catch (err) {
    toast(err instanceof ApiError ? err.message : String(err), { kind: "error" });
    return undefined;
  }
}
