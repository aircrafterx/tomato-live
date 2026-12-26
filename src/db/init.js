import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function initDatabase() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');
  await pool.query(sql);
}

// Run directly via `node src/db/init.js` or `npm run db:init`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  initDatabase()
    .then(async () => {
      console.log('Database schema initialized successfully.');
      await pool.end();
    })
    .catch(async (err) => {
      console.error('Failed to initialize database schema:', err);
      await pool.end();
      process.exit(1);
    });
}
