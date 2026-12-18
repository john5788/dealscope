// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's instance settings (design §4.5, §9.2): sources, source limits, trusted hosts and the
// ranking weights. Never secrets. Users, invites, tokens and quotas arrive with sign-in
// (milestone 11).
import { z } from "zod";
import {
  type InstanceConfig,
  InstanceConfigSchema,
  InstancePatchSchema,
  rankingWeights,
  restorePatch,
} from "../domain/instance-config.ts";
import { op } from "./op.ts";

const InstanceOut = z.object({
  /** config.toml as in force (environment overrides included); secrets are never part of it. */
  config: InstanceConfigSchema,
  /** The ranking weights in force: the defaults with the owner's overrides. */
  rankingWeights: z.record(z.string(), z.number()),
});

const out = (config: InstanceConfig) => ({ config, rankingWeights: rankingWeights(config) });

export const getInstanceSettings = op({
  name: "get_instance_settings",
  summary:
    "The instance's settings: sources and their limits, trusted hosts, ranking weights (owner)",
  input: z.object({}).strict(),
  output: InstanceOut,
  rest: { method: "GET", path: "/api/admin/settings" },
  mcp: { tool: "admin", action: "get_instance_settings" },
  permission: "owner",
  writes: false,
  handler: (ctx) => out(ctx.env.instance.get()),
});

export const updateInstanceSettings = op({
  name: "update_instance_settings",
  summary: "Change sources, their limits, trusted hosts, or ranking weights (owner); never secrets",
  description:
    "Edits config.toml and applies at once. The listen address and port need a restart and are changed in the file. Secrets (eBay keys) live only in .env and can't be set here.",
  input: InstancePatchSchema,
  output: InstanceOut,
  rest: { method: "PATCH", path: "/api/admin/settings" },
  mcp: { tool: "admin", action: "update_instance_settings" },
  permission: "owner",
  writes: true,
  undo: (ctx, e) => {
    ctx.env.instance.update(restorePatch(e.before as InstanceConfig, ctx.env.instance.get()));
  },
  handler(ctx, i) {
    const before = ctx.env.instance.get();
    const after = ctx.env.instance.update(i);
    ctx.log({ target: "instance", before, after: i });
    return out(after);
  },
});

export const ADMIN_OPS = [getInstanceSettings, updateInstanceSettings];
