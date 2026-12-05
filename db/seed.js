const fs = require('fs');
const path = require('path');
const { pool, init } = require('./db');

const DEFAULT_SETTINGS = {
  whatsapp: process.env.WHATSAPP_NUMBER || '5547988493651',
  pix_key: process.env.PIX_KEY || '',
  pix_name: process.env.PIX_NAME || '',
  shop_lat: process.env.STORE_LAT || '-26.47291',
  shop_lng: process.env.STORE_LNG || '-48.95569',
  address: 'R. Bonifácio Valer, 20 — Bananal do Sul, Guaramirim/SC, CEP 89275-090',
  hours: 'Ter a Dom, a partir das 18h',
};

async function seedIfEmpty() {
  await init();
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'products.json'), 'utf8'));

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await pool.query(
      'INSERT INTO settings(key, value) VALUES($1, $2) ON CONFLICT(key) DO NOTHING',
      [key, value]
    );
  }

  const { rows } = await pool.query('SELECT COUNT(*) AS n FROM products');
  if (Number(rows[0].n) === 0) {
    for (const p of data.products) {
      await pool.query(
        'INSERT INTO products(name, description, price_cents, category, price_from, active) VALUES($1,$2,$3,$4,$5,TRUE)',
        [p.name, p.description, p.price_cents, p.category, !!p.price_from]
      );
    }
    console.log(`Seeded ${data.products.length} products.`);
  } else {
    console.log(`Products already present (${rows[0].n}), skipping.`);
  }

  const z = await pool.query('SELECT COUNT(*) AS n FROM delivery_zones');
  if (Number(z.rows[0].n) === 0) {
    for (const zone of data.zones) {
      await pool.query(
        'INSERT INTO delivery_zones(min_km, max_km, fee_cents) VALUES($1,$2,$3)',
        [zone.min_km, zone.max_km, zone.fee_cents]
      );
    }
    console.log(`Seeded ${data.zones.length} delivery zones.`);
  } else {
    console.log(`Delivery zones already present (${z.rows[0].n}), skipping.`);
  }
}

async function main() {
  await seedIfEmpty();
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { seedIfEmpty };
