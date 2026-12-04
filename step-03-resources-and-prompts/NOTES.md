# Step 03: Resources and prompts

Live `/mcp` URL: https://learn-mcp-step-03.mcp-apps.workers.dev/mcp

## The three primitives in this server

| Primitive | Who mainly controls it | Here |
| --- | --- | --- |
| Tool | The model decides when to call it; the host can ask the user to approve | `create_note`, `list_notes`, `get_note`, `delete_note` |
| Resource | The host application decides how to offer and attach it | `note://{id}` |
| Prompt | The user chooses to run it | `summarize_notes` |

## What I checked with curl

With `npm run dev` running:

1. The first command sent `subscriptions/listen` and kept the stream open. It showed `notifications/subscriptions/acknowledged`, with keepalive lines while it waited.
2. The second command called the `create_note` tool. The first terminal then received `notifications/resources/list_changed`.

## Why MCP prompts are rarely used today

Prompts are still part of the MCP spec, but this step's README notes that few servers use them and that MCP's maintainers say they have mostly fallen out of use. The likely reasons:

- **A person has to start them.** The model cannot choose a prompt, so a user who does not know `summarize_notes` exists will never get it.
- **Each client shows them differently,** if at all: a slash menu, an attachment menu or nothing. That is hard to build a product on.
- **They are only filled-in messages.** Arguments are strings, and the whole text arrives at once.
- **Skills now do the main job better,** which is packaging a procedure for reuse.

A prompt still fits a small task that the user should start on purpose, such as `summarize_notes`.

## How a skill served over MCP (step 10) differs

| | MCP prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user | The model, from the skill's name and description, or the user. The host decides how |
| When it loads | When the user runs it (`prompts/get`) | Name and description are listed first (`skills/list`). `SKILL.md` is read only when the skill is picked, after any approval the host asks for. Other files are read only when needed |
| What it holds | One or more messages | A `SKILL.md` file plus optional supporting files, served as resources |

### Why it can work better across clients

- The user does not have to find a menu. In a client that supports skills, a plain request can lead the model to the right one.
- The server serves one skill in a shared format (Agent Skills), so an update reaches users without them installing anything.

**The limit today (December 2026):** Skills over MCP is a Beta extension, not part of the core spec, and client support is still rolling out. Claude and Claude Code support it in public beta (on by default for Pro, Max and Ultra; Team needs an admin; Enterprise to follow), and ChatGPT support is partial. So "better across clients" depends on the client supporting the extension. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).

Sources: [Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview), [MCP prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts), [step 10 README](../step-10-skills-over-mcp/README.md).

## Review: tool, resource or prompt?

The test for each feature is who should decide to use it: the model (tool), the host app or user attaching data (resource), or the user starting a task (prompt).

| Feature | Kind | Why | Move it? |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model has to browse notes to find an id while it works. It overlaps with `resources/list`, but only a tool can be relied on for the model to call | No |
| `get_note` | Tool | The model has to open a note in the middle of a task. It overlaps with `resources/read`, but client support for resources varies | No |
| `create_note` | Tool | It changes data, and resources are read-only | No |
| `delete_note` | Tool | It permanently removes data. `destructiveHint` tells the host it should ask first | No |
| `note://{id}` | Resource (template) | A note is read-only data with a fixed address that a user may want to attach to a chat | No |
| `summarize_notes` | Prompt | A task the user starts on purpose, with one optional argument | Not now. In step 10 it is a good candidate to become a skill |

Not primitives: the server `instructions` (a description of the server for the client) and `notifications/resources/list_changed` (a message saying the resource list changed).

**Verdict:** nothing needs to move in this step. Reading is offered both as tools and as a resource on purpose, because they have different controllers.

### Limits found in the review

These do not change what kind each feature is.

- **No authentication yet.** After deploying, anyone who has the `/mcp` URL can read, create and delete notes. Do not save private data. Step 4 adds authorization.
- **A notification can arrive before the list is up to date.** Workers KV listing can take up to a minute to show a change, so a client that lists again at once may not see it.
- **Notifications stay inside one Worker isolate.** A listener connected to a different isolate gets nothing.
- **`resources/list` shows only the newest 100 notes.** Older ones can still be read by URI.
- **`summarize_notes` gets slower as notes grow.** `list_notes` returns oldest first, so the model pages through everything to reach the last 7 days, and with a tag it opens each recent note. A possible later improvement is a read-only search tool with date and text filters.

## How Claude showed resources and prompts

In Claude, I ran the `summarize_notes` prompt with the tag `work`. Claude added it to my message and summarized my one matching note. When I asked Claude to use the resource template, it read the note as a `note://{id}` resource. I also attached the Acme call note to a message as a resource. `claude.png` shows these.

## How ChatGPT showed resources and prompts

In ChatGPT, I could not find a way to attach a note as a resource or run the `summarize_notes` prompt. I then checked both with the MCP Inspector: it listed the note and read it as a `note://{id}` resource, and running `summarize_notes` with the tag `work` returned the prompt message. `chatgpt.png` shows these two Inspector views.

## Reflection

- What I learned: the difference between an MCP prompt and a skill, and why a skill is different.
- What was hard and how I got past it: understanding why a user would use an MCP prompt over a skill, or why not. I got past it by reading it myself.
- What I will learn next on my own: I want to keep exploring, and learn to add authentication and real events that feel natural.
