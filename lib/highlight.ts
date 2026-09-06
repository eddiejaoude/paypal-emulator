/**
 * Studio's one syntax highlighter: dependency-free token scanning for the two
 * code dialects the UI shows.
 *
 * There are two scanners because there are two dialects, not because nobody
 * merged them (#188). `tokenizeTs` reads the small, machine-written TypeScript
 * the catalog generates — `defineCatalog` with strings, numbers and object
 * keys — and dims its punctuation, which is what makes a generated file
 * skimmable. `tokenizeSnippet` reads the hand-written integration samples in
 * the connect wizard, which need template literals, block comments, class and
 * type names, and a shell dialect for `.env` blocks.
 *
 * What IS shared, and used to be written out twice: the token vocabulary below
 * and the class each token paints with (`TOKEN_CLASS`, components/ui/code-block).
 * The two scanners emit DISJOINT halves of that vocabulary — `fn` and `punct`
 * only ever come from `tokenizeTs`, `literal` and `type` only from
 * `tokenizeSnippet` — so one class map serves both without either surface
 * changing colour. Measured character by character in
 * tests/unit/highlight-vocabulary.test.ts.
 *
 * Both scanners are pure and client-safe, and anything they do not recognise
 * stays `plain`: a scanner can colour less of a snippet, never break it.
 */

export type TokenType =
  /** `//` and `/* … *\/`. */
  | "comment"
  /** Quoted, or backticked in the snippet dialect. */
  | "string"
  | "number"
  /** `const`, `export`, `async`, … */
  | "keyword"
  /** `true`, `null`, `undefined`, `this` — snippet dialect only. */
  | "literal"
  /** A capitalised identifier: a class or type — snippet dialect only. */
  | "type"
  /** An identifier being called — catalog dialect only. */
  | "fn"
  /** Anything else that is not a word — catalog dialect only. */
  | "punct"
  | "plain";

export interface Token {
  text: string;
  type: TokenType;
}

/**
 * The colour each token type paints with — one table for both dialects, where
 * there used to be two with five of seven keys byte-identical (#188).
 *
 * It lives beside the token types rather than in the component that renders
 * them so the disjointness the merge rests on is unit-testable without a DOM.
 * `plain` is spelled out rather than left empty, so a snippet inherits its
 * text colour from nothing but this table.
 */
export const TOKEN_CLASS: Record<TokenType, string> = {
  comment: "text-zinc-400 italic",
  string: "text-emerald-400",
  number: "text-amber-300",
  keyword: "text-violet-400",
  literal: "text-amber-300",
  type: "text-sky-300",
  fn: "text-blue-400",
  punct: "text-zinc-500",
  plain: "text-zinc-300",
};

/** The words `tokenizeTs` paints as keywords — the catalog's generated subset. */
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
 * Tokenize a generated catalog file into typed spans for highlighting.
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

// ─── Snippet dialect ─────────────────────────────────────────────────────────

/** The language a hand-written snippet is in. */
export type SnippetLang = "ts" | "bash";

/**
 * Split `code` on `re`, typing each match by which capture group fired.
 * Everything between matches is `plain`, so the whole input is accounted for.
 */
function splitByRegex(
  code: string,
  re: RegExp,
  groupTypes: readonly TokenType[],
): Token[] {
  const out: Token[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    if (m.index > last)
      out.push({ type: "plain", text: code.slice(last, m.index) });
    let type: TokenType = "plain";
    for (let i = 0; i < groupTypes.length; i++) {
      const groupType = groupTypes[i];
      if (groupType !== undefined && m[i + 1] !== undefined) {
        type = groupType;
        break;
      }
    }
    out.push({ type, text: m[0] });
    last = m.index + m[0].length;
    // A zero-length match would spin here forever.
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < code.length) out.push({ type: "plain", text: code.slice(last) });
  return out;
}

/** `# comment`, quoted values, and `NAME=` on the left of an assignment. */
const BASH_RE =
  /(#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(^[A-Za-z_][A-Za-z0-9_]*(?==))/gm;
const BASH_GROUPS = ["comment", "string", "type"] as const;

const TS_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+(?:\.\d+)?\b)|(\b(?:const|let|var|function|async|await|return|import|from|export|new|if|else|switch|case|break|default|type|interface|extends|implements|of|in|as|void|typeof|class|public|private|readonly|for|while|throw|try|catch)\b)|(\b(?:true|false|null|undefined|this)\b)|(\b[A-Z][A-Za-z0-9_]*\b)/g;
const TS_GROUPS = [
  "comment",
  "string",
  "number",
  "keyword",
  "literal",
  "type",
] as const;

/**
 * Tokenize a hand-written snippet — the connect wizard's integration samples
 * and the `.env` blocks beside them.
 *
 * `lang` picks the dialect: `bash` colours comments, quoted values and the
 * variable name left of an `=`; `ts` also knows template literals, block
 * comments, numbers, the full keyword set, literals and capitalised types.
 */
export function tokenizeSnippet(code: string, lang: SnippetLang): Token[] {
  return lang === "bash"
    ? splitByRegex(code, BASH_RE, BASH_GROUPS)
    : splitByRegex(code, TS_RE, TS_GROUPS);
}
