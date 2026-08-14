const { buildTripMatches } = require('./src/tripLogic');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { promisify } = require('util');

async function run() {
  const db = new sqlite3.Database(path.resolve(__dirname, 'data', 'flights.db'));
  db.allAsync = promisify(db.all.bind(db));
  
  try {
    const rows = await db.allAsync('SELECT date, price FROM prices WHERE destination = ? ORDER BY date ASC', ['Orlando']);
    const prices = rows || [];

    console.log('\n=== TODOS OS PREÇOS SALVOS ===');
    if (prices.length === 0) {
      console.log('  (nenhum preço encontrado no banco)');
      db.close();
      return;
    }
    
    prices.forEach(p => console.log(`  ${p.date}: R$${p.price}`));

    const entries = prices.map(p => ({ date: p.date, price: Number(p.price) }));
    const matches = buildTripMatches(entries, 10, 3800);

    console.log('\n=== VIAGENS VÁLIDAS (total <= R$3.800) ===');
    if (matches.length === 0) {
      console.log('  (nenhuma viagem válida encontrada)');
    } else {
      matches.sort((a, b) => a.total - b.total);
      matches.forEach((m, i) => {
        console.log(`  ${i+1}. Ida: ${m.departureDate} (R$${m.departurePrice}) + Retorno: ${m.returnDate} (R$${m.returnPrice}) = Total R$${m.total}`);
      });
      console.log(`\n  *** MENOR VALOR: R$${matches[0].total} ***`);
      console.log(`  *** Ida: ${matches[0].departureDate} (R$${matches[0].departurePrice})`);
      console.log(`  *** Retorno: ${matches[0].returnDate} (R$${matches[0].returnPrice}) ***`);
    }
  } catch (err) {
    console.error('Error:', err);
  } finally {
    db.close();
  }
}

run();

