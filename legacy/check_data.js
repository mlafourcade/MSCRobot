const db = require('sqlite3').verbose();
const path = require('path');
const sqlite = new db.Database(path.resolve(__dirname, 'data', 'flights.db'));

console.log('\n=== PREÇOS COM DATAS ===');
sqlite.all('SELECT date, price, retrieved_at FROM prices WHERE destination = ? AND date IS NOT NULL AND date != "" ORDER BY date LIMIT 20', ['Orlando'], (err, rows) => {
  if (rows && rows.length > 0) {
    rows.forEach(r => console.log(`  ${r.date}: R$${r.price} (${r.retrieved_at})`));
  } else {
    console.log('  (nenhum preço com data encontrado)');
  }
  sqlite.close();
});
