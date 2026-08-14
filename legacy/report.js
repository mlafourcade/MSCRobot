const { init: initDb } = require('./db');
const dayjs = require('dayjs');

async function run(limit = 50){
  await initDb();
  const db = require('sqlite3').verbose();
  const path = require('path');
  const DB = path.resolve(__dirname, '..', 'data', 'flights.db');
  const sqlite = new db.Database(DB);
  sqlite.allAsync = require('util').promisify(sqlite.all.bind(sqlite));

  const rows = await sqlite.allAsync('SELECT origin,destination,date,price,retrieved_at FROM prices ORDER BY price ASC LIMIT ?', [limit]);
  console.log(`Top ${limit} cheapest entries:`);
  rows.forEach(r => {
    console.log(`${r.origin}->${r.destination} | ${r.date || '(no date)'} | ${r.price} | ${r.retrieved_at}`);
  });
  sqlite.close();
}

if (require.main === module){
  const n = parseInt(process.argv[2] || '50', 10);
  run(n).then(()=>process.exit(0)).catch(e=>{ console.error(e); process.exit(1); });
}

module.exports = { run };
