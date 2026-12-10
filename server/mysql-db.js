'use strict';

const fs = require('fs');
const mysql = require('mysql2/promise');

const MYSQL_RESERVED_IDENTIFIERS = new Set(['key', 'read', 'rank', 'sql']);
const TEXT_DEFAULT_TYPES = 'TINYTEXT|TEXT|MEDIUMTEXT|LONGTEXT|TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB|JSON';
const SQLITE_MASTER_REPLACEMENT = "(SELECT TABLE_NAME AS name, 'table' AS type, TABLE_NAME AS tbl_name, NULL AS sql, 0 AS rootpage FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE') AS sqlite_master";

let pool = null;
let dbInstance = null;

function parseBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return /^(1|true|yes|on)$/i.test(String(value));
}

// Traffic to these hosts never leaves the machine, so there is no network path an
// attacker could sit on (the RSA public key exchange is only interceptable on the wire).
function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (value === 'localhost' || value === '::1' || value === '0.0.0.0') return true;
  return /^127\./.test(value);
}

function castNumericIdFields(field, next) {
  if (!field || !/(^|_)id$/i.test(String(field.name || ''))) return next();
  if (!['VAR_STRING', 'STRING', 'BLOB'].includes(field.type)) return next();
  const value = field.string();
  if (value === null) return null;
  if (/^-?(?:0|[1-9]\d*)$/.test(value)) {
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric)) return numeric;
  }
  return value;
}

function buildConfig() {
  const config = {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || '',
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: true,
    typeCast: castNumericIdFields,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: true,
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 10),
    queueLimit: 0,
    connectTimeout: Number(process.env.MYSQL_CONNECT_TIMEOUT || 15000),
    enableKeepAlive: true
  };

  if (!Number.isInteger(config.port) || config.port <= 0) config.port = 3306;
  if (!Number.isInteger(config.connectionLimit) || config.connectionLimit <= 0) config.connectionLimit = 10;

  if (process.env.MYSQL_URL) {
    const url = new URL(process.env.MYSQL_URL);
    if (!/^mysql:$/i.test(url.protocol)) {
      throw new Error('MYSQL_URL must start with mysql://');
    }
    config.host = url.hostname || config.host;
    config.port = url.port ? Number(url.port) : config.port;
    config.user = decodeURIComponent(url.username || config.user);
    config.password = decodeURIComponent(url.password || config.password);
    config.database = decodeURIComponent(url.pathname.replace(/^\//, '') || config.database);
  }

  if (!config.database) {
    throw new Error('Set MYSQL_DATABASE or MYSQL_URL before starting with DB_DRIVER=mysql');
  }

  // Unix socket: no TCP at all, so it is both faster and immune to the plaintext
  // password-key exchange mysql2 blocks (it treats socketPath as a secure channel).
  const socketPath = String(process.env.MYSQL_SOCKET_PATH || '').trim();
  if (socketPath) config.socketPath = socketPath;

  if (parseBoolean(process.env.MYSQL_SSL, false)) {
    config.ssl = {
      rejectUnauthorized: parseBoolean(process.env.MYSQL_SSL_REJECT_UNAUTHORIZED, true)
    };
    if (process.env.MYSQL_SSL_CA) {
      config.ssl.ca = fs.readFileSync(process.env.MYSQL_SSL_CA, 'utf8');
    }
  }

  // MySQL 8 defaults accounts to caching_sha2_password, which needs the server's RSA
  // public key to send the password over a plaintext connection. mysql2 refuses to
  // fetch that key over TCP unless TLS, a unix socket, a pinned key, or an explicit
  // opt-in is used (anyone on the network path could otherwise substitute a key and
  // recover the password).
  const pinnedKeyPath = String(process.env.MYSQL_SERVER_PUBLIC_KEY || '').trim();
  if (pinnedKeyPath) {
    config.serverPublicKey = fs.readFileSync(pinnedKeyPath, 'utf8');
  }

  const retrievalSetting = String(process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL || '').trim();
  if (retrievalSetting) {
    config.allowPublicKeyRetrieval = parseBoolean(retrievalSetting, false);
  } else if (!config.ssl && !config.socketPath && !config.serverPublicKey && isLoopbackHost(config.host)) {
    // Loopback only: nothing on the wire to intercept, so allow the key fetch instead
    // of failing to start. Set MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=false to opt out.
    config.allowPublicKeyRetrieval = true;
  }

  if (!config.ssl && !config.socketPath && !config.serverPublicKey && !config.allowPublicKeyRetrieval) {
    console.warn(
      `[mysql] Plaintext connection to ${config.host} without a pinned RSA key. ` +
      'If the account uses caching_sha2_password, set MYSQL_SSL=true, MYSQL_SOCKET_PATH, ' +
      'MYSQL_SERVER_PUBLIC_KEY, or MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true.'
    );
  }

  return config;
}

function readQuoted(sql, start) {
  const quote = sql[start];
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === '\\' && quote !== '`') {
      i += 2;
      continue;
    }
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i;
    }
    i++;
  }
  return sql.length - 1;
}

function convertDoubleQuotedIdentifiers(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch !== '"') {
      if (ch === "'" || ch === '`') {
        const end = readQuoted(sql, i);
        out += sql.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    const end = readQuoted(sql, i);
    const raw = sql.slice(i + 1, end).replace(/""/g, '"');
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) {
      out += '`' + raw + '`';
    } else {
      out += sql.slice(i, end + 1);
    }
    i = end + 1;
  }
  return out;
}

function translateDateFunctions(sql) {
  let out = sql.replace(/strftime\s*\(\s*'%s'\s*,\s*'now'\s*\)/gi, 'UNIX_TIMESTAMP()');
  out = out.replace(
    /datetime\s*\(\s*'now'\s*,\s*'([+-]?\d+)\s+(second|minute|hour|day|week|month|year)s?'\s*\)/gi,
    (_match, amountText, unitText) => {
      const amount = Number(amountText);
      if (!Number.isFinite(amount) || amount === 0) return 'UTC_TIMESTAMP()';
      const fn = amount < 0 ? 'DATE_SUB' : 'DATE_ADD';
      return `${fn}(UTC_TIMESTAMP(), INTERVAL ${Math.abs(amount)} ${String(unitText).toUpperCase()})`;
    }
  );
  out = out.replace(/datetime\s*\(\s*'now'\s*\)/gi, 'UTC_TIMESTAMP()');
  out = out.replace(/date\s*\(\s*'now'\s*\)/gi, 'UTC_DATE()');
  out = out.replace(/time\s*\(\s*'now'\s*\)/gi, 'UTC_TIME()');
  out = out.replace(/\brandom\s*\(\s*\)/gi, 'RAND()');
  out = out.replace(/\blast_insert_rowid\s*\(\s*\)/gi, 'LAST_INSERT_ID()');
  return out;
}

function findNextFunctionCall(sql, functionName, fromIndex = 0) {
  const target = functionName.toLowerCase();
  let i = fromIndex;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = readQuoted(sql, i) + 1;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) {
      i++;
      continue;
    }

    let end = i + 1;
    while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end++;
    if (sql.slice(i, end).toLowerCase() !== target) {
      i = end;
      continue;
    }

    let open = end;
    while (open < sql.length && /\s/.test(sql[open])) open++;
    if (sql[open] !== '(') {
      i = end;
      continue;
    }

    let depth = 0;
    let close = -1;
    for (let j = open; j < sql.length; j++) {
      const c = sql[j];
      if (c === "'" || c === '"' || c === '`') {
        j = readQuoted(sql, j);
        continue;
      }
      if (c === '(') depth++;
      if (c === ')') {
        depth--;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close === -1) return null;
    return { start: i, end: close + 1, open, close };
  }
  return null;
}

function splitTopLevelArgs(expression) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = readQuoted(expression, i);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(expression.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}

function translateJsonExtract(sql) {
  let out = sql;
  let searchFrom = 0;
  while (true) {
    const call = findNextFunctionCall(out, 'json_extract', searchFrom);
    if (!call) break;
    const args = splitTopLevelArgs(out.slice(call.open + 1, call.close)).map((part) => part.trim());
    if (args.length !== 2 || !args[0] || !args[1]) {
      searchFrom = call.end;
      continue;
    }

    const source = args[0];
    const path = args[1];
    const isLiteralPath = /^'(?:''|[^'])*'$/.test(path) || /^"(?:""|[^"])*"$/.test(path);
    const replacement = isLiteralPath
      ? `(CASE JSON_TYPE(JSON_EXTRACT(${source}, ${path})) WHEN 'BOOLEAN' THEN IF(JSON_EXTRACT(${source}, ${path}), 1, 0) WHEN 'NULL' THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(${source}, ${path})) END)`
      : `JSON_UNQUOTE(JSON_EXTRACT(${source}, ${path}))`;

    out = out.slice(0, call.start) + replacement + out.slice(call.end);
    searchFrom = call.start + replacement.length;
  }
  return out;
}

function translateScalarMinMax(sql) {
  let out = sql;
  let searchFrom = 0;

  while (true) {
    const maxCall = findNextFunctionCall(out, 'max', searchFrom);
    const minCall = findNextFunctionCall(out, 'min', searchFrom);
    if (!maxCall && !minCall) break;

    const call = maxCall && (!minCall || maxCall.start <= minCall.start) ? maxCall : minCall;
    const functionName = call === maxCall ? 'max' : 'min';
    const args = splitTopLevelArgs(out.slice(call.open + 1, call.close));

    if (args.length < 2) {
      searchFrom = call.end;
      continue;
    }

    const replacement = (functionName === 'max' ? 'GREATEST' : 'LEAST') +
      `(${out.slice(call.open + 1, call.close)})`;
    out = out.slice(0, call.start) + replacement + out.slice(call.end);
    searchFrom = call.start + replacement.length;
  }

  return out;
}

function translateUpserts(sql) {
  let out = sql.replace(/\bINSERT\s+OR\s+IGNORE\b/gi, 'INSERT IGNORE');
  out = out.replace(/\bINSERT\s+OR\s+REPLACE\b/gi, 'REPLACE');

  const hadDoNothing = /\s+ON\s+CONFLICT(?:\s*\([^)]*\))?\s+DO\s+NOTHING\b/i.test(out);
  if (hadDoNothing) {
    out = out.replace(/\s+ON\s+CONFLICT(?:\s*\([^)]*\))?\s+DO\s+NOTHING\b/gi, '');
    out = out.replace(/^(\s*)INSERT\s+INTO\b/i, '$1INSERT IGNORE INTO');
  }

  out = out.replace(
    /\s+ON\s+CONFLICT(?:\s*\([^)]*\))?\s+DO\s+UPDATE\s+SET\s+/gi,
    ' ON DUPLICATE KEY UPDATE '
  );
  out = out.replace(/\bexcluded\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/gi, 'VALUES($1)');
  return out;
}

function translateAutoincrement(sql) {
  return sql
    .replace(/\b(?:INTEGER|INT)\s+PRIMARY\s+KEY\s+AUTOINCREMENT\b/gi, 'BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY')
    .replace(/\bAUTOINCREMENT\b/gi, 'AUTO_INCREMENT');
}

function translateCastTypes(sql) {
  let out = sql;
  out = out.replace(/\bCAST\s*\(([\s\S]*?)\s+AS\s+INTEGER\s*\)/gi, 'CAST($1 AS SIGNED)');
  out = out.replace(/\bCAST\s*\(([\s\S]*?)\s+AS\s+INT\s*\)/gi, 'CAST($1 AS SIGNED)');
  out = out.replace(/\bCAST\s*\(([\s\S]*?)\s+AS\s+REAL\s*\)/gi, 'CAST($1 AS DECIMAL(30,10))');
  out = out.replace(/\bCAST\s*\(([\s\S]*?)\s+AS\s+(?:BOOLEAN|BOOL)\s*\)/gi, 'CAST($1 AS SIGNED)');
  out = out.replace(/\bCAST\s*\(([\s\S]*?)\s+AS\s+(?:TEXT|STRING)\s*\)/gi, 'CAST($1 AS CHAR)');
  return out;
}

function parenthesizeTextDefaults(sql) {
  const pattern = new RegExp(
    `\\b(${TEXT_DEFAULT_TYPES})\\b((?:(?:'(?:''|[^'])*')|[^,'])*?)\\bDEFAULT\\s+('(?:''|[^'])*'|[-+]?\\d+(?:\\.\\d+)?|CURRENT_TIMESTAMP(?:\\s*\\(\\s*\\d*\\s*\\))?|TRUE|FALSE)`,
    'gi'
  );
  return sql.replace(pattern, '$1$2DEFAULT ($3)');
}

function replaceUnquotedWord(sql, word, replacement) {
  const target = word.toLowerCase();
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = readQuoted(sql, i);
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) {
      out += ch;
      i++;
      continue;
    }

    let end = i + 1;
    while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end++;
    const token = sql.slice(i, end);
    out += token.toLowerCase() === target ? replacement : token;
    i = end;
  }
  return out;
}

function quoteMysqlReservedIdentifiers(sql) {
  let out = '';
  let i = 0;
  let lastWord = null;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = readQuoted(sql, i);
      out += sql.slice(i, end + 1);
      lastWord = null;
      i = end + 1;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch)) {
      out += ch;
      if (!/\s/.test(ch)) lastWord = null;
      i++;
      continue;
    }

    let end = i + 1;
    while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) end++;
    const token = sql.slice(i, end);
    const lower = token.toLowerCase();
    let quote = MYSQL_RESERVED_IDENTIFIERS.has(lower);

    if (lower === 'key' && ['primary', 'foreign', 'unique', 'duplicate'].includes(lastWord)) {
      quote = false;
    }
    if (lower === 'rank') {
      let next = end;
      while (next < sql.length && /\s/.test(sql[next])) next++;
      if (sql[next] === '(') quote = false;
    }

    out += quote ? '`' + token + '`' : token;
    lastWord = lower;
    i = end;
  }
  return out;
}

function translateSql(sql) {
  let out = String(sql).trim().replace(/;\s*$/, '');
  out = convertDoubleQuotedIdentifiers(out);
  out = translateDateFunctions(out);
  out = translateJsonExtract(out);
  out = translateScalarMinMax(out);
  out = translateCastTypes(out);
  out = translateUpserts(out);
  out = translateAutoincrement(out);

  const isCreateIndex = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(out);
  if (isCreateIndex) {
    out = out.replace(/\bIF\s+NOT\s+EXISTS\s+/i, '');
  }

  out = out.replace(/\bCOLLATE\s+NOCASE\b/gi, 'COLLATE utf8mb4_unicode_ci');
  if (isCreateIndex) {
    out = out.replace(/\s+COLLATE\s+utf8mb4_[A-Za-z0-9_]+/gi, '');
  }

  out = parenthesizeTextDefaults(out);
  out = replaceUnquotedWord(out, 'sqlite_master', SQLITE_MASTER_REPLACEMENT);
  out = quoteMysqlReservedIdentifiers(out);

  if (/\bRETURNING\b/i.test(out)) {
    throw new Error('MySQL does not support SQLite RETURNING clauses. Use rowsAffected plus a SELECT.');
  }
  return out;
}

function parsePragma(sql) {
  const text = String(sql).trim().replace(/;\s*$/, '');
  let match = text.match(/^PRAGMA\s+(table_info|table_xinfo)\s*\(\s*(.+?)\s*\)$/i);
  if (!match) match = text.match(/^PRAGMA\s+(table_info|table_xinfo)\s*=\s*(\S+)$/i);
  if (match) {
    const table = match[2].trim().replace(/^["'`\[]|["'`\]]$/g, '');
    return { type: 'table_info', table };
  }
  if (/^PRAGMA\s+(?:foreign_keys|journal_mode|busy_timeout|wal_autocheckpoint|synchronous|temp_store)\b/i.test(text)) {
    return { type: 'noop' };
  }
  return null;
}

function emptyResult() {
  return {
    rows: [],
    columns: [],
    columnTypes: [],
    rowsAffected: 0,
    lastInsertRowid: 0n,
    changes: 0
  };
}

function plainRows(rows) {
  return rows.map((row) => {
    const copy = {};
    for (const key of Object.keys(row)) copy[key] = row[key];
    return copy;
  });
}

function normalizeArgs(args) {
  return (args || []).map((value) => {
    if (value === undefined) return null;
    if (typeof value === 'bigint') return value.toString();
    return value;
  });
}

async function execute(input) {
  const sourceSql = typeof input === 'string' ? input : input && input.sql;
  const sourceArgs = typeof input === 'string' ? [] : (input && input.args) || [];
  if (!sourceSql || typeof sourceSql !== 'string') {
    throw new Error('db.execute requires a SQL string');
  }

  const pragma = parsePragma(sourceSql);
  if (pragma && pragma.type === 'noop') return emptyResult();
  if (pragma && pragma.type === 'table_info') {
    const [rows, fields] = await pool.query(
      "SELECT ORDINAL_POSITION - 1 AS cid, COLUMN_NAME AS name, COLUMN_TYPE AS type, " +
      "CASE WHEN IS_NULLABLE = 'NO' THEN 1 ELSE 0 END AS `notnull`, " +
      "COLUMN_DEFAULT AS dflt_value, CASE WHEN COLUMN_KEY = 'PRI' THEN 1 ELSE 0 END AS pk " +
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ' +
      'ORDER BY ORDINAL_POSITION',
      [pragma.table]
    );
    return {
      rows: plainRows(rows),
      columns: fields.map((field) => field.name),
      columnTypes: [],
      rowsAffected: 0,
      lastInsertRowid: 0n,
      changes: 0
    };
  }

  const indexIfNotExists = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\b/i.test(sourceSql);
  const translatedSql = translateSql(sourceSql);
  const args = normalizeArgs(sourceArgs);

  let result;
  let fields;
  try {
    [result, fields] = await pool.query(translatedSql, args);
  } catch (error) {
    if (indexIfNotExists && error && error.code === 'ER_DUP_KEYNAME') return emptyResult();
    throw error;
  }

  if (Array.isArray(result)) {
    return {
      rows: plainRows(result),
      columns: (fields || []).map((field) => field.name),
      columnTypes: [],
      rowsAffected: 0,
      lastInsertRowid: 0n,
      changes: 0
    };
  }

  const affected = Number(result.affectedRows || 0);
  return {
    rows: [],
    columns: [],
    columnTypes: [],
    rowsAffected: affected,
    lastInsertRowid: BigInt(result.insertId || 0),
    changes: affected
  };
}

async function getMysqlDb() {
  if (dbInstance) return dbInstance;
  const config = buildConfig();
  pool = mysql.createPool(config);

  pool.on('connection', (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
      if (error) console.warn('[mysql] Could not set UTC timezone:', error.message);
    });
    connection.query(
      "SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ONLY_FULL_GROUP_BY,', ','))",
      (error) => {
        if (error) console.warn('[mysql] Could not relax ONLY_FULL_GROUP_BY:', error.message);
      }
    );
  });

  let version = '';
  try {
    const [rows] = await pool.query('SELECT VERSION() AS version');
    version = rows[0] ? rows[0].version : '';
    const target = config.socketPath ? `socket ${config.socketPath}` : `${config.host}:${config.port}`;
    console.log(`Connected to MySQL ${target}/${config.database}` + (version ? ` (${version})` : ''));
  } catch (error) {
    await pool.end().catch(() => {});
    pool = null;
    throw error;
  }

  dbInstance = {
    driver: 'mysql',
    execute,
    async close() {
      if (pool) await pool.end();
      pool = null;
      dbInstance = null;
    }
  };
  return dbInstance;
}

module.exports = {
  getMysqlDb,
  buildConfig,
  translateSql
};
