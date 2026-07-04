module.exports = function (RED) {
    "use strict";

    const odbc = require("odbc");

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
        return parts.join(" | ");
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
                    params.push(getBindValue(source[index]));
                    return "?";
                }
                return text;
            }

            if (source && Object.prototype.hasOwnProperty.call(source, key)) {
                params.push(getBindValue(source[key]));
                return "?";
            }

            return text;
        });
    }

    function prepareSql(sql, msg) {
        const finalSql = String(sql || "").trim().replace(/;$/, "");
        const bindVars = normalizeBindVars(msg.bindVars);
        const source = bindVars || msg.payload;
        const params = [];

        if (source && typeof source === "object" && /(^|[^:]):[A-Za-z0-9_]+/.test(finalSql)) {
            return {
                sql: replaceNamedParams(finalSql, source, params),
                params
            };
        }

        if (bindVars) {
            return {
                sql: finalSql,
                params: Array.isArray(bindVars) ? bindVars : Object.keys(bindVars).map(function (key) { return bindVars[key]; })
            };
        }

        return {
            sql: finalSql,
            params: Array.isArray(msg.payload) ? msg.payload : []
        };
    }

    async function executeStatement(connectionConfig, sql, msg) {
        let connection;
        let statement;
        const prepared = prepareSql(sql, msg);

        try {
            connection = await odbc.connect(connectionConfig);
            statement = await connection.createStatement();
            await statement.prepare(prepared.sql);
            if (prepared.params.length > 0) {
                await statement.bind(prepared.params);
            }
            return await statement.execute();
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

    function sendResult(RED, msg, result, resultAction, resultLimit, send) {
        const rows = Array.isArray(result) ? result : [];
        const action = resultAction || "single";
        const limit = toNumber(resultLimit, 100) || 100;

        if (action === "none") {
            return;
        }

        if (action === "single-meta") {
            msg.payload = {
                rowsAffected: result && Object.prototype.hasOwnProperty.call(result, "count") ? result.count : undefined,
                metaData: result ? result.columns : undefined,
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
                sendResult(RED, msg, result, msg.resultAction || node.resultaction, msg.resultSetLimit || node.resultlimit, send);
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
                sendResult(RED, msg, result, msg.resultAction || node.resultaction, msg.resultSetLimit || node.resultlimit, send);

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
