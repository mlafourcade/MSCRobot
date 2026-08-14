const sqlite3 = require('sqlite3').verbose();
const db = new sqlite3.Database('data/flights.db');

db.all("SELECT date,price,origin,destination,retrieved_at FROM prices WHERE origin=? AND destination=? AND date<>'' ORDER BY price ASC LIMIT 200", ['Porto Alegre','Orlando'], (err, rows) => {
  if (err) { console.error(err); process.exit(1); }
  console.log('Found', rows.length, 'rows with date');
  rows.forEach(r => console.log(r));
  db.close();
});
