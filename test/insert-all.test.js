"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("node:module");

const calls = [];
let executeFailures = 0;
const mockOdbc = {
    async connect() {
        calls.push(["connect"]);
        return {
            async query(sql) { calls.push(["query", sql]); return []; },
            async createStatement() {
                return {
                    async prepare(sql) { calls.push(["prepare", sql]); },
                    async bind(params) { calls.push(["bind", params]); },
                    async execute() {
                        calls.push(["execute"]);
                        if (executeFailures > 0) {
                            executeFailures -= 1;
                            const err = new Error("Could not do a physical-order read to fetch next row");
                            err.odbcErrors = [{ state: "HY000", code: -244, message: err.message }];
                            throw err;
                        }
                        const result = [];
                        result.count = 2;
                        return result;
                    },
                    async close() { calls.push(["statement.close"]); }
                };
            },
            async beginTransaction() { calls.push(["begin"]); },
            async commit() { calls.push(["commit"]); },
            async rollback() { calls.push(["rollback"]); },
            async close() { calls.push(["connection.close"]); }
        };
    }
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "odbc") {
        return mockOdbc;
    }
    return originalLoad.call(this, request, parent, isMain);
};

const registeredTypes = {};
const RED = {
    nodes: {
        createNode(node) {
            node._handlers = {};
            node.on = function (event, callback) { node._handlers[event] = callback; };
            node.status = function () {};
            node.error = function (err) { node._error = err; };
        },
        registerType(name, constructor) { registeredTypes[name] = constructor; },
        getNode() { return null; }
    },
    util: { cloneMessage(message) { return Object.assign({}, message); } }
};

require("../gbase.js")(RED);
Module._load = originalLoad;

const insertAllSql = `INSERT ALL
  INTO mt_rs485 (id, created_at, name) VALUES (:1, TO_DATE(:2,'YYYY-MM-DD HH24:MI:SS'), :3)
  INTO mt_rs485 (id, created_at, name) VALUES (:4, TO_DATE(:5,'YYYY-MM-DD HH24:MI:SS'), :6)
SELECT 1 FROM DUAL`;

async function runNode(config, sql) {
    calls.length = 0;
    const NodeConstructor = registeredTypes.zgbaseodbcdb;
    const node = new NodeConstructor({ resultaction: "none" });
    const msg = {
        oracleConfig: Object.assign({ connectionString: "DSN=testdb" }, config),
        query: sql || insertAllSql,
        payload: [1, "2026-07-15 01:00:00", "a", 2, "2026-07-15 02:00:00", "b"]
    };
    await new Promise(function (resolve, reject) {
        node._handlers.input(msg, function () {}, function (err) { err ? reject(err) : resolve(); });
    });
    return msg;
}

test("converts Oracle INSERT ALL to one INSERT SELECT UNION ALL by default", async function () {
    const msg = await runNode({});
    const preparedSql = calls.find(function (call) { return call[0] === "prepare"; })[1];
    const boundParams = calls.find(function (call) { return call[0] === "bind"; })[1];

    assert.equal(msg.gbaseInsertAllMode, "union-all");
    assert.match(preparedSql, /^INSERT INTO mt_rs485/i);
    assert.match(preparedSql, /UNION ALL/i);
    assert.equal((preparedSql.match(/FROM systables WHERE tabid = 1/g) || []).length, 2);
    assert.deepEqual(boundParams, msg.payload);
    assert.equal(calls.filter(function (call) { return call[0] === "execute"; }).length, 1);
    assert.equal(calls.some(function (call) { return call[0] === "query"; }), false);
});

test("executes INSERT ALL natively when supportsInsertAll is enabled", async function () {
    const msg = await runNode({ supportsInsertAll: true });
    const preparedSql = calls.find(function (call) { return call[0] === "prepare"; })[1];

    assert.equal(msg.gbaseInsertAllMode, "native");
    assert.equal(preparedSql, insertAllSql.replace(/:\d+/g, "?"));
    assert.deepEqual(calls.find(function (call) { return call[0] === "query"; }), ["query", "SET ENVIRONMENT SQLMODE 'ORACLE'"]);
    assert.equal(calls.filter(function (call) { return call[0] === "execute"; }).length, 1);
});

test("groups different INSERT ALL targets in one transaction", async function () {
    const sql = `INSERT ALL
      INTO table_a (id, created_at, name) VALUES (:1, TO_DATE(:2,'YYYY-MM-DD HH24:MI:SS'), :3)
      INTO table_b (id, created_at, name) VALUES (:4, TO_DATE(:5,'YYYY-MM-DD HH24:MI:SS'), :6)
    SELECT 1 FROM DUAL`;
    const msg = await runNode({}, sql);

    assert.equal(msg.gbaseInsertAllMode, "union-all");
    assert.equal(calls.filter(function (call) { return call[0] === "prepare"; }).length, 2);
    assert.equal(calls.filter(function (call) { return call[0] === "execute"; }).length, 2);
    assert.equal(calls.filter(function (call) { return call[0] === "begin"; }).length, 1);
    assert.equal(calls.filter(function (call) { return call[0] === "commit"; }).length, 1);
});

test("retries a safe DELETE after a physical-order read error", async function () {
    calls.length = 0;
    executeFailures = 1;
    const NodeConstructor = registeredTypes.zgbaseodbcdb;
    const node = new NodeConstructor({ resultaction: "none" });
    const msg = {
        oracleConfig: {
            connectionString: "DSN=testdb",
            physicalReadRetryCount: 2,
            physicalReadRetryDelayMs: 0
        },
        query: "DELETE FROM mt_storage WHERE bar_code IN (:1,:2)",
        payload: ["a", "b"]
    };

    await new Promise(function (resolve, reject) {
        node._handlers.input(msg, function () {}, function (err) { err ? reject(err) : resolve(); });
    });

    assert.equal(msg.gbasePhysicalReadRetries, 1);
    assert.equal(calls.filter(function (call) { return call[0] === "execute"; }).length, 2);
    assert.equal(calls.filter(function (call) { return call[0] === "connect"; }).length, 2);
});
