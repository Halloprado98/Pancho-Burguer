const fs = require('fs');
const path = require('path');

if (!process.env.DATABASE_URL) {
  console.error('[db] DATABASE_URL is required. Set it to your Postgres connection string (e.g. Neon on Render, or a local Postgres).');
  process.exit(1);
}

const { Pool } = require('pg');
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') || process.env.DATABASE_URL.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
  max: 5,
});

async function init() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
}

module.exports = { pool, init };
