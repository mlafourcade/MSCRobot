const { buildTripMatches } = require('./src/tripLogic');

// Complete September 2026 calendar prices from Google Flights snapshot
const september_prices = [
  { date: '2026-09-01', price: 4907 },
  { date: '2026-09-02', price: 4459 },
  { date: '2026-09-03', price: 4536 },
  { date: '2026-09-04', price: 5454 },
  { date: '2026-09-05', price: 5454 },
  { date: '2026-09-06', price: 5833 },
  { date: '2026-09-07', price: 4346 },
  { date: '2026-09-08', price: 4645 },
  { date: '2026-09-09', price: 4533 },
  { date: '2026-09-10', price: 3652 },  // Cheapest!
  { date: '2026-09-11', price: 3885 },
  { date: '2026-09-12', price: 4533 },
  { date: '2026-09-13', price: 4726 },
  { date: '2026-09-14', price: 5186 },
  { date: '2026-09-15', price: 7068 },
  { date: '2026-09-16', price: 6937 },
  { date: '2026-09-17', price: 6953 },
  { date: '2026-09-18', price: 6958 },
  { date: '2026-09-19', price: 4959 },
  { date: '2026-09-20', price: 4542 },
  { date: '2026-09-21', price: 4575 },
  { date: '2026-09-22', price: 3934 },
  { date: '2026-09-23', price: 4098 },
  { date: '2026-09-24', price: 4268 },
  { date: '2026-09-25', price: 7100 },
  { date: '2026-09-26', price: 7089 },
  { date: '2026-09-27', price: 7100 },
  { date: '2026-09-28', price: 4902 },
  { date: '2026-09-29', price: 4706 },
  { date: '2026-09-30', price: 4837 }
];

console.log('\n=== CALENDÁRIO SETEMBRO 2026 (Porto Alegre → Orlando) ===');
console.log('Alvo establecido: R$3.800,00');
console.log('\nPreços por data:');
september_prices.forEach(p => console.log(`  ${p.date}: R$${p.price}`));

// Find ALL 10-day trip combinations
const allCombinations = [];
for (let i = 0; i < september_prices.length; i++) {
  const departure = september_prices[i];
  // Find return date (D+10 days)
  const returnDate = new Date(departure.date);
  returnDate.setDate(returnDate.getDate() + 10);
  const returnDateStr = returnDate.toISOString().slice(0, 10);
  
  const returnEntry = september_prices.find(p => p.date === returnDateStr);
  if (returnEntry) {
    allCombinations.push({
      departureDate: departure.date,
      departurePrice: departure.price,
      returnDate: returnDateStr,
      returnPrice: returnEntry.price,
      total: departure.price + returnEntry.price
    });
  }
}

// Sort by total price
allCombinations.sort((a, b) => a.total - b.total);

console.log('\n=== TODAS AS COMBINAÇÕES DE 10 DIAS (ORDENADAS POR PREÇO) ===');
allCombinations.slice(0, 10).forEach((c, i) => {
  const status = c.total <= 3800 ? '✅ DENTRO DO ALVO' : '❌ ACIMA DO ALVO';
  console.log(`\n  ${i+1}. ${c.departureDate} → ${c.returnDate}: R$${c.departurePrice} + R$${c.returnPrice} = R$${c.total} ${status}`);
});

const withinBudget = allCombinations.filter(c => c.total <= 3800);
if (withinBudget.length === 0) {
  console.log('\n\n❌ NENHUMA VIAGEM DENTRO DO ALVO DE R$3.800');
  console.log(`\n🎯 MELHOR PREÇO ENCONTRADO: R$${allCombinations[0].total}`);
  console.log(`   Ida: ${allCombinations[0].departureDate} (R$${allCombinations[0].departurePrice})`);
  console.log(`   Retorno: ${allCombinations[0].returnDate} (R$${allCombinations[0].returnPrice})`);
  console.log(`   Diferença do alvo: +R$${allCombinations[0].total - 3800}`);
} else {
  console.log(`\n\n✅ ENCONTRADAS ${withinBudget.length} VIAGENS DENTRO DO ALVO`);
  console.log(`\n🎯 MELHOR PREÇO: R$${withinBudget[0].total}`);
  console.log(`   Ida: ${withinBudget[0].departureDate} (R$${withinBudget[0].departurePrice})`);
  console.log(`   Retorno: ${withinBudget[0].returnDate} (R$${withinBudget[0].returnPrice})`);
}


