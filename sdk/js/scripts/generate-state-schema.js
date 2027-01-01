#!/usr/bin/env node
/**
 * generate-state-schema.js — JSON Schema of a run's state file
 *
 * Writes the schema of the state file from the SDK's `RunRecord` type, so the
 * schema and what the runner writes have one definition:
 *
 * Source:  sdk/js/src/state/run-state.ts
 * Dest:    records/schemas/state.schema.json          (the contract)
 *          plugins/faber/config/state.schema.json     (a copy, for the plugin)
 *
 *   npm run generate:schema              write both files
 *   npm run generate:schema -- --check   write nothing; exit 1 when a file differs
 *
 * `--source <file>` reads the type from another file and prints its schema.
 *
 * The script knows only the constructs the state types use. Anything else stops
 * it with an error, so a type change that nobody mapped to the schema cannot
 * pass unseen. Every object allows more properties than it names: a minor
 * version of the record adds fields.
 */

import { readFileSync, writeFileSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');

const SOURCE = 'sdk/js/src/state/run-state.ts';
const ROOT_TYPE = 'RunRecord';
const OUTPUTS = ['records/schemas/state.schema.json', 'plugins/faber/config/state.schema.json'];
const HEADER = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: `https://raw.githubusercontent.com/fractary/faber/main/${OUTPUTS[0]}`,
  title: 'FABER Run State Schema',
  description:
    'The state file of one run, state-{run_suffix}.json, version 1. ' +
    `Generated from the ${ROOT_TYPE} type in ${SOURCE} by sdk/js/scripts/generate-state-schema.js. ` +
    'Do not edit it by hand: change the type and run `npm run generate:schema` in sdk/js.',
};

/** JSDoc tags that become schema keywords */
const SCHEMA_TAGS = ['format', 'pattern'];

/** Build the schema of `ROOT_TYPE` from the source text of its file */
function generateSchema(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  for (const statement of source.statements) {
    if (!ts.isInterfaceDeclaration(statement) && !ts.isTypeAliasDeclaration(statement)) continue;
    const name = statement.name.text;
    // TypeScript merges interfaces of one name; here the second would hide the first
    if (declarations.has(name)) fail(statement, `a second declaration of ${name}`);
    declarations.set(name, statement);
  }
  const definitions = {};

  function fail(node, what) {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    throw new Error(
      `${fileName}:${line + 1}: ${what} is not supported: ${node.getText(source).split('\n')[0]}\n` +
      'Teach sdk/js/scripts/generate-state-schema.js how it maps to JSON Schema, or write the type another way.',
    );
  }

  /** The description and the schema keywords in a declaration's JSDoc comment */
  function docKeywords(node) {
    const keywords = {};
    for (const doc of ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc)) {
      const description = ts.getTextOfJSDocComment(doc.comment)?.replace(/\s+/g, ' ').trim();
      if (description) keywords.description = description;
      for (const tag of doc.tags ?? []) {
        const name = tag.tagName.text;
        const value = ts.getTextOfJSDocComment(tag.comment)?.trim();
        if (!SCHEMA_TAGS.includes(name) || !value) fail(tag, `the JSDoc tag @${name}`);
        keywords[name] = value;
      }
    }
    return keywords;
  }

  /** A declaration's own schema with its JSDoc keywords, which apply to strings only, also where null may stand in their place */
  function withDoc(node, schema) {
    const { description, ...rest } = docKeywords(node);
    if (Object.keys(rest).length > 0 && ![schema.type].flat().includes('string')) fail(node, 'a @pattern or @format on a type other than string');
    return { ...(description && { description }), ...schema, ...rest };
  }

  /** An interface's properties by name, with those it inherits */
  function propertiesOf(declaration) {
    const properties = new Map();
    for (const { types } of declaration.heritageClauses ?? []) {
      for (const base of types) {
        const parent = ts.isIdentifier(base.expression) ? declarations.get(base.expression.text) : undefined;
        if (!parent || !ts.isInterfaceDeclaration(parent) || base.typeArguments) fail(base, 'this base type');
        for (const [name, property] of propertiesOf(parent)) properties.set(name, property);
      }
    }
    for (const member of declaration.members) {
      if (!ts.isPropertySignature(member) || !ts.isIdentifier(member.name) || !member.type || member.modifiers) {
        fail(member, 'this member');
      }
      const name = member.name.text;
      const schema = withDoc(member, typeSchema(member.type));
      // A property that narrows an inherited one keeps its description
      const description = schema.description ?? properties.get(name)?.schema.description;
      properties.set(name, {
        required: !member.questionToken,
        schema: { ...(description && { description }), ...schema },
      });
    }
    return properties;
  }

  function interfaceSchema(declaration) {
    const properties = [...propertiesOf(declaration)];
    return {
      type: 'object',
      required: properties.filter(([, p]) => p.required).map(([name]) => name),
      additionalProperties: true,
      properties: Object.fromEntries(properties.map(([name, p]) => [name, p.schema])),
    };
  }

  function unionSchema(node) {
    const literals = node.types.map((t) => (ts.isLiteralTypeNode(t) ? t.literal : undefined));
    for (const [isLiteral, type, value] of [
      [ts.isStringLiteral, 'string', (l) => l.text],
      [ts.isNumericLiteral, 'number', (l) => Number(l.text)],
    ]) {
      if (literals.every((l) => l && isLiteral(l))) return { type, enum: literals.map(value) };
    }
    // `T | null`: a plain string, number or boolean has both types, and anything else is one of two schemas
    const others = node.types.filter((_, i) => literals[i]?.kind !== ts.SyntaxKind.NullKeyword);
    if (others.length === 1 && node.types.length === 2) {
      const schema = typeSchema(others[0]);
      if (['string', 'number', 'boolean'].includes(schema.type) && Object.keys(schema).length === 1) {
        return { type: [schema.type, 'null'] };
      }
      return { anyOf: [schema, { type: 'null' }] };
    }
    return fail(node, 'this union');
  }

  function referenceSchema(node) {
    const name = ts.isIdentifier(node.typeName) ? node.typeName.text : undefined;
    if (name === 'Record' && node.typeArguments?.length === 2 && node.typeArguments[0].kind === ts.SyntaxKind.StringKeyword) {
      return { type: 'object', additionalProperties: typeSchema(node.typeArguments[1]) };
    }
    const declaration = name && declarations.get(name);
    if (!declaration || node.typeArguments || declaration.typeParameters) return fail(node, 'a type that is not declared in this file');
    if (!(name in definitions)) {
      definitions[name] = {}; // holds its place, and ends a type that refers to itself
      definitions[name] = withDoc(
        declaration,
        ts.isInterfaceDeclaration(declaration) ? interfaceSchema(declaration) : typeSchema(declaration.type),
      );
    }
    return { $ref: `#/definitions/${name}` };
  }

  function typeSchema(node) {
    switch (node.kind) {
      case ts.SyntaxKind.StringKeyword: return { type: 'string' };
      case ts.SyntaxKind.NumberKeyword: return { type: 'number' };
      case ts.SyntaxKind.BooleanKeyword: return { type: 'boolean' };
      case ts.SyntaxKind.UnknownKeyword: return {};
    }
    if (ts.isArrayTypeNode(node)) return { type: 'array', items: typeSchema(node.elementType) };
    if (ts.isUnionTypeNode(node)) return unionSchema(node);
    if (ts.isTypeReferenceNode(node)) return referenceSchema(node);
    if (ts.isLiteralTypeNode(node)) {
      if (node.literal.kind === ts.SyntaxKind.NullKeyword) return { type: 'null' };
      if (ts.isStringLiteral(node.literal)) return { const: node.literal.text };
      if (ts.isNumericLiteral(node.literal)) return { const: Number(node.literal.text) };
    }
    return fail(node, 'this type');
  }

  const root = declarations.get(ROOT_TYPE);
  if (!root || !ts.isInterfaceDeclaration(root)) throw new Error(`${fileName} has no interface ${ROOT_TYPE}`);
  return { ...HEADER, ...interfaceSchema(root), definitions };
}

const { values } = parseArgs({ options: { check: { type: 'boolean' }, source: { type: 'string' } } });
try {
  const sourcePath = values.source ? resolve(values.source) : join(repoRoot, SOURCE);
  const generated = JSON.stringify(generateSchema(values.source ?? SOURCE, readFileSync(sourcePath, 'utf-8')), null, 2) + '\n';
  if (values.source) {
    process.stdout.write(generated);
  } else {
    for (const output of OUTPUTS) {
      const path = join(repoRoot, output);
      if (!values.check) {
        writeFileSync(path, generated);
        console.log(`Wrote ${relative(process.cwd(), path)}`);
      } else if (readFileSync(path, 'utf-8').replace(/\r\n/g, '\n') !== generated) {
        throw new Error(`${output} is not what ${SOURCE} gives now. Run \`npm run generate:schema\` in sdk/js.`);
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
