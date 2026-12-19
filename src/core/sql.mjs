/**
 * Deterministic PostgreSQL DDL lexer & migration diff analyzer.
 * Supports comments, nested block comments, single-quoted strings,
 * double-quoted case-sensitive identifiers, schema-qualified names,
 * dollar-quoted literals, multi-statement files, and multi-action ALTER TABLE.
 * Unsupported/dynamic SQL explicitly produces coverageGaps instead of silent pass.
 */

export function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = sql.length;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k += 1) {
      if (sql[i] === "\n") {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  while (i < n) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      advance(1);
      continue;
    }

    // Line comment --
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") advance(1);
      continue;
    }

    // Nested block comment /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      advance(2);
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          advance(2);
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          advance(2);
        } else {
          advance(1);
        }
      }
      if (depth > 0) {
        tokens.push({ type: "error", value: "UNTERMINATED_BLOCK_COMMENT", line, col });
      }
      continue;
    }

    // Dollar-quoted string $tag$...$tag$
    if (ch === "$") {
      const match = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (match) {
        const startLine = line;
        const startCol = col;
        const tag = match[0];
        advance(tag.length);
        const endIdx = sql.indexOf(tag, i);
        if (endIdx === -1) {
          tokens.push({ type: "error", value: "UNTERMINATED_DOLLAR_QUOTE", line: startLine, col: startCol });
          break;
        }
        const body = sql.slice(i, endIdx);
        advance(endIdx - i + tag.length);
        tokens.push({ type: "dollar_string", value: body, rawTag: tag, line: startLine, col: startCol });
        continue;
      }
    }

    // Single-quoted string
    if (ch === "'") {
      const startLine = line;
      const startCol = col;
      advance(1);
      let val = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          val += "'";
          advance(2);
        } else if (sql[i] === "'") {
          advance(1);
          closed = true;
          break;
        } else {
          val += sql[i];
          advance(1);
        }
      }
      if (!closed) {
        tokens.push({ type: "error", value: "UNTERMINATED_STRING", line: startLine, col: startCol });
      } else {
        tokens.push({ type: "string", value: val, line: startLine, col: startCol });
      }
      continue;
    }

    // Double-quoted identifier (PostgreSQL preserves exact case!)
    if (ch === '"') {
      const startLine = line;
      const startCol = col;
      advance(1);
      let val = "";
      let closed = false;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          val += '"';
          advance(2);
        } else if (sql[i] === '"') {
          advance(1);
          closed = true;
          break;
        } else {
          val += sql[i];
          advance(1);
        }
      }
      if (!closed) {
        tokens.push({ type: "error", value: "UNTERMINATED_IDENTIFIER", line: startLine, col: startCol });
      } else {
        tokens.push({ type: "ident", value: val, quoted: true, line: startLine, col: startCol });
      }
      continue;
    }

    // Punctuation
    if ("(),;.".includes(ch)) {
      tokens.push({ type: "punct", value: ch, line, col });
      advance(1);
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      let val = "";
      while (i < n && /[0-9.]/.test(sql[i])) {
        val += sql[i];
        advance(1);
      }
      tokens.push({ type: "number", value: val, line: startLine, col: startCol });
      continue;
    }

    // Unquoted identifier / keyword (PostgreSQL folds to lowercase)
    if (/[A-Za-z_]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      let val = "";
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) {
        val += sql[i];
        advance(1);
      }
      tokens.push({ type: "word", value: val.toLowerCase(), raw: val, quoted: false, line: startLine, col: startCol });
      continue;
    }

    // Other operators/symbols
    tokens.push({ type: "symbol", value: ch, line, col });
    advance(1);
  }

  return tokens;
}

function splitStatements(tokens) {
  const statements = [];
  let current = [];
  for (const tok of tokens) {
    if (tok.type === "punct" && tok.value === ";") {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) {
    statements.push(current);
  }
  return statements;
}

function isKeyword(tok, word) {
  return Boolean(tok && tok.type === "word" && tok.value === word);
}

function isPunct(tok, p) {
  return Boolean(tok && tok.type === "punct" && tok.value === p);
}

function readQualifiedName(tokens, startIdx) {
  let idx = startIdx;
  const parts = [];
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (t.type !== "word" && t.type !== "ident") break;
    parts.push({ name: t.value, quoted: Boolean(t.quoted), line: t.line, col: t.col });
    idx += 1;
    if (isPunct(tokens[idx], ".")) {
      idx += 1;
    } else {
      break;
    }
  }
  if (parts.length === 0) return null;
  const tablePart = parts[parts.length - 1];
  const schemaPart = parts.length > 1 ? parts[parts.length - 2] : { name: "public", quoted: false };
  return {
    schema: schemaPart.name,
    name: tablePart.name,
    quoted: tablePart.quoted,
    fullName: `${schemaPart.name}.${tablePart.name}`,
    line: parts[0].line,
    col: parts[0].col,
    nextIdx: idx,
  };
}

function readIdent(tokens, idx) {
  const t = tokens[idx];
  if (!t || (t.type !== "word" && t.type !== "ident")) return null;
  return { name: t.value, quoted: Boolean(t.quoted), line: t.line, col: t.col, nextIdx: idx + 1 };
}

export function parseSqlType(tokens, startIdx) {
  let idx = startIdx;
  const first = tokens[idx];
  if (!first || (first.type !== "word" && first.type !== "ident")) return null;

  // Support schema-qualified and/or quoted user-defined types e.g. billing."CurrencyCode" (P1-R2-02)
  const formatTok = (t) => (t.quoted ? `"${String(t.value).replaceAll('"', '""')}"` : String(t.value));
  let qualified = false;
  let schemaRaw = null;
  let rawTypeName = formatTok(first);
  let base = first.quoted ? first.value : first.value.toLowerCase();
  const isQuotedType = Boolean(first.quoted);
  idx += 1;

  if (isPunct(tokens[idx], ".") && tokens[idx + 1] && (tokens[idx + 1].type === "word" || tokens[idx + 1].type === "ident")) {
    qualified = true;
    schemaRaw = rawTypeName;
    const second = tokens[idx + 1];
    rawTypeName = `${schemaRaw}.${formatTok(second)}`;
    base = `${schemaRaw}.${second.quoted ? second.value : second.value.toLowerCase()}`;
    idx += 2;
  }

  // Handle multi-word PostgreSQL types before precision args
  let multiWordRaw = null;
  if (!qualified && !isQuotedType) {
    if (base === "character" && isKeyword(tokens[idx], "varying")) {
      base = "varchar";
      multiWordRaw = "character varying";
      idx += 1;
    } else if (base === "double" && isKeyword(tokens[idx], "precision")) {
      base = "double precision";
      multiWordRaw = "double precision";
      idx += 1;
    }
  }

  // Normalize standard aliases only for unquoted built-in types
  const aliasMap = {
    int4: "integer",
    int: "integer",
    int8: "bigint",
    int2: "smallint",
    decimal: "numeric",
    bool: "boolean",
    char: "character",
  };
  if (!qualified && !isQuotedType && aliasMap[base]) {
    base = aliasMap[base];
  }

  const args = [];
  if (isPunct(tokens[idx], "(")) {
    idx += 1;
    while (idx < tokens.length && !isPunct(tokens[idx], ")")) {
      if (tokens[idx].type === "number") {
        args.push(Number(tokens[idx].value));
      }
      idx += 1;
    }
    if (isPunct(tokens[idx], ")")) idx += 1;
  }

  // Handle WITH / WITHOUT TIME ZONE both with and without precision e.g. TIMESTAMP(3) WITH TIME ZONE (P1-R2-02)
  let tzSuffix = "";
  if (
    !qualified &&
    !isQuotedType &&
    (base === "timestamp" || base === "time") &&
    (isKeyword(tokens[idx], "with") || isKeyword(tokens[idx], "without")) &&
    isKeyword(tokens[idx + 1], "time") &&
    isKeyword(tokens[idx + 2], "zone")
  ) {
    const mod = tokens[idx].value;
    tzSuffix = ` ${mod} time zone`;
    base = mod === "with" ? (base === "timestamp" ? "timestamptz" : "timetz") : base;
    idx += 3;
  }

  // Optional array suffix []
  let isArray = false;
  if (tokens[idx]?.type === "symbol" && tokens[idx].value === "[" && tokens[idx + 1]?.value === "]") {
    isArray = true;
    idx += 2;
  }

  const renderedHead = qualified || isQuotedType
    ? rawTypeName
    : tzSuffix
      ? (base === "timestamptz" ? "timestamp" : base === "timetz" ? "time" : base)
      : multiWordRaw || base;
  const raw = `${renderedHead}${args.length ? `(${args.join(",")})` : ""}${tzSuffix}${isArray ? "[]" : ""}`;
  return { base, args, isArray, qualified, quoted: isQuotedType, raw, nextIdx: idx };
}

/**
 * Compare two PostgreSQL types for narrowing/incompatible conversion.
 * Explicitly checks BOTH integer digits (p - s) and scale s for NUMERIC(p, s).
 */
export function compareSqlTypes(oldType, newType) {
  if (!oldType || !newType) {
    return { status: "unknown", reason: "Missing baseline or candidate column type." };
  }
  if (oldType.raw === newType.raw) {
    return { status: "identical", reason: "Identical SQL type." };
  }
  if (oldType.isArray !== newType.isArray) {
    return { status: "breaking", reason: `Incompatible array/scalar change (${oldType.raw} -> ${newType.raw}).` };
  }

  // Integer widening vs narrowing
  const intOrder = ["smallint", "integer", "bigint"];
  if (intOrder.includes(oldType.base) && intOrder.includes(newType.base)) {
    const oldRank = intOrder.indexOf(oldType.base);
    const newRank = intOrder.indexOf(newType.base);
    if (newRank < oldRank) {
      return { status: "breaking", reason: `Integer type narrowed from ${oldType.raw} to ${newType.raw}.` };
    }
    return { status: "widened_lock_risk", reason: `Integer widened from ${oldType.raw} to ${newType.raw} (table rewrite lock risk in PostgreSQL).` };
  }

  // NUMERIC(p, s) precision & scale comparison
  if (oldType.base === "numeric" && newType.base === "numeric") {
    const oldP = oldType.args[0];
    const oldS = oldType.args[1] ?? 0;
    const newP = newType.args[0];
    const newS = newType.args[1] ?? 0;
    if (newP === undefined) {
      return { status: "compatible", reason: `Widened ${oldType.raw} to unconstrained numeric.` };
    }
    if (oldP === undefined) {
      return { status: "breaking", reason: `Constrained unconstrained numeric to ${newType.raw}.` };
    }
    const oldIntDigits = oldP - oldS;
    const newIntDigits = newP - newS;
    if (newIntDigits < oldIntDigits || newS < oldS) {
      return {
        status: "breaking",
        reason: `NUMERIC capacity narrowed from ${oldType.raw} (int=${oldIntDigits}, scale=${oldS}) to ${newType.raw} (int=${newIntDigits}, scale=${newS}).`,
      };
    }
    return { status: "widened_lock_risk", reason: `NUMERIC widened from ${oldType.raw} to ${newType.raw}.` };
  }

  // VARCHAR(n) / TEXT
  if ((oldType.base === "varchar" || oldType.base === "text") && (newType.base === "varchar" || newType.base === "text")) {
    if (newType.base === "text" || (newType.base === "varchar" && newType.args.length === 0)) {
      return { status: "compatible", reason: `Widened ${oldType.raw} to ${newType.raw}.` };
    }
    if (oldType.base === "text" || oldType.args.length === 0) {
      return { status: "breaking", reason: `Restricted unbounded ${oldType.raw} to ${newType.raw}.` };
    }
    if (newType.args[0] < oldType.args[0]) {
      return { status: "breaking", reason: `String length narrowed from ${oldType.raw} to ${newType.raw}.` };
    }
    return { status: "compatible", reason: `String length widened from ${oldType.raw} to ${newType.raw}.` };
  }

  return {
    status: "breaking",
    reason: `Type changed from ${oldType.raw} to ${newType.raw} (potential data loss or cast failure).`,
  };
}

function splitTopLevelCommas(tokens) {
  const parts = [];
  let current = [];
  let depth = 0;
  for (const tok of tokens) {
    if (isPunct(tok, "(")) {
      depth += 1;
      current.push(tok);
    } else if (isPunct(tok, ")")) {
      depth = Math.max(0, depth - 1);
      current.push(tok);
    } else if (isPunct(tok, ",") && depth === 0) {
      if (current.length > 0) parts.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

export function parseBaselineSql(filesWithDigests) {
  const tables = {};
  const coverageGaps = [];

  for (const { file, content, sourceDigest } of filesWithDigests) {
    const tokens = tokenizeSql(content);
    for (const tok of tokens) {
      if (tok.type === "error") {
        coverageGaps.push({
          layer: "sql",
          file,
          line: tok.line,
          column: tok.col,
          sourceDigest,
          reason: `SQL lexical error (${tok.value}) in baseline schema.`,
        });
      }
    }

    const statements = splitStatements(tokens);
    for (const stmt of statements) {
      if (isKeyword(stmt[0], "create") && isKeyword(stmt[1], "table")) {
        let idx = 2;
        if (isKeyword(stmt[idx], "if") && isKeyword(stmt[idx + 1], "not") && isKeyword(stmt[idx + 2], "exists")) {
          idx += 3;
        }
        const qName = readQualifiedName(stmt, idx);
        if (!qName) continue;
        idx = qName.nextIdx;
        if (!isPunct(stmt[idx], "(")) continue;

        // Collect tokens inside outer (...)
        let depth = 0;
        const inner = [];
        for (let k = idx; k < stmt.length; k += 1) {
          if (isPunct(stmt[k], "(")) {
            depth += 1;
            if (depth > 1) inner.push(stmt[k]);
          } else if (isPunct(stmt[k], ")")) {
            depth -= 1;
            if (depth === 0) break;
            inner.push(stmt[k]);
          } else if (depth >= 1) {
            inner.push(stmt[k]);
          }
        }

        const columns = {};
        const defs = splitTopLevelCommas(inner);
        for (const def of defs) {
          const first = def[0];
          if (!first) continue;
          if (
            first.type === "word" &&
            ["primary", "foreign", "unique", "check", "constraint", "exclude"].includes(first.value)
          ) {
            continue;
          }
          const colIdent = readIdent(def, 0);
          if (!colIdent) continue;
          const colType = parseSqlType(def, colIdent.nextIdx);
          if (!colType) continue;

          const restWords = def.slice(colType.nextIdx).map((t) => (t.type === "word" ? t.value : t.value));
          let notNull = false;
          let hasDefault = false;
          for (let r = 0; r < restWords.length; r += 1) {
            if (restWords[r] === "not" && restWords[r + 1] === "null") notNull = true;
            if (restWords[r] === "primary" && restWords[r + 1] === "key") notNull = true;
            if (restWords[r] === "default") hasDefault = true;
          }

          columns[colIdent.name] = {
            name: colIdent.name,
            quoted: colIdent.quoted,
            type: colType,
            nullable: !notNull,
            hasDefault,
            evidence: {
              file,
              line: colIdent.line,
              column: colIdent.col,
              sourceDigest,
              relation: "baseline_column",
              confidence: "confirmed",
            },
          };
        }

        tables[qName.fullName] = {
          schema: qName.schema,
          name: qName.name,
          fullName: qName.fullName,
          columns,
          evidence: {
            file,
            line: qName.line,
            column: qName.col,
            sourceDigest,
            relation: "baseline_table",
            confidence: "confirmed",
          },
        };
      }
    }
  }

  return { tables, coverageGaps };
}

export function analyzeSqlMigrations(baselineTables, migrationFiles) {
  const changes = [];
  const coverageGaps = [];
  const hasBaseline = Object.keys(baselineTables).length > 0;

  for (const { file, content, sourceDigest } of migrationFiles) {
    const tokens = tokenizeSql(content);
    for (const tok of tokens) {
      if (tok.type === "error") {
        coverageGaps.push({
          layer: "sql",
          file,
          line: tok.line,
          column: tok.col,
          sourceDigest,
          reason: `SQL lexical error (${tok.value}) prevents complete migration analysis.`,
        });
      }
    }

    const statements = splitStatements(tokens);
    for (const stmt of statements) {
      const head = stmt[0];
      if (!head) continue;

      // Dynamic SQL / PL/pgSQL DO blocks -> explicit coverage gap
      if (
        isKeyword(head, "do") ||
        isKeyword(head, "execute") ||
        stmt.some((t) => t.type === "dollar_string")
      ) {
        coverageGaps.push({
          layer: "sql",
          file,
          line: head.line,
          column: head.col,
          sourceDigest,
          reason: "Dynamic SQL or procedural DO block cannot be statically verified for schema compatibility.",
        });
        continue;
      }

      if (isKeyword(head, "begin") || isKeyword(head, "commit") || isKeyword(head, "set")) {
        continue;
      }

      // DROP TABLE
      if (isKeyword(head, "drop") && isKeyword(stmt[1], "table")) {
        let idx = 2;
        if (isKeyword(stmt[idx], "if") && isKeyword(stmt[idx + 1], "exists")) idx += 2;
        const qName = readQualifiedName(stmt, idx);
        if (qName) {
          changes.push({
            id: `sql:drop-table:${qName.fullName}`,
            kind: "SQL_DROP_TABLE",
            breaking: true,
            severity: "critical",
            reversibility: "RESTORE_REQUIRED",
            table: qName.name,
            fullTable: qName.fullName,
            column: "*",
            summary: `Drops table ${qName.fullName} (irreversible data loss for active services).`,
            evidence: {
              file,
              line: head.line,
              column: head.col,
              sourceDigest,
              relation: "sql_drop_table",
              confidence: "confirmed",
            },
          });
        }
        continue;
      }

      // TRUNCATE
      if (isKeyword(head, "truncate")) {
        let idx = 1;
        if (isKeyword(stmt[idx], "table")) idx += 1;
        const qName = readQualifiedName(stmt, idx);
        changes.push({
          id: `sql:truncate:${qName ? qName.fullName : "unknown"}`,
          kind: "SQL_TRUNCATE_TABLE",
          breaking: true,
          severity: "critical",
          reversibility: "RESTORE_REQUIRED",
          table: qName ? qName.name : "unknown",
          fullTable: qName ? qName.fullName : "unknown",
          column: "*",
          summary: `Truncates table ${qName ? qName.fullName : "target"} (destructive data wipe).`,
          evidence: {
            file,
            line: head.line,
            column: head.col,
            sourceDigest,
            relation: "sql_truncate_table",
            confidence: "confirmed",
          },
        });
        continue;
      }

      // ALTER TABLE
      if (isKeyword(head, "alter") && isKeyword(stmt[1], "table")) {
        let idx = 2;
        if (isKeyword(stmt[idx], "if") && isKeyword(stmt[idx + 1], "exists")) idx += 2;
        if (isKeyword(stmt[idx], "only")) idx += 1;
        const qName = readQualifiedName(stmt, idx);
        if (!qName) {
          coverageGaps.push({
            layer: "sql",
            file,
            line: head.line,
            column: head.col,
            sourceDigest,
            reason: "Could not parse ALTER TABLE target identifier.",
          });
          continue;
        }
        const baseTable = baselineTables[qName.fullName] || null;
        if (!hasBaseline || !baseTable) {
          coverageGaps.push({
            layer: "sql",
            file,
            line: qName.line,
            column: qName.col,
            sourceDigest,
            reason: `Baseline schema definition missing for table ${qName.fullName}; old column types cannot be fully verified.`,
          });
        }

        const actions = splitTopLevelCommas(stmt.slice(qName.nextIdx));
        for (const action of actions) {
          const a0 = action[0];
          if (!a0) continue;

          // RENAME COLUMN old TO new
          if (isKeyword(a0, "rename")) {
            let k = 1;
            if (isKeyword(action[k], "column")) k += 1;
            const oldCol = readIdent(action, k);
            if (oldCol && isKeyword(action[oldCol.nextIdx], "to")) {
              const newCol = readIdent(action, oldCol.nextIdx + 1);
              if (newCol) {
                const baseCol = baseTable?.columns?.[oldCol.name] || null;
                changes.push({
                  id: `sql:rename-column:${qName.name}.${oldCol.name}->${newCol.name}`,
                  kind: "SQL_RENAME_COLUMN",
                  breaking: true,
                  severity: "critical",
                  reversibility: "REVERSIBLE",
                  table: qName.name,
                  fullTable: qName.fullName,
                  tableQuoted: qName.quoted,
                  column: oldCol.name,
                  columnQuoted: oldCol.quoted || Boolean(baseCol?.quoted),
                  newColumn: newCol.name,
                  newColumnQuoted: newCol.quoted,
                  targetAlreadyExists: Boolean(baseTable?.columns?.[newCol.name]),
                  oldType: baseCol?.type?.raw || null,
                  summary: `Renames ${qName.name}.${oldCol.name} to ${newCol.name}, breaking running readers and writers targeting ${oldCol.name}.`,
                  evidence: {
                    file,
                    line: a0.line,
                    column: a0.col,
                    sourceDigest,
                    relation: "sql_rename_column",
                    confidence: "confirmed",
                  },
                });
                continue;
              }
            }
          }

          // DROP COLUMN [IF EXISTS] col
          if (isKeyword(a0, "drop")) {
            let k = 1;
            if (isKeyword(action[k], "column")) k += 1;
            if (isKeyword(action[k], "if") && isKeyword(action[k + 1], "exists")) k += 2;
            const col = readIdent(action, k);
            if (col) {
              const baseCol = baseTable?.columns?.[col.name] || null;
              changes.push({
                id: `sql:drop-column:${qName.name}.${col.name}`,
                kind: "SQL_DROP_COLUMN",
                breaking: true,
                severity: "critical",
                reversibility: "RESTORE_REQUIRED",
                table: qName.name,
                fullTable: qName.fullName,
                tableQuoted: qName.quoted,
                column: col.name,
                columnQuoted: col.quoted || Boolean(baseCol?.quoted),
                oldType: baseCol?.type?.raw || null,
                summary: `Drops ${qName.name}.${col.name} immediately without an Expand-Contract deprecation phase (data loss requires backup restore).`,
                evidence: {
                  file,
                  line: a0.line,
                  column: a0.col,
                  sourceDigest,
                  relation: "sql_drop_column",
                  confidence: "confirmed",
                },
              });
              continue;
            }
          }

          // ADD COLUMN col type [NOT NULL] [DEFAULT ...]
          if (isKeyword(a0, "add")) {
            let k = 1;
            if (isKeyword(action[k], "column")) k += 1;
            if (isKeyword(action[k], "if") && isKeyword(action[k + 1], "not") && isKeyword(action[k + 2], "exists")) {
              k += 3;
            }
            const col = readIdent(action, k);
            if (col) {
              const colType = parseSqlType(action, col.nextIdx);
              const tailWords = action.slice(colType ? colType.nextIdx : col.nextIdx).map((t) => t.value);
              let notNull = false;
              let hasDefault = false;
              for (let r = 0; r < tailWords.length; r += 1) {
                if (tailWords[r] === "not" && tailWords[r + 1] === "null") notNull = true;
                if (tailWords[r] === "default") hasDefault = true;
              }
              if (notNull && !hasDefault) {
                changes.push({
                  id: `sql:add-not-null:${qName.name}.${col.name}`,
                  kind: "SQL_ADD_NOT_NULL_NO_DEFAULT",
                  breaking: true,
                  severity: "high",
                  reversibility: "REVERSIBLE",
                  table: qName.name,
                  columnAlreadyExists: Boolean(baseTable?.columns?.[col.name]),
                  fullTable: qName.fullName,
                  column: col.name,
                  newType: colType ? colType.raw : "unknown",
                  summary: `Adds NOT NULL column ${qName.name}.${col.name} without a DEFAULT, failing on existing rows and legacy writers.`,
                  evidence: {
                    file,
                    line: a0.line,
                    column: a0.col,
                    sourceDigest,
                    relation: "sql_add_not_null_no_default",
                    confidence: "confirmed",
                  },
                });
              } else {
                changes.push({
                  id: `sql:add-column:${qName.name}.${col.name}`,
                  kind: "SQL_ADD_COLUMN",
                  breaking: false,
                  severity: "info",
                  reversibility: "REVERSIBLE",
                  table: qName.name,
                  fullTable: qName.fullName,
                  column: col.name,
                  newType: colType ? colType.raw : "unknown",
                  summary: `Adds column ${qName.name}.${col.name} (${notNull ? "NOT NULL with DEFAULT" : "nullable"}).`,
                  evidence: {
                    file,
                    line: a0.line,
                    column: a0.col,
                    sourceDigest,
                    relation: "sql_add_column",
                    confidence: "confirmed",
                  },
                });
              }
              continue;
            }
          }

          // ALTER COLUMN col TYPE ... | SET NOT NULL
          if (isKeyword(a0, "alter")) {
            let k = 1;
            if (isKeyword(action[k], "column")) k += 1;
            const col = readIdent(action, k);
            if (!col) continue;
            const opIdx = col.nextIdx;
            if (isKeyword(action[opIdx], "type") || (isKeyword(action[opIdx], "set") && isKeyword(action[opIdx + 1], "data") && isKeyword(action[opIdx + 2], "type"))) {
              const typeStart = isKeyword(action[opIdx], "type") ? opIdx + 1 : opIdx + 3;
              const newType = parseSqlType(action, typeStart);
              const oldCol = baseTable?.columns?.[col.name] || null;
              const cmp = compareSqlTypes(oldCol?.type || null, newType);
              if (cmp.status === "unknown") {
                coverageGaps.push({
                  layer: "sql",
                  file,
                  line: a0.line,
                  column: a0.col,
                  sourceDigest,
                  reason: `ALTER COLUMN ${qName.name}.${col.name} TYPE cannot be verified because baseline column type is missing.`,
                });
              } else if (cmp.status === "breaking") {
                changes.push({
                  id: `sql:alter-type:${qName.name}.${col.name}`,
                  kind: "SQL_ALTER_TYPE_NARROWING",
                  breaking: true,
                  severity: "critical",
                  reversibility: "IRREVERSIBLE",
                  table: qName.name,
                  fullTable: qName.fullName,
                  column: col.name,
                  oldType: oldCol.type.raw,
                  newType: newType.raw,
                  summary: `${qName.name}.${col.name}: ${cmp.reason}`,
                  evidence: {
                    file,
                    line: a0.line,
                    column: a0.col,
                    sourceDigest,
                    relation: "sql_alter_type",
                    confidence: "confirmed",
                  },
                });
              } else if (cmp.status === "widened_lock_risk") {
                changes.push({
                  id: `sql:alter-type:${qName.name}.${col.name}`,
                  kind: "SQL_ALTER_TYPE_LOCK_RISK",
                  breaking: false,
                  severity: "warning",
                  reversibility: "REVERSIBLE",
                  table: qName.name,
                  fullTable: qName.fullName,
                  column: col.name,
                  oldType: oldCol.type.raw,
                  newType: newType.raw,
                  summary: `${qName.name}.${col.name}: ${cmp.reason}`,
                  evidence: {
                    file,
                    line: a0.line,
                    column: a0.col,
                    sourceDigest,
                    relation: "sql_alter_type",
                    confidence: "confirmed",
                  },
                });
              }
              continue;
            }
            if (isKeyword(action[opIdx], "set") && isKeyword(action[opIdx + 1], "not") && isKeyword(action[opIdx + 2], "null")) {
              const baseCol = baseTable?.columns?.[col.name] || null;
              changes.push({
                id: `sql:set-not-null:${qName.name}.${col.name}`,
                kind: "SQL_SET_NOT_NULL",
                breaking: true,
                severity: "high",
                reversibility: "REVERSIBLE",
                table: qName.name,
                fullTable: qName.fullName,
                tableQuoted: qName.quoted,
                column: col.name,
                columnQuoted: col.quoted || Boolean(baseCol?.quoted),
                oldType: baseCol?.type?.raw || null,
                summary: `Enforces NOT NULL on ${qName.name}.${col.name}, which can fail if unbackfilled NULL rows exist or legacy writers omit the column.`,
                evidence: {
                  file,
                  line: a0.line,
                  column: a0.col,
                  sourceDigest,
                  relation: "sql_set_not_null",
                  confidence: "confirmed",
                },
              });
              continue;
            }
          }

          coverageGaps.push({
            layer: "sql",
            file,
            line: a0.line,
            column: a0.col,
            sourceDigest,
            reason: `Unsupported ALTER TABLE sub-action starting with '${a0.value}' in ${file}:${a0.line}.`,
          });
        }
        continue;
      }

      // Unknown statement -> explicit coverage gap
      if (!isKeyword(head, "create")) {
        coverageGaps.push({
          layer: "sql",
          file,
          line: head.line,
          column: head.col,
          sourceDigest,
          reason: `Unsupported SQL statement '${head.value}' in ${file}:${head.line}.`,
        });
      }
    }
  }

  return { changes, coverageGaps };
}
