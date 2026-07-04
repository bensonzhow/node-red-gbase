const odbc = require('odbc');
async function DB() {
 const connectionConfig = {
 // DSN connect
 connectionString: 'DSN=testdb',
 connectionTimeout: 10,
 loginTimeout: 10,
 }
 const connection = await odbc.connect(connectionConfig);
 const statement = await connection.createStatement();
 await statement.prepare('select tabid,tabname from systables where tabid < ?');
 await statement.bind([10]);
 const result = await statement.execute();
 console.log(result);
}
DB();