import { z } from "zod";
import type { ResolveProfileSshTerminalResult } from "./vpn/profileSshTerminalGate";
import { isSshKeyEnvelopePrefix, validateSshPrivateKey, SshCredentialError } from "./vpn/sshCredential";

type SshTerminalGateSuccess = Extract<ResolveProfileSshTerminalResult, { ok: true }>;

declare module "hono" {
  interface ContextVariableMap {
    userId: number;
    sshTerminalGate: SshTerminalGateSuccess;
  }
}

const networkEnvironmentSchema = z.enum(["auto", "free", "censored"]);

const sshPasswordField = z
  .string()
  .min(1)
  .superRefine((val, ctx) => {
    if (isSshKeyEnvelopePrefix(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "SSH password cannot use the key credential prefix",
      });
    }
  });

function refineExclusiveSshCredential(
  data: { sshPassword?: string; sshPrivateKey?: string },
  ctx: z.RefinementCtx,
  mode: "create" | "update",
) {
  const hasPassword = data.sshPassword !== undefined;
  const hasKey = data.sshPrivateKey !== undefined;
  if (mode === "create") {
    if (hasPassword === hasKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide exactly one of sshPassword or sshPrivateKey",
        path: ["sshPassword"],
      });
    }
    return;
  }
  if (hasPassword && hasKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Provide at most one of sshPassword or sshPrivateKey",
      path: ["sshPassword"],
    });
  }
}

const credentialFields = {
  sshPassword: sshPasswordField.optional(),
  sshPrivateKey: z.string().min(1).optional(),
  sshKeyPassphrase: z.string().optional(),
};

function refinePrivateKey(
  data: { sshPrivateKey?: string; sshKeyPassphrase?: string },
  ctx: z.RefinementCtx,
) {
  if (!data.sshPrivateKey) return;
  try {
    validateSshPrivateKey(data.sshPrivateKey, data.sshKeyPassphrase);
  } catch (e) {
    const message =
      e instanceof SshCredentialError ? e.message : "SSH private key could not be parsed";
    ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ["sshPrivateKey"] });
  }
}

export const vpnProfileCreate = z
  .object({
    label: z.string().min(1),
    host: z.string().min(1),
    sshPort: z.number().int().min(1).max(65535),
    sshUser: z.string().min(1),
    networkEnvironment: networkEnvironmentSchema.optional(),
    ...credentialFields,
  })
  .superRefine((d, c) => refineExclusiveSshCredential(d, c, "create"))
  .superRefine((d, c) => refinePrivateKey(d, c));

export const vpnProfileUpdate = z
  .object({
    label: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    sshPort: z.number().int().min(1).max(65535).optional(),
    sshUser: z.string().min(1).optional(),
    networkEnvironment: networkEnvironmentSchema.optional(),
    ...credentialFields,
  })
  .superRefine((d, c) => refineExclusiveSshCredential(d, c, "update"))
  .superRefine((d, c) => refinePrivateKey(d, c));

export {};
