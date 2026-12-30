import { applyDocumentTheme, useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";

// What every screen needs: connect to the host, receive the tool's result, call a
// tool back through the host, and show "waiting", "error" and "empty" states
// instead of a blank frame. Only standard MCP Apps calls are used here, so the
// same screens run in Claude and in ChatGPT.

export type Outcome<T> = { ok: true; data: T } | { ok: false; message: string };
export type View<T> = { status: "waiting" } | { status: "ready"; data: T } | { status: "error"; message: string };

interface ResultLike {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
}

// The words a failed tool call carries, for showing to the person.
export function errorText(result: ResultLike): string {
  const first = Array.isArray(result.content) ? (result.content[0] as { type?: string; text?: unknown } | undefined) : undefined;
  return first?.type === "text" && typeof first.text === "string" && first.text.length > 0 ? first.text : "The server reported an error.";
}

// Ask the server for something through the host. The host adds the signed-in
// user's token, so the answer is for the same company as the screen's data.
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>, parse: (value: unknown) => T | null): Promise<Outcome<T>> {
  try {
    const result = (await app.callServerTool({ name, arguments: args })) as ResultLike;
    if (result.isError) return { ok: false, message: errorText(result) };
    const data = parse(result.structuredContent);
    return data ? { ok: true, data } : { ok: false, message: "The server's answer was not in the shape this screen expects." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "The call to the server failed." };
  }
}

// Connect, then turn each tool result the host pushes in into a View. A model can
// call the tool again, and the same screen then receives the new result.
export function useToolView<T>(screen: string, parse: (value: unknown) => T | null) {
  const [view, setView] = useState<View<T>>({ status: "waiting" });
  const { app, error } = useApp({
    appInfo: { name: screen, version: "0.1.0" },
    capabilities: {},
    onAppCreated: (created) => {
      // Handlers go in BEFORE the connection opens, or the first result is missed.
      created.ontoolresult = (result) => {
        const r = result as ResultLike;
        if (r.isError) return setView({ status: "error", message: errorText(r) });
        const data = parse(r.structuredContent);
        setView(data ? { status: "ready", data } : { status: "error", message: "The server's answer was not in the shape this screen expects." });
      };
    },
  });
  // Follow the host's theme (light or dark), colours and fonts.
  useHostStyles(app);
  // Set data-theme="light" or "dark" from the host's context (and keep it current),
  // which the stylesheet's colours key off.
  useEffect(() => {
    if (!app) return;
    const apply = () => {
      const theme = app.getHostContext()?.theme;
      if (theme) applyDocumentTheme(theme);
    };
    apply();
    app.addEventListener("hostcontextchanged", apply);
    return () => app.removeEventListener("hostcontextchanged", apply);
  }, [app]);
  const connection: View<T> | null = error ? { status: "error", message: `Could not connect to the chat: ${error.message}` } : null;
  return { app, view: connection ?? view, setView };
}

// A silent note for the model, so it knows what the person just did on the screen.
export function tellModel(app: App | null, text: string): void {
  if (!app) return;
  app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => undefined);
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const money = (amount: number) => usd.format(amount);

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const isString = (value: unknown): value is string => typeof value === "string";
export const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function Status({ view, what }: { view: View<unknown>; what: string }) {
  if (view.status === "waiting") return <p className="note" role="status">Loading {what}…</p>;
  if (view.status === "error") return <p className="error" role="alert">{view.message}</p>;
  return null;
}
