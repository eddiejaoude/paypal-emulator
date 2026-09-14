/**
 * Studio's one syntax highlighter: dependency-free token scanning for the
 * three code dialects the UI shows.
 *
 * There are three scanners because there are three dialects, not because
 * nobody merged them (#188). `tokenizeTs` reads the small, machine-written
 * TypeScript the catalog generates — `defineCatalog` with strings, numbers and
 * object keys — and dims its punctuation, which is what makes a generated file
 * skimmable. `tokenizeSnippet` reads the hand-written integration samples in
 * the connect wizard, which need template literals, block comments, class and
 * type names, and a shell dialect for `.env` blocks. `tokenizeJson` reads the
 * bodies Studio shows a developer — an API response, a webhook payload, the
 * diagnostic bundle — where the object key is the thing worth a colour of its
 * own, and where the input is regularly not JSON at all.
 *
 * What IS shared, and used to be written out twice: the token vocabulary below
 * and the class each token paints with (`TOKEN_CLASS`, components/ui/code-block).
 * Each scanner emits a DECLARED subset of that vocabulary, so one class map
 * serves all three without any surface changing colour: `fn` only ever comes
 * from `tokenizeTs`, `literal` and `type` only from `tokenizeSnippet`, `key`
 * only from `tokenizeJson`. `punct` is shared by the catalog and JSON dialects
 * on purpose — dimmed structure is what makes both skimmable. Measured
 * character by character in tests/unit/highlight-vocabulary.test.ts.
 *
 * Both the scanners and the dialects they read are pure and client-safe, and
 * anything they do not recognise stays `plain`: a scanner can colour less of
 * an input, never break it.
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
  /** An object key — JSON dialect only. */
  | "key"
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
 * The colour each token type paints with — one table for all three dialects,
 * where there used to be two with five of seven keys byte-identical (#188).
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
  // A key is a name, so it takes the same sky a snippet's type names do. The
  // two agree by choice rather than by accident: they are separate entries so
  // that recolouring one leaves the other where it is.
  key: "text-sky-300",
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

// ─── JSON dialect ────────────────────────────────────────────────────────────

/**
 * A JSON number from one position: the leading minus and the exponent the
 * grammar allows, which a digit-and-dot scan would cut in half at the `e`.
 * Sticky, so it only ever matches where the scanner already is; `lastIndex` is
 * set on every use and the scan between is synchronous, so nothing can be
 * reading it in between.
 */
const JSON_NUMBER_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Whether `c` opens a token this dialect recognises. */
function startsJsonToken(c: string): boolean {
  return (
    c === '"' ||
    c === "-" ||
    isDigit(c) ||
    isIdentStart(c) ||
    "{}[],:".includes(c) ||
    /\s/.test(c)
  );
}

/**
 * Tokenize a JSON body — every payload Studio shows a developer: the
 * Explorer's request and response, the API Requests inspector, a webhook
 * event, the diagnostic bundle.
 *
 * A scanner rather than a `splitByRegex` dialect, for the one distinction that
 * makes a body readable: a key and a string value are the same characters
 * (`"id"`) and are told apart only by the `:` that follows, which a
 * single-match-one-type split would have to swallow into the key's token.
 *
 * Bodies that are NOT JSON arrive here too, and that is not an error state:
 * an empty 204, a gateway's HTML error page, a plain-text proxy message. Only
 * JSON's own structure is dimmed, so unrecognised text stays `plain` and one
 * run of it is one token — a body renders exactly as it arrived either way.
 */
export function tokenizeJson(text: string): Token[] {
  const tokens: Token[] = [];
  const n = text.length;
  let i = 0;

  while (i < n) {
    const c = text.charAt(i);

    // A quoted string: a key when a colon follows it, a value otherwise.
    // Unterminated (a body truncated mid-string) runs to the end rather than
    // dropping the rest of the input.
    if (c === '"') {
      let j = i + 1;
      while (j < n) {
        if (text.charAt(j) === "\\") {
          j += 2;
          continue;
        }
        if (text.charAt(j) === '"') {
          j++;
          break;
        }
        j++;
      }
      let k = j;
      while (k < n && /\s/.test(text.charAt(k))) k++;
      tokens.push({
        text: text.slice(i, j),
        type: text.charAt(k) === ":" ? "key" : "string",
      });
      i = j;
      continue;
    }

    // Number. A lone `-` matches nothing and falls through to the run below.
    if (c === "-" || isDigit(c)) {
      JSON_NUMBER_RE.lastIndex = i;
      const match = JSON_NUMBER_RE.exec(text);
      if (match) {
        tokens.push({ text: match[0], type: "number" });
        i += match[0].length;
        continue;
      }
    }

    // `true`, `false` and `null` take the violet the catalog dialect gives
    // them. Any other bare word is not JSON and stays plain.
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdent(text.charAt(j))) j++;
      const word = text.slice(i, j);
      const literal = word === "true" || word === "false" || word === "null";
      tokens.push({ text: word, type: literal ? "keyword" : "plain" });
      i = j;
      continue;
    }

    // Whitespace runs stay plain — this is where the indentation lives.
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < n && /\s/.test(text.charAt(j))) j++;
      tokens.push({ text: text.slice(i, j), type: "plain" });
      i = j;
      continue;
    }

    if ("{}[],:".includes(c)) {
      tokens.push({ text: c, type: "punct" });
      i++;
      continue;
    }

    // Anything else: text this dialect has no opinion about. Consumed as one
    // run so an HTML error page is a handful of tokens, not one per character.
    let j = i + 1;
    while (j < n && !startsJsonToken(text.charAt(j))) j++;
    tokens.push({ text: text.slice(i, j), type: "plain" });
    i = j;
  }

  return tokens;
}

// ─── Fenced blocks ───────────────────────────────────────────────────────────

/**
 * The dialect each fence word means. A table rather than a `switch`: the words
 * are static data, and the fourteen `case` arms a switch needed were fourteen
 * branches nothing at runtime could ever cover — the docs are prerendered, so
 * every fence in the app is highlighted during `next build` and never again.
 */
const FENCE_DIALECT: Record<string, SnippetLang | "json"> = {
  ts: "ts",
  tsx: "ts",
  typescript: "ts",
  js: "ts",
  jsx: "ts",
  javascript: "ts",
  bash: "bash",
  sh: "bash",
  shell: "bash",
  console: "bash",
  json: "json",
};

/**
 * A fenced block from the docs, in whichever dialect its fence named.
 *
 * The docs are MDX, so a block arrives as `class="language-bash"` and nothing
 * else — the fence's word is the only thing that says what the code is. Hence
 * the aliases in the table above: `sh` and `bash` are the same shell, and a
 * reader who writes either meant it.
 *
 * A word the table does not hold, and the fourteen blocks across the docs that
 * name nothing at all, come back as ONE plain token: the text, uncoloured,
 * exactly as it reads today. That is deliberate rather than a gap — a wrong
 * dialect colours a YAML key as a shell variable and teaches the reader
 * something untrue, and a `text` block is plain because it is prose.
 */
export function tokenizeFence(code: string, lang: string): Token[] {
  const dialect = FENCE_DIALECT[lang];
  if (dialect === "json") return tokenizeJson(code);
  if (dialect) return tokenizeSnippet(code, dialect);
  return code === "" ? [] : [{ text: code, type: "plain" }];
}
