// Every error a tool returns has this shape: isError plus one text message
// that says what went wrong and what to try next. Tools return it instead of
// throwing, so the model can recover rather than see a failed call.
export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// "You may not do this", for a person who is signed in but whose role is too
// low. It is an ordinary tool error, because a tool result is the only place
// an HTTP status has no meaning: the call itself succeeded. The message starts
// with the status so a person (and a test) can see what kind of refusal it is.
export function forbidden(text: string) {
  return toolError(`Forbidden (403): ${text}`);
}

// A refusal from a membership change (src/members.ts) as the tool result the model
// sees: a 403 for a member who may not do it, a plain "not done" for the rest.
export function refusalToResult(refusal: { kind: "forbidden" | "invalid" | "conflict" | "not_found"; message: string }) {
  return refusal.kind === "forbidden" ? forbidden(refusal.message) : toolError(`Not done: ${refusal.message}`);
}
