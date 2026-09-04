/**
 * A tiny, dependency-free tokenizer for the small TypeScript subset the catalog
 * generates (defineCatalog with strings, numbers, keywords, and object keys).
 * Kept deliberately minimal — no external highlighter, so it works inside the
 * Artifact/CSP-style constraints and adds nothing to the bundle. Pure and
 * client-safe.
 */

export type TokenType =
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "fn"
  | "punct"
  | "plain";

export interface Token {
  text: string;
  type: TokenType;
}

const KEYWORDS = new Set([
  "import",
  "export",
  "default",
  "from",
  "const",
  "let",
  "var",
  "return",
  "true",
  "false",
  "null",
]);

const isIdentStart = (c: string) => /[A-Za-z_$]/.test(c);
const isIdent = (c: string) => /[A-Za-z0-9_$]/.test(c);
const isDigit = (c: string) => c >= "0" && c <= "9";

/**
 * Tokenize a snippet into typed spans for highlighting.
 *
 * Characters are read with `charAt`, not `code[i]`: it returns `string` for
 * any index (the empty string past the end), which is what the scanner
 * already assumed while its bounds checks kept it in range.
 */
export function tokenizeTs(code: string): Token[] {
  const tokens: Token[] = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const c = code.charAt(i);

    // Line comment
    if (c === "/" && code.charAt(i + 1) === "/") {
      let j = i + 2;
      while (j < n && code.charAt(j) !== "\n") j++;
      tokens.push({ text: code.slice(i, j), type: "comment" });
      i = j;
      continue;
    }

    // String (single or double quoted, with escapes)
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (code.charAt(j) === "\\") {
          j += 2;
          continue;
        }
        if (code.charAt(j) === c) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: code.slice(i, j), type: "string" });
      i = j;
      continue;
    }

    // Number
    if (isDigit(c)) {
      let j = i + 1;
      while (j < n && /[0-9._]/.test(code.charAt(j))) j++;
      tokens.push({ text: code.slice(i, j), type: "number" });
      i = j;
      continue;
    }

    // Identifier → keyword / function call / plain
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdent(code.charAt(j))) j++;
      const word = code.slice(i, j);
      let type: TokenType = KEYWORDS.has(word) ? "keyword" : "plain";
      if (type === "plain") {
        let k = j;
        while (k < n && code.charAt(k) === " ") k++;
        if (code.charAt(k) === "(") type = "fn";
      }
      tokens.push({ text: word, type });
      i = j;
      continue;
    }

    // Whitespace runs stay plain (preserves formatting)
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < n && /\s/.test(code.charAt(j))) j++;
      tokens.push({ text: code.slice(i, j), type: "plain" });
      i = j;
      continue;
    }

    // Any other single character is punctuation
    tokens.push({ text: c, type: "punct" });
    i++;
  }

  return tokens;
}
