import { QueryRejectedError } from '../../../errors/index.js';
import { LEXICAL_VARIANTS, tokenize, UnsupportedSqlError } from './sqlLexer.js';
import type { LexicalVariant, SqlToken } from './sqlLexer.js';

/**
 * Fixed row and column scope for model-authored SQL.
 *
 * The allowlist decides WHICH relations a free-form statement may read. A scope
 * narrows what it reads INSIDE a relation: a boolean filter that applies to
 * every read of the relation, and optionally the only columns that exist for
 * the statement. It does not depend on the model remembering a WHERE clause.
 *
 * ### How: every mention, not every table position
 * Finding the table positions of a statement exactly takes a SQL parser, and a
 * position a parser-less scan misses would be read unfiltered. So this does
 * not look for positions. Every mention of a scoped relation's name (as a
 * bare word or a quoted identifier) is replaced by a filtered derived table:
 *
 *     FROM orders o JOIN …   →   FROM (SELECT * FROM orders WHERE (tenant_id = 7)) o JOIN …
 *
 * A mention in a place where a table does not belong becomes a syntax error.
 * The engine refuses the statement, so it never returns unfiltered rows. A
 * mention used as a column qualifier (`orders.total`) is left alone; the
 * derived table keeps the relation's name as its alias when the statement gave
 * none, so the qualifier still resolves.
 *
 * ### What is rejected
 * - A schema- or database-qualified mention (`sales.orders`). It could name a
 *   different relation, and a scoped relation is always read by its bare name.
 * - A statement in which the mentions cannot be told apart with certainty: the
 *   name shows up in the raw text more times than as code (inside a comment or
 *   a string literal), or two engines' lexical rules disagree about which
 *   mentions are code (see `sqlLexer.ts`). The model is asked to drop the
 *   comment or the literal and try again.
 *
 * ### What this is not
 * It does not replace the database user. Like the allowlist, it is only as
 * strong as the token scan it relies on. Functions that read files or other
 * servers are still a matter of the engine's grants.
 */

/** Scope of one relation. */
export interface RelationScope {
  /**
   * Boolean SQL expression that every read of the relation must satisfy, in
   * the engine's syntax (`tenant_id = 7`). It is host-trusted text, written by
   * whoever configures the connection, never by the model: values must already
   * be resolved and quoted. It may reference other relations in subqueries;
   * those are not scoped again, and the query tool's allowlist still applies.
   */
  filter?: string;
  /**
   * Only these columns exist for the statement. Without it every column of
   * the relation can be read.
   */
  columns?: string[];
}

/** Options for {@link scopeFreeformSql}. */
export interface ScopeOptions {
  /**
   * Engine that will run the statement (`postgres`, `mysql`, `mariadb`,
   * `mssql`, `oracle`). Its lexical rules decide where each mention is.
   */
  dialect: string;
  /** Scopes by relation name. The name is matched case-insensitively. */
  scopes: Record<string, RelationScope>;
}

/** What {@link scopeFreeformSql} produced. */
export interface ScopeResult {
  /** The statement to run. Unchanged when no scoped relation is mentioned. */
  sql: string;
  /** Scoped relations the statement mentions (and that were rewritten), by configured name. */
  applied: string[];
}

/** Simple, unquoted SQL identifier. */
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Characters that can continue an unquoted name (as in `sqlLexer.ts`). */
const NAME_CHAR = '[\\w$\\u0080-\\uffff]';

/**
 * Words that can follow a table reference without being its alias. When the
 * word after a scoped mention is not one of these, the statement already
 * aliases the reference. A wrong call here only produces a syntax error:
 * a derived table without an alias, or with two.
 */
const NOT_AN_ALIAS = new Set([
  'ON',
  'USING',
  'WHERE',
  'GROUP',
  'ORDER',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'MINUS',
  'WINDOW',
  'QUALIFY',
  'CONNECT',
  'START',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'OUTER',
  'CROSS',
  'NATURAL',
  'STRAIGHT_JOIN',
  'APPLY',
  'FOR',
  'WITH',
  'USE',
  'FORCE',
  'IGNORE',
  'PARTITION',
  'TABLESAMPLE',
  'SAMPLE',
  'LATERAL',
  'PIVOT',
  'UNPIVOT',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'BETWEEN',
  'LIKE',
  'INTO',
  'RETURNING',
  'SELECT',
  'FROM',
  'BY',
  'ASC',
  'DESC',
  'LOCK',
  'PROCEDURE',
  'AS',
]);

/**
 * Lexical readings the engine may actually apply, by dialect: the first one
 * drives the rewrite. MySQL reads `"…"` as a string by default and as a name
 * under ANSI_QUOTES, and the session mode is not known here.
 */
const READINGS_BY_VARIANT: Record<string, string[]> = {
  postgres: ['postgres'],
  mysql: ['mysql', 'mysql-ansi-quotes'],
  mssql: ['mssql'],
  oracle: ['oracle'],
};

/** Lexical variant that rewrites for each supported engine. */
const VARIANT_BY_DIALECT: Record<string, string> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  mysql: 'mysql',
  mariadb: 'mysql',
  mssql: 'mssql',
  sqlserver: 'mssql',
  oracle: 'oracle',
};

interface PreparedScope {
  name: string;
  /** `(SELECT … FROM ` and `)` around the mention's own text. */
  head: string;
  tail: string;
}

/**
 * Applies fixed scopes to a free-form statement that already passed
 * {@link guardFreeformSql}.
 *
 * @param sql     - The guarded statement.
 * @param options - Engine and scopes.
 * @returns The statement to run and the scoped relations it mentions.
 * @throws {@link QueryRejectedError} with control `scope-qualified` or
 *         `scope-unverifiable`, in wording the model can act on.
 * @throws {@link TypeError} when the scopes themselves are malformed: that is a
 *         configuration error, not something the model can fix.
 */
export function scopeFreeformSql(sql: string, options: ScopeOptions): ScopeResult {
  const variantName = VARIANT_BY_DIALECT[String(options.dialect || '').toLowerCase()];
  const target = LEXICAL_VARIANTS.find((v) => v.name === variantName);
  if (target === undefined) {
    throw new TypeError(`scopeFreeformSql: unsupported dialect '${options.dialect}'.`);
  }

  const scopes = prepareScopes(options.scopes ?? {}, target);
  if (scopes.size === 0) return { sql, applied: [] };

  const targetTokens = readTokens(sql, target);
  if (targetTokens === undefined) {
    throw new QueryRejectedError(
      'scope-unverifiable',
      'The query has an unterminated string, quoted name or comment. Close it and send a single SELECT.',
    );
  }

  // 1. Where each scoped name is code. Every reading the engine may apply must
  //    agree with the one that drives the rewrite; otherwise a mention that is
  //    a string for the rewrite could be a table for the engine (MySQL with
  //    ANSI_QUOTES reads "orders" as a name, for instance).
  const targetHits = mentions(targetTokens, scopes);
  for (const name of READINGS_BY_VARIANT[target.name] ?? [target.name]) {
    const variant = LEXICAL_VARIANTS.find((v) => v.name === name);
    if (variant === undefined || variant === target) continue;
    const tokens = readTokens(sql, variant);
    if (tokens === undefined) continue; // that engine cannot run the statement at all
    const hits = mentions(tokens, scopes);
    if (!sameOffsets(hits, targetHits)) {
      throw unverifiable(firstDisagreement(hits, targetHits, scopes));
    }
  }

  // 2. Every mention in the raw text must be one of those: a name inside a
  //    comment or a string literal is a mention no token scan can vouch for.
  for (const [key, scope] of scopes) {
    const raw = countRaw(sql, key);
    const code = targetHits.filter((t) => t.value.toLowerCase() === key).length;
    if (raw !== code) throw unverifiable(scope.name);
  }

  // 3. Rewrite, back to front so earlier offsets stay valid.
  const applied = new Set<string>();
  let out = sql;
  const indexed = targetTokens
    .map((token, index) => ({ token, index }))
    .filter(({ token }) => isMention(token, scopes));
  for (let k = indexed.length - 1; k >= 0; k -= 1) {
    const { token, index } = indexed[k]!;
    const scope = scopes.get(token.value.toLowerCase())!;
    const previous = targetTokens[index - 1];
    const next = targetTokens[index + 1];
    if (isPunct(previous, '.')) {
      throw new QueryRejectedError(
        'scope-qualified',
        `Reference '${scope.name}' by its bare name, without a schema or database qualifier.`,
      );
    }
    // A column qualifier (`orders.total`) only when the dot touches the name:
    // with anything in between, an engine with other comment rules could read
    // the name as a table followed by something else. Rewritten, that is a
    // syntax error, never an unfiltered read.
    if (isPunct(next, '.') && next!.start === token.end) continue;

    const original = sql.slice(token.start, token.end);
    const aliased =
      next !== undefined &&
      (next.kind === 'ident' ||
        (next.kind === 'word' &&
          (next.value.toUpperCase() === 'AS' || !NOT_AN_ALIAS.has(next.value.toUpperCase()))));
    const replacement = scope.head + original + scope.tail + (aliased ? '' : ' ' + original);
    out = out.slice(0, token.start) + replacement + out.slice(token.end);
    applied.add(scope.name);
  }

  return { sql: out, applied: [...applied] };
}

/** Validates and pre-renders the scopes. Relations with neither filter nor columns are dropped. */
function prepareScopes(
  raw: Record<string, RelationScope>,
  target: LexicalVariant,
): Map<string, PreparedScope> {
  const out = new Map<string, PreparedScope>();
  for (const [name, scope] of Object.entries(raw)) {
    if (!IDENT.test(name)) {
      throw new TypeError(`scopeFreeformSql: '${name}' is not a simple relation name.`);
    }
    const filter = typeof scope?.filter === 'string' ? scope.filter.trim() : '';
    const columns = scope?.columns;
    if (columns !== undefined) {
      if (!Array.isArray(columns) || columns.length === 0) {
        throw new TypeError(`scopeFreeformSql: the columns of '${name}' must be a non-empty list.`);
      }
      for (const column of columns) {
        if (typeof column !== 'string' || !IDENT.test(column)) {
          throw new TypeError(`scopeFreeformSql: '${String(column)}' is not a simple column name.`);
        }
      }
    }
    if (filter === '' && columns === undefined) continue;
    if (filter !== '') checkFilter(name, filter, target);

    const key = name.toLowerCase();
    if (out.has(key)) {
      throw new TypeError(`scopeFreeformSql: '${name}' is scoped twice.`);
    }
    out.set(key, {
      name,
      head: '(SELECT ' + (columns ? columns.join(', ') : '*') + ' FROM ',
      tail: (filter !== '' ? ' WHERE (' + filter + ')' : '') + ')',
    });
  }
  return out;
}

/**
 * A filter is wrapped as `WHERE (filter)`: it must not be able to close that
 * parenthesis, end the statement or open a comment that swallows the rest.
 */
function checkFilter(name: string, filter: string, target: LexicalVariant): void {
  const tokens = readTokens(filter, target);
  if (tokens === undefined) {
    throw new TypeError(
      `scopeFreeformSql: the filter of '${name}' has an unterminated literal or comment.`,
    );
  }
  let depth = 0;
  for (const t of tokens) {
    if (t.kind !== 'punct') continue;
    if (t.value === ';') {
      throw new TypeError(`scopeFreeformSql: the filter of '${name}' cannot contain ';'.`);
    }
    if (t.value === '(') depth += 1;
    if (t.value === ')') depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) {
    throw new TypeError(`scopeFreeformSql: the filter of '${name}' has unbalanced parentheses.`);
  }
  // A backslash is an escape for MySQL and a plain character for the others:
  // a filter must read the same under every engine.
  if (filter.includes('\\')) {
    throw new TypeError(`scopeFreeformSql: the filter of '${name}' cannot contain a backslash.`);
  }
  if (/--|\/\*|#/.test(filter.replace(/'(?:[^']|'')*'/g, "''"))) {
    throw new TypeError(`scopeFreeformSql: the filter of '${name}' cannot contain comments.`);
  }
}

/** Tokens of `sql` under `variant`; constructs no variant can model are rejected. */
function readTokens(sql: string, variant: LexicalVariant): SqlToken[] | undefined {
  try {
    return tokenize(sql, variant);
  } catch (err) {
    if (err instanceof UnsupportedSqlError) {
      throw new QueryRejectedError('unsupported-syntax', err.message);
    }
    throw err;
  }
}

function isMention(token: SqlToken, scopes: Map<string, PreparedScope>): boolean {
  return (token.kind === 'word' || token.kind === 'ident') && scopes.has(token.value.toLowerCase());
}

function mentions(tokens: SqlToken[], scopes: Map<string, PreparedScope>): SqlToken[] {
  return tokens.filter((t) => isMention(t, scopes));
}

function isPunct(token: SqlToken | undefined, value: string): boolean {
  return token !== undefined && token.kind === 'punct' && token.value === value;
}

function sameOffsets(a: SqlToken[], b: SqlToken[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((t, i) => t.start === b[i]!.start && t.end === b[i]!.end);
}

/** Configured name of the first relation whose mentions differ between two readings. */
function firstDisagreement(
  a: SqlToken[],
  b: SqlToken[],
  scopes: Map<string, PreparedScope>,
): string {
  const bad = [...a, ...b].find(
    (t) => !a.some((x) => x.start === t.start) || !b.some((x) => x.start === t.start),
  );
  const key = (bad ?? a[0] ?? b[0])!.value.toLowerCase();
  return scopes.get(key)?.name ?? key;
}

/** Whole-name occurrences of `key` in the raw text, case-insensitive. */
function countRaw(sql: string, key: string): number {
  const escaped = key.replace(/[$]/g, '\\$');
  const pattern = new RegExp(`(?<!${NAME_CHAR})${escaped}(?!${NAME_CHAR})`, 'giu');
  return (sql.match(pattern) ?? []).length;
}

function unverifiable(name: string): QueryRejectedError {
  return new QueryRejectedError(
    'scope-unverifiable',
    `'${name}' appears where it cannot be checked (inside a comment, a string literal or a ` +
      'quoted text read differently by each engine). Remove the comment or literal that names it ' +
      'and reference the table only by its name.',
  );
}
