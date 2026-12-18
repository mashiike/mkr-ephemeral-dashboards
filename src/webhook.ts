import { z } from "zod";

/**
 * The subset of Mackerel's alert webhook payload this PoC relies on.
 * Unknown fields are kept so that the whole payload can be handed to the agent.
 * See https://mackerel.io/ja/docs/entry/howto/alerts/webhook
 */
export const AlertWebhookSchema = z
  .object({
    event: z.literal("alert"),
    alert: z
      .object({
        id: z.string(),
        url: z.url({ protocol: /^https$/ }),
        status: z.enum(["ok", "warning", "critical", "unknown"]),
        isOpen: z.boolean(),
        monitorName: z.string(),
        openedAt: z.number(),
      })
      .loose(),
  })
  .loose();

/** A parsed alert webhook payload. */
export type AlertWebhook = z.infer<typeof AlertWebhookSchema>;

const EventEnvelopeSchema = z.object({ event: z.string() }).loose();

/** Result of classifying an incoming webhook body. */
export type ParsedWebhook =
  | { kind: "alert"; payload: AlertWebhook }
  | { kind: "ignored"; event: string };

/**
 * Classifies a webhook body. Events other than `alert` (for example the `sample` event sent by
 * Mackerel's "test notification" button) are reported as ignored.
 *
 * @throws z.ZodError when the body is not a Mackerel webhook, or is an alert event with an unexpected shape.
 */
export function parseWebhook(body: unknown): ParsedWebhook {
  const envelope = EventEnvelopeSchema.parse(body);
  if (envelope.event !== "alert") {
    return { kind: "ignored", event: envelope.event };
  }
  return { kind: "alert", payload: AlertWebhookSchema.parse(body) };
}
