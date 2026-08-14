const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const db = new sqlite3.Database(path.resolve(__dirname, 'data', 'flights.db'));

db.all('SELECT DISTINCT date, COUNT(*) cnt FROM prices WHERE destination = ? GROUP BY date ORDER BY date', ['Orlando'], (err, rows) => {
  if (err) {
    console.error('DB Error:', err);
  } else if (rows) {
    console.log('\n=== DATAS ENCONTRADAS ===');
    rows.forEach(r => console.log(`  ${r.date}: ${r.cnt} preços`));
  }
  db.close();
});
