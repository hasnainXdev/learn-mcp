// Splitting a policy document into passages: one passage per numbered rule, each
// remembering the LINE it starts on, so every answer can cite "returns, line 4".
// No imports: the Worker's add_policy_document tool and `npm run embed` share it.

export interface Passage {
  // 1-based line number in the document where the rule starts.
  line: number;
  content: string;
}

// Limits, enforced by add_policy_document and the embed script alike.
export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_PASSAGES = 100;
export const MAX_PASSAGE_CHARS = 1_000;

const RULE_START = /^\s*(\d{1,3})[.)]\s+(\S.*)$/;

// A rule starts at a line like "3. Opened items can be returned within 7 days."
// and continues on the lines under it until a blank line, a heading or the next
// rule. Anything before the first rule (a heading, an introduction) is not a
// passage, because it is not a rule someone could be held to.
export function splitPolicyDocument(text: string): Passage[] {
  const passages: Passage[] = [];
  let current: { line: number; parts: string[] } | undefined;
  const flush = () => {
    if (current) passages.push({ line: current.line, content: current.parts.join(" ").replace(/\s+/g, " ").trim() });
    current = undefined;
  };
  text.split(/\r?\n/).forEach((raw, index) => {
    const lineNumber = index + 1;
    const start = RULE_START.exec(raw);
    if (start) {
      flush();
      current = { line: lineNumber, parts: [start[2]] };
    } else if (raw.trim() === "" || raw.trimStart().startsWith("#")) {
      flush();
    } else if (current) {
      current.parts.push(raw.trim());
    }
  });
  flush();
  return passages;
}
