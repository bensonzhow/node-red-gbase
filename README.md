# node-red-gbase

Node-RED nodes for querying GBase through a Windows/System ODBC DSN.

## Nodes

- `zgbaseodbcdb`: GBase ODBC DSN configuration.
- `zgbaseodbc`: query node.

The runtime follows the same basic pattern as a direct `odbc` test script:

```js
const connection = await odbc.connect({ connectionString: "DSN=testdb" });
const statement = await connection.createStatement();
await statement.prepare("select tabid,tabname from systables where tabid < ?");
await statement.bind([10]);
const result = await statement.execute();
```

## Message Compatibility

- `msg.topic`: SQL statement, compatible with `zmysql`.
- `msg.query`: SQL statement, compatible with `zoracledb`.
- `msg.payload`: array for `?` parameters, or object for `:name` parameters.
- `msg.bindVars`: array or object of explicit bind values. Oracle input objects with `val` are accepted.
- `msg.resultAction`: `single`, `single-meta`, `multi`, or `none`.
- `msg.resultSetLimit`: rows per message when `msg.resultAction` is `multi`.

Dynamic connection configs are supported with `msg.gbaseConfig`, `msg.odbcConfig`, `msg.dbConfig`, or compatible `msg.oracleConfig`.

Example with your DSN:

```js
msg.gbaseConfig = { dsn: "testdb" };
msg.query = "select tabid,tabname from systables where tabid < ?";
msg.payload = [10];
return msg;
```

Named-parameter style is also accepted:

```js
msg.gbaseConfig = { dsn: "testdb" };
msg.query = "select tabid,tabname from systables where tabid < :maxTabId";
msg.payload = { maxTabId: 10 };
return msg;
```

## Runtime Requirements

Install and verify the GBase ODBC driver in Windows ODBC Data Sources first, then run `npm install` in this plugin directory.
