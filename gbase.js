module.exports = function (RED) {
    "use strict";

    let odbc;
    let odbcLoadError;

    function safeRequireOdbc() {
        try {
            return require("odbc");
        } catch (err) {
            odbcLoadError = err;
            return null;
        }
    }

    odbc = safeRequireOdbc();

    function ensureOdbcAvailable() {
        if (odbc) {
            return;
        }

        const detail = odbcLoadError && odbcLoadError.message ? odbcLoadError.message : odbcLoadError;
        throw new Error(
            "GBase ODBC dependency is not available. " +
            "Please install or rebuild the odbc package with the same Node.js runtime used by Node-RED. " +
            "Original error: " + String(detail || "unknown")
        );
    }

    function shortError(err) {
        const message = String(err && err.message ? err.message : err);
        return message.split("\n")[0];
    }

    function maskConnectionString(connectionString) {
        return String(connectionString || "").replace(/(PWD|PASSWORD)=([^;]*)/ig, "$1=***");
    }

    function formatOdbcError(err, connectionConfig) {
        const parts = [shortError(err)];
        if (err && Array.isArray(err.odbcErrors) && err.odbcErrors.length > 0) {
            err.odbcErrors.forEach(function (odbcError) {
                const detail = [
                    odbcError.state ? `state=${odbcError.state}` : "",
                    odbcError.code !== undefined ? `code=${odbcError.code}` : "",
                    odbcError.message || ""
                ].filter(Boolean).join(" ");
                if (detail) {
                    parts.push(detail);
                }
            });
        }
        if (connectionConfig && connectionConfig.connectionString) {
            parts.push(`connectionString=${maskConnectionString(connectionConfig.connectionString)}`);
        }
        if (err && err.gbaseFallbackSql) {
            parts.push(`fallbackSql=${err.gbaseFallbackSql}`);
        }
        if (isRestrictedResultTypeError(err)) {
            parts.push(
                "hint=GBase ODBC rejected a result column type. " +
                "Cast DECIMAL/NUMERIC/DATE/BLOB columns to CHAR/VARCHAR in the SELECT list, or omit unsupported columns."
            );
        }
        return parts.join(" | ");
    }

    function isRestrictedResultTypeError(err) {
        const message = String(err && err.message ? err.message : err);
        if (/Restricted data type attribute violation|Error retrieving the result set|07006/i.test(message)) {
            return true;
        }
        return !!(err && Array.isArray(err.odbcErrors) && err.odbcErrors.some(function (odbcError) {
            return String(odbcError.state || "").toUpperCase() === "07006" ||
                String(odbcError.code) === "-11013" ||
                /Restricted data type attribute violation/i.test(String(odbcError.message || ""));
        }));
    }

    function describeBindParams(params) {
        if (!Array.isArray(params) || params.length === 0) {
            return "none";
        }
        return params.map(function (value, index) {
            if (value === null) {
                return `${index + 1}:null`;
            }
            if (value === undefined) {
                return `${index + 1}:undefined`;
            }
            if (value instanceof Date) {
                return `${index + 1}:Date`;
            }
            if (Buffer.isBuffer(value)) {
                return `${index + 1}:Buffer`;
            }
            if (Number.isNaN(value)) {
                return `${index + 1}:NaN`;
            }
            return `${index + 1}:${typeof value}`;
        }).join(",");
    }

    function describeStringParamLengths(params) {
        if (!Array.isArray(params) || params.length === 0) {
            return "none";
        }
        const lengths = params.map(function (value, index) {
            if (typeof value !== "string") {
                return null;
            }
            return `${index + 1}:${value.length}`;
        }).filter(Boolean);
        return lengths.length > 0 ? lengths.join(",") : "none";
    }

    function isBindTypeError(err) {
        const message = String(err && err.message ? err.message : err);
        if (/Error binding parameters|Invalid application buffer type|HY003/i.test(message)) {
            return true;
        }
        return !!(err && Array.isArray(err.odbcErrors) && err.odbcErrors.some(function (odbcError) {
            return String(odbcError.state || "").toUpperCase() === "HY003" ||
                /Invalid application buffer type/i.test(String(odbcError.message || ""));
        }));
    }

    function isExecuteInlineFallbackError(err) {
        const message = String(err && err.message ? err.message : err);
        if (/Error executing the statement|String data right truncation|22001/i.test(message)) {
            return true;
        }
        return !!(err && Array.isArray(err.odbcErrors) && err.odbcErrors.some(function (odbcError) {
            return String(odbcError.state || "").toUpperCase() === "22001" ||
                /String data right truncation/i.test(String(odbcError.message || ""));
        }));
    }

    function toNumber(value, fallback) {
        const parsed = parseInt(value, 10);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    function pickDynamicConfig(msg) {
        return msg.gbaseConfig || msg.odbcConfig || msg.dbConfig || msg.oracleConfig || null;
    }

    function getCredential(node, name) {
        return node.credentials && node.credentials[name] ? node.credentials[name] : "";
    }

    function buildConnectionConfig(node, dynamicConfig) {
        const config = dynamicConfig || {};
        const connectionString = config.connectionString || config.connectionstring || node.connectionstring || "";
        const dsn = config.dsn || node.dsn || "";
        const user = config.user || getCredential(node, "user");
        const password = config.password || getCredential(node, "password");
        const extra = config.extra || node.extra || "";
        const parts = [];

        if (connectionString) {
            parts.push(String(connectionString).replace(/;+$/g, ""));
        } else if (dsn) {
            parts.push(`DSN=${dsn}`);
        } else {
            throw new Error("Missing GBase ODBC DSN or connectionString.");
        }

        if (user) {
            parts.push(`UID=${user}`);
        }
        if (password) {
            parts.push(`PWD=${password}`);
        }
        if (extra) {
            parts.push(String(extra).trim().replace(/^;+|;+$/g, ""));
        }

        return {
            connectionString: parts.join(";"),
            connectionTimeout: toNumber(config.connectionTimeout || node.connectiontimeout, 10),
            loginTimeout: toNumber(config.loginTimeout || node.logintimeout, 10)
        };
    }

    function getBindValue(value) {
        if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "val")) {
            return value.val;
        }
        return value;
    }

    function padNumber(value, length) {
        return String(value).padStart(length, "0");
    }

    function formatDate(value) {
        return [
            value.getFullYear(),
            padNumber(value.getMonth() + 1, 2),
            padNumber(value.getDate(), 2)
        ].join("-") + " " + [
            padNumber(value.getHours(), 2),
            padNumber(value.getMinutes(), 2),
            padNumber(value.getSeconds(), 2)
        ].join(":") + "." + padNumber(value.getMilliseconds(), 3);
    }

    function normalizeBindValue(value) {
        const bindValue = getBindValue(value);
        if (bindValue === undefined) {
            return null;
        }
        if (typeof bindValue === "number" && Number.isNaN(bindValue)) {
            return null;
        }
        if (typeof bindValue === "boolean") {
            return bindValue ? 1 : 0;
        }
        if (typeof bindValue === "bigint") {
            return bindValue.toString();
        }
        if (bindValue instanceof Date) {
            return formatDate(bindValue);
        }
        if (Buffer.isBuffer(bindValue)) {
            return bindValue;
        }
        if (bindValue && typeof bindValue === "object") {
            return JSON.stringify(bindValue);
        }
        return bindValue;
    }

    function normalizeBindParams(params) {
        return Array.isArray(params) ? params.map(normalizeBindValue) : [];
    }

    function sqlLiteral(value) {
        const normalized = normalizeBindValue(value);
        if (normalized === null || normalized === undefined) {
            return "NULL";
        }
        if (typeof normalized === "number") {
            return Number.isFinite(normalized) ? String(normalized) : "NULL";
        }
        if (typeof normalized === "boolean") {
            return normalized ? "1" : "0";
        }
        if (Buffer.isBuffer(normalized)) {
            return `X'${normalized.toString("hex")}'`;
        }
        return `'${String(normalized).replace(/'/g, "''")}'`;
    }

    function normalizeBindVars(bindVars) {
        if (!bindVars) {
            return bindVars;
        }
        if (Array.isArray(bindVars)) {
            return bindVars.map(getBindValue);
        }
        const result = {};
        Object.keys(bindVars).forEach(function (key) {
            result[key] = getBindValue(bindVars[key]);
        });
        return result;
    }

    function replaceNamedParams(sql, source, params) {
        return sql.replace(/:(\w+)/g, function (text, key) {
            if (Array.isArray(source)) {
                const index = parseInt(key, 10) - 1;
                if (index >= 0 && index < source.length) {
                    params.push(normalizeBindValue(source[index]));
                    return "?";
                }
                return text;
            }

            if (source && Object.prototype.hasOwnProperty.call(source, key)) {
                params.push(normalizeBindValue(source[key]));
                return "?";
            }

            return text;
        });
    }

    function hasQuestionParams(sql) {
        let inSingleQuote = false;
        let inDoubleQuote = false;

        for (let index = 0; index < sql.length; index += 1) {
            const char = sql[index];
            if (char === "'" && !inDoubleQuote) {
                inSingleQuote = !inSingleQuote;
                continue;
            }
            if (char === "\"" && !inSingleQuote) {
                inDoubleQuote = !inDoubleQuote;
                continue;
            }
            if (char === "?" && !inSingleQuote && !inDoubleQuote) {
                return true;
            }
        }

        return false;
    }

    function inlineQuestionParams(sql, params) {
        let inSingleQuote = false;
        let inDoubleQuote = false;
        let paramIndex = 0;
        let result = "";

        for (let index = 0; index < sql.length; index += 1) {
            const char = sql[index];
            if (char === "'" && !inDoubleQuote) {
                inSingleQuote = !inSingleQuote;
                result += char;
                continue;
            }
            if (char === "\"" && !inSingleQuote) {
                inDoubleQuote = !inDoubleQuote;
                result += char;
                continue;
            }
            if (char === "?" && !inSingleQuote && !inDoubleQuote && paramIndex < params.length) {
                result += sqlLiteral(params[paramIndex]);
                paramIndex += 1;
                continue;
            }
            result += char;
        }

        if (paramIndex !== params.length) {
            throw new Error(`SQL placeholder count does not match parameter count: ${paramIndex}/${params.length}`);
        }

        return result;
    }

    function clearGbaseDebugFields(msg) {
        delete msg.gbaseBindParams;
        delete msg.gbaseBindParamTypes;
        delete msg.gbaseStringParamLengths;
        delete msg.gbaseBindFallback;
        delete msg.gbaseExecuteFallback;
        delete msg.gbaseBindFallbackSql;
        delete msg.gbaseSqlTransformed;
        delete msg.gbaseOriginalSql;
        delete msg.gbasePreparedSql;
        delete msg.gbaseMultiStatementCount;
    }

    function normalizeOracleSql(sql, msg) {
        const trimmedSql = String(sql || "").trim().replace(/;$/, "");
        if (!/^INSERT\s+ALL\s+INTO\s+/i.test(trimmedSql)) {
            return trimmedSql;
        }
        if (!/\s+SELECT\s+1\s+FROM\s+DUAL\s*$/i.test(trimmedSql)) {
            return trimmedSql;
        }

        const insertSql = trimmedSql
            .replace(/^INSERT\s+ALL\s+INTO\s+/i, "INSERT INTO ")
            .replace(/\s+SELECT\s+1\s+FROM\s+DUAL\s*$/i, "");

        if (insertSql !== trimmedSql) {
            msg.gbaseSqlTransformed = true;
            msg.gbaseOriginalSql = trimmedSql;
            msg.gbasePreparedSql = insertSql;
        }

        return insertSql;
    }

    function splitOracleInsertAll(sql, msg) {
        const trimmedSql = String(sql || "").trim().replace(/;$/, "");
        if (!/^INSERT\s+ALL\s+INTO\s+/i.test(trimmedSql) || !/\s+SELECT\s+1\s+FROM\s+DUAL\s*$/i.test(trimmedSql)) {
            return null;
        }

        const body = trimmedSql
            .replace(/^INSERT\s+ALL\s+/i, "")
            .replace(/\s+SELECT\s+1\s+FROM\s+DUAL\s*$/i, "")
            .trim()
            .replace(/^INTO\s+/i, "");
        const clauses = body.split(/\s+INTO\s+/i).filter(function (clause) {
            return clause.trim();
        });

        if (clauses.length <= 1) {
            return null;
        }

        const insertSqls = clauses.map(function (clause) {
            return "INSERT INTO " + clause.trim();
        });
        msg.gbaseSqlTransformed = true;
        msg.gbaseOriginalSql = trimmedSql;
        msg.gbasePreparedSql = insertSqls;
        msg.gbaseMultiStatementCount = insertSqls.length;
        return insertSqls;
    }

    function prepareSql(sql, msg) {
        const finalSql = normalizeOracleSql(sql, msg);
        const bindVars = normalizeBindVars(msg.bindVars);
        const source = bindVars || msg.payload;
        const params = [];
        const hasNamedParams = /(^|[^:]):[A-Za-z0-9_]+/.test(finalSql);

        if (source && typeof source === "object" && hasNamedParams) {
            return {
                sql: replaceNamedParams(finalSql, source, params),
                params
            };
        }

        if (bindVars) {
            return {
                sql: finalSql,
                params: Array.isArray(bindVars) ? normalizeBindParams(bindVars) : Object.keys(bindVars).map(function (key) { return normalizeBindValue(bindVars[key]); })
            };
        }

        return {
            sql: finalSql,
            params: Array.isArray(msg.payload) && hasQuestionParams(finalSql) ? normalizeBindParams(msg.payload) : []
        };
    }

    function prepareSqlList(sql, msg) {
        const sqlList = splitOracleInsertAll(sql, msg);
        if (!sqlList) {
            return [prepareSql(sql, msg)];
        }
        return sqlList.map(function (statementSql) {
            return prepareSql(statementSql, msg);
        });
    }

    async function executeStatement(connectionConfig, sql, msg) {
        let connection;
        let statement;
        ensureOdbcAvailable();
        clearGbaseDebugFields(msg);
        const preparedList = prepareSqlList(sql, msg);
        msg.gbasePreparedSql = msg.gbasePreparedSql || (preparedList.length === 1 ? preparedList[0].sql : preparedList.map(function (prepared) {
            return prepared.sql;
        }));

        try {
            connection = await odbc.connect(connectionConfig);
            const allBindParams = [];
            const results = [];
            let rowsAffected = 0;

            for (let index = 0; index < preparedList.length; index += 1) {
                const prepared = preparedList[index];
                statement = await connection.createStatement();
                await statement.prepare(prepared.sql);
                const bindParams = normalizeBindParams(prepared.params);
                allBindParams.push(...bindParams);
                msg.gbaseBindParams = allBindParams;
                msg.gbaseBindParamTypes = describeBindParams(allBindParams);
                msg.gbaseStringParamLengths = describeStringParamLengths(allBindParams);

                if (bindParams.length > 0) {
                    try {
                        await statement.bind(bindParams);
                    } catch (err) {
                        if (!isBindTypeError(err)) {
                            throw err;
                        }
                        try {
                            await statement.close();
                        } catch (closeErr) {
                            // Ignore close errors before fallback execution.
                        }
                        statement = null;
                        const fallbackSql = inlineQuestionParams(prepared.sql, bindParams);
                        msg.gbaseBindFallback = true;
                        msg.gbaseBindFallbackSql = fallbackSql;
                        try {
                            const fallbackResult = await connection.query(fallbackSql);
                            results.push(fallbackResult);
                            if (fallbackResult && typeof fallbackResult.count === "number") {
                                rowsAffected += fallbackResult.count;
                            }
                            continue;
                        } catch (fallbackErr) {
                            fallbackErr.gbaseFallbackSql = fallbackSql;
                            throw fallbackErr;
                        }
                    }
                }

                let result;
                try {
                    result = await statement.execute();
                } catch (err) {
                    if (bindParams.length === 0 || !isExecuteInlineFallbackError(err)) {
                        throw err;
                    }
                    try {
                        await statement.close();
                    } catch (closeErr) {
                        // Ignore close errors before execute fallback.
                    }
                    statement = null;
                    const fallbackSql = inlineQuestionParams(prepared.sql, bindParams);
                    msg.gbaseExecuteFallback = true;
                    msg.gbaseBindFallbackSql = fallbackSql;
                    try {
                        result = await connection.query(fallbackSql);
                    } catch (fallbackErr) {
                        fallbackErr.gbaseFallbackSql = fallbackSql;
                        throw fallbackErr;
                    }
                }

                results.push(result);
                if (result && typeof result.count === "number") {
                    rowsAffected += result.count;
                }
                if (statement) {
                    await statement.close();
                    statement = null;
                }
            }

            msg.gbaseBindParams = allBindParams;
            msg.gbaseBindParamTypes = describeBindParams(allBindParams);
            msg.gbaseStringParamLengths = describeStringParamLengths(allBindParams);

            if (results.length === 1) {
                return results[0];
            }
            const combinedRows = [];
            results.forEach(function (result) {
                if (Array.isArray(result)) {
                    combinedRows.push(...result);
                }
            });
            combinedRows.count = rowsAffected;
            combinedRows.results = results;
            return combinedRows;
        } finally {
            if (statement) {
                try {
                    await statement.close();
                } catch (err) {
                    // Some ODBC drivers close statements with the connection.
                }
            }
            if (connection) {
                await connection.close();
            }
        }
    }

    function normalizeResultValue(value) {
        if (value instanceof ArrayBuffer) {
            return Buffer.from(value);
        }
        if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) {
            return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
        return value;
    }

    function normalizeRowKeys(row, uppercaseKeys) {
        if (!row || typeof row !== "object") {
            return row;
        }
        if (Array.isArray(row)) {
            return row.map(normalizeResultValue);
        }

        const normalized = {};
        Object.keys(row).forEach(function (key) {
            const normalizedKey = uppercaseKeys ? key.toUpperCase() : key;
            normalized[normalizedKey] = normalizeResultValue(row[key]);
        });
        return normalized;
    }

    function normalizeMetadata(columns, uppercaseKeys) {
        if (!uppercaseKeys || !Array.isArray(columns)) {
            return columns;
        }

        return columns.map(function (column) {
            if (!column || typeof column !== "object") {
                return column;
            }
            const normalized = Object.assign({}, column);
            if (normalized.name) {
                normalized.name = String(normalized.name).toUpperCase();
            }
            return normalized;
        });
    }

    function sendResult(RED, msg, result, resultAction, resultLimit, uppercaseKeys, send) {
        const rows = Array.isArray(result) ? result.map(function (row) {
            return normalizeRowKeys(row, uppercaseKeys);
        }) : [];
        const action = resultAction || "single";
        const limit = toNumber(resultLimit, 100) || 100;

        if (action === "none") {
            return;
        }

        if (action === "single-meta") {
            msg.payload = {
                rowsAffected: result && Object.prototype.hasOwnProperty.call(result, "count") ? result.count : undefined,
                metaData: result ? normalizeMetadata(result.columns, uppercaseKeys) : undefined,
                parameters: result ? result.parameters : undefined,
                rows: rows
            };
            send(msg);
            return;
        }

        if (action === "multi") {
            if (rows.length === 0) {
                const newMsg = RED.util.cloneMessage(msg);
                newMsg.payload = [];
                send(newMsg);
                return;
            }
            for (let index = 0; index < rows.length; index += limit) {
                const newMsg = RED.util.cloneMessage(msg);
                newMsg.payload = rows.slice(index, index + limit);
                send(newMsg);
            }
            return;
        }

        msg.payload = rows;
        send(msg);
    }

    function ZGBaseDatabaseNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;

        node.name = n.name;
        node.dsn = n.dsn || "";
        node.connectionstring = n.connectionstring || "";
        node.extra = n.extra || "";
        node.connectiontimeout = toNumber(n.connectiontimeout, 10);
        node.logintimeout = toNumber(n.logintimeout, 10);
        node.query = n.query || "";
        node.usequery = n.usequery;
        node.resultaction = n.resultaction || "single";
        node.resultlimit = n.resultlimit || 100;
        node.uppercaseresultkeys = n.uppercaseresultkeys !== false;

        node.getConnectionConfig = function (msg) {
            return buildConnectionConfig(this, pickDynamicConfig(msg));
        };

        node.on("input", async function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };

            const sql = (node.usequery || (!msg.query && !msg.topic)) ? node.query : (msg.query || msg.topic);
            if (typeof sql !== "string" || !sql.trim()) {
                const err = new Error("msg.query/msg.topic must be a SQL string.");
                node.status({ fill: "red", shape: "ring", text: "missing sql" });
                node.error(err, msg);
                if (done) { done(err); }
                return;
            }

            let connectionConfig;
            try {
                node.status({ fill: "blue", shape: "dot", text: "running" });
                connectionConfig = node.getConnectionConfig(msg);
                const result = await executeStatement(connectionConfig, sql, msg);
                const uppercaseKeys = msg.uppercaseResultKeys !== undefined ? !!msg.uppercaseResultKeys : node.uppercaseresultkeys;
                sendResult(RED, msg, result, msg.resultAction || node.resultaction, msg.resultSetLimit || node.resultlimit, uppercaseKeys, send);
                node.status({ fill: "green", shape: "dot", text: "ok" });
                if (done) { done(); }
            } catch (err) {
                const message = formatOdbcError(err, connectionConfig);
                const detailedError = new Error(message);
                node.status({ fill: "red", shape: "ring", text: message });
                node.error(detailedError, msg);
                if (done) { done(); }
            }
        });

        node.on("close", function () {
            node.status({});
        });
    }

    RED.nodes.registerType("zgbaseodbcdb", ZGBaseDatabaseNode, {
        credentials: {
            user: { type: "text" },
            password: { type: "password" }
        }
    });

    function ZGBaseNode(n) {
        RED.nodes.createNode(this, n);

        const node = this;
        node.mydb = n.mydb;
        node.mydbConfig = RED.nodes.getNode(node.mydb);
        node.query = n.query || "";
        node.usequery = n.usequery;
        node.resultaction = n.resultaction || "single";
        node.resultlimit = n.resultlimit || 100;
        node.uppercaseresultkeys = n.uppercaseresultkeys !== false;

        node.on("input", async function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };

            const sql = (node.usequery || (!msg.query && !msg.topic)) ? node.query : (msg.query || msg.topic);
            if (typeof sql !== "string" || !sql.trim()) {
                const err = new Error("msg.query/msg.topic must be a SQL string.");
                node.status({ fill: "red", shape: "ring", text: "missing sql" });
                node.error(err, msg);
                if (done) { done(err); }
                return;
            }

            let connectionConfig;
            try {
                node.status({ fill: "blue", shape: "dot", text: "running" });

                const configNode = node.mydbConfig || {
                    dsn: "",
                    connectionstring: "",
                    extra: "",
                    connectiontimeout: 10,
                    logintimeout: 10,
                    credentials: {},
                    getConnectionConfig: function (message) {
                        const dynamicConfig = pickDynamicConfig(message);
                        if (!dynamicConfig) {
                            throw new Error("No GBase ODBC config node or msg.gbaseConfig provided.");
                        }
                        return buildConnectionConfig(this, dynamicConfig);
                    }
                };

                connectionConfig = configNode.getConnectionConfig(msg);
                const result = await executeStatement(connectionConfig, sql, msg);
                const uppercaseKeys = msg.uppercaseResultKeys !== undefined ? !!msg.uppercaseResultKeys : node.uppercaseresultkeys;
                sendResult(RED, msg, result, msg.resultAction || node.resultaction, msg.resultSetLimit || node.resultlimit, uppercaseKeys, send);

                node.status({ fill: "green", shape: "dot", text: "ok" });
                if (done) { done(); }
            } catch (err) {
                const message = formatOdbcError(err, connectionConfig);
                const detailedError = new Error(message);
                node.status({ fill: "red", shape: "ring", text: message });
                node.error(detailedError, msg);
                if (done) { done(); }
            }
        });

        node.on("close", function () {
            node.status({});
        });
    }

    RED.nodes.registerType("zgbaseodbc", ZGBaseNode);
};
