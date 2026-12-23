import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { inviteMember } from "../members";
import { forbidden, refusalToResult, toolError } from "../tool-errors";
import { checkWriteLimit } from "../state/user-object";

// The company is never an input: people are invited to the company the admin
// connected to, from the verified token.
const inputSchema = z
  .object({
    email: z.string().trim().email("email must be a valid email address.").max(254, "email is too long."),
    role: z.enum(["member", "admin"]).default("member").describe("What the person may do: member (the default) or admin."),
  })
  .strict();

const outputSchema = z.object({
  invited: z.literal(true),
  email: z.string(),
  role: z.enum(["member", "admin"]),
  expires_at: z.string().describe("When the invitation stops working, as an ISO 8601 string."),
  accept_url: z.string().describe("The page where the invited person accepts. Pass it on to them yourself."),
  reused: z.boolean().describe("True when an open invitation for this address already existed."),
});

export function registerInviteMemberTool(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to my company",
      description:
        "Invite a person, by email address, to join the signed-in user's company as a member or an admin. Only company admins may use it: a member gets a Forbidden (403) error and should ask an admin. This server sends NO email, so the result includes an accept_url that the admin must pass to the person themselves. The person opens it, signs in (or creates an account) with exactly the invited email address, and accepts; the invitation works for 7 days and only for that address. Inviting an address that already has an open invitation returns that invitation instead of making another. Use it only when the user asks to invite someone, and make sure you have the right address first, because an admin invitation grants full control of the company.",
      inputSchema,
      outputSchema,
      // It adds a record and changes or deletes nothing that exists, and the same call returns the same open invitation.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getIdentity(ctx);
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      if (caller.role !== "admin") {
        return forbidden("only company admins can invite people. You are a member of this company. Ask an admin.");
      }
      try {
        const result = await inviteMember(caller, args);
        if (!result.ok) return refusalToResult(result);
        const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(result.invitationId)}`;
        return {
          content: [
            {
              type: "text" as const,
              text: `${result.reused ? "An invitation for" : "Invited"} ${result.email} as ${result.role}${result.reused ? " is already open" : ""}. No email was sent. Give them this link: ${acceptUrl}\nThey must sign in with ${result.email} to accept. It works until ${result.expiresAt}.`,
            },
          ],
          structuredContent: {
            invited: true as const,
            email: result.email,
            role: result.role,
            expires_at: result.expiresAt,
            accept_url: acceptUrl,
            reused: result.reused,
          },
        };
      } catch (error) {
        logFailure("members: could not invite", error);
        return toolError("Could not create the invitation: the sign-in data is temporarily unavailable. Try again in a moment.");
      }
    },
  );
}
