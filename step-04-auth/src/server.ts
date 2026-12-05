import { McpServer } from "@modelcontextprotocol/server";
import type { OnNotesChanged } from "./notes";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNoteTool } from "./tools/create-note";
import { registerDeleteNoteTool } from "./tools/delete-note";
import { registerGetNoteTool } from "./tools/get-note";
import { registerListCompanyMembersTool } from "./tools/list-company-members";
import { registerListNotesTool } from "./tools/list-notes";

// The factory createMcpHandler calls on every request. It must return a new
// McpServer each time and keep nothing in module scope: the notes themselves
// live in the NOTES KV namespace, under each person's own company and user id.
export function createServer(onNotesChanged: OnNotesChanged): McpServer {
  const server = new McpServer(
    // The title is the human-readable name some clients show for the server.
    { name: "learn-mcp-step-04", title: "My Notes", version: "0.1.0" },
    {
      // Sent when a client connects. It tells the model what this server is
      // for, so a request like "what notes have I saved?" is linked to these
      // tools even in a fresh chat where no tool is named. Facts only: how to
      // behave belongs in the tool descriptions.
      instructions:
        "A personal notes store. It saves, lists, reads and deletes the user's saved notes, each with a title and some text. It is the place for things the user wrote down, saved earlier or wants to remember, and for requests to find, read or remove them. Each note is also a resource at note://{id}, holding the note's text. Notes are private: each person sees only their own, within the company they connected to. Company admins can also see who is in their company.",
    },
  );

  registerListNotesTool(server);
  registerListCompanyMembersTool(server);
  registerGetNoteTool(server);
  registerCreateNoteTool(server, onNotesChanged);
  registerDeleteNoteTool(server, onNotesChanged);

  registerNoteResources(server);
  registerSummarizeNotesPrompt(server);

  return server;
}
