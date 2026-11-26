/**
 * PayPal Emulator's one syntax highlighter: dependency-free token scanning for the
 * three code dialects the UI shows.
 *
 * There are three scanners because there are three dialects, not because
 * nobody merged them (#188). `tokenizeTs` reads the small, machine-written
 * TypeScript the catalog generates — `defineCatalog` with strings, numbers and
 * object keys — and dims its punctuation, which is what makes a generated file
 * skimmable. `tokenizeSnippet` reads the hand-written integration samples in
 * the connect wizard and every fenced block in the docs, which need template
 * literals, block comments, class and type names, a shell dialect that
 * knows a command from its arguments, an HTML one for the v6 SDK shim's
 * script tag swap, a Python one for the Python SDK's host override on
 * the HTTP flavor (#1031) and the Django handler, and a PHP one for the
 * Laravel handler on step 2 (#1240). `tokenizeJson` reads the bodies PayPal Emulator
 * shows a developer — an API response, a webhook payload, the diagnostic
 * bundle — where the object key is the thing worth a colour of its own, and
 * where the input is regularly not JSON at all.
 *
 * What IS shared, and used to be written out twice: the token vocabulary below
 * and the class each token paints with (`TOKEN_CLASS`, components/ui/code-block).
 * Each scanner emits a DECLARED subset of that vocabulary, so one class map
 * serves all three without any surface changing colour: `literal` and `type`
 * only ever come from `tokenizeSnippet`, `key` only from `tokenizeJson`.
 * `punct` is shared by the catalog and JSON dialects and `fn` by the catalog
 * and shell ones, both on purpose: dimmed structure is what makes generated
 * code and a payload skimmable, and a shell command is a call. Measured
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
  /** `true`, `null`, `undefined`, `this`, and a shell flag — snippet only. */
  | "literal"
  /** A name: a capitalised identifier, or `VAR` left of an `=` — snippet only. */
  | "type"
  /** An object key — JSON dialect only. */
  | "key"
  /** An identifier being called, and a shell command — catalog and shell. */
  | "fn"
  /** Anything else that is not a word — catalog and JSON dialects. */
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
  // zinc-400, not zinc-500: `punct` used to reach the catalog editor alone
  // and now paints the structure of every payload PayPal Emulator shows, at text-xs.
  // zinc-500 measures 4.12:1 on zinc-950 and 3.67:1 on zinc-900, both under
  // the 4.5:1 body text has to clear, and a JSON colon is not decoration —
  // it is what tells a key from a value. zinc-400 measures 7.56:1 and
  // 6.74:1, and still reads dimmer than `plain` (zinc-300), which is the
  // whole point of dimming the structure.
  punct: "text-zinc-400",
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
export type SnippetLang = "ts" | "bash" | "html" | "python" | "php";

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

/**
 * The characters that end a shell word. Both kinds stay `plain` — a dimmed
 * pipe would be `punct`, which is the catalog dialect's way of making
 * generated code skimmable and not something a two-line command needs.
 *
 * They are two sets because of what comes AFTER them. A pipe, a separator or
 * a subshell opens a new command; a redirection is followed by a path, never
 * by a command, and a run holding both (`2>&1`, `&>`) counts as a
 * redirection. Measured on the connect wizard, where the placeholder
 * `PAYPAL_CLIENT_ID=<your sandbox client id>` would otherwise paint `your` as
 * the command it is not.
 */
const SHELL_SEPARATORS = "|&;()";
const SHELL_REDIRECTS = "<>";
const SHELL_BREAKS = SHELL_SEPARATORS + SHELL_REDIRECTS;

/** `VAR=` on the left of an assignment, and the `=` that proves it is one. */
const SHELL_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*(?==)/;

/** A bare number: a port, a count, a timeout. */
const SHELL_NUMBER_RE = /^\d+(?:\.\d+)?$/;

/**
 * Tokenize a shell block — the docs' commands and the `.env` files beside
 * them.
 *
 * A scanner rather than the regex split this used to be, because the thing
 * worth colouring in a command is the command, and which word that is depends
 * on position: the first word of a line, of a pipe, of an `&&`, and of
 * whatever follows a `VAR=value` prefix. A regex that matched a word could
 * not tell `npm` from `run`, which is why every command in the docs read as
 * one grey line until now.
 *
 * What is coloured, and nothing else: the command (`fn`, the same blue the
 * catalog dialect gives a call), its flags (`literal`), bare numbers such as
 * a port, quoted strings, a `#` comment, and the name left of an `=`. A `#`
 * only opens a comment at the start of a word, so the fragment in a URL stays
 * part of the URL, and `//` is never a comment here at all.
 */
function tokenizeShell(code: string): Token[] {
  const tokens: Token[] = [];
  const n = code.length;
  let i = 0;
  // Whether the next word is a command rather than one of its arguments.
  let atCommand = true;
  // Whether the scanner is still inside a `VAR=` word's value: no gap since
  // the `=`, so a quoted run or a bare word here is more of that value
  // (`NODE_OPTIONS="--import ./x.mjs"`), not an argument that closes the
  // command slot the prefix left open.
  let inAssignment = false;

  while (i < n) {
    const c = code.charAt(i);
    const previous = code.charAt(i - 1);

    // A line continuation: a backslash with nothing after it on the line.
    // It joins the next line to this command, so it is not a word and
    // leaves the command slot exactly as it was: after an environment
    // prefix the command is still to come, after an argument it is not.
    // A backslash before anything else escapes that character (`\$HOME`)
    // and is read as a word, as it always was. A backslash glued to the end
    // of a word (`dev\`) never reaches this branch: the word scanner keeps
    // it, and the newline rule below still reads the next line as the same
    // command.
    if (
      c === "\\" &&
      (i + 1 === n ||
        code.charAt(i + 1) === "\n" ||
        (code.charAt(i + 1) === "\r" && code.charAt(i + 2) === "\n"))
    ) {
      tokens.push({ text: c, type: "plain" });
      i++;
      continue;
    }

    // Whitespace runs stay plain. A newline starts a new command unless the
    // line was continued with a backslash, where what follows is still the
    // previous command's arguments.
    if (/\s/.test(c)) {
      let j = i + 1;
      while (j < n && /\s/.test(code.charAt(j))) j++;
      const gap = code.slice(i, j);
      if (gap.includes("\n") && previous !== "\\") atCommand = true;
      inAssignment = false;
      tokens.push({ text: gap, type: "plain" });
      i = j;
      continue;
    }

    // `# comment`, but only where a word starts: `orders#tail` is a URL.
    if (
      c === "#" &&
      (i === 0 || /\s/.test(previous) || SHELL_BREAKS.includes(previous))
    ) {
      let j = i + 1;
      while (j < n && code.charAt(j) !== "\n") j++;
      tokens.push({ text: code.slice(i, j), type: "comment" });
      i = j;
      continue;
    }

    // A quoted argument, escapes included. Inside an assignment's value it
    // is the value, and the command slot stays as the prefix left it.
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
      if (!inAssignment) atCommand = false;
      i = j;
      continue;
    }

    if (SHELL_BREAKS.includes(c)) {
      let j = i + 1;
      while (j < n && SHELL_BREAKS.includes(code.charAt(j))) j++;
      const run = code.slice(i, j);
      tokens.push({ text: run, type: "plain" });
      // A separator anywhere in the run opens a command; any redirection in
      // it closes the slot, because what follows a redirection is a path or
      // a file descriptor. `2>&1` and `&>` are the two idioms that put both
      // kinds in one run, and there the redirection wins: the `1` of `2>&1`
      // is a descriptor, not the command the `&` would otherwise announce.
      let opensCommand = false;
      for (const b of run) {
        if (SHELL_REDIRECTS.includes(b)) {
          opensCommand = false;
          break;
        }
        if (SHELL_SEPARATORS.includes(b)) opensCommand = true;
      }
      atCommand = opensCommand;
      inAssignment = false;
      i = j;
      continue;
    }

    // A word: everything up to the next gap, break or quote.
    let j = i;
    while (j < n) {
      const d = code.charAt(j);
      if (/\s/.test(d) || SHELL_BREAKS.includes(d) || d === '"' || d === "'") {
        break;
      }
      j++;
    }
    const word = code.slice(i, j);
    i = j;

    // The rest of an assignment's value after a quoted run (`A="x"y`).
    if (inAssignment) {
      tokens.push({ text: word, type: "plain" });
      continue;
    }

    // `VAR=value`, wherever it appears: the name is coloured, the value is
    // not, and an environment prefix leaves the command slot open for the
    // command it prefixes (`PAYPAL_EMULATOR_OFFLINE=1 npm run dev`).
    const name = SHELL_ASSIGN_RE.exec(word)?.[0];
    if (name !== undefined) {
      tokens.push({ text: name, type: "type" });
      tokens.push({ text: word.slice(name.length), type: "plain" });
      inAssignment = true;
      continue;
    }
    if (atCommand) {
      tokens.push({ text: word, type: "fn" });
      atCommand = false;
      continue;
    }
    if (word.length > 1 && word.startsWith("-")) {
      tokens.push({ text: word, type: "literal" });
      continue;
    }
    tokens.push({
      text: word,
      type: SHELL_NUMBER_RE.test(word) ? "number" : "plain",
    });
  }

  return tokens;
}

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
 * The HTML a page changes to load PayPal Emulator's v6 SDK shim (#620): comments and
 * quoted attribute values, everything else plain. Tag and attribute names
 * stay plain because the snippet family has no token for them, and a value
 * is a string only right after its `=`, so an apostrophe in text between
 * tags opens nothing.
 */
const HTML_RE = /(<!--[\s\S]*?-->)|((?<==)(?:"[^"]*"|'[^']*'))/g;
const HTML_GROUPS = ["comment", "string"] as const;

/**
 * The Python SDK override on Connect's HTTP flavor (#1031): `#` comments,
 * quoted strings (triple-quoted first, so a docstring is one string),
 * numbers, keywords, `True`/`False`/`None`, and capitalised names. The same
 * types the TypeScript dialect emits and no others, so a Python card paints
 * exactly like the cards beside it; a call such as `print(` stays plain, as
 * it does in TypeScript, because `fn` is the shell dialect's command word.
 */
const PY_RE =
  /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(\b\d+(?:\.\d+)?\b)|(\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield)\b)|(\b(?:True|False|None)\b)|(\b[A-Z][A-Za-z0-9_]*\b)/g;

/**
 * The Laravel handler on Connect step 2 (#1240): `//`, `#` and block
 * comments, quoted strings, numbers and keywords, everything else plain. A
 * narrower set than the TypeScript and Python dialects on purpose: a `$name`
 * variable and a `Class::method` call stay plain, because PHP capitalises
 * class names and facades alike and painting them all as types tells the
 * reader nothing. `true`, `false` and `null` are keywords here.
 */
const PHP_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\b\d+(?:\.\d+)?\b)|(\b(?:abstract|as|break|case|catch|class|const|default|echo|else|elseif|empty|false|finally|fn|for|foreach|function|if|isset|match|namespace|new|null|private|protected|public|return|static|switch|throw|true|try|use|void|while)\b)/g;
const PHP_GROUPS = ["comment", "string", "number", "keyword"] as const;

/**
 * Tokenize a hand-written snippet — the connect wizard's integration samples,
 * the `.env` blocks beside them, and every fenced block in the docs.
 *
 * `lang` picks the dialect: `bash` reads a shell block, command word included
 * ({@link tokenizeShell}); `html` colours comments and attribute values only;
 * `python` reads `#` comments and Python's keywords; `php` reads PHP's
 * comments, strings and keywords; `ts` knows template literals, block
 * comments, numbers, the full keyword set, literals and capitalised types.
 */
export function tokenizeSnippet(code: string, lang: SnippetLang): Token[] {
  if (lang === "bash") return tokenizeShell(code);
  if (lang === "html") return splitByRegex(code, HTML_RE, HTML_GROUPS);
  if (lang === "python") return splitByRegex(code, PY_RE, TS_GROUPS);
  if (lang === "php") return splitByRegex(code, PHP_RE, PHP_GROUPS);
  return splitByRegex(code, TS_RE, TS_GROUPS);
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
 * Tokenize a JSON body — every payload PayPal Emulator shows a developer: the
 * Explorer's request and response, the API Requests inspector, a webhook
 * event, the diagnostic bundle.
 *
 * A scanner rather than a `splitByRegex` dialect, for the one distinction that
 * makes a body readable: a key and a string value are the same characters
 * (`"id"`) and are told apart only by the `:` that follows, which a
 * single-match-one-type split would have to swallow into the key's token.
 *
 * Bodies that are NOT JSON arrive here too, and that is not an error state:
 * an empty 204, a gateway's HTML error page, a plain-text proxy message. So
 * the question is answered once, before the scan: unless the first
 * non-whitespace character is `{` or `[`, the whole body comes back as one
 * `plain` token, the way `tokenizeFence` answers a word it does not know.
 * Without that gate an nginx 502 page had its `502`, its `1.18.0` and its
 * colons painted, which is the half-coloured state this dialect exists to
 * avoid. A body truncated mid-string (`{"id":"ORD-4KJ`) still opens with a
 * brace, so it is still coloured.
 */
export function tokenizeJson(text: string): Token[] {
  const n = text.length;
  let i = 0;

  // The gate. Scanned rather than `trimStart`ed, because these bodies run to
  // tens of kilobytes and the answer is in the first character of all but a
  // blank one.
  while (i < n && /\s/.test(text.charAt(i))) i++;
  const opener = text.charAt(i);
  if (opener !== "{" && opener !== "[") {
    return n === 0 ? [] : [{ text, type: "plain" }];
  }

  const tokens: Token[] = [];
  i = 0;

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
 * are static data, and a switch spends one branch per word. The docs render
 * per request (#870), so a running server highlights the words they use
 * (`ts`, `bash`, `json`), but eight of the eleven are aliases no page writes
 * today (`tsx`, `jsx`, `shell`, …). As `case` arms those would be branches
 * nothing at runtime ever takes; as entries they are data.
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
 * A word the table does not hold, and the seven blocks across the docs that
 * name nothing at all, come back as ONE plain token: the text, uncoloured,
 * exactly as it reads today. Of the 42 fences under app/docs, 31 are
 * highlighted and 11 are not: the seven unnamed ones, `text` twice, `yaml`
 * once and `http` once. That is deliberate rather than a gap — a wrong
 * dialect colours a YAML key as a shell variable and teaches the reader
 * something untrue, and a `text` block is plain because it is prose.
 */
export function tokenizeFence(code: string, lang: string): Token[] {
  const dialect = FENCE_DIALECT[lang];
  if (dialect === "json") return tokenizeJson(code);
  if (dialect) return tokenizeSnippet(code, dialect);
  return code === "" ? [] : [{ text: code, type: "plain" }];
}
