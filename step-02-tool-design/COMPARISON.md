# A badly designed tool next to a well designed one

Both tools save a note. The good one is [`create_note`](src/tools/create-note.ts). The bad one is [`note`](src/bad-examples/bad-note.ts), written to break every design rule on purpose. Nothing imports the bad one, so it is never registered or deployed.

## Side by side

| | Bad: `note` | Good: `create_note` |
| --- | --- | --- |
| **Name** | `note`: a noun, no verb. Could mean save, read, list or delete. | `create_note`: says what it does, and sits beside `list_notes`, `get_note` and `delete_note`. |
| **Description** | None. | When to use it ("save, remember or write something down"), what it does, that every call makes a new note, and the one-minute delay in `list_notes`. |
| **Inputs** | `text` (any length) and `t` (what is `t`?). No descriptions. | `title` (1 to 100 characters) and `body` (1 to 5000), both described. |
| **Limits** | None. | Length limits, with an error message that says how to fix the call. |
| **Annotations** | None, so the host assumes the worst. | Not read-only, not destructive, not idempotent. |
| **Result** | The text `ok`. | A summary plus the saved note (`id`, `title`, `body`, `createdAt`) described by an output schema. |
| **Bad input** | Throws `bad input`. | A tool error naming the field and what to do. |

## Why the good one is called correctly more often

A model only knows a tool from what the server lists: the name, the description and the schema. Every row above is something the model can use, or can't.

1. **Choosing the tool.** Asked to "save a note about the meeting", the model matches the request against the descriptions. `create_note` says "save, remember or write something down", which matches. `note` has no description, so the model chooses on a one-word name. With four tools in the list, `note` is as likely to be a read as a write, and it is the tool most likely to be skipped or picked for the wrong job.
2. **Filling in the arguments.** The model has to put the meeting title and the meeting text somewhere. `title` and `body` say where. `text` and `t` don't: it might put everything in `text`, or the title in `t`, or leave `t` out. Wrong guesses succeed quietly and store messy data.
3. **Limits stop bad calls before they run.** With `maxLength` in the schema, an oversized note is rejected with a message saying what to shorten. `note` accepts anything, so the problem shows up later or never.
4. **What the host does.** Hosts use the annotations to decide on approvals. With none set, the host assumes the tool could be destructive, so it is more likely to interrupt the user, and a user who gets tired of prompts may stop trusting the tool. `create_note` states exactly what kind of write it is.
5. **The next call.** After `create_note`, the model has the note's `id` and can read it with `get_note` or remove it with `delete_note`. After `note` it has the text `ok`, and no way to refer to what it just made.
6. **Recovering from mistakes.** When `note` throws `bad input`, the model learns nothing. When `create_note` rejects an empty title, it is told "title is empty. Give the note a short title, 1 to 100 characters", so the retry succeeds.

## The cost, and what is not measured

The good listing is bigger. The listing for `create_note` is about 1,340 characters against about 130 for `note`, which is roughly ten times as many tokens spent on every turn. That cost buys the six points above, and it is why tools should be precise but not wordy. It adds up, so descriptions should stay short and say only what changes the model's choice.

I have **not measured** how often each tool is called correctly. The six points above are reasoning from how models read tool listings, not test results. Step 17 adds evals (an automated script that runs prompts through the Claude API's MCP connector). Until then, you can see the difference yourself:

1. In a scratch copy of this step, add `registerBadNoteTool(server)` to `createServer()` in `src/server.ts`.
2. Run `npm run dev` and connect a client (the Inspector works).
3. Ask the same request ten times ("Save a note called Standup with the text: ship step 2 on Friday") with the good tool, then with the bad tool.
4. Count how often the model calls the right tool, fills the right fields and can follow up on the note it made.

Remove `registerBadNoteTool` from `server.ts` afterwards. The bad tool writes under the key prefix `bad-note:`, so it can't mix with your real notes, but it should never be deployed.
