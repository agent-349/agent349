/**
 * scopeFreeformSql: fixed row/column scope for model-authored SQL.
 *
 * The property under test is "no unfiltered read": every mention of a scoped
 * relation either becomes a filtered derived table, or the statement is
 * rejected (or turned into one the engine refuses). Never a statement that
 * reads the relation without its filter.
 */
import { describe, it, expect } from 'vitest';
import { scopeFreeformSql } from '../../../../src/tools/builtin/sql/scope.js';
import { tokenize, LEXICAL_VARIANTS } from '../../../../src/tools/builtin/sql/sqlLexer.js';
import { QueryRejectedError } from '../../../../src/errors/index.js';

const SCOPES = {
  orders: { filter: 'tenant_id = 7' },
  users: { filter: "region = 'UY'", columns: ['id', 'name'] },
};

const scope = (sql: string, dialect = 'mysql', scopes: Record<string, unknown> = SCOPES) =>
  scopeFreeformSql(sql, { dialect, scopes: scopes as never });

function controlOf(sql: string, dialect = 'mysql'): string | undefined {
  try {
    scope(sql, dialect);
    return undefined;
  } catch (err) {
    expect(err).toBeInstanceOf(QueryRejectedError);
    return (err as QueryRejectedError).control;
  }
}

const F_ORDERS = '(SELECT * FROM orders WHERE (tenant_id = 7))';
const F_USERS = "(SELECT id, name FROM users WHERE (region = 'UY'))";

describe('scopeFreeformSql — rewriting', () => {
  it('replaces a bare table and keeps its name as alias', () => {
    const r = scope('SELECT COUNT(*) FROM orders');
    expect(r.sql).toBe(`SELECT COUNT(*) FROM ${F_ORDERS} orders`);
    expect(r.applied).toEqual(['orders']);
  });

  it('keeps an explicit alias, with or without AS', () => {
    expect(scope('SELECT o.id FROM orders o WHERE o.total > 1').sql).toBe(
      `SELECT o.id FROM ${F_ORDERS} o WHERE o.total > 1`,
    );
    expect(scope('SELECT o.id FROM orders AS o').sql).toBe(`SELECT o.id FROM ${F_ORDERS} AS o`);
  });

  it('leaves column qualifiers alone and they still resolve', () => {
    expect(scope('SELECT orders.id FROM orders WHERE orders.total > 0').sql).toBe(
      `SELECT orders.id FROM ${F_ORDERS} orders WHERE orders.total > 0`,
    );
  });

  it('rewrites every item of a comma list, joins and subqueries', () => {
    const r = scope(
      'SELECT u.name, n FROM users u JOIN (SELECT user_id, COUNT(*) n FROM orders GROUP BY user_id) x ' +
        'ON x.user_id = u.id, orders WHERE EXISTS (SELECT 1 FROM orders z WHERE z.id = 1)',
    );
    expect(r.sql).toBe(
      `SELECT u.name, n FROM ${F_USERS} u JOIN (SELECT user_id, COUNT(*) n FROM ${F_ORDERS} orders GROUP BY user_id) x ` +
        `ON x.user_id = u.id, ${F_ORDERS} orders WHERE EXISTS (SELECT 1 FROM ${F_ORDERS} z WHERE z.id = 1)`,
    );
    expect(r.applied.sort()).toEqual(['orders', 'users']);
  });

  it('adds the alias before a keyword that follows the table', () => {
    expect(scope('SELECT * FROM orders LEFT JOIN users ON users.id = orders.user_id').sql).toBe(
      `SELECT * FROM ${F_ORDERS} orders LEFT JOIN ${F_USERS} users ON users.id = orders.user_id`,
    );
  });

  it('matches names case-insensitively and keeps the quoting as written', () => {
    expect(scope('SELECT * FROM `Orders`').sql).toBe(
      'SELECT * FROM (SELECT * FROM `Orders` WHERE (tenant_id = 7)) `Orders`',
    );
    expect(scope('SELECT * FROM [ORDERS] o', 'mssql').sql).toBe(
      'SELECT * FROM (SELECT * FROM [ORDERS] WHERE (tenant_id = 7)) o',
    );
    expect(scope('SELECT * FROM "orders"', 'postgres').sql).toBe(
      `SELECT * FROM (SELECT * FROM "orders" WHERE (tenant_id = 7)) "orders"`,
    );
  });

  it('does not touch statements without scoped relations', () => {
    const sql = "SELECT * FROM products WHERE name = 'x'";
    expect(scope(sql)).toEqual({ sql, applied: [] });
  });

  it('restricts columns without a filter', () => {
    const r = scope('SELECT * FROM users', 'oracle', { users: { columns: ['id', 'name'] } });
    expect(r.sql).toBe('SELECT * FROM (SELECT id, name FROM users) users');
  });

  it('a mention outside a table position becomes a statement the engine refuses, never an unfiltered read', () => {
    // `orders` used as a column alias: rewritten into a derived table in the
    // select list, which no engine accepts as an alias. The filter is there.
    const r = scope('SELECT total AS orders FROM products');
    expect(r.sql).toContain(F_ORDERS);
    expect(r.sql).not.toMatch(/FROM orders(?! WHERE \(tenant_id = 7\))/);
  });
});

describe('scopeFreeformSql — rejections', () => {
  it('rejects schema- or database-qualified mentions', () => {
    expect(controlOf('SELECT * FROM shop.orders')).toBe('scope-qualified');
    expect(controlOf('SELECT * FROM shop . `orders`')).toBe('scope-qualified');
    expect(controlOf('SELECT * FROM db.dbo.orders', 'mssql')).toBe('scope-qualified');
  });

  it('rejects the name inside a comment or a string literal', () => {
    expect(controlOf('SELECT * FROM products -- not orders\n')).toBe('scope-unverifiable');
    expect(controlOf('SELECT * FROM products /* orders */')).toBe('scope-unverifiable');
    expect(controlOf("SELECT 'orders' AS t FROM products")).toBe('scope-unverifiable');
    expect(controlOf('SELECT * FROM products # orders\n')).toBe('scope-unverifiable');
  });

  it('rejects text that MySQL reads as a name under ANSI_QUOTES and as a string otherwise', () => {
    expect(controlOf('SELECT * FROM products WHERE x IN (SELECT id FROM "orders")')).toBe(
      'scope-unverifiable',
    );
  });

  it('reads backslash escapes as the target engine does', () => {
    // PostgreSQL: the literal ends at \' and `orders` is code → it is scoped.
    expect(scope("SELECT 'a\\' FROM orders -- ' FROM products", 'postgres').sql).toContain(
      'FROM orders WHERE (tenant_id = 7))',
    );
    // MySQL: `orders` is inside the literal → it cannot be vouched for.
    expect(controlOf("SELECT 'a\\' , (SELECT 1 FROM orders) -- '", 'mysql')).toBe(
      'scope-unverifiable',
    );
  });

  it('treats a name as a qualifier only when the dot touches it', () => {
    const r = scope('SELECT * FROM orders /* x */ .id', 'postgres');
    expect(r.sql.startsWith('SELECT * FROM (SELECT * FROM orders WHERE (tenant_id = 7))')).toBe(
      true,
    );
  });

  it('rejects MySQL executable comments', () => {
    expect(controlOf('SELECT * FROM products /*!50000 UNION SELECT * FROM orders */')).toBe(
      'unsupported-syntax',
    );
  });
});

describe('scopeFreeformSql — configuration', () => {
  it('rejects malformed scopes as a configuration error', () => {
    expect(() => scope('SELECT 1', 'mysql', { 'a b': { filter: 'x = 1' } })).toThrow(TypeError);
    expect(() => scope('SELECT 1', 'mysql', { orders: { filter: 'x = 1) OR (1 = 1' } })).toThrow(
      TypeError,
    );
    expect(() => scope('SELECT 1', 'mysql', { orders: { filter: 'x = 1; DROP' } })).toThrow(
      TypeError,
    );
    expect(() => scope('SELECT 1', 'mysql', { orders: { filter: 'x = 1 -- ' } })).toThrow(
      TypeError,
    );
    expect(() => scope('SELECT 1', 'mysql', { orders: { filter: "x = 'a\\'" } })).toThrow(
      TypeError,
    );
    expect(() => scope('SELECT 1', 'mysql', { orders: { columns: [] } })).toThrow(TypeError);
    expect(() => scope('SELECT 1', 'mysql', { orders: { columns: ['a;b'] } })).toThrow(TypeError);
    expect(() => scope('SELECT 1', 'db2')).toThrow(TypeError);
  });

  it('ignores relations with neither filter nor columns', () => {
    expect(scope('SELECT * FROM orders', 'mysql', { orders: {} }).applied).toEqual([]);
  });
});

describe('scopeFreeformSql — property: no unfiltered read survives', () => {
  // Every rewritten statement, read by every engine, mentions `orders` only
  // inside "(SELECT * FROM orders WHERE (tenant_id = 7))" or as a qualifier.
  const statements = [
    'SELECT * FROM orders',
    'SELECT * FROM orders o, orders p WHERE o.id = p.id',
    'SELECT (SELECT COUNT(*) FROM orders) n FROM products',
    'SELECT * FROM products p JOIN orders ON orders.pid = p.id',
    'SELECT * FROM (orders)',
    'SELECT * FROM products UNION ALL SELECT * FROM orders',
    'SELECT orders.* FROM orders',
  ];
  for (const sql of statements) {
    it(sql, () => {
      const { sql: out } = scope(sql, 'mysql', { orders: { filter: 'tenant_id = 7' } });
      for (const variant of LEXICAL_VARIANTS) {
        const tokens = tokenize(out, variant);
        if (tokens === undefined) continue;
        tokens.forEach((t, i) => {
          if (!((t.kind === 'word' || t.kind === 'ident') && t.value.toLowerCase() === 'orders'))
            return;
          const next = tokens[i + 1];
          const prev = tokens[i - 1];
          const prev2 = tokens[i - 2];
          const qualifier = next !== undefined && next.kind === 'punct' && next.value === '.';
          const filtered =
            prev?.kind === 'word' &&
            prev.value === 'FROM' &&
            prev2?.kind === 'other' &&
            prev2.value === '*' &&
            next?.kind === 'word' &&
            next.value === 'WHERE';
          const alias = prev?.kind === 'punct' && prev.value === ')';
          expect(qualifier || filtered || alias).toBe(true);
        });
      }
    });
  }
});
