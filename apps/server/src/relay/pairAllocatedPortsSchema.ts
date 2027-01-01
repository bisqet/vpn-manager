import { z } from "zod";

export const pairAllocatedPortRefSchema = z.object({
  port: z.number().int().positive(),
  protocol: z.enum(["tcp", "udp"]),
  bindScope: z.enum(["public", "loopback"]),
  purpose: z.string().min(1),
});

export type PairAllocatedPortRef = z.infer<typeof pairAllocatedPortRefSchema>;

export const pairAllocatedPortsSchema = z.object({
  backboneLinkKey: z.string().min(1),
  shareBackbone: z.boolean(),
  entry: z.record(z.string(), pairAllocatedPortRefSchema),
  exit: z.record(z.string(), pairAllocatedPortRefSchema),
});

export type PairAllocatedPorts = z.infer<typeof pairAllocatedPortsSchema>;