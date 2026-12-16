import { z } from "zod";

/**
 * The image a bot's container runs when the config names none: bott's own, pulled the first
 * time it is needed, with the GNU tools, Claude Code and the ChatGPT plan's CLI.
 */
export const DEFAULT_IMAGE = "ghcr.io/kartikg-gk/bott-computer:latest";

const schema = z.object({
  executor: z.enum(["local", "docker", "daytona", "e2b"]).default("local"),
  dockerImage: z
    .string()
    .min(1)
    .nullable()
    .default(null)
    .transform((image) => image ?? DEFAULT_IMAGE),
  dockerMemory: z.string().min(1).default("2g"),
  daytonaTarget: z.string().min(1).nullable().default(null),
  daytonaSnapshot: z.string().min(1).nullable().default(null),
  daytonaArchiveMinutes: z.number().int().min(1).default(60),
  /** Containers and sandboxes reach the network unless this is closed. */
  sandboxNetwork: z.enum(["open", "closed"]).default("open"),
});

/** Where bots' commands run and their files live, as saved in the gateway's config. */
export type ComputerSettings = z.infer<typeof schema>;

/** Reads the computer settings from a saved config object; other keys are ignored. */
export function computerSettings(raw: Record<string, unknown>): ComputerSettings {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
  return parsed.data;
}

/** The container or sandbox name for one bot, unique per instance. */
export function computerName(instance: string, botId: string): string {
  const safe = (text: string) => text.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  return `bott-bot-${safe(instance.slice(0, 8))}-${safe(botId.slice(0, 12))}`;
}
