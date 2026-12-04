#!/usr/bin/env node
'use strict';

/*
 * SQLite -> MySQL migration for RPG Arena.
 * This migrates the database only; the application still needs a MySQL port.
 * Required: npm install mysql2
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

const DEFAULT_SOURCE = path.join(process.cwd(), 'data', 'game.db');
const DEFAULT_BATCH_SIZE = 250;
const DEFAULT_PAGE_SIZE = 1000;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_BOUND_PARAMS = 30000;
const MAX_MYSQL_IDENTIFIER = 64;
const MAX_INDEX_KEY_BYTES = 3072;

function printUsage() {
  console.log(`
SQLite -> MySQL migration

Usage:
  node scripts/migrate-sqlite-to-mysql.js [options]

Options:
  --source <path>          SQLite database path (default: data/game.db)
  --schema-out <path>      Write generated MySQL DDL to a file
  --dry-run                Generate DDL without connecting to MySQL
  --print-schema           Print generated DDL to stdout
  --schema-only            Create/recreate schema, do not copy rows
  --data-only              Copy rows into an existing compatible schema
  --recreate               Drop source tables and recreate them
  --truncate               With --data-only, empty target tables first
  --skip-foreign-keys      Do not add foreign key constraints
  --strict-foreign-keys    Fail if imported rows violate a source foreign key
  --create-database        Create MYSQL_DATABASE if missing
  --database <name>        Override MYSQL_DATABASE
  --batch-size <n>         Rows per INSERT batch (default: ${DEFAULT_BATCH_SIZE})
  --page-size <n>          Rows read per source page (default: ${DEFAULT_PAGE_SIZE})
  --no-verify              Skip target row-count verification
  --help                   Show help

Environment:
  MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE
  MYSQL_URL, MYSQL_SSL, MYSQL_SSL_CA, MYSQL_SSL_REJECT_UNAUTHORIZED

Stop the game server before a full migration.
`);
}

function fail(message) {
  throw new Error(message);
}

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return /^(1|true|yes|on)$/i.test(String(value));
}

function parsePositiveInt(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) fail(`${name} must be a positive integer`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    source: process.env.SQLITE_PATH || DEFAULT_SOURCE,
    schemaOut: null,
    dryRun: false,
    printSchema: false,
    schemaOnly: false,
    dataOnly: false,
    recreate: false,
    truncate: false,
    skipForeignKeys: false,
    strictForeignKeys: false,
    createDatabase: false,
    database: process.env.MYSQL_DATABASE || '',
    batchSize: DEFAULT_BATCH_SIZE,
    pageSize: DEFAULT_PAGE_SIZE,
    verify: true,
    help: false,
    collation: process.env.MYSQL_COLLATION || 'utf8mb4_unicode_ci'
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readValue = (name) => {
      if (arg.startsWith(name + '=')) return arg.slice(name.length + 1);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) fail(`${name} requires a value`);
      i++;
      return next;
    };
    const flag = arg.startsWith('--') ? arg.split('=', 1)[0] : arg;
    switch (flag) {
      case '--source': opts.source = readValue('--source'); break;
      case '--schema-out': opts.schemaOut = readValue('--schema-out'); break;
      case '--database': opts.database = readValue('--database'); break;
      case '--batch-size': opts.batchSize = parsePositiveInt(readValue('--batch-size'), '--batch-size'); break;
      case '--page-size': opts.pageSize = parsePositiveInt(readValue('--page-size'), '--page-size'); break;
      case '--dry-run': opts.dryRun = true; break;
      case '--print-schema': opts.printSchema = true; break;
      case '--schema-only': opts.schemaOnly = true; break;
      case '--data-only': opts.dataOnly = true; break;
      case '--recreate': opts.recreate = true; break;
      case '--truncate': opts.truncate = true; break;
      case '--skip-foreign-keys': opts.skipForeignKeys = true; break;
      case '--strict-foreign-keys': opts.strictForeignKeys = true; break;
      case '--create-database': opts.createDatabase = true; break;
      case '--no-verify': opts.verify = false; break;
      case '--help': case '-h': opts.help = true; break;
      default: fail(`Unknown option: ${arg}`);
    }
  }

  if (opts.schemaOnly && opts.dataOnly) fail('Use either --schema-only or --data-only, not both');
  if (opts.recreate && opts.dataOnly) fail('--recreate cannot be combined with --data-only');
  if (opts.truncate && !opts.dataOnly) fail('--truncate is only valid with --data-only');
  if (!/^[A-Za-z0-9_]+$/.test(opts.collation)) fail('MYSQL_COLLATION contains invalid characters');
  return opts;
}

function sqliteQuoteId(name) {
  return String.fromCharCode(34) + String(name).replace(/"/g, '""') + String.fromCharCode(34);
}

function mysqlQuoteId(name) {
  const tick = String.fromCharCode(96);
  return tick + String(name).replace(new RegExp(tick, 'g'), tick + tick) + tick;
}

function mysqlIdentifier(prefix, parts, used = new Set()) {
  const raw = [prefix, ...parts]
    .filter((part) => part !== undefined && part !== null && String(part) !== '')
    .join('_')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '') || 'generated';
  let base = raw.slice(0, MAX_MYSQL_IDENTIFIER);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 6);
  base = raw.slice(0, MAX_MYSQL_IDENTIFIER - 7) + '_' + hash;
  let candidate = base;
  let suffix = 1;
  while (used.has(candidate)) {
    const suffixText = '_' + suffix++;
    candidate = base.slice(0, MAX_MYSQL_IDENTIFIER - suffixText.length) + suffixText;
  }
  used.add(candidate);
  return candidate;
}

function sourceUrl(source) {
  if (/^(file:|libsql:|https?:)/i.test(source)) return source;
  return 'file:' + path.resolve(source);
}

function extractCheckExpressions(ddl) {
  const checks = [];
  const upper = ddl.toUpperCase();
  let searchFrom = 0;
  while (true) {
    const checkAt = upper.indexOf('CHECK', searchFrom);
    if (checkAt === -1) break;
    searchFrom = checkAt + 5;
    const openAt = ddl.indexOf('(', searchFrom);
    if (openAt === -1) break;
    let depth = 0;
    let quote = null;
    let closeAt = -1;
    for (let i = openAt; i < ddl.length; i++) {
      const ch = ddl[i];
      if (quote) {
        if (ch === quote && ddl[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      if (ch === ')') {
        depth--;
        if (depth === 0) {
          closeAt = i;
          break;
        }
      }
    }
    if (closeAt !== -1) checks.push(ddl.slice(openAt + 1, closeAt).trim());
    searchFrom = closeAt === -1 ? searchFrom : closeAt + 1;
  }
  return checks;
}

async function loadSchema(db) {
  const tableRows = (await db.execute(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  )).rows;
  const indexSqlRows = (await db.execute(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL"
  )).rows;
  const indexSqlByName = new Map(indexSqlRows.map((row) => [String(row.name), String(row.sql || '')]));
  const schema = { tables: [], byName: new Map(), warnings: [] };

  for (const tableRow of tableRows) {
    const name = String(tableRow.name);
    if (name.length > MAX_MYSQL_IDENTIFIER) fail(`Table name is too long for MySQL: ${name}`);
    const ddl = String(tableRow.sql || '');
    const columns = (await db.execute(`PRAGMA table_info(${sqliteQuoteId(name)})`)).rows.map((row) => ({
      name: String(row.name),
      type: String(row.type || ''),
      notNull: Number(row.notnull) === 1,
      defaultValue: row.dflt_value === null || row.dflt_value === undefined ? null : String(row.dflt_value),
      pkOrder: Number(row.pk) || 0
    }));
    for (const column of columns) {
      if (column.name.length > MAX_MYSQL_IDENTIFIER) {
        fail(`Column name is too long for MySQL: ${name}.${column.name}`);
      }
    }

    const foreignKeys = (await db.execute(
      `PRAGMA foreign_key_list(${sqliteQuoteId(name)})`
    )).rows.map((row) => ({
      id: Number(row.id),
      seq: Number(row.seq),
      table: String(row.table),
      from: String(row.from),
      to: row.to === null || row.to === undefined ? null : String(row.to),
      onUpdate: String(row.on_update || 'NO ACTION'),
      onDelete: String(row.on_delete || 'NO ACTION')
    }));

    const indexRows = (await db.execute(`PRAGMA index_list(${sqliteQuoteId(name)})`)).rows;
    const indexes = [];
    for (const indexRow of indexRows) {
      if (String(indexRow.origin) === 'pk') continue;
      if (Number(indexRow.partial) === 1) {
        schema.warnings.push(`${name}: skipped partial index ${indexRow.name}`);
        continue;
      }
      const indexInfo = (await db.execute(
        `PRAGMA index_info(${sqliteQuoteId(String(indexRow.name))})`
      )).rows;
      const indexColumns = indexInfo
        .filter((row) => row.name !== null && row.name !== undefined)
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map((row) => String(row.name));
      if (indexColumns.length !== indexInfo.length) {
        schema.warnings.push(`${name}: skipped expression index ${indexRow.name}`);
        continue;
      }
      indexes.push({
        name: String(indexRow.name),
        unique: Number(indexRow.unique) === 1,
        origin: String(indexRow.origin || ''),
        columns: indexColumns,
        caseInsensitive: /\bCOLLATE\s+NOCASE\b/i.test(indexSqlByName.get(String(indexRow.name)) || '')
      });
    }

    const pkColumns = columns
      .filter((column) => column.pkOrder > 0)
      .sort((a, b) => a.pkOrder - b.pkOrder)
      .map((column) => column.name);
    const hasAutoIncrement = /\bAUTOINCREMENT\b/i.test(ddl);
    const autoIncrementColumn = hasAutoIncrement && pkColumns.length === 1
      ? columns.find((column) => column.name === pkColumns[0])
      : null;
    if (hasAutoIncrement && !autoIncrementColumn) {
      schema.warnings.push(`${name}: AUTOINCREMENT is not on a single-column primary key`);
    }

    const checks = extractCheckExpressions(ddl);
    for (const check of checks) {
      if (/\b(GLOB|MATCH|REGEXP)\b/i.test(check)) {
        schema.warnings.push(`${name}: CHECK uses SQLite-specific syntax: ${check}`);
      }
    }

    const table = {
      name, ddl, columns, pkColumns,
      autoIncrementColumn: autoIncrementColumn ? autoIncrementColumn.name : null,
      foreignKeys, indexes, checks, textKeyLengths: new Map(), sourceCount: 0,
      caseInsensitiveColumns: new Set()
    };
    for (const index of table.indexes) {
      if (!index.caseInsensitive) continue;
      for (const column of index.columns) table.caseInsensitiveColumns.add(column);
    }
    schema.tables.push(table);
    schema.byName.set(name, table);
  }

  for (const table of schema.tables) {
    const indexedColumns = new Set(table.pkColumns);
    for (const index of table.indexes) for (const column of index.columns) indexedColumns.add(column);
    for (const fk of table.foreignKeys) indexedColumns.add(fk.from);

    const numericColumns = table.columns.filter((column) =>
      /INT|REAL|FLOA|DOUB|DEC|NUM|BOOL/i.test(column.type)
    );
    if (numericColumns.length) {
      const checks = [];
      numericColumns.forEach((column, index) => {
        const columnSql = sqliteQuoteId(column.name);
        checks.push(`SUM(CASE WHEN typeof(${columnSql}) = 'text' THEN 1 ELSE 0 END) AS text_count_${index}`);
        checks.push(`SUM(CASE WHEN typeof(${columnSql}) = 'text' AND TRIM(${columnSql}) <> '' THEN 1 ELSE 0 END) AS nonempty_text_count_${index}`);
        checks.push(`MAX(CASE WHEN typeof(${columnSql}) = 'text' AND TRIM(${columnSql}) <> '' THEN LENGTH(${columnSql}) ELSE 0 END) AS nonempty_text_len_${index}`);
      });
      const row = (await db.execute(
        `SELECT ${checks.join(', ')} FROM ${sqliteQuoteId(table.name)}`
      )).rows[0];
      numericColumns.forEach((column, index) => {
        const textCount = Number(row[`text_count_${index}`] || 0);
        const nonEmptyTextCount = Number(row[`nonempty_text_count_${index}`] || 0);
        if (!textCount) return;
        column.coerceEmptyText = textCount > nonEmptyTextCount;
        const defaultValue = String(column.defaultValue === null || column.defaultValue === undefined
          ? ''
          : column.defaultValue).trim();
        column.emptyTextValue = column.notNull || column.pkOrder > 0 || defaultValue === '0' ? 0 : null;
        if (!nonEmptyTextCount) {
          schema.warnings.push(
            `${table.name}.${column.name}: ${textCount} empty text value(s) in ${column.type} column; converting to ${column.emptyTextValue === null ? 'NULL' : '0'}`
          );
          return;
        }
        column.forceText = true;
        column.textMaxLength = Number(row[`nonempty_text_len_${index}`] || 0);
        schema.warnings.push(
          `${table.name}.${column.name}: ${nonEmptyTextCount} non-empty text value(s) in ${column.type} column; using text in MySQL`
        );
        if (indexedColumns.has(column.name)) {
          if (column.textMaxLength > 768) {
            fail(`${table.name}.${column.name} is indexed text longer than 768 characters; shorten it first`);
          }
          table.textKeyLengths.set(column.name, Math.max(191, column.textMaxLength));
        }
      });
    }

    for (const column of table.columns) {
      if (!indexedColumns.has(column.name) || !/TEXT|CHAR|CLOB/i.test(column.type)) continue;
      const maxRow = (await db.execute(
        `SELECT MAX(LENGTH(${sqliteQuoteId(column.name)})) AS max_len FROM ${sqliteQuoteId(table.name)}`
      )).rows[0];
      const maxLen = Number(maxRow.max_len || 0);
      if (maxLen > 768) {
        fail(`${table.name}.${column.name} is indexed text longer than 768 characters; shorten it first`);
      }
      table.textKeyLengths.set(column.name, Math.max(191, maxLen));
    }

    for (const index of table.indexes) {
      let bytes = 0;
      for (const columnName of index.columns) {
        const column = table.columns.find((candidate) => candidate.name === columnName);
        if (!column) continue;
        if (column.forceText || /TEXT|CHAR|CLOB/i.test(column.type)) {
          bytes += (table.textKeyLengths.get(columnName) || column.textMaxLength || 191) * 4;
        } else if (/INT/i.test(column.type)) {
          bytes += 8;
        } else {
          bytes += 16;
        }
      }
      if (bytes > MAX_INDEX_KEY_BYTES) {
        schema.warnings.push(`${table.name}: index ${index.name} may exceed the MySQL key limit`);
      }
    }
  }

  for (const table of schema.tables) {
    const countRow = (await db.execute(
      `SELECT COUNT(*) AS n FROM ${sqliteQuoteId(table.name)}`
    )).rows[0];
    table.sourceCount = Number(countRow.n || 0);
  }
  return schema;
}

function mixedTextColumnType(table, column, isKey) {
  const maxLength = Math.max(191, table.textKeyLengths.get(column.name) || column.textMaxLength || 0);
  if (isKey) return `VARCHAR(${maxLength})`;
  return maxLength > 1024 ? 'LONGTEXT' : `VARCHAR(${maxLength})`;
}

function mysqlColumnType(table, column) {
  const raw = column.type.toUpperCase();
  const isKey = table.textKeyLengths.has(column.name) ||
    table.pkColumns.includes(column.name) ||
    table.indexes.some((index) => index.columns.includes(column.name)) ||
    table.foreignKeys.some((fk) => fk.from === column.name);
  if (/INT/i.test(raw)) {
    return column.forceText ? mixedTextColumnType(table, column, isKey) : 'BIGINT';
  }
  if (/TEXT|CHAR|CLOB/i.test(raw)) {
    return isKey ? `VARCHAR(${table.textKeyLengths.get(column.name) || 191})` : 'LONGTEXT';
  }
  if (/BLOB/i.test(raw)) {
    if (isKey) fail(`${table.name}.${column.name}: indexed BLOB is not supported`);
    return 'LONGBLOB';
  }
  if (/REAL|FLOA|DOUB/i.test(raw)) {
    return column.forceText ? mixedTextColumnType(table, column, isKey) : 'DOUBLE';
  }
  if (/DATE|TIME/i.test(raw)) return 'DATETIME';
  if (/BOOL/i.test(raw)) {
    return column.forceText ? mixedTextColumnType(table, column, isKey) : 'TINYINT(1)';
  }
  if (/DEC|NUM/i.test(raw)) {
    return column.forceText ? mixedTextColumnType(table, column, isKey) : 'DECIMAL(30,10)';
  }
  return 'LONGTEXT';
}

function sqlStringLiteral(value) {
  return "'" + String(value).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}

function translateDefault(table, column, mysqlType) {
  if (column.defaultValue === null) return null;
  let expression = String(column.defaultValue).trim();
  if (expression.startsWith('(') && expression.endsWith(')')) {
    expression = expression.slice(1, -1).trim();
  }
  if (/^NULL$/i.test(expression)) return null;
  const isText = /TEXT|CHAR|CLOB/i.test(mysqlType);
  const textDefault = (literal) => isText ? `(${literal})` : literal;
  const timestampDefault = isText
    ? "(DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s'))"
    : '(UTC_TIMESTAMP())';
  if (/^CURRENT_(TIMESTAMP|DATE|TIME)(?:\s*\(\s*\d*\s*\))?$/i.test(expression)) {
    return timestampDefault;
  }
  if (/^strftime\s*\(\s*'%s'\s*,\s*'now'\s*\)$/i.test(expression)) {
    return '(UNIX_TIMESTAMP())';
  }
  if (/^datetime\s*\(\s*'now'\s*\)$/i.test(expression)) {
    return timestampDefault;
  }
  if (/^[-+]?\d+(?:\.\d+)?$/.test(expression)) return expression;
  if (expression.startsWith("'") && expression.endsWith("'")) return textDefault(expression);
  if (expression.startsWith('"') && expression.endsWith('"')) {
    return textDefault(sqlStringLiteral(expression.slice(1, -1)));
  }
  return null;
}

function buildColumnSql(table, column, opts) {
  const mysqlType = mysqlColumnType(table, column);
  const isAutoIncrement = table.autoIncrementColumn === column.name;
  const isPrimary = table.pkColumns.includes(column.name);
  const parts = [mysqlQuoteId(column.name), mysqlType];
  if (/^VARCHAR/i.test(mysqlType)) {
    const collation = table.caseInsensitiveColumns.has(column.name)
      ? opts.collation
      : 'utf8mb4_bin';
    parts.push('COLLATE ' + collation);
  }
  if (isAutoIncrement) {
    parts.push('NOT NULL', 'AUTO_INCREMENT');
  } else {
    if (column.notNull || isPrimary) parts.push('NOT NULL');
    const defaultSql = translateDefault(table, column, mysqlType);
    if (defaultSql !== null) parts.push('DEFAULT ' + defaultSql);
  }
  return parts.join(' ');
}

function buildTableSql(table, opts) {
  const lines = table.columns.map((column) => '  ' + buildColumnSql(table, column, opts));
  if (table.pkColumns.length) {
    lines.push('  PRIMARY KEY (' + table.pkColumns.map(mysqlQuoteId).join(', ') + ')');
  }
  table.checks.forEach((check, index) => {
    const name = mysqlQuoteId('chk_' + table.name + '_' + index);
    lines.push(`  CONSTRAINT ${name} CHECK (${check})`);
  });
  return `CREATE TABLE ${mysqlQuoteId(table.name)} (\n` + lines.join(',\n') +
    `\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${opts.collation} ROW_FORMAT=DYNAMIC;`;
}

function buildIndexSql(table, index, usedNames) {
  if (!index.columns.length) return null;
  const name = mysqlIdentifier(
    index.origin === 'u' ? 'uniq' : 'idx',
    index.origin === 'u' ? [table.name, ...index.columns] : [index.name],
    usedNames
  );
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${mysqlQuoteId(name)} ` +
    `ON ${mysqlQuoteId(table.name)} (${index.columns.map(mysqlQuoteId).join(', ')});`;
}

function normalizeReferentialAction(action) {
  const value = String(action || 'NO ACTION').toUpperCase();
  return value === 'SET DEFAULT' ? 'RESTRICT' : value;
}

function buildForeignKeys(table, schema, usedNames) {
  const groups = new Map();
  for (const fk of table.foreignKeys) {
    if (!groups.has(fk.id)) groups.set(fk.id, []);
    groups.get(fk.id).push(fk);
  }
  const statements = [];
  for (const [id, fkParts] of groups) {
    const parts = fkParts.sort((a, b) => a.seq - b.seq);
    const target = schema.byName.get(parts[0].table);
    if (!target) {
      schema.warnings.push(`${table.name}: FK ${id} references missing table ${parts[0].table}`);
      continue;
    }
    const targetColumns = parts.map((part) =>
      part.to || (target.pkColumns.length === 1 ? target.pkColumns[0] : null)
    );
    if (targetColumns.some((column) => !column)) {
      schema.warnings.push(`${table.name}: FK ${id} has no resolvable target column`);
      continue;
    }
    const typeMismatch = parts.some((part, index) => {
      const sourceColumn = table.columns.find((column) => column.name === part.from);
      const targetColumn = target.columns.find((column) => column.name === targetColumns[index]);
      if (!sourceColumn || !targetColumn) return false;
      return mysqlColumnType(table, sourceColumn) !== mysqlColumnType(target, targetColumn);
    });
    if (typeMismatch) {
      schema.warnings.push(
        `${table.name}: FK ${id} skipped because a referenced column changed between numeric and text types`
      );
      continue;
    }
    const constraint = mysqlIdentifier(
      'fk', [table.name, target.name, ...parts.map((part) => part.from)], usedNames
    );
    statements.push(
      `ALTER TABLE ${mysqlQuoteId(table.name)} ADD CONSTRAINT ${mysqlQuoteId(constraint)} ` +
      `FOREIGN KEY (${parts.map((part) => mysqlQuoteId(part.from)).join(', ')}) ` +
      `REFERENCES ${mysqlQuoteId(target.name)} (${targetColumns.map(mysqlQuoteId).join(', ')}) ` +
      `ON UPDATE ${normalizeReferentialAction(parts[0].onUpdate)} ` +
      `ON DELETE ${normalizeReferentialAction(parts[0].onDelete)};`
    );
  }
  return statements;
}

function buildSchemaStatements(schema, opts) {
  const tableStatements = schema.tables.map((table) => buildTableSql(table, opts));
  const indexStatements = [];
  const foreignKeyStatements = [];
  const usedConstraintNames = new Set();
  for (const table of schema.tables) {
    const usedIndexNames = new Set();
    for (const index of table.indexes) {
      const sql = buildIndexSql(table, index, usedIndexNames);
      if (sql) indexStatements.push(sql);
    }
    if (!opts.skipForeignKeys) {
      foreignKeyStatements.push(...buildForeignKeys(table, schema, usedConstraintNames));
    }
  }
  return { tableStatements, indexStatements, foreignKeyStatements };
}

function writeSchemaFile(file, statements) {
  const absolute = path.resolve(file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const lines = [
    '-- Generated from SQLite by scripts/migrate-sqlite-to-mysql.js',
    'SET NAMES utf8mb4;',
    'SET FOREIGN_KEY_CHECKS=0;',
    '',
    ...statements.tableStatements,
    '',
    ...statements.indexStatements,
    '',
    ...statements.foreignKeyStatements,
    '',
    'SET FOREIGN_KEY_CHECKS=1;',
    ''
  ];
  fs.writeFileSync(absolute, lines.join('\n'), 'utf8');
  console.log(`Wrote MySQL schema: ${absolute}`);
}

function buildMysqlConfig(opts) {
  const config = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: opts.database || process.env.MYSQL_DATABASE || '',
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: true,
    connectTimeout: Number(process.env.MYSQL_CONNECT_TIMEOUT || 15000)
  };
  if (!Number.isInteger(config.port) || config.port <= 0) config.port = 3306;

  if (process.env.MYSQL_URL) {
    const url = new URL(process.env.MYSQL_URL);
    if (!/^mysql:$/i.test(url.protocol)) fail('MYSQL_URL must start with mysql://');
    config.host = url.hostname || config.host;
    config.port = url.port ? Number(url.port) : config.port;
    config.user = decodeURIComponent(url.username || config.user);
    config.password = decodeURIComponent(url.password || config.password);
    config.database = decodeURIComponent(url.pathname.replace(/^\//, '') || config.database);
  }
  if (!config.database) fail('Set MYSQL_DATABASE or pass --database');

  if (parseBoolean(process.env.MYSQL_SSL, false)) {
    config.ssl = {
      rejectUnauthorized: parseBoolean(process.env.MYSQL_SSL_REJECT_UNAUTHORIZED, true)
    };
    if (process.env.MYSQL_SSL_CA) {
      config.ssl.ca = fs.readFileSync(path.resolve(process.env.MYSQL_SSL_CA), 'utf8');
    }
  }
  return config;
}

async function connectMysql(opts) {
  let mysql;
  try {
    mysql = require('mysql2/promise');
  } catch (error) {
    if (error && error.code === 'MODULE_NOT_FOUND') fail('mysql2 is not installed. Run: npm install mysql2');
    throw error;
  }
  const config = buildMysqlConfig(opts);
  let connection;
  try {
    connection = await mysql.createConnection(config);
  } catch (error) {
    if (error && error.code === 'ER_BAD_DB_ERROR' && opts.createDatabase) {
      const adminConfig = { ...config };
      delete adminConfig.database;
      const admin = await mysql.createConnection(adminConfig);
      try {
        await admin.query(
          `CREATE DATABASE IF NOT EXISTS ${mysqlQuoteId(config.database)} ` +
          `CHARACTER SET utf8mb4 COLLATE ${opts.collation}`
        );
      } finally {
        await admin.end();
      }
      connection = await mysql.createConnection(config);
    } else {
      throw error;
    }
  }
  await connection.query('SET NAMES utf8mb4');
  await connection.query("SET time_zone = '+00:00'");
  await connection.query(
    "SET SESSION sql_mode = IF(FIND_IN_SET('NO_AUTO_VALUE_ON_ZERO', @@SESSION.sql_mode) > 0, " +
    "@@SESSION.sql_mode, CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_AUTO_VALUE_ON_ZERO'))"
  );
  console.log(`Connected to MySQL ${config.host}:${config.port}/${config.database}`);
  return { connection, mysql, config };
}

async function listTargetTables(connection, database) {
  const [rows] = await connection.query(
    'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
    [database]
  );
  return new Set(rows.map((row) => String(row.name)));
}

async function targetRowCount(connection, table) {
  const [rows] = await connection.query(`SELECT COUNT(*) AS n FROM ${mysqlQuoteId(table)}`);
  return Number(rows[0].n || 0);
}

async function dropSourceTables(connection, schema) {
  await connection.query('SET FOREIGN_KEY_CHECKS=0');
  for (const table of [...schema.tables].reverse()) {
    await connection.query(`DROP TABLE IF EXISTS ${mysqlQuoteId(table.name)}`);
    console.log(`Dropped ${table.name}`);
  }
}

async function createTables(connection, schema, opts) {
  await connection.query('SET FOREIGN_KEY_CHECKS=0');
  for (const table of schema.tables) {
    await connection.query(buildTableSql(table, opts));
    console.log(`Created ${table.name}`);
  }
}

async function truncateTables(connection, schema) {
  await connection.query('SET FOREIGN_KEY_CHECKS=0');
  for (const table of [...schema.tables].reverse()) {
    await connection.query(`TRUNCATE TABLE ${mysqlQuoteId(table.name)}`);
    console.log(`Truncated ${table.name}`);
  }
}

function normalizeValue(value, column) {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ');
  if (column && column.coerceEmptyText && typeof value === 'string' && value.trim() === '') {
    return column.emptyTextValue === undefined ? null : column.emptyTextValue;
  }
  if (column && /DATE|TIME/i.test(String(column.type || '')) && typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d{4}-\d{2}-\d{2}T/i.test(text)) {
      const parsed = new Date(text);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString().slice(0, 23).replace('T', ' ');
      }
      return text.replace('T', ' ').replace(/Z$/i, '');
    }
    return text;
  }
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function* iterateSourceRows(db, table, pageSize) {
  if (/WITHOUT\s+ROWID/i.test(table.ddl || '')) {
    yield (await db.execute(`SELECT * FROM ${sqliteQuoteId(table.name)}`)).rows;
    return;
  }
  let lastRowid = null;
  while (true) {
    const args = [];
    let sql;
    if (lastRowid === null) {
      sql = `SELECT rowid AS "__migration_rowid", * FROM ${sqliteQuoteId(table.name)} ` +
        'ORDER BY rowid LIMIT ?';
      args.push(pageSize);
    } else {
      sql = `SELECT rowid AS "__migration_rowid", * FROM ${sqliteQuoteId(table.name)} ` +
        'WHERE rowid > ? ORDER BY rowid LIMIT ?';
      args.push(lastRowid, pageSize);
    }
    const page = (await db.execute({ sql, args })).rows;
    if (!page.length) break;
    lastRowid = page[page.length - 1].__migration_rowid;
    yield page.map((row) => {
      const copy = { ...row };
      delete copy.__migration_rowid;
      return copy;
    });
  }
}

async function insertRows(connection, table, columns, rows) {
  if (!rows.length) return;
  const columnSql = columns.map(mysqlQuoteId).join(', ');
  const rowSql = '(' + columns.map(() => '?').join(', ') + ')';
  const sql = `INSERT INTO ${mysqlQuoteId(table.name)} (${columnSql}) VALUES ` +
    rows.map(() => rowSql).join(', ');
  await connection.query(sql, rows.flat());
}

async function copyTable(connection, db, table, opts) {
  if (!table.sourceCount) {
    console.log(`${table.name}: 0 rows`);
    return 0;
  }
  const columnDefs = table.columns;
  const columns = columnDefs.map((column) => column.name);
  const maxRowsByParams = Math.max(1, Math.floor(MAX_BOUND_PARAMS / Math.max(1, columns.length)));
  const batchSize = Math.max(1, Math.min(opts.batchSize, maxRowsByParams));
  let batch = [];
  let batchBytes = 0;
  let copied = 0;

  const flush = async () => {
    if (!batch.length) return;
    try {
      await insertRows(connection, table, columns, batch);
    } catch (error) {
      fail(`Insert failed for ${table.name} after ${copied} rows: ${error.message}`);
    }
    copied += batch.length;
    batch = [];
    batchBytes = 0;
  };

  for await (const page of iterateSourceRows(db, table, opts.pageSize)) {
    for (const row of page) {
      const values = columnDefs.map((column) => normalizeValue(row[column.name], column));
      batch.push(values);
      batchBytes += JSON.stringify(values).length;
      if (batch.length >= batchSize || batchBytes >= MAX_BATCH_BYTES) await flush();
    }
  }
  await flush();

  if (copied !== table.sourceCount) {
    fail(`${table.name} changed while copying: source=${table.sourceCount}, copied=${copied}. Stop the game server and retry.`);
  }
  console.log(`${table.name}: ${copied} rows`);
  return copied;
}

async function copyAllData(connection, db, schema, opts) {
  await connection.query('SET FOREIGN_KEY_CHECKS=0');
  await connection.beginTransaction();
  try {
    for (const table of schema.tables) await copyTable(connection, db, table, opts);
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch {}
    throw error;
  }
}

async function createIndexes(connection, schema) {
  for (const table of schema.tables) {
    const usedNames = new Set();
    for (const index of table.indexes) {
      const sql = buildIndexSql(table, index, usedNames);
      if (!sql) continue;
      try {
        await connection.query(sql);
      } catch (error) {
        fail(`Failed to create index on ${table.name}: ${error.message}`);
      }
    }
  }
  console.log('Indexes created');
}

async function createForeignKeys(connection, schema, opts) {
  if (opts.skipForeignKeys) {
    console.log('Skipped foreign keys (--skip-foreign-keys)');
    return;
  }
  await connection.query('SET FOREIGN_KEY_CHECKS=1');
  const usedNames = new Set();
  let skipped = 0;
  for (const table of schema.tables) {
    for (const sql of buildForeignKeys(table, schema, usedNames)) {
      try {
        await connection.query(sql);
      } catch (error) {
        if (!opts.strictForeignKeys && error && (
          error.code === 'ER_NO_REFERENCED_ROW_2' || error.errno === 1452
        )) {
          skipped++;
          schema.warnings.push(`${table.name}: skipped foreign key because source data has orphaned rows`);
          console.warn(`Skipped orphaned foreign key on ${table.name}: ${error.message}`);
          continue;
        }
        fail(
          `Failed to create foreign key on ${table.name}: ${error.message}\n` +
          'Imported rows probably contain orphaned references. Fix the data or use --skip-foreign-keys.'
        );
      }
    }
  }
  console.log(`Foreign keys created${skipped ? ` (${skipped} skipped due to orphaned source rows)` : ''}`);
}

async function verifyCounts(connection, schema) {
  const mismatches = [];
  for (const table of schema.tables) {
    const actual = await targetRowCount(connection, table.name);
    if (actual !== table.sourceCount) {
      mismatches.push(`${table.name}: SQLite=${table.sourceCount}, MySQL=${actual}`);
    }
  }
  if (mismatches.length) fail('Row-count verification failed:\n  ' + mismatches.join('\n  '));
  console.log(`Verified row counts for ${schema.tables.length} tables`);
}

function printSourceSummary(schema) {
  const totalRows = schema.tables.reduce((sum, table) => sum + table.sourceCount, 0);
  const totalIndexes = schema.tables.reduce((sum, table) => sum + table.indexes.length, 0);
  const totalForeignKeys = schema.tables.reduce((sum, table) => sum + table.foreignKeys.length, 0);
  console.log(
    `Source: ${schema.tables.length} tables, ${totalRows} rows, ` +
    `${totalIndexes} indexes, ${totalForeignKeys} foreign-key columns`
  );
  if (schema.warnings.length) {
    console.log('Warnings:');
    for (const warning of schema.warnings) console.log(`  - ${warning}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const source = sourceUrl(opts.source);
  console.log(`Reading SQLite: ${opts.source}`);
  const db = createClient({
    url: source,
    authToken: /^file:/i.test(source) ? undefined : process.env.TURSO_AUTH_TOKEN
  });
  let connection;

  try {
    await db.execute('SELECT 1');
    const schema = await loadSchema(db);
    const statements = buildSchemaStatements(schema, opts);
    printSourceSummary(schema);

    if (opts.schemaOut) writeSchemaFile(opts.schemaOut, statements);
    if (opts.printSchema) {
      console.log('\n' + [
        ...statements.tableStatements,
        ...statements.indexStatements,
        ...statements.foreignKeyStatements
      ].join('\n'));
    }
    if (opts.dryRun) {
      console.log('Dry run complete; no MySQL connection was made.');
      return;
    }

    console.log('Make sure the game server is stopped before copying data.');
    const target = await connectMysql(opts);
    connection = target.connection;
    const existingTables = await listTargetTables(connection, target.config.database);
    const sourceTables = new Set(schema.tables.map((table) => table.name));

    if (opts.dataOnly) {
      const missing = schema.tables.filter((table) => !existingTables.has(table.name));
      if (missing.length) {
        fail('Target schema is missing tables: ' + missing.map((table) => table.name).join(', '));
      }
      if (!opts.truncate) {
        for (const table of schema.tables) {
          const count = await targetRowCount(connection, table.name);
          if (count > 0) {
            fail(`Target table ${table.name} has ${count} rows. Use --data-only --truncate.`);
          }
        }
      }
    } else {
      const existing = [...sourceTables].filter((name) => existingTables.has(name));
      if (existing.length && !opts.recreate) {
        fail('Target tables already exist: ' + existing.join(', ') + '. Use --recreate.');
      }
      if (opts.recreate) await dropSourceTables(connection, schema);
      await createTables(connection, schema, opts);
    }

    if (!opts.schemaOnly) {
      if (opts.dataOnly && opts.truncate) await truncateTables(connection, schema);
      await copyAllData(connection, db, schema, opts);
      if (opts.verify) await verifyCounts(connection, schema);
      if (!opts.dataOnly) {
        await createIndexes(connection, schema);
        await createForeignKeys(connection, schema, opts);
      }
    } else {
      await createIndexes(connection, schema);
      await createForeignKeys(connection, schema, opts);
      console.log('Schema-only migration complete');
    }
    console.log('Migration complete');
  } finally {
    if (connection) {
      try { await connection.query('SET FOREIGN_KEY_CHECKS=1'); } catch {}
      try { await connection.end(); } catch {}
    }
    if (typeof db.close === 'function') {
      try { db.close(); } catch {}
    }
  }
}

main().catch((error) => {
  console.error('\nMigration failed:');
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
