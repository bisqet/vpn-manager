import { z } from "zod";
import type { ResolveProfileSshTerminalResult } from "./vpn/profileSshTerminalGate";

type SshTerminalGateSuccess = Extract<ResolveProfileSshTerminalResult, { ok: true }>;

declare module "hono" {
  interface ContextVariableMap {
    userId: number;
    sshTerminalGate: SshTerminalGateSuccess;
  }
}

export const vpnProfileCreate = z.object({
  label: z.string().min(1),
  host: z.string().min(1),
  sshPort: z.number().int().min(1).max(65535),
  sshUser: z.string().min(1),
  sshPassword: z.string().min(1),
});

export const vpnProfileUpdate = z.object({
  label: z.string().min(1).optional(),
  host: z.string().min(1).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().min(1).optional(),
  sshPassword: z.string().min(1).optional(),
});

export {};
