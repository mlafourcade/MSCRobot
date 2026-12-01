import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrlWhole, parseCruiseCard, parseCruiseDateOptions, pickBestDateOption } from '../src/cruiseParser';

// Captured verbatim (whitespace-collapsed) from live msccruzeiros.com.br result cards.
const BARI_ROUND_TRIP =
  '7 Noites Mediterrâneo 7 Noites Mediterrâneo IDA E VOLTA DE: Bari, ItáliaVISITANDO: Pireus (Atenas), ' +
  'Grécia • Izmir, Turquia • Istambul, Turquia • Corfu, Grécia MSC Lirica Ver Roteiro Ver Roteiro Taxas ' +
  'inclusas O preço total R$ 2736 inclui todas as taxas. Nenhuma outra cobrança será aplicada durante a ' +
  'reserva ou enquanto estiver a bordo.Taxa portuária e operacional R$ 1.100 Por pessoa*Taxa de serviço ' +
  'de hotelaria R$ 497 Por pessoa*1º hóspede a partir de R$ 2.736 Por pessoa*Taxas inclusas (R$ 1.597)em ' +
  'até 12 vezes sem juros de R$ 228.00O que está incluído no preço?Datas de partida disponíveis';

const BARI_ONE_WAY =
  '7 Noites Mediterrâneo 7 Noites Mediterrâneo DE: Bari, ItáliaPARA: Valência, EspanhaVISITANDO: Pireus ' +
  '(Atenas), Grécia • Katakolon (Olympia), Grécia • Civitavecchia (Roma) , Itália MSC Sinfonia Ver Roteiro ' +
  'Ver Roteiro Taxas inclusas O preço total R$ 2846 inclui todas as taxas.1º hóspede a partir de R$ 2.846 ' +
  'Por pessoa*';

const VALENCIA_ONE_WAY_WITH_STOPOVER_SUFFIX =
  '8 Noites Mediterrâneo DE: Valência, EspanhaPARA: Barcelona, EspanhaVISITANDO: Tarragona, Spain • ' +
  'Marselha (Provença), França • Gênova (Portofino), Itália • Livorno (Florença) • Valência, Espanha ' +
  '+1 portos de escala MSC Sinfonia Ver Roteiro Ver Roteiro Taxas inclusas O preço total R$ 3627 inclui ' +
  'todas as taxas.1º hóspede a partir de R$ 3.627 Por pessoa*';

// Captured verbatim from the live site during a "Black Friday até 30% OFF" promotion - two
// real bugs this fixture caught: the promo banner prepended before "N Noites" broke the
// nights regex's `^` anchor, and the struck-through original price appearing right before
// the real one ("a partir de R$ 4.261R$ 3.041 Por pessoa") made the old price-matching
// regex grab the wrong (higher, pre-discount) number.
const EURIBIA_BLACK_FRIDAY =
  'Black Friday até 30% OFF7 Noites Mediterrâneo 7 Noites Mediterrâneo IDA E VOLTA DE: Nápoles ' +
  '(Pompéia), ItáliaVISITANDO: Palermo (Monreale), Itália • La Goulette, Tunísia • Barcelona, Espanha • ' +
  'Marselha (Provença), França • Gênova (Portofino), Itália MSC Euribia Ver Roteiro Ver Roteiro Taxas ' +
  'inclusas O preço total R$ 3041 inclui todas as taxas. Nenhuma outra cobrança será aplicada durante a ' +
  'reserva ou enquanto estiver a bordo.Taxa portuária e operacional R$ 1.100 Por pessoa*Taxa de serviço ' +
  'de hotelaria R$ 532 Por pessoa*1º hóspede a partir de R$ 4.261R$ 3.041 Por pessoa*Taxas inclusas (R$ 1.632)';

// A "NOVO NAVIO" badge stacks with the promo banner, pushing "N Noites" even further from
// the start of the text.
const NEW_SHIP_BLACK_FRIDAY =
  'NOVO NAVIOBlack Friday até 30% OFF7 Noites Mediterrâneo 7 Noites Mediterrâneo IDA E VOLTA DE: ' +
  'Messina (Taormina), ItáliaVISITANDO: La Valletta, Malta • Barcelona, Espanha • Marselha (Provença), ' +
  'França • Gênova (Portofino), Itália • Civitavecchia (Roma) , Itália MSC World Asia Ver Roteiro Ver ' +
  'Roteiro Taxas inclusas O preço total R$ 4701 inclui todas as taxas.Taxa portuária e operacional R$ ' +
  '1.100 Por pessoa*Taxa de serviço de hotelaria R$ 532 Por pessoa*1º hóspede a partir de R$ 5.491R$ ' +
  '4.701 Por pessoa*Taxas inclusas';

const MARSELHA_EXPANDED =
  'IDA E VOLTA DE: Marselha (Provença), FrançaVISITANDO: Gênova (Portofino), Itália • Nápoles (Pompéia), ' +
  'Itália • Palermo (Monreale), Itália • La Goulette, Tunísia • Barcelona, Espanha MSC Euribia Ver Roteiro ' +
  'Ver Roteiro Taxas inclusas O preço total R$ 2966 inclui todas as taxas...1º hóspede a partir de R$ ' +
  '2.966 Por pessoa*Taxas inclusas (R$ 1.597)...Datas de partida disponíveis...7 Noites | Mediterrâneo ' +
  'VISUALIZAÇÃO DO ROTEIRO Interna Varanda Suíte MSC Yacht Club outubro 2026 - 1 datadom25 out ' +
  '‘26dom01 nov ‘26R$ 6.016 Selecionar novembro 2026 - 5 datasdom01 nov ‘26dom08 nov ' +
  '‘26R$ 4.936 Selecionar dom08 nov ‘26dom15 nov ‘26R$ 3.976 Selecionar janeiro 2027 - 5 ' +
  'datasdom03 jan ‘27dom10 jan ‘27R$ 3.966 Selecionar dom10 jan ‘27dom17 jan ‘27R$ ' +
  '3.426 Selecionar dom17 jan ‘27dom24 jan ‘27R$ 3.456 Selecionar dom24 jan ‘27dom31 jan ' +
  '‘27Melhor Preço' +
  'R$ 2.966 Reservar esta data dom31 jan ‘27dom07 fev ‘27R$ 3.516 Selecionar';

test('parseBrlWhole treats the dot as a thousands separator, never decimal', () => {
  assert.equal(parseBrlWhole('2.966'), 2966);
  assert.equal(parseBrlWhole('2736'), 2736);
  assert.equal(parseBrlWhole('11.258'), 11258);
});

test('parseCruiseCard reads a round-trip itinerary', () => {
  const card = parseCruiseCard(BARI_ROUND_TRIP);
  assert.ok(card);
  assert.equal(card!.nights, 7);
  assert.equal(card!.roundTrip, true);
  assert.equal(card!.embarkPort, 'Bari, Itália');
  assert.equal(card!.disembarkPort, 'Bari, Itália');
  assert.deepEqual(card!.visitedPorts, ['Pireus (Atenas), Grécia', 'Izmir, Turquia', 'Istambul, Turquia', 'Corfu, Grécia']);
  assert.equal(card!.ship, 'MSC Lirica');
  assert.equal(card!.fromPrice, 2736);
});

test('parseCruiseCard reads a one-way (open-jaw) itinerary', () => {
  const card = parseCruiseCard(BARI_ONE_WAY);
  assert.ok(card);
  assert.equal(card!.roundTrip, false);
  assert.equal(card!.embarkPort, 'Bari, Itália');
  assert.equal(card!.disembarkPort, 'Valência, Espanha');
  assert.equal(card!.ship, 'MSC Sinfonia');
  assert.equal(card!.fromPrice, 2846);
});

test('parseCruiseCard strips the "+N portos de escala" suffix from the ship name', () => {
  const card = parseCruiseCard(VALENCIA_ONE_WAY_WITH_STOPOVER_SUFFIX);
  assert.ok(card);
  assert.equal(card!.nights, 8);
  assert.equal(card!.ship, 'MSC Sinfonia');
  assert.ok(card!.visitedPorts.includes('Marselha (Provença), França'));
  assert.equal(card!.fromPrice, 3627);
});

test('parseCruiseCard returns null for text with no recognizable itinerary', () => {
  assert.equal(parseCruiseCard('random unrelated text'), null);
});

test('parseCruiseCard still parses nights when a promo banner is prepended before them', () => {
  const card = parseCruiseCard(EURIBIA_BLACK_FRIDAY);
  assert.ok(card, 'the Black Friday banner must not make the whole card fail to parse');
  assert.equal(card!.nights, 7);
  assert.equal(card!.ship, 'MSC Euribia');
});

test('parseCruiseCard reads the real discounted price, not the struck-through original, during a promo', () => {
  const card = parseCruiseCard(EURIBIA_BLACK_FRIDAY);
  assert.ok(card);
  // The banner reads "a partir de R$ 4.261R$ 3.041" - 4.261 is the crossed-out original,
  // 3.041 is the real current price (matches "O preço total R$ 3041" earlier in the text).
  assert.equal(card!.fromPrice, 3041);
});

test('parseCruiseCard handles a "NOVO NAVIO" badge stacked with a promo banner', () => {
  const card = parseCruiseCard(NEW_SHIP_BLACK_FRIDAY);
  assert.ok(card);
  assert.equal(card!.nights, 7);
  assert.equal(card!.ship, 'MSC World Asia');
  assert.equal(card!.fromPrice, 4701);
});

test('parseCruiseDateOptions reads every sailing date and flags the best price', () => {
  const options = parseCruiseDateOptions(MARSELHA_EXPANDED);
  assert.equal(options.length, 8);
  assert.equal(options[0]!.departDate, '2026-10-25');
  assert.equal(options[0]!.returnDate, '2026-11-01');
  assert.equal(options[0]!.price, 6016);
  assert.equal(options[0]!.isBestPrice, false);

  const best = options.find((o) => o.isBestPrice);
  assert.ok(best);
  assert.equal(best!.departDate, '2027-01-24');
  assert.equal(best!.returnDate, '2027-01-31');
  assert.equal(best!.price, 2966);
});

test('pickBestDateOption prefers the flagged date, matching the card fromPrice', () => {
  const options = parseCruiseDateOptions(MARSELHA_EXPANDED);
  const best = pickBestDateOption(options);
  assert.ok(best);
  assert.equal(best!.price, 2966);
  assert.equal(best!.departDate, '2027-01-24');
});

test('pickBestDateOption falls back to the cheapest row when nothing is flagged', () => {
  const options = [
    { departDate: '2026-09-01', returnDate: '2026-09-08', price: 5000, isBestPrice: false },
    { departDate: '2026-09-08', returnDate: '2026-09-15', price: 4200, isBestPrice: false }
  ];
  const best = pickBestDateOption(options);
  assert.equal(best!.price, 4200);
});

test('pickBestDateOption returns null for an empty list', () => {
  assert.equal(pickBestDateOption([]), null);
});
