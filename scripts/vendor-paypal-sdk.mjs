#!/usr/bin/env node
/**
 * vendor-paypal-sdk — refresh the operation model PayPal Emulator generates PayPal
 * Server SDK code from.
 *
 *   npm run paypal:vendor-sdk          # rewrite lib/sdk-code/paypal-server-sdk.json and .LICENSE
 *   npm run paypal:vendor-sdk -- --check  # fail if it drifted from the pin
 *
 * The API Explorer and the API Requests page turn one request into
 * TypeScript that calls `@paypal/paypal-server-sdk` (#362). That code only
 * type-checks if it names the SDK's own controllers, argument names, model
 * property names and enum members, and none of those can be derived from
 * PayPal's OpenAPI documents: the SDK renames every JSON key
 * (`purchase_units` is `purchaseUnits`) and turns every enum into a
 * TypeScript `enum` (`"CAPTURE"` is `CheckoutPaymentIntent.Capture`), so a
 * string literal where the SDK wants a member does not compile.
 *
 * So the model is read from the SDK itself, at one pinned version: this
 * script downloads that tarball from the npm registry, checks it against the
 * pinned integrity, and parses `src/controllers/*.ts` and `src/models/*.ts`
 * with the TypeScript compiler. Nothing is hand-written and the SDK is not a
 * dependency of PayPal Emulator: the generated snippets are for the developer's app,
 * and PayPal Emulator never calls PayPal through it.
 *
 * Only what a REQUEST needs is kept: every controller method except the
 * token exchange (the SDK's `Client` performs that itself), and the models
 * and enums reachable from those methods' bodies. Response models are left
 * out because the generated code reads `result` without naming its type.
 *
 * Refreshing is a deliberate, reviewed commit: bump SDK_VERSION and
 * SDK_INTEGRITY together, run this, read the diff, then type-check the code
 * generated for every Explorer example against the new release in a scratch
 * project, the way the pull request for #362 records doing for 2.5.0.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { format, resolveConfig } from "prettier";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const SDK_PACKAGE = "@paypal/paypal-server-sdk";
/** The pinned release. Bump with SDK_INTEGRITY, never alone. */
export const SDK_VERSION = "2.5.0";
/** `npm view @paypal/paypal-server-sdk@<version> dist.integrity`. */
const SDK_INTEGRITY =
  "sha512-smJXZx7Euj6f886BszgMyy8dhWWVCI0++QDPn+I5ugcYwNmhzR+vvWr5CuW1Z4+KPh44hSOzhlXnNEjWnugEtg==";
const TARBALL = `https://registry.npmjs.org/${SDK_PACKAGE}/-/paypal-server-sdk-${SDK_VERSION}.tgz`;

const OUT = join(ROOT, "lib", "sdk-code", "paypal-server-sdk.json");
/** The SDK's own license, beside the model built from its source. */
const LICENSE_OUT = join(ROOT, "lib", "sdk-code", "paypal-server-sdk.LICENSE");

/**
 * Controllers that are not part of the generated surface. The token exchange
 * is performed by the SDK's `Client` from `clientCredentialsAuthCredentials`;
 * an app never calls it, and the API Requests page refuses to replay it.
 */
const SKIPPED_CONTROLLERS = new Set(["OAuthAuthorizationController"]);

/** The `path` record of a pax extended header, if it carries one. */
function paxPath(data) {
  let offset = 0;
  let path;
  while (offset < data.length) {
    // Each record is "<length> <keyword>=<value>\n"; length counts bytes,
    // itself included.
    const space = data.indexOf(0x20, offset);
    const length = Number.parseInt(
      data.subarray(offset, space).toString("utf8"),
      10,
    );
    if (space === -1 || !Number.isInteger(length) || length <= 0) {
      throw new Error(`untar: malformed pax record at byte ${offset}`);
    }
    const record = data
      .subarray(space + 1, offset + length - 1)
      .toString("utf8");
    const equals = record.indexOf("=");
    if (record.slice(0, equals) === "path") path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

/**
 * Every regular file in an npm tarball, by path inside the archive.
 *
 * Long paths arrive as a pax (`x`) or GNU long-name (`L`) entry naming the
 * entry after it; both are honored. Any other entry type throws, naming its
 * path, so a future release that packs differently fails here instead of
 * quietly dropping a controller or model from the generated model.
 */
export function untar(gzipped) {
  const tar = gunzipSync(gzipped);
  const files = new Map();
  let offset = 0;
  // The name a pax or GNU long-name entry gives to the entry after it.
  let longName;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const start = offset + 512;
    const data = tar.subarray(start, start + size);
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    offset = start + Math.ceil(size / 512) * 512;
    switch (type) {
      case "0":
      case "":
        files.set(path, data.toString("utf8"));
        longName = undefined;
        break;
      case "5":
        longName = undefined;
        break;
      case "x":
        longName = paxPath(data) ?? longName;
        break;
      case "L":
        longName = data.toString("utf8").replace(/\0.*$/s, "");
        break;
      case "g":
        // Global pax defaults (npm writes none). A global `path` would
        // rename every entry, which nothing here models.
        if (paxPath(data) !== undefined) {
          throw new Error(`untar: global pax header sets a path at ${path}`);
        }
        break;
      default:
        throw new Error(
          `untar: unsupported entry type ${JSON.stringify(type)} at ${path}`,
        );
    }
  }
  return files;
}

function parse(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
}

/** `optional(array(lazy(() => fooSchema)))` as a type reference. */
function typeOf(expression, file) {
  if (ts.isIdentifier(expression)) {
    return { kind: "ref", schema: expression.text };
  }
  if (ts.isArrowFunction(expression)) return typeOf(expression.body, file);
  if (
    !ts.isCallExpression(expression) ||
    !ts.isIdentifier(expression.expression)
  ) {
    throw new Error(`${file}: unexpected schema ${expression.getText()}`);
  }
  const callee = expression.expression.text;
  const [first] = expression.arguments;
  switch (callee) {
    case "optional":
      return { ...typeOf(first, file), optional: true };
    case "lazy":
      return typeOf(first, file);
    case "array":
      return { kind: "array", items: typeOf(first, file) };
    case "string":
    case "number":
    case "boolean":
    case "bigint":
    case "unknown":
      return { kind: callee };
    default:
      throw new Error(`${file}: unsupported schema combinator ${callee}()`);
  }
}

/** The first `object({...})` literal in a schema initializer, itself included. */
function objectLiteralOf(node) {
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "object" &&
    node.arguments[0] &&
    ts.isObjectLiteralExpression(node.arguments[0])
  ) {
    return node.arguments[0];
  }
  let found;
  node.forEachChild((child) => {
    found ??= objectLiteralOf(child);
  });
  return found;
}

/** Enums and object models, keyed by the schema constant that names them. */
export function readModels(files) {
  const enums = {};
  const objects = {};
  const schemaToType = {};
  for (const [path, text] of files) {
    if (!/^package\/src\/models\/[^/]+\.ts$/.test(path)) continue;
    const source = parse(path, text);
    for (const statement of source.statements) {
      if (ts.isEnumDeclaration(statement)) {
        const members = {};
        for (const member of statement.members) {
          if (!member.initializer || !ts.isStringLiteral(member.initializer)) {
            throw new Error(`${path}: non-string enum member`);
          }
          members[member.initializer.text] = member.name.getText(source);
        }
        enums[statement.name.text] = members;
        continue;
      }
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const name = declaration.name.getText(source);
        const typeNode = declaration.type;
        if (
          !typeNode ||
          !ts.isTypeReferenceNode(typeNode) ||
          !typeNode.typeArguments?.[0] ||
          !declaration.initializer
        ) {
          continue;
        }
        const typeName = typeNode.typeArguments[0].getText(source);
        schemaToType[name] = typeName;
        if (declaration.initializer.getText(source).includes("stringEnum(")) {
          continue;
        }
        const literal = objectLiteralOf(declaration.initializer);
        if (!literal) throw new Error(`${path}: ${name} is not an object`);
        const properties = [];
        for (const property of literal.properties) {
          if (
            !ts.isPropertyAssignment(property) ||
            !ts.isArrayLiteralExpression(property.initializer)
          ) {
            throw new Error(`${path}: unexpected property in ${name}`);
          }
          const [json, schema] = property.initializer.elements;
          if (!json || !ts.isStringLiteral(json) || !schema) {
            throw new Error(`${path}: unexpected property in ${name}`);
          }
          const type = typeOf(schema, path);
          properties.push({
            json: json.text,
            ts: property.name.getText(source),
            type,
          });
        }
        objects[typeName] = properties;
      }
    }
  }
  return { enums, objects, schemaToType };
}

/** `${mapped.id}` spans of an `appendTemplatePath` tag, as `{id}`. */
function templatePath(template, source) {
  if (ts.isNoSubstitutionTemplateLiteral(template)) return template.text;
  let path = template.head.text;
  for (const span of template.templateSpans) {
    const argument = span.expression.getText(source).replace(/^mapped\./, "");
    path += `{${argument}}${span.literal.text}`;
  }
  return path;
}

/** Every controller method: verb, path, and where each argument goes. */
export function readOperations(files) {
  const operations = [];
  for (const [path, text] of files) {
    if (!/^package\/src\/controllers\/[^/]+Controller\.ts$/.test(path))
      continue;
    if (path.endsWith("/baseController.ts")) continue;
    const source = parse(path, text);
    for (const statement of source.statements) {
      if (!ts.isClassDeclaration(statement) || !statement.name) continue;
      const controller = statement.name.text;
      if (SKIPPED_CONTROLLERS.has(controller)) continue;
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member) || !member.body) continue;
        const method = member.name.getText(source);
        const operation = {
          controller,
          method,
          httpMethod: "",
          path: "",
          pathParams: [],
          query: [],
          headers: [],
          // Most methods take one `{ id, body, ... }` object; a few take
          // their arguments positionally (`getBillingPlan(id)`), and the two
          // are not interchangeable at the type level.
          positional: null,
        };
        const [firstParameter] = member.parameters;
        if (firstParameter && !ts.isObjectBindingPattern(firstParameter.name)) {
          operation.positional = member.parameters
            .map((parameter) => parameter.name.getText(source))
            .filter((name) => name !== "requestOptions");
        }
        const args = {};
        member.body.forEachChild(function visit(node) {
          if (ts.isTaggedTemplateExpression(node)) {
            if (node.tag.getText(source) === "req.appendTemplatePath") {
              operation.path += templatePath(node.template, source);
            }
          }
          if (ts.isCallExpression(node)) {
            const callee = node.expression.getText(source);
            const [first, second] = node.arguments;
            if (callee === "this.createRequest") {
              operation.httpMethod =
                first && ts.isStringLiteral(first) ? first.text : "";
              if (second && ts.isStringLiteral(second))
                operation.path = second.text;
            } else if (
              callee === "req.prepareArgs" &&
              first &&
              ts.isObjectLiteralExpression(first)
            ) {
              for (const property of first.properties) {
                if (
                  !ts.isPropertyAssignment(property) ||
                  !ts.isArrayLiteralExpression(property.initializer)
                ) {
                  continue;
                }
                const schema = property.initializer.elements[1];
                if (schema) {
                  args[property.name.getText(source)] = typeOf(schema, path);
                }
              }
            } else if (
              (callee === "req.header" || callee === "req.query") &&
              first &&
              ts.isStringLiteral(first) &&
              second
            ) {
              const arg = second.getText(source).replace(/^mapped\./, "");
              if (callee === "req.header") {
                // The SDK sets Content-Type itself from the body it sends.
                if (!/^mapped\./.test(second.getText(source))) return;
                operation.headers.push({ name: first.text, arg });
              } else {
                operation.query.push({ name: first.text, arg });
              }
            } else if (callee === "req.json" && first) {
              operation.body = {
                arg: first.getText(source).replace(/^mapped\./, ""),
              };
            } else if (callee === "req.form" || callee === "req.text") {
              throw new Error(`${path}: ${method} sends a ${callee} body`);
            }
          }
          node.forEachChild(visit);
        });
        if (!operation.httpMethod) continue;
        for (const match of operation.path.matchAll(/\{([^}]+)\}/g)) {
          operation.pathParams.push({ arg: match[1] });
        }
        const typed = (entry) => {
          const type = args[entry.arg];
          if (!type)
            throw new Error(
              `${path}: ${method} has no schema for ${entry.arg}`,
            );
          const { optional, ...rest } = type;
          return { ...entry, type: rest, required: optional !== true };
        };
        operation.pathParams = operation.pathParams.map(typed);
        operation.query = operation.query.map(typed);
        operation.headers = operation.headers.map(typed);
        if (operation.body) operation.body = typed(operation.body);
        operations.push(operation);
      }
    }
  }
  return operations.sort((a, b) =>
    `${a.path} ${a.httpMethod}`.localeCompare(`${b.path} ${b.httpMethod}`),
  );
}

/**
 * Replace schema references with model and enum names, and keep only the
 * models a request body can reach.
 */
export function buildModel(files) {
  const { enums, objects, schemaToType } = readModels(files);
  const operations = readOperations(files);
  const keptObjects = {};
  const keptEnums = {};

  function resolveType(type, where) {
    if (type.kind === "array") {
      return { kind: "array", items: resolveType(type.items, where) };
    }
    if (type.kind !== "ref") return type;
    const name = schemaToType[type.schema];
    if (!name) throw new Error(`${where}: unknown schema ${type.schema}`);
    if (enums[name]) {
      keptEnums[name] = enums[name];
      return { kind: "enum", name };
    }
    if (!objects[name])
      throw new Error(`${where}: ${name} is neither model nor enum`);
    if (!(name in keptObjects)) {
      keptObjects[name] = null;
      keptObjects[name] = objects[name].map((property) => {
        const { optional, ...type } = property.type;
        return {
          json: property.json,
          ts: property.ts,
          required: optional !== true,
          type: resolveType(type, name),
        };
      });
    }
    return { kind: "object", name };
  }

  for (const operation of operations) {
    const where = `${operation.controller}.${operation.method}`;
    for (const list of [
      operation.pathParams,
      operation.query,
      operation.headers,
    ]) {
      for (const entry of list) entry.type = resolveType(entry.type, where);
    }
    if (operation.body)
      operation.body.type = resolveType(operation.body.type, where);
  }

  const sorted = (record) =>
    Object.fromEntries(
      Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
    );
  const { copyright } = licenseOf(files);
  return {
    $comment: `PayPal Server SDK operation model, read from ${SDK_PACKAGE}@${SDK_VERSION}'s source. ${copyright} Distributed under PayPal's SDK license, in paypal-server-sdk.LICENSE beside this file. Generated by scripts/vendor-paypal-sdk.mjs. Do not hand-edit.`,
    package: SDK_PACKAGE,
    version: SDK_VERSION,
    integrity: SDK_INTEGRITY,
    operations,
    models: sorted(keptObjects),
    enums: sorted(keptEnums),
  };
}

/**
 * The license the SDK ships, and its copyright line.
 *
 * `package.json` says MIT, but the `LICENSE` in the same tarball is PayPal's
 * own SDK license, whose grant asks that the copyright notice appear in the
 * source of anything distributed from the SDK and that the license travel
 * with it (#1424). The model is built from the SDK's source, so both go with
 * it: the copyright line into its `$comment`, the text into a file beside it.
 * Read from the tarball rather than typed here, so a release that changes
 * either shows up as drift. A release without one fails the refresh.
 */
function licenseOf(files) {
  const text = files.get("package/LICENSE");
  if (text === undefined) {
    throw new Error(`${SDK_PACKAGE}@${SDK_VERSION} ships no package/LICENSE`);
  }
  const copyright = text.match(/Copyright \(c\)[^\n]*?(?=\s*$)/m)?.[0];
  if (copyright === undefined) {
    throw new Error(
      `${SDK_PACKAGE}@${SDK_VERSION}: package/LICENSE has no "Copyright (c)" line`,
    );
  }
  return { text, copyright };
}

async function download() {
  const response = await fetch(TARBALL);
  if (!response.ok) {
    throw new Error(`GET ${TARBALL} answered ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== SDK_INTEGRITY) {
    throw new Error(`${TARBALL} does not match the pinned integrity`);
  }
  return bytes;
}

/**
 * Refresh (or, with `--check`, compare) the generated model and the SDK's
 * license beside it, and answer the
 * exit code. A function rather than top-level statements so the parsers
 * above can be imported without downloading anything, the split
 * scripts/vendor-openapi.mjs uses.
 */
export async function main(argv = process.argv) {
  const check = argv.includes("--check");
  const files = untar(await download());
  const model = buildModel(files);
  const text = await format(JSON.stringify(model), {
    ...(await resolveConfig(OUT)),
    filepath: OUT,
  });
  const outputs = [
    [OUT, text],
    [LICENSE_OUT, licenseOf(files).text],
  ];
  if (check) {
    let drifted = false;
    for (const [target, expected] of outputs) {
      const current = existsSync(target) ? readFileSync(target, "utf8") : "";
      if (current === expected) continue;
      console.error(
        `drift: ${target} does not match ${SDK_PACKAGE}@${SDK_VERSION}`,
      );
      drifted = true;
    }
    if (drifted) return 1;
    console.log(
      `${OUT} and ${LICENSE_OUT} match ${SDK_PACKAGE}@${SDK_VERSION}`,
    );
    return 0;
  }
  for (const [target, expected] of outputs) writeFileSync(target, expected);
  console.log(
    `wrote ${OUT}: ${model.operations.length} operations, ${Object.keys(model.models).length} models, ${Object.keys(model.enums).length} enums, and ${LICENSE_OUT}`,
  );
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(await main());
}
